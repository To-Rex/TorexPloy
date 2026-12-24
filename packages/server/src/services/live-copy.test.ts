/** A live copy of a real PostgreSQL, with processes and directories of this machine where Docker has containers and volumes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { Duplex, PassThrough, Transform } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DockerClient } from '../docker/client.ts';
import { createContext } from '../main.ts';

const found = [...(process.env.PATH ?? '').split(delimiter).map((path) => join(path, 'initdb')), ...globSync('/usr/lib/postgresql/*/bin/initdb')].filter((path) => existsSync(path));
const BIN = found.at(-1) === undefined ? null : dirname(found.at(-1)!);
const skip = BIN === null || process.getuid?.() === 0 ? 'there is no PostgreSQL here' : false;

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

const pair = (writable: Socket | Transform, readable: Transform): Duplex => Duplex.from({ writable, readable } as never);

/** Bytes as `docker exec` sends them: every piece of output behind a header that names the stream. */
function framed(socket: Socket): Duplex {
  const out = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      const head = Buffer.alloc(8);
      head[0] = 1;
      head.writeUInt32BE(chunk.length, 4);
      done(null, Buffer.concat([head, chunk]));
    },
  });
  socket.on('error', () => out.destroy());
  return pair(socket, socket.pipe(out));
}

interface Box { spec: { Image?: string; Cmd?: string[]; Entrypoint?: string[]; HostConfig: { Mounts: { Source: string }[] }; Labels: Record<string, string> }; data: string; port: number; process: ChildProcess | null; log: string }

/** One "server": a directory of volumes, and containers that are processes. */
function machine(dir: string, relayPort: number) {
  const boxes = new Map<string, Box>();
  mkdirSync(join(dir, 'volumes'), { recursive: true });
  const env = (box: Box): Record<string, string> => ({ PATH: `${BIN}${delimiter}${process.env.PATH}`, LC_ALL: 'C', PGDATA: box.data, POSTGRES_USER: 'app', POSTGRES_DB: 'postgres', PGHOST: dir, PGPORT: String(box.port), PGUSER: 'app' });
  const docker = {
    inspectImage: async () => ({}),
    ensureVolume: async (name: string) => void mkdirSync(join(dir, 'volumes', name), { recursive: true }),
    volumeExists: async (name: string) => existsSync(join(dir, 'volumes', name)),
    removeVolume: async (name: string) => rmSync(join(dir, 'volumes', name), { recursive: true, force: true }),
    createContainer: async (name: string, spec: Box['spec']) => {
      assert.ok(!boxes.has(name), `${name} exists already`);
      boxes.set(name, { spec, data: join(dir, 'volumes', spec.HostConfig.Mounts[0]!.Source), port: await freePort(), process: null, log: '' });
    },
    startContainer: async (name: string) => {
      const box = boxes.get(name)!;
      if (box.process !== null || box.spec.Entrypoint !== undefined) return;
      const args = (box.spec.Cmd ?? ['postgres']).slice(1).map((arg) => arg.replace('port=6432', `port=${relayPort}`));
      const child = spawn(join(BIN!, 'postgres'), ['-D', box.data, '-p', String(box.port), '-k', dir, '-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off', ...args], { env: env(box), stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr.on('data', (chunk: Buffer) => (box.log += chunk));
      child.once('exit', () => (box.process = null));
      box.process = child;
    },
    stopContainer: async (name: string) => stop(name, 'SIGINT'),
    removeContainer: async (name: string) => {
      await stop(name, 'SIGQUIT');
      boxes.delete(name);
    },
    inspectContainer: async (name: string) => {
      const box = boxes.get(name);
      return box === undefined ? null : { State: { Running: box.process !== null || box.spec.Entrypoint !== undefined, Restarting: false }, Mounts: [{ Type: 'volume', Name: box.spec.HostConfig.Mounts[0]!.Source }] };
    },
    containerLogs: async (name: string) => (async function* () { yield { text: boxes.get(name)?.log ?? '' }; })(),
    exec: async (name: string, command: string[], options: { env?: string[] } = {}) => {
      const box = boxes.get(name);
      if (box === undefined) throw new Error(`no such container ${name}`);
      const own = { ...env(box), ...Object.fromEntries((options.env ?? []).map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)])) };
      const child = spawn('sh', ['-c', command[2]!.replace('port=6432', `port=${relayPort}`).replace('chown postgres:postgres "$PGDATA"', 'true')], { env: own });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk));
      const exitCode = await new Promise<number | null>((resolve) => child.once('close', resolve));
      return { exitCode, stdout, stderr };
    },
    execPipe: async (name: string, command: string[]): Promise<Duplex> => {
      const box = boxes.get(name);
      if (box === undefined) throw new Error(`no such container ${name}`);
      if (command[0] === 'nc') return framed(connect(box.port, '127.0.0.1'));
      const through = new PassThrough();
      const input = new PassThrough();
      const near = pair(input, through);
      const server = createServer((socket) => {
        server.close();
        const far = framed(socket);
        far.pipe(through);
        input.pipe(far);
        far.on('error', () => near.destroy());
        near.once('close', () => socket.destroy());
      });
      near.on('error', () => undefined);
      near.once('close', () => server.close());
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(relayPort, '127.0.0.1', resolve));
      return near;
    },
  };
  const stop = async (name: string, signal: NodeJS.Signals): Promise<void> => {
    const child = boxes.get(name)?.process;
    if (child == null) return;
    child.kill(signal);
    await new Promise((resolve) => child.once('exit', resolve));
  };
  return { docker: docker as unknown as DockerClient, boxes, stop };
}

