/** The panel's own backup: made while it runs, unreadable without its key, and enough to bring it back on another machine. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext } from '../main.ts';
import { applyRestore, stageRestore } from './panel-backup.ts';

const DAY = 24 * 3_600_000;

async function panel(dir: string) {
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  return createContext({ dataDir: join(dir, 'data'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
}

test('a panel comes back on another machine from its nightly backup and its key', async () => {
  const old = mkdtempSync(join(tmpdir(), 'ploy-panel-a-'));
  const a = await panel(old);
  const team = a.stores.teams.create('Acme');
  const user = a.stores.users.create({ email: 'admin@example.com', name: 'Admin', passwordHash: null, isInstanceAdmin: true });
  a.stores.teams.addMember(team.id, user.id, 'owner');
  const project = a.stores.projects.create(team.id, 'Bakery', null);
  a.stores.env.replace({ projectId: project.id }, [{ key: 'API_TOKEN', value: 'tok-live-4242' }]);
  a.stores.metrics.insertHost({ serverId: 'srv', t: Date.now(), cpu: 1, memUsed: 1, memTotal: 2, diskUsed: 1, diskTotal: 2, load1: 1 });

  const [file, same] = await Promise.all([a.panelBackup.run(), a.panelBackup.run()]);
  assert.equal(file, same, 'one at a time');
  assert.deepEqual(a.panelBackup.state().error, null);
  assert.equal(a.panelBackup.state().remote, false);
  assert.deepEqual(readdirSync(join(old, 'data', 'backups', 'panel')).length, 1, 'no plain copy is left behind');
  assert.ok(!readFileSync(file).includes('admin@example.com') && !readFileSync(file).includes('SQLite format'));

  // Another machine, where a new panel has already been started once.
  const fresh = mkdtempSync(join(tmpdir(), 'ploy-panel-b-'));
  const b = await panel(fresh);
  const { dataDir, databasePath, secretKey } = b.config;
  b.stores.db.close();
  await assert.rejects(stageRestore(file, secretKey, dataDir), /does not open this archive/);
  const damaged = join(fresh, 'damaged.backup');
  const bytes = readFileSync(file);
  bytes[bytes.length - 40]! ^= 1;
  writeFileSync(damaged, bytes);
  await assert.rejects(stageRestore(damaged, a.config.secretKey, dataDir));
  assert.equal(applyRestore(dataDir, databasePath), null, 'a backup that does not open changes nothing');

  await stageRestore(file, a.config.secretKey, dataDir);
  const kept = applyRestore(dataDir, databasePath)!;
  assert.ok(existsSync(join(kept, 'secret.key')) && readdirSync(kept).length >= 2, 'what was there is kept');
  assert.equal(applyRestore(dataDir, databasePath), null, 'once');
  const c = await panel(fresh);
  assert.equal(c.config.secretKey, a.config.secretKey);
  assert.equal(c.stores.users.getByEmail('admin@example.com')?.id, user.id);
  assert.deepEqual(c.stores.env.list({ projectId: project.id }), [{ key: 'API_TOKEN', value: 'tok-live-4242' }]);
  assert.equal(c.stores.metrics.latestHost('srv'), undefined, 'samples are left out');
  c.stores.db.close();
  a.stores.db.close();
});

test('it is made every night, seven are kept, and a copy that fails is reported while the local one stays', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-panel-c-'));
  const ctx = await panel(dir);
  const { stores } = ctx;
  const folder = join(dir, 'data', 'backups', 'panel');
  await ctx.panelBackup.tick();
  assert.ok(!existsSync(folder), 'nothing to back up before the panel is set up');
  const team = stores.teams.create('Acme');
  stores.users.create({ email: 'admin@example.com', name: 'Admin', passwordHash: null, isInstanceAdmin: true });
  await ctx.panelBackup.tick();
  assert.equal(readdirSync(folder).length, 1);
  await ctx.panelBackup.tick();
  assert.equal(readdirSync(folder).length, 1, 'not twice a night');
  for (let index = 1; index < 9; index += 1) writeFileSync(join(folder, `panel-2020-01-0${index}.backup`), '');
  await ctx.panelBackup.tick(new Date(Date.now() + DAY + 3_600_000));
  const left = readdirSync(folder).sort();
  assert.equal(left.length, 7);
  assert.ok(left[0] === 'panel-2020-01-04.backup', left.join());

  const failed: string[] = [];
  ctx.notifier.panelBackupFailed = (_team, error) => void failed.push(error);
  const bucket = stores.s3.create(team.id, { name: 'Off-site', endpoint: 'http://127.0.0.1:9', region: 'us-east-1', bucket: 'b', pathPrefix: '', accessKeyId: 'k', secretAccessKey: 's', forcePathStyle: true });
  stores.settings.updatePlatform({ panelBackupDestinationId: bucket.id });
  await assert.rejects(ctx.panelBackup.run(), /Stored on the server, but the copy to Off-site failed/);
  assert.equal(failed.length, 1);
  assert.match(ctx.panelBackup.state().error ?? '', /Off-site/);
  assert.equal(readdirSync(folder).length, 7);
  stores.db.close();
});
