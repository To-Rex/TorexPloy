/** The backup of an engine that keeps plain files, with real directories and a real shell where Docker has volumes and containers. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { DockerClient } from '../docker/client.ts';
import { createContext } from '../main.ts';

test('the files of a service are copied as of one moment and put back as a whole, or not at all', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-files-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const { stores, services } = ctx;
  const server = stores.servers.ensureLocal('main');
  const team = stores.teams.create('Acme');
  const project = stores.projects.create(team.id, 'Shop', null);
  const { id } = stores.services.create({ id: 'svc_filestest0001', projectId: project.id, teamId: team.id, serverId: server.id, name: 'store', slug: 'store', type: 'minio', version: 'latest', credentials: { username: 'u', password: 'p', database: null }, containerName: 'ploy-store', volumeName: 'ploy-store-data', internalPort: 9000, memoryLimitMb: null });
  stores.services.setStatus(id, 'running', null, null);
  const service = stores.services.get(id)!;

  const volumes = join(dir, 'volumes');
  const volume = join(volumes, 'ploy-store-data');
  const mounted = new Map<string, string>();
  const calls: string[] = [];
  let state = 'running';
  let resumes = true;
  const starts = (): boolean => !existsSync(join(volume, 'broken'));
  const docker = {
    inspectImage: async () => ({}),
    ensureVolume: async (name: string) => void mkdirSync(join(volumes, name), { recursive: true }),
    removeVolume: async (name: string) => void calls.push(`volume removed ${name}`),
    createContainer: async (name: string, spec: { HostConfig: { Binds?: string[]; Mounts?: { Source: string }[] } }) => {
      mounted.set(name, join(volumes, spec.HostConfig.Binds?.[0]?.split(':')[0] ?? spec.HostConfig.Mounts![0]!.Source));
      return name;
    },
    removeContainer: async () => undefined,
    startContainer: async (name: string) => {
      if (name === 'ploy-store') calls.push((state = 'running'));
    },
    stopContainer: async (name: string) => {
      if (name === 'ploy-store') calls.push((state = 'stopped'));
    },
    pauseContainer: async (name: string) => {
      if (name === 'ploy-store') calls.push((state = 'paused'));
    },
    unpauseContainer: async (name: string) => {
      if (!resumes) throw new Error('the server is out of reach');
      if (name === 'ploy-store') calls.push((state = 'running'));
    },
    inspectContainer: async (name: string) => ({ State: { Running: true, Paused: name === 'ploy-store' && state === 'paused', Health: { Status: name !== 'ploy-store' || starts() ? 'healthy' : 'unhealthy' } } }),
    exec: async (name: string, command: string[]) => {
      if (command[2]!.includes("'cp -al'")) calls.push(`linked while ${state}`);
      const run = spawnSync('sh', ['-c', command[2]!.replace('cd /volume', `cd '${mounted.get(name)}'`)], { encoding: 'utf8' });
      return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
    },
    getArchive: async (name: string, path: string) => {
      // The engine works on while the copy is read.
      writeFileSync(join(volume, 'photos', 'late.jpg'), 'late');
      return spawn('tar', ['-cf', '-', '-C', path.replace('/volume', mounted.get(name)!).replace('/data', ''), 'data']).stdout;
    },
    putArchive: async (name: string, path: string, body: AsyncIterable<Buffer>) => {
      const tar = spawn('tar', ['-xzf', '-', '-C', path.replace('/volume', mounted.get(name)!)], { stdio: ['pipe', 'ignore', 'ignore'] });
      const done = new Promise<number | null>((resolve) => tar.on('close', resolve));
      await pipeline(body, tar.stdin).catch(() => undefined);
      if ((await done) !== 0) throw new Error('the archive is damaged');
    },
  };
  ctx.connections.docker = async () => docker as unknown as DockerClient;

  mkdirSync(join(volume, '.minio.sys'), { recursive: true });
  mkdirSync(join(volume, 'photos', 'cat.jpg'), { recursive: true });
  writeFileSync(join(volume, '.minio.sys', 'format.json'), '{}');
  writeFileSync(join(volume, 'photos', 'cat.jpg', 'xl.meta'), 'cat');
  const listing = (): string => execFileSync('sh', ['-c', 'find . -type f | sort | while read -r f; do echo "$f=$(cat "$f")"; done'], { cwd: volume, encoding: 'utf8' });
  const saved = listing();

  const backup = async (trigger: 'manual' | 'schedule' = 'manual') => {
    const record = await services.backup(service, trigger);
    while (stores.backups.get(record.id)!.status === 'running') await new Promise((resolve) => setTimeout(resolve, 5));
    return stores.backups.get(record.id)!;
  };
  const good = await backup();
  assert.equal(good.errorMessage, null);
  assert.deepEqual(calls.splice(0), ['paused', 'linked while paused', 'running'], 'frozen only while the files are linked');
  assert.deepEqual(readdirSync(volume).sort(), ['.minio.sys', 'photos'], 'nothing of the platform is left on the volume');

  // What came after the backup goes, what was deleted comes back.
  writeFileSync(join(volume, 'photos', 'cat.jpg', 'xl.meta'), 'dog');
  mkdirSync(join(volume, 'later'));
  await services.restore(service, good);
  assert.equal(listing(), saved);
  assert.deepEqual(calls.splice(0), ['stopped', 'running']);
  assert.deepEqual(readdirSync(volume).sort(), ['.minio.sys', 'photos']);

  // Half a file: noticed before the engine is stopped.
  const file = services.backupFile(service, good)!;
  const whole = readFileSync(file);
  truncateSync(file, Math.floor(whole.length / 2));
  await assert.rejects(services.restore(service, good), /damaged/);
  assert.deepEqual([listing(), calls.splice(0), readdirSync(volume).sort()], [saved, [], ['.minio.sys', 'photos']]);
  writeFileSync(file, whole);

  // The engine does not start on what the backup holds: the files it had come back.
  writeFileSync(join(volume, 'broken'), '');
  const broken = await backup();
  execFileSync('rm', [join(volume, 'broken')]);
  writeFileSync(join(volume, 'photos', 'new.jpg'), 'new');
  const before = listing();
  calls.length = 0;
  await assert.rejects(services.restore(service, broken), /unhealthy/);
  assert.equal(listing(), before);
  assert.deepEqual(calls.splice(0), ['stopped', 'running', 'stopped', 'running']);
  assert.deepEqual(readdirSync(volume).sort(), ['.minio.sys', 'photos']);

  // The server goes out of reach while the engine is frozen: the reconciler resumes it later, once.
  resumes = false;
  await backup();
  assert.equal(state, 'paused');
  resumes = true;
  await services.thaw(service, docker as unknown as DockerClient);
  assert.equal(state, 'running');
  state = 'paused';
  await services.thaw(service, docker as unknown as DockerClient);
  assert.equal(state, 'paused', 'a container somebody else paused is not ours to resume');
  await assert.rejects(services.dumpToFile(service, join(dir, 'x')), /paused/);
  state = 'running';

  // The weekly check restores into a volume of its own.
  stores.metrics.insertHost({ serverId: server.id, t: Date.now(), cpu: 1, memUsed: 0, memTotal: 4 * 1024 ** 3, diskUsed: 0, diskTotal: 100 * 1024 ** 3, load1: 1 });
  const untouched = listing();
  calls.length = 0;
  const proven = await backup('schedule');
  while (stores.backups.get(proven.id)!.checkedAt === null && stores.backups.get(proven.id)!.errorMessage === null) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(stores.backups.get(proven.id)!.errorMessage, null);
  assert.equal(listing(), untouched);
  assert.ok(!calls.includes('stopped') && calls.filter((call) => call.startsWith('volume removed')).every((call) => call === 'volume removed ploy-check-filestest0'), calls.join());
  stores.db.close();
});
