/**
 * The panel against real things: a real Docker daemon, SSH servers with daemons of their own, a WebSocket
 * terminal, an archive of hundreds of megabytes. The unit tests use stand-ins for all of these.
 *
 * Expects a freshly installed panel (`sudo sh deploy/install.sh`) on this machine, and creates what it needs:
 *   node scripts/live/live.ts            LIVE_SERVERS=3  LIVE_UPLOAD_MB=300
 * It sets up the administrator, so it is for a throwaway machine (CI), never for a panel in use.
 */
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { concatZip, createZip, type ApplicationDto, type BackupDto, type DbRunResultDto, type DeploymentDto, type HostMetricPoint, type ServerDto, type ServiceCredentialsDto, type ServiceDto, type VolumeBackupDto, type VolumeDto } from '../../packages/shared/src/index.ts';
import { S3Client } from '../../packages/server/src/lib/s3.ts';
import { api, CONTROL, docker, PANEL, session, step, until } from './panel.ts';

const SERVERS = Number(process.env.LIVE_SERVERS ?? 3);
const UPLOAD_MB = Number(process.env.LIVE_UPLOAD_MB ?? 300);
const DATA = '/var/lib/torexploy';
const PASSWORD = randomBytes(18).toString('base64url');

async function deployed(app: ApplicationDto, deploymentId: string): Promise<DeploymentDto> {
  return until(`the deployment of ${app.name}`, 420, async () => {
    const deployment = await api<DeploymentDto>('GET', `/api/deployments/${deploymentId}`);
    if (deployment.status === 'failed' || deployment.status === 'cancelled') {
      console.error(`Deployment of ${app.name} ${deployment.status}: ${deployment.errorMessage}\n${(await logOf(deployment)).split('\n').slice(-60).join('\n')}`);
      process.exit(1);
    }
    return deployment.status === 'succeeded' && deployment;
  });
}

async function logOf(deployment: DeploymentDto): Promise<string> {
  return (await fetch(`${session.panel}/api/deployments/${deployment.id}/log.txt`, { headers: { cookie: session.cookie } })).text();
}

/** An image starts deploying as it is created; an upload waits for its archive (`deploymentId` null). */
const create = (project: string, input: Record<string, unknown>) => api<{ application: ApplicationDto; deploymentId: string | null }>('POST', `/api/projects/${project}/applications`, { kind: 'web', ...input });

async function imageApp(project: string, server: ServerDto, name: string): Promise<ApplicationDto> {
  const { application: app, deploymentId } = await create(project, { name, serverId: server.id, source: { type: 'image', image: 'nginx:1.27-alpine' }, port: 80 });
  await api('POST', `/api/applications/${app.id}/domains`, { host: `${name}.live.example.com`, https: false });
  await deployed(app, deploymentId!);
  return app;
}

/** What a visitor gets from the proxy of a server; `machine` is the container that plays the server, or null for this host. */
const visit = (host: string, machine: string | null): string =>
  machine === null ? execFileSync('curl', ['-fsS', '--max-time', '10', '-H', `Host: ${host}`, 'http://127.0.0.1/'], { encoding: 'utf8' }) : docker('exec', machine, 'wget', '-qO-', '-T', '10', '--header', `Host: ${host}`, 'http://127.0.0.1/');

/** Type into a real terminal and give back everything it printed. */
async function terminal(app: ApplicationDto, input: string[], done: RegExp): Promise<{ output: string; exit: number | null }> {
  const socket = new WebSocket(`${PANEL.replace('http', 'ws')}/api/applications/${app.id}/terminal?cols=100&rows=40&shell=sh`, { headers: { cookie: session.cookie, origin: PANEL } });
  let output = '';
  let ready = false;
  let exit: number | null | undefined;
  let failure = '';
  socket.on('error', (error: Error) => (failure = error.message));
  socket.on('message', (data: Buffer, binary: boolean) => {
    if (binary) output += data.toString('utf8');
    else {
      const message = JSON.parse(data.toString('utf8')) as { type: string; code?: number | string; message?: string };
      if (message.type === 'ready') ready = true;
      if (message.type === 'exit') exit = message.code as number;
      if (message.type === 'error') failure = `${message.code} ${message.message}`;
    }
  });
  try {
    await until('the terminal to open', 20, () => (failure ? Promise.reject(new Error(failure)) : ready));
    for (const line of input) socket.send(Buffer.from(line));
    await until(`${done} in the terminal`, 20, () => done.test(output));
    socket.send(JSON.stringify({ type: 'resize', cols: 132, rows: 50 }));
    await sleep(500);
    socket.send(Buffer.from('stty size\n'));
    await until('the new size in the terminal', 20, () => /50 132/.test(output));
    socket.send(Buffer.from('exit 7\n'));
    await until('the shell to end', 20, () => exit !== undefined);
  } catch (error) {
    throw new Error(`${String(error)}\nTerminal output so far: ${JSON.stringify(output.slice(-600))}`);
  } finally {
    socket.terminate();
  }
  return { output, exit: exit ?? null };
}

/** Of the panel itself: process 1 in the container is only the init that started it. */
const peakMemoryMb = (): number => Math.round(Number(/VmHWM:\s+(\d+) kB/.exec(docker('exec', CONTROL, 'sh', '-c', 'cat /proc/$(pgrep -o node)/status'))![1]) / 1024);

// ---------------------------------------------------------------------------

