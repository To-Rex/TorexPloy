/** What moves away from a dead server, when, and what a server that returns or a backup that does not restore changes. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DockerClient } from '../docker/client.ts';
import { generateToken } from '../lib/crypto.ts';
import { createContext } from '../main.ts';
import type { MoveReport } from './failover.ts';

async function panel() {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-failover-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const { stores } = ctx;
  const team = stores.teams.create('Ops');
  const project = stores.projects.create(team.id, 'Shop', null);
  // A machine that is up but whose SSH is gone: the connection is accepted and nothing greets.
  let greeting: string | null = null;
  const ssh = createServer((socket) => {
    socket.on('error', () => undefined);
    if (greeting === null) socket.end();
    else socket.write(greeting);
  });
  await new Promise<void>((resolve) => ssh.listen(0, '127.0.0.1', resolve));
  const add = (name: string, port: number, ip: string) => {
    const { id } = stores.servers.createSsh({ teamId: team.id, name, host: '127.0.0.1', port, username: 'root', sealedPrivateKey: 'x', publicKey: 'x', hostKey: 'x' });
    stores.servers.setStatus(id, 'ready', null);
    stores.db.run('UPDATE servers SET public_ip = ? WHERE id = ?', ip, id);
    return id;
  };
  const dead = add('ams-1', (ssh.address() as AddressInfo).port, '203.0.113.1');
  const spare = add('fra-1', 22, '203.0.113.2');

  const app = (slug: string, composeFile: string | null = null) => {
    const kind = composeFile === null ? 'web' : 'compose';
    const created = stores.applications.create({ projectId: project.id, teamId: team.id, serverId: dead, name: slug, slug, kind, sourceType: kind === 'compose' ? 'raw' : 'image', githubInstallationId: null, repository: null, gitUrl: null, branch: null, image: kind === 'compose' ? null : 'nginx:1.27', composeFile, sealedHookToken: ctx.secrets.seal(generateToken(), 'hook') });
    const deployment = stores.deployments.create({ application: created, trigger: 'manual', createdBy: null, imageTag: 'nginx:1.27', commitSha: `sha-of-${slug}` });
    stores.deployments.finish(deployment.id, 'succeeded');
    stores.applications.setActiveDeployment(created.id, deployment.id);
    stores.applications.setStatus(created.id, 'running');
    return created.id;
  };
  const service = (slug: string, type: 'postgres' | 'redis', backups: number) => {
    const { id } = stores.services.create({ id: `svc_${slug.padEnd(14, '0')}`, projectId: project.id, teamId: team.id, serverId: dead, name: slug, slug, type, version: '17', credentials: { username: 'u', password: 'p', database: 'app' }, containerName: `ploy-db-${slug}`, volumeName: `ploy-data-${slug}`, internalPort: type === 'postgres' ? 5432 : 6379, memoryLimitMb: null });
    stores.services.setStatus(id, 'running');
    for (let index = 0; index < backups; index += 1) {
      const backup = stores.backups.create(id, 'schedule');
      stores.db.run('UPDATE backups SET started_at = ? WHERE id = ?', `2026-12-2${index}T03:00:00.000Z`, backup.id);
      stores.backups.finish(backup.id, { status: 'succeeded', filePath: 'x', sizeBytes: 1 });
    }
    return id;
  };
  const volume = (appId: string, backup: boolean) => {
    const created = stores.volumes.create(appId, 'files', '/files', `ploy-vol-${appId}`);
    if (backup) stores.volumeBackups.finish(stores.volumeBackups.create(created, 'schedule').id, { status: 'succeeded', filePath: 'x', sizeBytes: 1, rawBytes: 1 });
    return created.id;
  };

  const removed: string[] = [];
  const reports: MoveReport[] = [];
  const actions: string[] = [];
  const state = { proxyAnswers: false, restore: async (_backup: string): Promise<void> => undefined };
  ctx.connections.docker = async (id: string) => {
    assert.equal(id, spare, 'the dead server is never asked for anything');
    return { ensureVolume: async (name: string) => void actions.push(`volume ${name}`), removeContainer: async (name: string) => void removed.push(name), removeVolume: async (name: string) => void removed.push(name), stopContainer: async (name: string) => void actions.push(`stop ${name}`) } as unknown as DockerClient;
  };
  ctx.proxy.probe = async (id, target) => {
    assert.deepEqual([id, target], [spare, '127.0.0.1']);
    return { healthy: state.proxyAnswers, detail: '' };
  };
  ctx.services.bringUp = async (record) => void actions.push(`up ${record.slug} on ${record.serverId === spare ? 'spare' : 'dead'}`);
  ctx.services.restoreFresh = async (record, backup) => {
    actions.push(`restore ${record.slug} ${backup.startedAt.slice(0, 10)}`);
    await state.restore(backup.id);
  };
  ctx.volumeBackups.replace = async (_docker, _app, record) => void actions.push(`files into ${record.dockerVolume}`);
  ctx.notifier.serverMoved = (_server, _target, report) => void reports.push(report);
  ctx.domains.followUp = () => undefined;
  ctx.domains.check = async () => undefined;
  ctx.deployer.tick = () => undefined;
  ctx.config.failoverAfterMs = 0;
  const die = () => stores.servers.setStatus(dead, 'offline', 'gone');
  const where = (id: string) => ((stores.applications.get(id) ?? stores.services.get(id))!.serverId === spare ? 'spare' : 'dead');
  return {
    ctx, stores, team, dead, spare, app, service, volume, die, where, removed, reports, actions, state,
    greet: (value: string | null) => (greeting = value),
    close: async () => {
      ssh.close();
      await ctx.connections.closeAll();
      stores.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('applications of a dead server start on its standby server, and only of a dead one', async () => {
  const p = await panel();
  try {
    const { stores, ctx } = p;
    const web = p.app('web');
    const stopped = p.app('stopped');
    stores.applications.setStatus(stopped, 'stopped');
    const store = p.app('store');
    p.volume(store, true);
    const raw = p.app('stack', 'services:\n  a:\n    image: nginx\n');
    const keeper = p.app('keeper', 'services:\n  a:\n    image: nginx\n    volumes: [data:/data]\nvolumes:\n  data:\n');
    const db = p.service('db', 'postgres', 1);
    const shop = p.app('shop');
    stores.env.replace({ applicationId: shop }, [{ key: 'DATABASE_URL', value: 'postgres://u:p@db:5432/app' }]);
    stores.domains.create({ applicationId: web, teamId: p.team.id, host: 'web-abc.203-0-113-1.sslip.io', https: false, port: null, isGenerated: true });
    stores.domains.create({ applicationId: web, teamId: p.team.id, host: 'shop.example.uz', https: true, port: null, isGenerated: false });
    stores.domains.create({ applicationId: web, teamId: p.team.id, host: 'old.example.uz', https: true, port: null, isGenerated: false });
    stores.dnsAccounts.create(p.team.id, { name: 'Cloudflare', token: 'cloudflare-token', zones: [] });
    const pointed: string[] = [];
    ctx.dns.client = () => ({ writableZones: async () => [], point: async (host, from, to) => (pointed.push(`${host} ${from} ${to}`), host === 'shop.example.uz' ? 'moved' : 'elsewhere') });

    p.die();
    await ctx.failover.tick();
    assert.equal(p.where(web), 'dead', 'nobody chose a standby server');
    stores.servers.update(p.dead, { standbyServerId: p.spare });
    ctx.config.failoverAfterMs = 60_000;
    await ctx.failover.tick();
    await ctx.failover.tick();
    assert.equal(p.where(web), 'dead', 'it may only be restarting');
    ctx.config.failoverAfterMs = 0;
    p.greet('SSH-2.0-OpenSSH_9.6\r\n');
    await ctx.failover.tick();
    assert.equal(p.where(web), 'dead', 'SSH greets: the panel cannot get in, but the server lives');
    p.greet(null);
    p.state.proxyAnswers = true;
    await ctx.failover.tick();
    assert.equal(p.where(web), 'dead', 'the standby server sees it serving');
    p.state.proxyAnswers = false;
    stores.servers.setStatus(p.spare, 'offline', null);
    await ctx.failover.tick();
    assert.equal(p.where(web), 'dead', 'there is nowhere to go');
    stores.servers.setStatus(p.spare, 'ready', null);

    ctx.config.failoverAfterMs = 60_000;
    ctx.failover.waitedFor(p.dead);
    await ctx.failover.tick();
    ctx.config.failoverAfterMs = 0;
    assert.deepEqual([web, stopped, raw, store, keeper, db, shop].map(p.where), ['spare', 'spare', 'spare', 'dead', 'dead', 'dead', 'dead']);
    const queued = stores.deployments.listOpen();
    assert.deepEqual(queued.map((deployment) => [deployment.applicationId, deployment.commitSha, deployment.imageTag]).sort(), [[web, 'sha-of-web', null], [raw, 'sha-of-stack', null]].sort());
    assert.equal(stores.applications.get(web)!.activeDeploymentId, null);
    assert.equal(stores.applications.get(stopped)!.status, 'stopped');
    assert.ok(stores.deployments.listFinished(web).every((deployment) => deployment.imageRemoved), 'its images are on the dead server');
    assert.deepEqual(stores.domains.listForApplication(web).map((domain) => domain.host.replace(/web-\w+/, 'web')).sort(), ['old.example.uz', 'shop.example.uz', 'web.203-0-113-2.sslip.io']);
    assert.deepEqual(pointed.sort(), ['old.example.uz 203.0.113.1 203.0.113.2', 'shop.example.uz 203.0.113.1 203.0.113.2'], 'only domains of its own, from the dead server to the new one');
    assert.equal(p.reports.length, 1);
    assert.deepEqual({ ...p.reports[0]!, moved: [...p.reports[0]!.moved].sort(), stayed: [...p.reports[0]!.stayed].sort() }, { moved: ['stack', 'stopped', 'web'], restored: [], stayed: ['db', 'keeper', 'shop', 'store'], switched: ['shop.example.uz'], hosts: ['old.example.uz'] });
    assert.equal(p.actions.length, 0);
    await ctx.failover.tick();
    assert.equal(p.reports.length, 1, 'once per outage');

    // The owner allows data to go along.
    stores.servers.update(p.dead, { standbyData: true });
    ctx.failover.reconsider(p.dead);
    await ctx.failover.tick();
    assert.deepEqual([store, keeper, db, shop].map(p.where), ['spare', 'dead', 'spare', 'spare']);
    assert.ok(p.actions.includes('up db on spare') && p.actions.includes('restore db 2026-12-20'));
    const [files] = stores.volumes.listForApplication(store);
    assert.ok(files!.dockerVolume !== `ploy-vol-${store}` && p.actions.includes(`files into ${files!.dockerVolume}`), 'into a volume of its own');
    assert.notEqual(stores.services.get(db)!.volumeName, 'ploy-data-db');
    assert.deepEqual(p.reports[1]!.restored.map((entry) => entry.name).sort(), ['db', 'store']);
    assert.deepEqual([p.removed, stores.servers.moves()], [[], []]);
  } finally {
    await p.close();
  }
});

test('what uses each other moves together or stays together', async () => {
  const p = await panel();
  try {
    const { stores, ctx } = p;
    stores.servers.update(p.dead, { standbyServerId: p.spare, standbyData: true });
    const main = p.service('main', 'postgres', 3);
    const cache = p.service('cache', 'redis', 0);
    const shop = p.app('shop');
    stores.links.create(shop, main, '');
    stores.links.create(shop, cache, 'CACHE');
    const lonely = p.service('lonely', 'postgres', 1);
    const site = p.app('site');
    stores.links.create(site, lonely, '');
    p.volume(site, false);

    const tries: string[] = [];
    p.state.restore = async (backup) => {
      tries.push(stores.backups.get(backup)!.startedAt.slice(0, 10));
      if (tries.length < 3) throw new Error('unexpected end of file');
    };
    p.die();
    await ctx.failover.tick();
    assert.deepEqual([main, cache, shop].map(p.where), ['dead', 'dead', 'dead'], 'nothing moves before all of it can');
    assert.equal(stores.servers.moves().length, 1);
    await ctx.failover.tick();
    assert.equal(p.reports.length, 0);
    await ctx.failover.tick();
    assert.deepEqual(tries, ['2026-12-22', '2026-12-22', '2026-12-21'], 'the last try takes the backup before the newest');
    assert.deepEqual([main, cache, shop, lonely, site].map(p.where), ['spare', 'spare', 'spare', 'dead', 'dead'], 'a volume without a backup keeps its application and the database of that');
    assert.deepEqual(p.reports[0]!.stayed.sort(), ['lonely', 'site']);
    assert.deepEqual(p.removed, []);
  } finally {
    await p.close();
  }
});

test('a server that returns before the end keeps everything, and so does one whose backup does not restore', async () => {
  const p = await panel();
  try {
    const { stores, ctx } = p;
    stores.servers.update(p.dead, { standbyServerId: p.spare, standbyData: true });
    const db = p.service('db', 'postgres', 1);
    const shop = p.app('shop');
    stores.links.create(shop, db, '');

    p.state.restore = async () => stores.servers.setStatus(p.dead, 'ready', null);
    p.die();
    await ctx.failover.tick();
    assert.deepEqual([db, shop].map(p.where), ['dead', 'dead']);
    assert.ok(p.removed.length === 2 && p.removed[0] === 'ploy-db-db' && p.removed[1] !== 'ploy-data-db', 'only the copy on the standby server is removed');
    assert.deepEqual([stores.servers.moves(), stores.deployments.listOpen(), p.reports], [[], [], []]);

    p.state.restore = async () => Promise.reject(new Error('damaged'));
    p.die();
    for (let index = 0; index < 4; index += 1) await ctx.failover.tick();
    assert.deepEqual([db, shop].map(p.where), ['dead', 'dead']);
    assert.deepEqual(p.reports, [{ moved: [], restored: [], stayed: ['db', 'shop'], switched: [], hosts: [] }]);
    assert.equal(stores.applications.get(shop)!.status, 'running');
  } finally {
    await p.close();
  }
});

test('a database with a live copy continues on it, unless a backup is newer or the copy does not start', async () => {
  const p = await panel();
  try {
    const { stores, ctx } = p;
    stores.servers.update(p.dead, { standbyServerId: p.spare });
    const seen = Date.now() - 60_000;
    const copy = (id: string, syncedAt: number) => {
      stores.liveCopies.begin(id, p.spare, `copy-of-${id}`);
      stores.liveCopies.setStatus(id, 'live');
      stores.db.run('UPDATE live_copies SET synced_at = ? WHERE service_id = ?', new Date(syncedAt).toISOString(), id);
    };
    const backUp = (id: string, at: number) => stores.db.run('UPDATE backups SET started_at = ? WHERE service_id = ?', new Date(at).toISOString(), id);
    const hour = 3_600_000;
    // In step until the end; its application needs a cache too.
    const followed = p.service('followed', 'postgres', 1);
    const cache = p.service('cache', 'redis', 0);
    const shop = p.app('shop');
    stores.links.create(shop, followed, '');
    stores.links.create(shop, cache, 'CACHE');
    copy(followed, seen - 5_000);
    // Fell behind days ago, with a backup from after that, and one from before.
    const newerBackup = p.service('newer-backup', 'postgres', 1);
    copy(newerBackup, seen - 72 * hour);
    backUp(newerBackup, seen - 5 * hour);
    const olderBackup = p.service('older-backup', 'postgres', 1);
    copy(olderBackup, seen - 5 * hour);
    backUp(olderBackup, seen - 72 * hour);
    // Not whole yet.
    const unfinished = p.service('unfinished', 'postgres', 0);
    stores.liveCopies.begin(unfinished, p.spare, 'half');
    const broken = p.service('broken', 'postgres', 1);
    copy(broken, seen - 5_000);

    const promoted: string[] = [];
    ctx.liveCopies.promote = async (service, to) => {
      assert.equal(to, p.spare);
      promoted.push(service.slug);
      if (service.slug === 'broken') throw new Error('invalid checkpoint record');
      return { volume: `copy-of-${service.id}`, at: '2026-12-24T10:21:07.000Z' };
    };
    p.die();
    stores.db.run('UPDATE servers SET last_seen_at = ? WHERE id = ?', new Date(seen).toISOString(), p.dead);
    await ctx.failover.tick();
    assert.deepEqual([followed, cache, shop, newerBackup, olderBackup, unfinished].map(p.where), ['spare', 'spare', 'spare', 'dead', 'dead', 'dead'], 'a copy that was in step needs no permission for old data');
    assert.deepEqual([stores.services.get(followed)!.volumeName, stores.liveCopies.get(followed), stores.services.get(followed)!.status], [`copy-of-${followed}`, undefined, 'running']);
    assert.ok(!p.actions.some((action) => action.startsWith('restore')));
    for (let index = 0; index < 3; index += 1) await ctx.failover.tick();
    assert.deepEqual([p.where(broken), stores.liveCopies.get(broken)?.status, promoted.filter((name) => name === 'broken').length], ['dead', 'live', 3]);
    assert.deepEqual(p.reports[0]!.restored, [{ name: 'followed', at: '2026-12-24T10:21:07.000Z', live: true }]);

    stores.servers.update(p.dead, { standbyData: true });
    ctx.failover.reconsider(p.dead);
    for (let index = 0; index < 3; index += 1) await ctx.failover.tick();
    assert.deepEqual([newerBackup, olderBackup, broken, unfinished].map(p.where), ['spare', 'spare', 'spare', 'dead']);
    assert.deepEqual(p.actions.filter((action) => action.startsWith('restore')).map((action) => action.split(' ')[1]).sort(), ['broken', 'newer-backup']);
    assert.ok(promoted.includes('older-backup') && !promoted.includes('newer-backup'));
    assert.ok(!p.removed.some((name) => name.startsWith('copy-of-')), 'no copy is ever removed on the way');
  } finally {
    await p.close();
  }
});