test('a copy follows a PostgreSQL, takes its place without losing what was committed, and is never given up while it may be all there is', { skip, timeout: 170_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-live-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const { stores, liveCopies } = ctx;
  const team = stores.teams.create('Acme');
  const project = stores.projects.create(team.id, 'Shop', null);
  const relayPort = await freePort();
  const add = (name: string) => {
    const { id } = stores.servers.createSsh({ teamId: team.id, name, host: '127.0.0.1', port: 22, username: 'root', sealedPrivateKey: 'x', publicKey: 'x', hostKey: 'x' });
    stores.servers.setStatus(id, 'ready', null);
    return { id, ...machine(join(dir, name), relayPort) };
  };
  const main = add('a');
  const spare = add('b');
  ctx.connections.docker = async (id) => (id === main.id ? main.docker : spare.docker);
  const { id } = stores.services.create({ id: 'svc_livetest000001', projectId: project.id, teamId: team.id, serverId: main.id, name: 'db', slug: 'db', type: 'postgres', version: '17', credentials: { username: 'app', password: 'p', database: 'postgres' }, containerName: 'ploy-db', volumeName: 'ploy-db-data', internalPort: 5432, memoryLimitMb: null });
  stores.services.setStatus(id, 'running');
  const told: string[] = [];
  ctx.notifier.liveCopyBehind = (_service, problem) => void told.push(problem);

  const service = () => stores.services.get(id)!;
  const row = () => stores.liveCopies.get(id);
  const COPY = 'ploy-live-livetest000001';
  const original = async (volume: string): Promise<void> => {
    execFileSync(join(BIN!, 'initdb'), ['-D', join(dir, 'a', 'volumes', volume), '-U', 'app', '--auth=trust', '--no-sync'], { stdio: 'ignore' });
    await main.docker.createContainer('ploy-db', { HostConfig: { Mounts: [{ Source: volume }] }, Labels: {} });
    await main.docker.startContainer('ploy-db');
    await until('the original', async () => (await sql(main, 'ploy-db', 'SELECT 1')) === '1');
  };
  const sql = async (where: typeof main, container: string, query: string): Promise<string> => (await where.docker.exec(container, ['sh', '-c', 'psql -XAtq -c "$SQL"'], { env: [`SQL=${query}`, 'PGDATABASE=postgres'] })).stdout.trim();
  const until = async (what: string, probe: () => Promise<boolean> | boolean): Promise<void> => {
    for (const end = Date.now() + 40_000; !(await probe()); await sleep(150)) if (Date.now() > end) throw new Error(`${what}: ${JSON.stringify(row())} ${spare.boxes.get(COPY)?.log.slice(-1500)}`);
  };
  const live = () => until('a copy in step', async () => (await liveCopies.tick(), row()?.syncedAt != null));

  try {
    await original('ploy-db-data');
    await sql(main, 'ploy-db', `CREATE TABLE t (id int PRIMARY KEY, pad text); INSERT INTO t SELECT g, repeat(md5(g::text), 20) FROM generate_series(1, 60000) g`);
    stores.services.update(id, { liveCopy: true });
    await liveCopies.tick();
    assert.deepEqual([row(), liveCopies.describe(service())!.status], [undefined, 'waiting'], 'nowhere to keep it');
    stores.servers.update(main.id, { standbyServerId: spare.id });
    await live();
    assert.deepEqual({ ...liveCopies.describe(service())!, syncedAt: '' }, { status: 'live', server: { id: spare.id, name: 'b' }, progress: null, syncedAt: '', error: null });
    assert.deepEqual([...spare.boxes.keys()], [COPY], 'what made the copy is gone');
    assert.notEqual(await sql(main, 'ploy-db', 'SHOW max_slot_wal_keep_size'), '-1', 'the original does not keep its log without end');
    const { spec } = spare.boxes.get(COPY)!;
    assert.equal((spec.HostConfig as { NetworkMode?: string }).NetworkMode, 'none');

    // A setting that a readable standby would stop over; the database that takes over must have it too.
    await sql(main, 'ploy-db', 'ALTER SYSTEM SET max_connections = 137');
    await liveCopies.tick();
    assert.match(readFileSync(join(spare.boxes.get(COPY)!.data, 'postgresql.auto.conf'), 'utf8'), /max_connections = '137'/);

    // The connection breaks: it comes back by itself, and what was written meanwhile arrives.
    (liveCopies as unknown as { relays: Map<string, { open: Set<Duplex> }> }).relays.get(id)!.open.forEach((socket) => socket.destroy());
    await sql(main, 'ploy-db', 'INSERT INTO t SELECT g FROM generate_series(100001, 101000) g');
    stores.db.run('UPDATE live_copies SET synced_at = NULL');
    await live();

    // The original dies in the middle of writing.
    let committed = 0;
    let writing = true;
    const writer = (async () => {
      for (let next = 200_000; writing; next += 1) if ((await sql(main, 'ploy-db', `INSERT INTO t (id) VALUES (${next}) RETURNING id`)) === String(next)) committed = next;
    })();
    await sleep(1_500);
    await main.stop('ploy-db', 'SIGQUIT');
    writing = false;
    await writer;
    stores.servers.setStatus(main.id, 'offline', 'gone');
    await liveCopies.tick();
    stores.servers.update(main.id, { standbyServerId: null });
    await liveCopies.tick();
    assert.equal(row()?.status, 'live', 'nothing is done to it while the original is out of reach');
    const first = await liveCopies.promote(service(), spare.id);
    assert.ok(Date.now() - Date.parse(first.at) < 60_000);
    assert.deepEqual([[...spare.boxes.keys()], row()!.status], [[], 'promoted']);
    // The panel died right after: the same again, and the same volume.
    assert.equal((await liveCopies.promote(service(), spare.id)).volume, first.volume);
    await spare.docker.createContainer('ploy-db', { HostConfig: { Mounts: [{ Source: first.volume }] }, Labels: {} });
    await spare.docker.startContainer('ploy-db');
    await until('the copy as the database', async () => (await sql(spare, 'ploy-db', 'SELECT 1')) === '1');
    assert.ok(committed > 200_000);
    assert.equal(await sql(spare, 'ploy-db', 'SELECT count(*) FROM t WHERE id <= 101000'), '61000');
    assert.ok(Number(await sql(spare, 'ploy-db', 'SELECT max(id) FROM t')) >= committed - 1, 'what was committed is there');
    assert.deepEqual([await sql(spare, 'ploy-db', 'SHOW max_connections'), await sql(spare, 'ploy-db', 'INSERT INTO t (id) VALUES (-1) RETURNING id')], ['137', '-1']);
    await spare.docker.removeContainer('ploy-db');

    // The server returned before anything had moved: its data is the newest, and the copy starts over.
    await main.docker.startContainer('ploy-db');
    stores.servers.setStatus(main.id, 'ready', null);
    stores.servers.update(main.id, { standbyServerId: spare.id });
    await until('the original again', async () => (await sql(main, 'ploy-db', 'SELECT 1')) === '1');
    await until('the old copy to go', async () => (await liveCopies.tick(), row()?.volume !== first.volume));
    assert.ok(!existsSync(join(dir, 'b', 'volumes', first.volume)));
    await live();
    const second = row()!;

    // The original has thrown away what the copy needs next: a new copy.
    await spare.docker.stopContainer(COPY);
    await until('the slot to be free', async () => (await sql(main, 'ploy-db', "SELECT count(*) FROM (SELECT pg_drop_replication_slot(slot_name) FROM pg_replication_slots WHERE NOT active) x")) === '1');
    await until('another copy', async () => (await liveCopies.tick(), row() !== undefined && row()!.volume !== second.volume && row()!.syncedAt !== null));
    const third = row()!;

    // The machine of the original was set up anew, and an empty database runs in its place.
    await main.docker.removeContainer('ploy-db');
    await original('empty');
    for (let index = 0; index < 3; index += 1) await liveCopies.tick();
    assert.deepEqual([row()!.volume, row()!.status], [third.volume, 'live']);
    stores.servers.update(main.id, { standbyServerId: null });
    await liveCopies.tick();
    await spare.docker.startContainer(COPY);
    assert.ok(existsSync(join(dir, 'b', 'volumes', third.volume, 'PG_VERSION')), 'the only data there is stays');
    (liveCopies as unknown as { behind: Map<string, { since: number; told: boolean }> }).behind.get(id)!.since -= 20 * 60_000;
    await liveCopies.tick();
    await liveCopies.tick();
    assert.equal(told.length, 1);
    assert.match(told[0]!, /not the one this copy was made of/);
    assert.equal(row()!.error, told[0]);

    // Its owner says so: it goes, and so does what the original kept for it.
    stores.services.update(id, { liveCopy: false });
    await liveCopies.tick();
    assert.deepEqual([row(), [...spare.boxes.keys()], existsSync(join(dir, 'b', 'volumes', third.volume)), liveCopies.describe(service())!.status], [undefined, [], false, 'off']);
  } finally {
    liveCopies.stop();
    for (const where of [main, spare]) for (const name of [...where.boxes.keys()]) await where.docker.removeContainer(name);
    stores.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