await step('the panel answers and is set up', async () => {
  await until('the panel', 60, () => api('GET', '/api/health'));
  await api('POST', '/api/setup', { name: 'Live', email: 'live@example.com', password: PASSWORD, teamName: 'Live' });
});
const local = await step('this machine becomes the first server', () => until('the local server', 180, async () => (await api<ServerDto[]>('GET', '/api/servers')).find((server) => server.status === 'ready' && server.proxy?.running === true)));
const project = await api<{ id: string }>('POST', '/api/projects', { name: 'Live' });
// A small language model of our own, fetched while the first steps run.
const modelStarted = new Promise<void>((resolve) => {
  execFile('docker', ['run', '-d', '--name', 'live-model', '--network', 'ploy', 'ghcr.io/ggml-org/llama.cpp:server', '-hf', 'Qwen/Qwen2.5-0.5B-Instruct-GGUF:q4_k_m', '--alias', 'live', '-c', '8192', '--host', '0.0.0.0', '--port', '8080'], (error) => {
    if (error !== null) console.error(`The model did not start: ${error.message}`);
    resolve();
  });
});

const web = await step('an image is deployed and answers through the proxy', async () => {
  const app = await imageApp(project.id, local, 'web');
  await until('the page', 30, () => /Welcome to nginx/.test(visit('web.live.example.com', null)));
  return app;
});

await step('a terminal opens over WebSocket, resizes and reports the exit code', async () => {
  const { exit } = await terminal(web, ['echo live-$((40 + 2))\n'], /live-42/);
  assert.equal(exit, 7);
});

/** Upload a Node application that answers `<word> v24…`; `build` is its build script, when it has one. */
async function uploadNode(app: ApplicationDto, word = 'built', build?: string): Promise<DeploymentDto> {
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  const archive = concatZip(
    await createZip([
      { path: 'package.json', data: text(JSON.stringify({ name: 'live', version: '1.0.0', private: true, scripts: { ...(build === undefined ? {} : { build }), start: 'node server.js' } })) },
      { path: 'package-lock.json', data: text(JSON.stringify({ name: 'live', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'live', version: '1.0.0' } } })) },
      { path: 'server.js', data: text(`require('http').createServer((_q, r) => r.end('${word} ' + process.version)).listen(process.env.PORT || 3000, '0.0.0.0');`) },
    ]),
  );
  return (await api<{ deployment: DeploymentDto }>('POST', `/api/applications/${app.id}/upload?name=live.zip`, undefined, archive)).deployment;
}

/** A Node application from an uploaded archive, on `server`. */
async function nodeApp(name: string, server: ServerDto, buildType = 'torex'): Promise<ApplicationDto> {
  const { application: app } = await create(project.id, { name, serverId: server.id, source: { type: 'upload' }, port: 3000 });
  await api('PATCH', `/api/applications/${app.id}`, { buildType });
  await api('POST', `/api/applications/${app.id}/domains`, { host: `${name}.live.example.com`, https: false });
  await deployed(app, (await uploadNode(app)).id);
  return app;
}

await step('a Node application is built from an uploaded archive', async () => {
  await nodeApp('node', local);
  return until('the built application', 30, () => /^built v\d+/.exec(visit('node.live.example.com', null))?.[0]);
});

await step('the other builders make the same application run: Railpack, Nixpacks, Heroku and Paketo buildpacks', async () => {
  const builders = ['railpack', 'nixpacks', 'heroku', 'paketo'];
  await Promise.all(builders.map((type) => nodeApp(type, local, type)));
  const versions = [];
  for (const type of builders) versions.push(`${type} ${await until(`the ${type} application`, 30, () => /^built (v\d+)/.exec(visit(`${type}.live.example.com`, null))?.[1])}`);
  // Left to itself Nixpacks would take Node 18, which gets no security fixes any more.
  assert.ok(versions.every((entry) => Number(/ v(\d+)/.exec(entry)![1]) >= 24), versions.join(', '));
  return versions.join(', ');
});

await step('TorexAi explains a failed deployment: a real model, over the formats of OpenAI and of Anthropic', async () => {
  const provider = (kind: string, path: string) => ({ kind, name: kind, baseUrl: `http://live-model:8080${path}`, apiKey: 'none', models: ['live'] });
  // The model comes from other people's servers: when they do not hand it over, this is not the panel's failure.
  const answers = await until('the model', 240, async () => (await modelStarted, docker('exec', CONTROL, 'node', '-e', "fetch('http://live-model:8080/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"), true)).catch(() => false);
  if (!answers) return 'SKIPPED, the model did not start';
  const { providers } = await api<{ providers: { id: string }[] }>('PUT', '/api/ai/settings', { enabled: true, explainFailures: true, providers: [provider('custom', '/v1'), provider('anthropic', '')] });
  const { application: app } = await create(project.id, { name: 'broken', serverId: local.id, source: { type: 'upload' }, port: 3000 });
  const explained: string[] = [];
  for (const { id } of providers) {
    await api('PUT', '/api/ai/settings', { defaultModel: `${id}:live` });
    const deployment = await uploadNode(app, 'never', `node -e "require('left-pad')"`);
    explained.push(await until('the explanation', 180, async () => (await api<DeploymentDto>('GET', `/api/deployments/${deployment.id}`)).explanation ?? undefined));
  }
  await api('PUT', '/api/ai/settings', { explainFailures: false });
  docker('rm', '-f', 'live-model');
  return explained.map((text) => JSON.stringify(text.slice(0, 160))).join(' and ');
});

await step(`an archive of ${UPLOAD_MB} MB is received`, async () => {
  const { application: app } = await create(project.id, { name: 'large', serverId: local.id, source: { type: 'upload' }, port: 80 });
  const part = 25;
  const files = Array.from({ length: UPLOAD_MB / part }, (_item, index) => ({ path: `blob-${index}.bin`, data: new Uint8Array(randomBytes(part * 1024 * 1024)) }));
  const archive = concatZip(await createZip([{ path: 'index.html', data: new TextEncoder().encode('large') }, ...files], { compress: false }));
  const before = peakMemoryMb();
  const started = performance.now();
  const { application } = await api<{ application: ApplicationDto }>('POST', `/api/applications/${app.id}/upload?name=large.zip&deploy=0`, undefined, archive);
  const seconds = (performance.now() - started) / 1000;
  const after = peakMemoryMb();
  assert.equal(application.source.type === 'upload' && application.source.upload?.size, archive.length);
  assert.ok(before > 30, `${before} MB is not the panel's process`);
  // It is written to disk as it arrives: the process must not grow by the size of the archive.
  assert.ok(after - before < UPLOAD_MB * 0.6, `the panel's peak memory grew from ${before} to ${after} MB`);
  return `${(archive.length / 1e6 / seconds).toFixed(0)} MB/s, peak memory ${before} -> ${after} MB`;
});

