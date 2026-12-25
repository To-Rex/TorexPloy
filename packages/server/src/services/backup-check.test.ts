/** A scheduled backup is proven by restoring it, beside a stand-in for Docker that remembers what it was asked. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DockerClient } from '../docker/client.ts';
import { createContext } from '../main.ts';

const GIB = 1024 ** 3;

test('a scheduled backup is restored into a throwaway container once a week, and one that comes back short is reported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-check-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const { stores } = ctx;
  const server = stores.servers.ensureLocal('main');
  const team = stores.teams.create('Acme');
  const project = stores.projects.create(team.id, 'Shop', null);
  const service = stores.services.create({ id: 'svc_checktest0001', projectId: project.id, teamId: team.id, serverId: server.id, name: 'db', slug: 'db', type: 'postgres', version: '17', credentials: { username: 'u', password: 'p', database: 'app' }, containerName: 'ploy-db', volumeName: 'ploy-db-data', internalPort: 5432, memoryLimitMb: null });
  stores.services.setStatus(service.id, 'running', null, null);

  const created: { name: string; spec: { Labels: Record<string, string>; HostConfig: Record<string, unknown> } }[] = [];
  const removed: { name: string; volumes: boolean | undefined }[] = [];
  const restoredIn: string[] = [];
  const volumesRemoved: string[] = [];
  let comesBack = 'x'.repeat(1000);
  const docker = {
    createContainer: async (name: string, spec: (typeof created)[number]['spec']) => (created.push({ name, spec }), 'id'),
    startContainer: async () => undefined,
    inspectContainer: async () => ({ State: { Running: true, Health: { Status: 'healthy' } } }),
    ensureVolume: async () => undefined,
    removeVolume: async (name: string) => void volumesRemoved.push(name),
    removeContainer: async (name: string, options: { volumes?: boolean }) => void removed.push({ name, volumes: options.volumes }),
    putArchive: async (_name: string, _dir: string, body: AsyncIterable<Buffer>) => {
      for await (const _chunk of body);
    },
    exec: async (name: string, command: string[]) => {
      if (/pg_restore/.test(command.join(' '))) restoredIn.push(name);
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    execStream: async (name: string) => ({
      execId: 'e',
      output: (async function* () {
        yield { stream: 'stdout', data: Buffer.from(name === 'ploy-db' ? 'x'.repeat(1000) : comesBack) };
      })(),
    }),
    execExitCode: async () => 0,
  };
  ctx.connections.docker = async () => docker as unknown as DockerClient;
  const reported: string[] = [];
  ctx.notifier.backupFailed = (_service, message) => void reported.push(message);
  let reading = Date.now();
  const load = (memUsed: number) => stores.metrics.insertHost({ serverId: server.id, t: (reading += 1_000), cpu: 1, memUsed: memUsed * GIB, memTotal: 4 * GIB, diskUsed: 10 * GIB, diskTotal: 100 * GIB, load1: 1 });

  const backup = async (trigger: 'manual' | 'schedule') => {
    const { id } = await ctx.services.backup(stores.services.get(service.id)!, trigger);
    while (stores.backups.get(id)!.status === 'running') await new Promise((resolve) => setTimeout(resolve, 5));
    await new Promise((resolve) => setTimeout(resolve, 60));
    // The check that a scheduled backup starts: waited for, not given a time that a busy machine may not keep.
    await (ctx.services as unknown as { checks: Promise<void> }).checks;
    return stores.backups.get(id)!;
  };

  load(3.5);
  assert.equal((await backup('schedule')).checkedAt, null);
  assert.equal(created.length, 0, 'not on a server that is short of memory');
  load(1);
  assert.equal((await backup('manual')).checkedAt, null, 'only scheduled ones');

  const good = await backup('schedule');
  assert.ok(good.checkedAt !== null && good.errorMessage === null, JSON.stringify(good));
  assert.equal(created.length, 1);
  const { name, spec } = created[0]!;
  assert.ok(name !== 'ploy-db' && restoredIn.every((target) => target === name), 'never into the database itself');
  assert.equal(spec.HostConfig.NetworkMode, 'none');
  assert.deepEqual(spec.HostConfig.Mounts, [{ Type: 'volume', Source: name, Target: '/var/lib/postgresql/data' }], 'never on the volume of the database');
  assert.ok(volumesRemoved.length > 0 && volumesRemoved.every((volume) => volume === name));
  assert.equal(spec.Labels['ploy.service'], undefined);
  assert.deepEqual(removed.at(-1), { name, volumes: true });
  assert.ok(removed.every((entry) => entry.name === name));
  assert.equal(readdirSync(join(dir, 'data', 'backups', service.id)).filter((file) => file.endsWith('.check')).length, 0);

  assert.equal((await backup('schedule')).checkedAt, null, 'not again this week');
  assert.equal(created.length, 1);

  stores.backups.setCheckDue(service.id, Date.now() - 1);
  comesBack = 'x'.repeat(10);
  const short = await backup('schedule');
  assert.equal(short.status, 'succeeded', 'the file is kept');
  assert.equal(short.checkedAt, null);
  assert.match(short.errorMessage ?? '', /only 10 of 1000 bytes came back/);
  assert.equal(reported.length, 1);
  assert.equal(stores.backups.isCheckDue(service.id), false, 'followed up tomorrow, not at the next backup');

  // A file that is no longer what was saved never reaches the engine: not every engine would notice.
  const whole = readFileSync(ctx.services.backupFile(service, good)!);
  const asked = restoredIn.length;
  await ctx.services.restore(stores.services.get(service.id)!, good);
  assert.equal(restoredIn.at(-1), 'ploy-db');
  const damaged = Buffer.from(whole);
  damaged[Math.floor(damaged.length / 2)]! ^= 0xff;
  writeFileSync(ctx.services.backupFile(service, good)!, damaged);
  const before = restoredIn.length;
  await assert.rejects(ctx.services.restore(stores.services.get(service.id)!, good), /Restore failed: the backup file is damaged/);
  assert.equal(restoredIn.length, before, 'the engine was not asked');
  assert.equal(before, asked + 1);
  // One from before the digest was kept is restored as it always was.
  stores.db.run('UPDATE backups SET sha256 = NULL WHERE id = ?', good.id);
  await ctx.services.restore(stores.services.get(service.id)!, stores.backups.get(good.id)!);
  assert.equal(restoredIn.length, before + 1);
  stores.db.close();
});
