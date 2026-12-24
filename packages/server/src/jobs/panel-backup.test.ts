/** The panel's own backup: made while it runs, unreadable without its key, and enough to bring it back on another machine. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { uploadPath } from '../deploy/uploads.ts';
import { generateToken } from '../lib/crypto.ts';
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

/** As much of S3 as a panel needs for its own backup. */
async function bucket() {
  const objects = new Map<string, Buffer>();
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://s3');
    const key = decodeURIComponent(url.pathname.replace(/^\/b\/?/, ''));
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (req.method === 'PUT') objects.set(key, Buffer.concat(chunks));
      if (req.method === 'DELETE') objects.delete(key);
      if (req.method === 'GET' && key !== '') return void res.end(objects.get(key));
      const all = [...objects.keys()].filter((name) => name.startsWith(url.searchParams.get('prefix') ?? '')).sort();
      // Two at a time, so that a reader who takes the first page for everything is found out.
      const from = Number(url.searchParams.get('continuation-token') ?? 0);
      const more = from + 2 < all.length;
      res.end(`<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ''}${all.slice(from, from + 2).map((name) => `<Contents><Key>${name}</Key><Size>${objects.get(name)!.length}</Size></Contents>`).join('')}</ListBucketResult>`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { objects, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

test('uploaded code and the newest backups travel to S3 once and are back on the next machine', async () => {
  const s3 = await bucket();
  const a = await panel(mkdtempSync(join(tmpdir(), 'ploy-panel-d-')));
  const { stores, config } = a;
  const team = stores.teams.create('Acme');
  stores.users.create({ email: 'admin@example.com', name: 'Admin', passwordHash: null, isInstanceAdmin: true });
  const project = stores.projects.create(team.id, 'Bakery', null);
  const server = stores.servers.ensureLocal('main');
  const write = (path: string, text: string): void => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, text));
  const app = stores.applications.create({ projectId: project.id, teamId: team.id, serverId: server.id, name: 'web', slug: 'web', kind: 'web', sourceType: 'upload', githubInstallationId: null, repository: null, gitUrl: null, branch: null, image: null, sealedHookToken: a.secrets.seal(generateToken(), 'hook') });
  const upload = (id: string): void => {
    stores.applications.setUpload(app.id, { id, name: 'web.zip', size: 4, files: 1, uploadedAt: new Date().toISOString() } as never);
    write(uploadPath(config.dataDir, app.id, id), `zip ${id}`);
  };
  upload('upl_1');
  const service = stores.services.create({ id: 'svc_paneltest0001', projectId: project.id, teamId: team.id, serverId: server.id, name: 'db', slug: 'db', type: 'postgres', version: '17', credentials: { username: 'u', password: 'p', database: 'app' }, containerName: 'ploy-db', volumeName: 'ploy-db-data', internalPort: 5432, memoryLimitMb: null });
  const volume = stores.volumes.create(app.id, 'files', '/files', 'ploy-vol');
  const backUp = (name: string): void => {
    const dump = stores.backups.create(service.id, 'schedule');
    stores.db.run('UPDATE backups SET started_at = ? WHERE id = ?', name, dump.id);
    stores.backups.finish(dump.id, { status: 'succeeded', filePath: `${name}.dump`, sizeBytes: 1 });
    write(join(a.services.backupDir(service.id), `${name}.dump`), `dump ${name}`);
  };
  backUp('2026-01-01');
  const files = stores.volumeBackups.create(volume, 'schedule');
  stores.volumeBackups.finish(files.id, { status: 'succeeded', filePath: 'files.tar.gz', sizeBytes: 1, rawBytes: 1 });
  write(join(a.volumeBackups.dir(volume.id), 'files.tar.gz'), 'the files');
  const destination = stores.s3.create(team.id, { name: 'Off-site', endpoint: s3.endpoint, region: 'us-east-1', bucket: 'b', pathPrefix: 'here', accessKeyId: 'k', secretAccessKey: 's', forcePathStyle: true });
  stores.settings.updatePlatform({ panelBackupDestinationId: destination.id });

  const names = (): string[] => [...s3.objects.keys()].filter((key) => key.includes('/files/')).map((key) => key.replace(/^.*\/files\//, '').replace(/^.*\//, '')).sort();
  await a.panelBackup.run();
  assert.deepEqual(names(), ['2026-01-01.dump', 'files.tar.gz', 'upl_1.zip']);
  assert.ok([...s3.objects.values()].every((body) => !body.includes('zip upl_1') && !body.includes('the files')), 'nothing can be read in the bucket');
  const kept = [...s3.objects].find(([key]) => key.endsWith('files.tar.gz'))![1];
  upload('upl_2');
  backUp('2026-01-02');
  const last = await a.panelBackup.run();
  assert.deepEqual(names(), ['2026-01-02.dump', 'files.tar.gz', 'upl_2.zip'], 'what is not needed any more is gone');
  assert.equal([...s3.objects].find(([key]) => key.endsWith('files.tar.gz'))![1], kept, 'and what was there is not sent again');
  assert.equal(a.panelBackup.state().error, null);

  const next = mkdtempSync(join(tmpdir(), 'ploy-panel-e-'));
  const b = await panel(next);
  b.stores.db.close();
  await stageRestore(last, config.secretKey, b.config.dataDir);
  applyRestore(b.config.dataDir, b.config.databasePath);
  const c = await panel(next);
  await c.panelBackup.tick();
  assert.equal(readFileSync(uploadPath(c.config.dataDir, app.id, 'upl_2'), 'utf8'), 'zip upl_2');
  assert.equal(readFileSync(join(c.services.backupDir(service.id), '2026-01-02.dump'), 'utf8'), 'dump 2026-01-02');
  assert.equal(readFileSync(join(c.volumeBackups.dir(volume.id), 'files.tar.gz'), 'utf8'), 'the files');
  assert.ok(!existsSync(join(c.config.dataDir, 'fetch-files')), 'once');
  c.stores.db.close();
  stores.db.close();
  s3.close();
});