/** A database with 50000 rows and a finished backup of them. */
async function filledDatabase(name: string, server: ServerDto, version = '17') {
  const service = await api<ServiceDto>('POST', `/api/projects/${project.id}/services`, { type: 'postgres', name, version, serverId: server.id });
  await until('PostgreSQL', 180, async () => (await api<ServiceDto>('GET', `/api/services/${service.id}`)).status === 'running');
  const tree = await until('its database', 60, async () => (await api<{ database: string }>('GET', `/api/services/${service.id}/credentials`)).database);
  const run = async (sql: string): Promise<DbRunResultDto> => {
    const result = await api<DbRunResultDto>('POST', `/api/services/${service.id}/db/run`, { database: tree, sql, session: randomBytes(8).toString('hex') });
    assert.equal(result.error, null, JSON.stringify(result.error));
    return result;
  };
  await until('a connection', 60, () => run('SELECT 1'));
  await run('CREATE TABLE live (id int); INSERT INTO live SELECT generate_series(1, 50000);');
  const backup = await api<BackupDto>('POST', `/api/services/${service.id}/backups`);
  await until('the backup', 120, async () => (await api<BackupDto[]>('GET', `/api/services/${service.id}/backups`)).find((entry) => entry.id === backup.id)?.status === 'succeeded');
  return { service, backup, run, count: async () => Number((await run('SELECT count(*) FROM live')).results[0]!.rows[0]![0]) };
}

type FilledDatabase = Awaited<ReturnType<typeof filledDatabase>>;

const inStep = (id: string, since: number) =>
  until('the live copy to be in step', 300, async () => {
    const { liveCopyState: state } = await api<ServiceDto>('GET', `/api/services/${id}`);
    if (state?.error != null) throw new Error(state.error);
    return state?.status === 'live' && Date.parse(state.syncedAt!) > since;
  });

/** Give a database a live copy, then write into it every 50 ms, in a table its backup does not have. */
async function followed({ service, run }: FilledDatabase, machine: string[]): Promise<number> {
  await run('CREATE TABLE ticks (at timestamptz DEFAULT clock_timestamp())');
  const asked = Date.now();
  await api('PATCH', `/api/services/${service.id}`, { liveCopy: true });
  await inStep(service.id, asked);
  const container = docker(...machine, 'ps', '--filter', 'label=ploy.role=service', '--filter', `label=ploy.service=${service.id}`, '--format', '{{.Names}}');
  docker(...machine, 'exec', '-d', container, 'sh', '-c', 'while psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -qc "INSERT INTO ticks DEFAULT VALUES"; do sleep 0.05; done');
  return Math.round((Date.now() - asked) / 1000);
}

/** How much of what was written before `died` is missing, in seconds. */
async function lost({ run }: FilledDatabase, died: number): Promise<string> {
  const [count, last] = (await run('SELECT count(*), extract(epoch FROM max(at)) FROM ticks')).results[0]!.rows[0]!.map(Number) as [number, number];
  const seconds = died / 1000 - last;
  assert.ok(count > 20 && seconds < 5, `${count} rows, the last one ${seconds} s before the end`);
  return `${Math.max(seconds, 0).toFixed(2)} s of writes lost`;
}

const database = await step('a PostgreSQL backup brings the rows back', async () => {
  const { service, backup, run, count } = await filledDatabase('db', local);
  await run('DELETE FROM live');
  await api('POST', `/api/services/${service.id}/backups/${backup.id}/restore`);
  await until('the rows', 60, async () => (await count()) === 50_000);
  return service;
});

await step('a Redis backup brings the keys back, and what is written after is kept', async () => {
  const service = await api<ServiceDto>('POST', `/api/projects/${project.id}/services`, { type: 'redis', name: 'cache', serverId: local.id });
  const running = async () => (await api<ServiceDto>('GET', `/api/services/${service.id}`)).status === 'running';
  await until('Redis', 120, running);
  const name = docker('ps', '--filter', 'label=ploy.role=service', '--filter', `label=ploy.service=${service.id}`, '--format', '{{.Names}}');
  const redis = (command: string): string => docker('exec', name, 'sh', '-c', `redis-cli -a "$REDIS_PASSWORD" --no-auth-warning ${command}`);
  redis('mset first 1 second 2');
  const backup = await api<BackupDto>('POST', `/api/services/${service.id}/backups`);
  await until('the backup', 60, async () => (await api<BackupDto[]>('GET', `/api/services/${service.id}/backups`)).find((entry) => entry.id === backup.id)?.status === 'succeeded');
  redis('set first changed');
  redis('set later 1');
  await api('POST', `/api/services/${service.id}/backups/${backup.id}/restore`);
  assert.equal(await until('the keys', 30, () => redis('mget first second later')), '1\n2');
  redis('set after kept');
  docker('restart', name);
  assert.equal(await until('Redis again', 60, () => redis('get after')), 'kept');
  await until('it to be running', 60, running);
});

/** A service that runs, the container it runs in, and ways to back it up and to restore it. */
async function engine(input: { type: string; name: string; version?: string }, server: ServerDto, machine: string[] = []) {
  const service = await api<ServiceDto>('POST', `/api/projects/${project.id}/services`, { ...input, serverId: server.id });
  await until(input.name, 300, async () => (await api<ServiceDto>('GET', `/api/services/${service.id}`)).status === 'running');
  const container = docker(...machine, 'ps', '--filter', 'label=ploy.role=service', '--filter', `label=ploy.service=${service.id}`, '--format', '{{.Names}}');
  const path = `/api/services/${service.id}/backups`;
  return {
    service,
    container,
    credentials: await api<ServiceCredentialsDto>('GET', `/api/services/${service.id}/credentials`),
    backUp: async (): Promise<BackupDto> => {
      const { id } = await api<BackupDto>('POST', path);
      return until(`the backup of ${input.name}`, 180, async () => {
        const backup = (await api<BackupDto[]>('GET', path)).find((entry) => entry.id === id)!;
        if (backup.status === 'failed') throw new Error(backup.errorMessage ?? 'failed');
        return backup.status === 'succeeded' && backup;
      });
    },
    restore: (backup: BackupDto) => api('POST', `${path}/${backup.id}/restore`),
  };
}

const objects = await step('a MinIO backup taken while it is written to brings every object back whole, and nothing else', async () => {
  const { service, container, credentials, backUp, restore } = await engine({ type: 'minio', name: 'store' }, local);
  // Its address inside the project's network, which this machine reaches as the host of it.
  const client = (): S3Client => new S3Client({ endpoint: `http://${docker('inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', container)}:9000`, region: 'us-east-1', bucket: 'photos', accessKeyId: credentials.username!, secretAccessKey: credentials.password, forcePathStyle: true });
  const read = async (key: string): Promise<Buffer> => Buffer.concat(await (await client().get(key)).toArray());
  const put = (key: string, body: Buffer): Promise<void> => client().put(key, body, body.length);
  await client().createBucket();
  const big = randomBytes(30_000_000);
  await put('big', big);
  await put('cat', Buffer.from('cat'));
  let writing = true;
  let written = 0;
  let slowest = 0;
  const writers = Array.from({ length: 8 }, async (_, writer) => {
    for (let index = 0; writing; index += 1, written += 1) {
      const body = randomBytes(index % 5 === 0 ? 400_000 : 2_000);
      const started = performance.now();
      // The name says what must be in it; the same names are written again and again.
      await put(`w${writer}/${index % 40}`, Buffer.concat([createHash('sha256').update(body).digest(), body]));
      slowest = Math.max(slowest, performance.now() - started);
    }
  });
  await until('enough objects to copy', 60, () => written >= 300);
  const first = written;
  const backup = await backUp().finally(() => (writing = false));
  await Promise.all(writers);
  assert.ok(written > first, 'nothing was written while the backup was taken');
  await put('cat', Buffer.from('dog'));
  await client().delete('big');
  await put('later', Buffer.from('later'));
  await restore(backup);
  assert.equal(String(await read('cat')), 'cat');
  assert.ok((await read('big')).equals(big));
  await assert.rejects(read('later'));
  const { objects: listed } = await client().listObjects({ prefix: 'w', maxKeys: 1000 });
  for (const { key } of listed) {
    const body = await read(key);
    assert.ok(createHash('sha256').update(body.subarray(32)).digest().equals(body.subarray(0, 32)), `${key} is not whole`);
  }
  assert.ok(!docker('exec', container, 'ls', '-A', '/data').includes('ploy'), 'nothing of the platform is left on the volume');
  await put('after', Buffer.from('it takes new ones'));
  return { service, report: `${written - first} objects written meanwhile, the slowest took ${slowest.toFixed(0)} ms, ${listed.length} of them were in the copy` };
}).then(({ service, report }) => (console.log(`     ${report}`), service));

const analytics = await Promise.all(
  ['25.8', '24.8'].map((version) =>
    step(`a ClickHouse ${version} backup brings tables, views and users back, and a damaged one changes nothing`, async () => {
      const { service, container, backUp, restore } = await engine({ type: 'clickhouse', name: `analytics-${version.replace('.', '-')}`, version }, local);
      const query = (sql: string): string => docker('exec', container, 'clickhouse-client', '--multiquery', '-q', sql);
      const state = (): string => query("SELECT count(), sum(id) FROM app.events; SELECT sum(n) FROM app.totals; SELECT count() FROM system.users WHERE name = 'reader'; SELECT arrayStringConcat(arraySort(groupArray(name)), ' ') FROM system.databases WHERE engine = 'Atomic' AND name != 'system'");
      query("CREATE TABLE app.events (id UInt64) ENGINE = MergeTree ORDER BY id; CREATE TABLE app.totals (k UInt8, n UInt64) ENGINE = SummingMergeTree ORDER BY k; CREATE MATERIALIZED VIEW app.counted TO app.totals AS SELECT 1 AS k, count() AS n FROM app.events GROUP BY k; INSERT INTO app.events SELECT number FROM numbers(300000); CREATE USER reader IDENTIFIED BY 'x'; GRANT SELECT ON app.* TO reader");
      const before = state();
      const backup = await backUp();
      query('INSERT INTO app.events SELECT number FROM numbers(1000); CREATE DATABASE later; DROP USER reader');
      await restore(backup);
      assert.equal(state(), before);
      query('INSERT INTO app.events VALUES (1)');
      assert.equal(query('SELECT sum(n) FROM app.totals'), '300001', 'the view still feeds its table');

      const changed = state();
      const [file] = execFileSync('sudo', ['sh', '-c', `ls ${DATA}/backups/${service.id}/*.zip`], { encoding: 'utf8' }).trim().split('\n');
      execFileSync('sudo', ['cp', file!, `${file}.whole`]);
      execFileSync('sudo', ['sh', '-c', `printf damaged | dd of=${file} bs=1 seek=$(($(stat -c %s ${file}) / 2)) conv=notrunc status=none`]);
      await assert.rejects(restore(backup), /Restore failed/);
      assert.equal(state(), changed);
      execFileSync('sudo', ['mv', `${file}.whole`, file!]);
      assert.equal(docker('exec', container, 'sh', '-c', 'ls -A /var/lib/clickhouse/backups'), '', 'no copy is left on the volume');
      return service;
    }),
  ),
);

/** An application with files of every kind of owner in its volume, and a finished backup of them. */
async function filledVolume(name: string, server: ServerDto, machine: string[]) {
  const app = await imageApp(project.id, server, name);
  const volume = await api<VolumeDto>('POST', `/api/applications/${app.id}/volumes`, { name: 'data', mountPath: '/data' });
  await deployed(app, (await api<DeploymentDto>('POST', `/api/applications/${app.id}/deploy`, {})).id);
  const inside = (command: string, at = machine): string => docker(...at, 'exec', docker(...at, 'ps', '--filter', `label=ploy.app=${app.id}`, '--format', '{{.Names}}').split('\n')[0]!, 'sh', '-c', command);
  const state = 'cd /data && stat -c "%n %u:%g %a" . in in/note && cat in/note && readlink in/link';
  inside('cd /data && mkdir in && echo kept > in/note && ln -s note in/link && chown -R 1000:1001 . && chmod 750 in && chmod 640 in/note');
  const before = inside(state);
  const path = `/api/applications/${app.id}/volumes/${volume.id}`;
  const backup = await api<VolumeBackupDto>('POST', `${path}/backups`);
  await until('the backup', 120, async () => (await api<VolumeBackupDto[]>('GET', `${path}/backups`)).find((entry) => entry.id === backup.id)?.status === 'succeeded');
  return { app, path, backup, inside, state, before };
}

const files = await step('a volume backup brings the files back with their owners and permissions', async () => {
  const { path, backup, inside, state, before } = await filledVolume('files', local, []);
  inside('rm -rf /data/in && echo later > /data/later');
  // Refused while the deployment above still retires the previous container.
  await until('the restore', 60, async () => (await api('POST', `${path}/backups/${backup.id}/restore`), true));
  assert.equal(await until('the files', 60, () => inside(state)), before);
  assert.equal(inside('ls /data'), 'in');
  return path;
});

await step('scheduled backups of the databases, of MinIO and of the volume are restored as a check', async () => {
  await api('PATCH', `/api/services/${database.id}`, { backupSchedule: '* * * * *' });
  await api('PATCH', files, { backupSchedule: '* * * * *' });
  // A copy of each engine starts beside it, one after another.
  for (const service of [objects, analytics[0]!]) await api('PATCH', `/api/services/${service.id}`, { backupSchedule: '* * * * *' });
  const checked = await until('a checked backup', 240, async () => {
    const backups = await api<BackupDto[]>('GET', `/api/services/${database.id}/backups`);
    const failed = backups.find((entry) => entry.errorMessage !== null);
    if (failed !== undefined) console.error(`A backup says: ${failed.errorMessage}`);
    return backups.find((entry) => entry.checkedAt !== null);
  });
  await until('a checked volume backup', 120, async () => {
    const backups = await api<VolumeBackupDto[]>('GET', `${files}/backups`);
    for (const entry of backups) if (entry.errorMessage !== null) throw new Error(entry.errorMessage);
    return backups.some((entry) => entry.checkedAt !== null);
  });
  for (const service of [objects, analytics[0]!]) {
    await until(`a checked backup of ${service.name}`, 300, async () => {
      const backups = await api<BackupDto[]>('GET', `/api/services/${service.id}/backups`);
      for (const entry of backups) if (entry.errorMessage !== null) throw new Error(entry.errorMessage);
      return backups.some((entry) => entry.checkedAt !== null);
    });
    await api('PATCH', `/api/services/${service.id}`, { backupSchedule: null });
  }
  for (const { id } of analytics) await api('DELETE', `/api/services/${id}?removeData=true`);
  await api('PATCH', files, { backupSchedule: null });
  await api('PATCH', `/api/services/${database.id}`, { backupSchedule: null });
  assert.equal(docker('ps', '-aq', '--filter', 'label=ploy.role=check') + docker('volume', 'ls', '-q', '--filter', 'label=ploy.role=check'), '', 'the containers are gone and so are their volumes');
  return `${((Date.parse(checked.checkedAt!) - Date.parse(checked.finishedAt!)) / 1000).toFixed(0)} s after the backup`;
});

const machines = await step(`${SERVERS} servers are added over SSH with a password`, async () => {
  docker('build', '-q', '-t', 'live-server', '-f', 'scripts/live/server.Dockerfile', 'scripts/live');
  return Promise.all(
    Array.from({ length: SERVERS }, async (_item, index) => {
      const machine = `live-server-${index + 1}`;
      docker('run', '-d', '--privileged', '--name', machine, '--hostname', machine, '--network', 'ploy', 'live-server');
      await until(`Docker in ${machine}`, 90, () => docker('exec', machine, 'docker', 'version', '--format', '{{.Server.Version}}'));
      const host = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', machine);
      const created = await api<ServerDto>('POST', '/api/servers', { name: machine, host, auth: { method: 'password', password: 'live-test-only' } });
      const server = await until(`${machine} to be ready`, 240, async () => {
        const current = await api<ServerDto>('GET', `/api/servers/${created.id}`);
        if (current.status === 'ready' && current.proxy?.running === true) return current;
        if (current.status !== 'ready' && current.status !== 'pending') await api('POST', `/api/servers/${created.id}/verify`);
        return undefined;
      });
      return { machine, server };
    }),
  );
});

const remote = await step('an application runs on every one of them and answers there', () =>
  Promise.all(
    machines.map(async ({ machine, server }, index) => {
      const app = await imageApp(project.id, server, `remote-${index + 1}`);
      await until(`the page on ${machine}`, 30, () => /Welcome to nginx/.test(visit(`remote-${index + 1}.live.example.com`, machine)));
      return app;
    }),
  ),
);

if (machines.length > 0) await step('a server has its application built on another one and receives only the image', async () => {
  const { machine, server } = machines[0]!;
  await api('PATCH', `/api/servers/${server.id}`, { buildServerId: local.id });
  const app = await nodeApp('moved', server);
  await until('the application', 30, () => /^built v\d+/.test(visit('moved.live.example.com', machine)));
  const images = (args: string[]): string[] => docker(...args, 'images', '--format', '{{.Repository}}').split('\n').filter((name) => name.includes(app.slug));
  assert.equal(images([]).length, 0, 'the image stayed on the build server');
  assert.equal(images(['exec', machine, 'docker']).length, 1);
  assert.equal(docker('exec', machine, 'docker', 'images', '--format', '{{.Repository}}').includes('node'), false, 'it was built on the server that runs it');

  // The next version shares its base with the first: only the difference travels.
  const next = await uploadNode(app, 'again');
  await deployed(app, next.id);
  await until('the new version', 30, () => /^again v\d+/.test(visit('moved.live.example.com', machine)));
  const log = await logOf(next);
  assert.match(log, /Moved [\d.]+ [KM]?B .*were there already/, log.slice(-1500));
  assert.doesNotMatch(log, /Sending the whole image/);

  // A Compose stack that builds an image of its own.
  const content = "services:\n  page:\n    build:\n      dockerfile_inline: |\n        FROM nginx:1.27-alpine\n        RUN echo composed > /usr/share/nginx/html/index.html\n  cache:\n    image: redis:8-alpine\n";
  const { application: stack, deploymentId } = await api<{ application: ApplicationDto; deploymentId: string }>('POST', `/api/projects/${project.id}/composes`, { name: 'stack', serverId: server.id, source: { type: 'raw', content } });
  await deployed(stack, deploymentId);
  await api('POST', `/api/applications/${stack.id}/domains`, { host: 'stack.live.example.com', https: false, serviceName: 'page', port: 80 });
  await until('the page of the stack', 60, () => /composed/.test(visit('stack.live.example.com', machine)));
  assert.equal(docker('images', '-q', '--filter', 'label=com.docker.compose.project'), '', 'an image of the stack stayed on the build server');
  assert.equal(docker('exec', machine, 'docker', 'images', '-q', '--filter', 'label=com.docker.compose.project').split('\n').length, 1);
  await api('PATCH', `/api/servers/${server.id}`, { buildServerId: null });
  return /Moved .*/.exec(log)![0];
});

if (remote.length > 0) await step('a terminal works through the SSH tunnel', async () => void assert.equal((await terminal(remote[0]!, ['echo far-$((20 + 3))\n'], /far-23/)).exit, 7));

const points = async (server: ServerDto): Promise<HostMetricPoint[]> => (await api<{ points: HostMetricPoint[] }>('GET', `/api/servers/${server.id}/metrics?range=1h`)).points;
await step('every server reports its own load, memory and disk', async () => {
  for (const server of [local, ...machines.map((entry) => entry.server)]) {
    await until(`metrics of ${server.name}`, 60, async () => {
      const last = (await points(server)).at(-1);
      return last !== undefined && last.memTotal > 1e8 && last.memUsed > 0 && last.diskTotal > 1e9 && last.diskUsed > 0;
    });
  }
});

await step('an application whose container is killed comes back', async () => {
  const name = docker('ps', '--filter', `label=ploy.app=${web.id}`, '--format', '{{.Names}}').split('\n')[0]!;
  docker('rm', '-f', name);
  await until('the page again', 180, () => /Welcome to nginx/.test(visit('web.live.example.com', null)));
});

if (machines.length > 1) {
  await step('a server that stops answering goes offline, the others are not held up, and it returns', async () => {
    const [dead, ...alive] = machines;
    docker('pause', dead!.machine);
    const paused = Date.now();
    await until('it to be offline', 150, async () => (await api<ServerDto>('GET', `/api/servers/${dead!.server.id}`)).status === 'offline');
    const offline = Math.round((Date.now() - paused) / 1000);
    for (const { server } of alive) {
      const current = await api<ServerDto>('GET', `/api/servers/${server.id}`);
      assert.equal(current.status, 'ready', `${server.name} is ${current.status}`);
      const last = (await points(server)).at(-1);
      assert.ok(last !== undefined && Date.now() - last.t < 90_000, `${server.name} has no fresh metrics`);
    }
    docker('unpause', dead!.machine);
    await until('it to return', 150, async () => (await api<ServerDto>('GET', `/api/servers/${dead!.server.id}`)).status === 'ready');
    return `offline after ${offline} s`;
  });
}

/** Where the application `remote-<n>` runs: on its own server, until that one dies. */
const at = machines.map((entry) => entry.machine);
let moved: FilledDatabase | undefined;
if (machines.length > 1) {
  await step('a server dies: its applications, database and files start on its standby server, and it returns without them', async () => {
    const [dead, spare] = machines as [(typeof machines)[number], (typeof machines)[number]];
    const there = ['exec', spare.machine, 'docker'];
    const inDead = ['exec', dead.machine, 'docker'];
    const [db, store, bucket] = await Promise.all([filledDatabase('far-db', dead.server), filledVolume('far-files', dead.server, inDead), engine({ type: 'minio', name: 'far-store' }, dead.server, inDead)]);
    docker(...inDead, 'exec', bucket.container, 'sh', '-c', 'mkdir /data/photos && echo kept > /data/photos/note');
    await bucket.backUp();
    await api('POST', `/api/applications/${store.app.id}/links`, { serviceId: db.service.id });
    await api('PATCH', `/api/servers/${dead.server.id}`, { standbyServerId: spare.server.id, standbyData: true });
    const running = (args: string[]): string[] => docker(...args, 'ps', '--format', '{{.Names}}').split('\n').filter((name) => /remote-1|far-|moved|stack/.test(name));
    // Without the part that names the deployment.
    const what = (names: string[]): string[] => [...new Set(names.map((name) => name.replace(/-[a-z0-9]{8}-\d+$/, '')))].sort();
    const before = what(running(['exec', dead.machine, 'docker']));
    assert.equal(before.length, 7, before.join());
    const copied = await followed(db, inDead);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const died = Date.now();
    docker('pause', dead.machine);
    await until('everything to move', 900, async () => {
      const { applications, services } = await api<{ applications: ApplicationDto[]; services: ServiceDto[] }>('GET', `/api/projects/${project.id}`);
      return [...applications, ...services].every((entry) => entry.serverId !== dead.server.id);
    });
    const after = Math.round((Date.now() - died) / 1000);
    for (const [host, text] of [['remote-1', /Welcome to nginx/], ['moved', /^again v\d+/], ['stack', /composed/]] as const) await until(`the page of ${host}`, 240, () => text.test(visit(`${host}.live.example.com`, spare.machine)));
    const back = Math.round((Date.now() - died) / 1000);
    assert.equal(await db.count(), 50_000);
    const missing = await lost(db, died);
    assert.equal((await api<ServiceDto>('GET', `/api/services/${db.service.id}`)).liveCopyState?.status, 'waiting', 'its new server has no standby server');
    moved = db;
    assert.equal(await until('the files', 60, () => store.inside(store.state, there)), store.before);
    assert.equal(docker(...there, 'exec', bucket.container, 'cat', '/data/photos/note'), 'kept', 'MinIO runs on its files there');
    docker('unpause', dead.machine);
    await until('it to return without them', 180, () => running(['exec', dead.machine, 'docker']).length === 0);
    assert.ok(docker('exec', dead.machine, 'docker', 'volume', 'ls', '-q').split('\n').filter((name) => /^ploy-(vol|data)-/.test(name)).length >= 2, 'its volumes are still there');
    assert.deepEqual(what(running(there)), before);
    at[0] = spare.machine;
    return `a live copy was ready in ${copied} s; everything had moved ${after} s after it died, the pages answered after ${back} s, ${missing}`;
  });

  await step('the database that moved gets a live copy on the first server, which catches up after it was away', async () => {
    const [first, now] = machines as [(typeof machines)[number], (typeof machines)[number]];
    const asked = Date.now();
    await api('PATCH', `/api/servers/${now.server.id}`, { standbyServerId: first.server.id });
    await inStep(moved!.service.id, asked);
    const name = docker('exec', first.machine, 'docker', 'ps', '--filter', 'label=ploy.role=live-copy', '--format', '{{.Names}}');
    docker('exec', first.machine, 'docker', 'kill', name);
    await moved!.run('INSERT INTO live SELECT generate_series(50001, 250000)');
    await inStep(moved!.service.id, Date.now());
    assert.equal(docker('exec', first.machine, 'docker', 'ps', '--filter', 'label=ploy.role=live-copy', '--format', '{{.Names}}'), name);
  });
}

await step('the panel restarts: pages keep answering, the session and every server are back', async () => {
  docker('restart', CONTROL);
  assert.match(visit('web.live.example.com', null), /Welcome to nginx/);
  await until('the panel', 90, () => api('GET', '/api/health'));
  await until('every server', 120, async () => (await api<ServerDto[]>('GET', '/api/servers')).every((server) => server.status === 'ready'));
  for (const [index, machine] of at.entries()) assert.match(visit(`remote-${index + 1}.live.example.com`, machine), /Welcome to nginx/);
});

if (moved !== undefined) {
  await step('a live copy follows again after the panel restarted, and leaves nothing behind when it is switched off', async () => {
    const service = moved!.service.id;
    const began = Date.now();
    await inStep(service, began);
    const seconds = Math.round((Date.now() - began) / 1000);
    await api('PATCH', `/api/services/${service}`, { liveCopy: false });
    const [first, now] = machines as [(typeof machines)[number], (typeof machines)[number]];
    await until('it to go', 60, () => docker('exec', first.machine, 'sh', '-c', 'docker ps -aq --filter label=ploy.role=live-copy; docker volume ls -q | grep -e -live- || true') === '');
    await until('the log to be let go', 60, async () => Number((await moved!.run('SELECT count(*) FROM pg_replication_slots')).results[0]!.rows[0]![0]) === 0);
    await api('PATCH', `/api/servers/${now.server.id}`, { standbyServerId: null });
    return `in step ${seconds} s after the restart`;
  });
}

await step('the machine of the panel is lost: a new panel takes over from the backup and its key', async () => {
  const cli = (...args: string[]): string => docker('exec', CONTROL, 'node', 'packages/server/src/cli.ts', ...args);
  const sudo = (...args: string[]): string => execFileSync('sudo', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  const started = (machine: string, app: ApplicationDto): string => docker('exec', machine, 'sh', '-c', `docker inspect -f '{{.Id}} {{.State.StartedAt}}' $(docker ps -q --filter label=ploy.app=${app.id})`);
  const before = at.map((machine, index) => started(machine, remote[index]!));
  const file = cli('panel-backup').split('\n').at(-1)!;
  sudo('cp', file, '/root/old.backup');
  sudo('cp', `${DATA}/secret.key`, '/root/old.key');
  // Everything of the panel on this machine goes: its containers and its whole data directory.
  docker('rm', '-f', ...docker('ps', '-aq', '--filter', 'label=ploy.managed=true').split('\n'), CONTROL);
  sudo('rm', '-rf', DATA);
  sudo('env', `PLOY_FAILOVER_MINUTES=${process.env.PLOY_FAILOVER_MINUTES ?? 5}`, 'sh', 'deploy/install.sh');
  await until('the new panel', 90, () => api('GET', '/api/health'));
  await assert.rejects(api('GET', '/api/servers'), /401/, 'the new panel knows nobody');
  sudo('cp', '/root/old.backup', '/root/old.key', DATA);
  cli('restore', `${DATA}/old.backup`, `${DATA}/old.key`);
  docker('restart', CONTROL);
  session.cookie = '';
  await until('the restored panel', 90, () => api('GET', '/api/health'));
  await api('POST', '/api/auth/login', { email: 'live@example.com', password: PASSWORD });
  await until('every server', 180, async () => {
    const all = await api<ServerDto[]>('GET', '/api/servers');
    return all.length === machines.length + 1 && all.every((server) => server.status === 'ready');
  });
  assert.deepEqual(at.map((machine, index) => started(machine, remote[index]!)), before, 'applications on other servers were touched');
  if (remote.length > 0) await api('POST', `/api/applications/${remote[0]!.id}/restart`);
  // What ran on the lost machine is deployed again from what the panel remembers.
  await deployed(web, (await api<DeploymentDto>('POST', `/api/applications/${web.id}/deploy`, {})).id);
  await until('the page on the new machine', 60, () => /Welcome to nginx/.test(visit('web.live.example.com', null)));
});

if (machines.length > 1) {
  await step('the machine of the panel dies for good: the standby panel takes over, moves what ran there, and the old panel gives way', async () => {
    const spare = machines.at(-1)!;
    const all = () => api<{ applications: ApplicationDto[]; services: ServiceDto[] }>('GET', `/api/projects/${project.id}`);
    // Nothing is left of most of what the steps before made here, and building it all again would prove nothing more.
    const { applications, services } = await all();
    for (const app of applications) if (app.serverId === local.id && app.id !== web.id) await api('DELETE', `/api/applications/${app.id}`);
    for (const service of services) if (service.serverId === local.id) await api('DELETE', `/api/services/${service.id}`);
    const [db, store] = await Promise.all([filledDatabase('last-db', local, '18'), filledVolume('last-files', local, []), nodeApp('late', local)]);
    const standby = { standbyServerId: spare.server.id, standbyData: true };
    await api('PATCH', `/api/servers/${local.id}`, standby);
    const upToDate = (since: number) =>
      until('the standby panel', 600, async () => {
        const { panelStandby } = await api<ServerDto>('GET', `/api/servers/${local.id}`);
        if (panelStandby?.error != null) throw new Error(panelStandby.error);
        return Date.parse(panelStandby?.at ?? '') > since;
      });
    await upToDate(0);
    await followed(db, []);
    // The second panel has to know of the live copy; asking for the same again sends it everything now.
    const known = Date.now();
    await api('PATCH', `/api/servers/${local.id}`, standby);
    await upToDate(known);
    const others = at.map((machine, index) => docker('exec', machine, 'sh', '-c', `docker inspect -f '{{.Id}} {{.State.StartedAt}}' $(docker ps -q --filter label=ploy.app=${remote[index]!.id})`));
    const died = Date.now();
    docker('stop', '-t', '5', CONTROL, ...docker('ps', '-q', '--filter', 'label=ploy.managed=true').split('\n'));
    session.panel = `http://${docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', spare.machine)}:3000`;
    session.cookie = '';
    await until('the second panel', 600, async () => (await api<{ status: string }>('GET', '/api/health')).status !== 'standby');
    const over = Math.round((Date.now() - died) / 1000);
    await api('POST', '/api/auth/login', { email: 'live@example.com', password: PASSWORD });
    const servers = await api<ServerDto[]>('GET', '/api/servers');
    assert.deepEqual([servers.find((server) => server.kind === 'local')?.id, servers.find((server) => server.id === local.id)?.kind], [spare.server.id, 'ssh']);
    await until('everything to move', 600, async () => {
      const now = await all();
      return [...now.applications, ...now.services].every((entry) => entry.serverId !== local.id);
    });
    for (const [host, text] of [['web', /Welcome to nginx/], ['late', /^built v\d+/]] as const) await until(`the page of ${host}`, 240, () => text.test(visit(`${host}.live.example.com`, spare.machine)));
    const back = Math.round((Date.now() - died) / 1000);
    assert.equal(await db.count(), 50_000);
    const missing = await lost(db, died);
    assert.equal(await until('the files', 60, () => store.inside(store.state, ['exec', spare.machine, 'docker'])), store.before);
    assert.deepEqual(at.map((machine, index) => docker('exec', machine, 'sh', '-c', `docker inspect -f '{{.Id}} {{.State.StartedAt}}' $(docker ps -q --filter label=ploy.app=${remote[index]!.id})`)), others, 'applications on other servers were touched');
    // The old machine returns with a panel that knows nothing of all this.
    docker('start', CONTROL);
    await until('the old panel to give way', 120, async () => {
      const response = await fetch(PANEL);
      return response.status === 503 && (await response.text()).includes(':3000');
    });
    assert.match(execFileSync('sudo', ['cat', '/root/.ssh/authorized_keys'], { encoding: 'utf8' }), /torexploy-/, 'and lets the new one in');
    assert.equal((await api<ServerDto[]>('GET', '/api/servers')).length, servers.length);
    return `took over ${over} s after the machine died, its pages answered after ${back} s, ${missing}`;
  });
}

await step('nothing was logged as an error', async () => {
  const lines = docker('logs', CONTROL).split('\n').filter((line) => /"level":"error"|\bERROR\b|\bunhandled/i.test(line));
  assert.deepEqual(lines, []);
});
console.log('The live test passed.');
