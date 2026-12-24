/** A second panel, from the first copy to taking over, and the first one finding out when it returns. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import type { DockerClient } from '../docker/client.ts';
import { applyRestore } from '../jobs/panel-backup.ts';
import { loadConfig } from '../lib/config.ts';
import { createContext } from '../main.ts';
import { standBy } from './standby.ts';

const freePort = async (): Promise<number> => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
};

/** The Docker of a server whose standby panel keeps its data in `dir`: archives are unpacked there, commands run there. */
function dockerDouble(dir: string) {
  const volumes = new Map<string, Record<string, string>>();
  type Container = { Labels: Record<string, string>; Image: string; running: boolean };
  const state: { container: Container | null; created: { name: string; spec: Record<string, unknown> }[]; images: Set<string> } = { container: null, created: [], images: new Set() };
  const client = {
    ping: async () => true,
    ensureVolume: async (name: string, labels: Record<string, string>) => void (volumes.has(name) || volumes.set(name, labels)),
    listVolumes: async (label: string) => [...volumes].filter(([, labels]) => Object.entries(labels).some(([key, value]) => `${key}=${value}` === label)).map(([Name, Labels]) => ({ Name, Labels })),
    inspectImage: async (tag: string) => (state.images.has(tag) ? { Id: tag, Config: {} } : null),
    inspectContainer: async () => (state.container === null ? null : { Config: { Labels: state.container.Labels, Image: state.container.Image }, State: { Running: state.container.running } }),
    createContainer: async (name: string, spec: { Labels: Record<string, string>; Image: string }) => {
      state.created.push({ name, spec });
      if (!name.startsWith('ploy-handover')) state.container = { Labels: spec.Labels, Image: spec.Image, running: false };
      return name;
    },
    startContainer: async (name: string) => void (state.container !== null && !name.startsWith('ploy-handover') && (state.container.running = true)),
    removeContainer: async () => void (state.container = null),
    removeImage: async () => true,
    putArchive: async (_name: string, _path: string, tar: Buffer | Readable) => {
      const chunks: Buffer[] = [];
      if (Buffer.isBuffer(tar)) chunks.push(tar);
      else for await (const chunk of tar) chunks.push(chunk as Buffer);
      mkdirSync(dir, { recursive: true });
      execFileSync('tar', ['-xf', '-', '-C', dir], { input: Buffer.concat(chunks) });
    },
    exec: async (_name: string, [, , script]: string[]) => {
      const result = spawnSync('sh', ['-c', script!], { env: { PATH: process.env.PATH, DIR: dir }, encoding: 'utf8' });
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr };
    },
  };
  return { client: client as unknown as DockerClient, volumes, state };
}

test('the standby panel takes over from a dead machine, and the first panel gives way when it returns', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ploy-standby-'));
  process.env.PLOY_RUN_DIR = join(root, 'run');
  const open = async (name: string) => createContext({ dataDir: join(root, name), dockerSocket: join(root, 'none.sock'), logLevel: 'error' });
  const a = await open('a');
  const { stores } = a;
  const team = stores.teams.create('Ops');
  stores.users.create({ email: 'admin@example.com', name: 'Admin', passwordHash: null, isInstanceAdmin: true });
  const local = stores.servers.ensureLocal('main');
  stores.servers.setPublicIp(local.id, '203.0.113.1');
  const second = stores.servers.createSsh({ teamId: team.id, name: 'fra-1', host: '203.0.113.2', port: 22, username: 'root', sealedPrivateKey: 'x', publicKey: 'x', hostKey: 'x' });
  for (const id of [local.id, second.id]) stores.servers.setStatus(id, 'ready', null);
  stores.servers.setPublicIp(second.id, '203.0.113.2');
  const here = dockerDouble(join(root, 'unused'));
  const there = dockerDouble(join(root, 'b'));
  a.connections.docker = async (id: string) => (id === local.id ? here.client : there.client);
  const upload = join('uploads', 'app_1', 'upl_1.zip');
  mkdirSync(dirname(join(root, 'a', upload)), { recursive: true });
  writeFileSync(join(root, 'a', upload), 'code');
  a.panelBackup.files = () => [upload];
  a.updates.self.locate = async () => ({ id: 'c', name: 'ploy-control', image: 'torexploy:latest', network: 'ploy', inspect: { Id: 'c'.repeat(64), Image: 'sha256:0123456789abcdef', Name: '/ploy-control', Config: { Image: 'torexploy:latest', Env: ['PLOY_CONTAINER=ploy-control'], Labels: {} }, HostConfig: { NetworkMode: 'ploy', Binds: ['/var/run/docker.sock:/var/run/docker.sock'] }, NetworkSettings: { Networks: {} } } }) as never;
  const image = 'ploy-standby:0123456789ab';
  there.state.images.add(image); // moving images has a test of its own

  await a.panelStandby.tick();
  assert.equal(there.state.created.length, 0, 'nobody asked for one');
  stores.servers.update(local.id, { standbyServerId: second.id });
  await a.panelStandby.tick();
  assert.deepEqual([a.panelStandby.state().error, there.state.container?.running, there.state.created[0]?.name], [null, true, 'ploy-control']);
  assert.ok(existsSync(join(root, 'b', 'standby.json')), 'told to wait before it was started');
  assert.equal(readFileSync(join(root, 'b', upload), 'utf8'), 'code');
  assert.ok(!readFileSync(join(root, 'b', 'standby', 'panel.backup')).includes('admin@example.com'));

  // Not chosen any more: everything it was given is taken back.
  stores.servers.update(local.id, { standbyServerId: null });
  await a.panelStandby.tick();
  assert.deepEqual([there.state.container, existsSync(join(root, 'b', 'standby')), existsSync(join(root, 'b', upload)), a.panelStandby.state().serverId], [null, false, false, null]);
  stores.servers.update(local.id, { standbyServerId: second.id, standbyData: true });
  await a.panelStandby.tick();

  // The one that waits: signs of life, then a machine that still answers, then silence.
  const port = await freePort();
  const config = loadConfig(process.env, { dataDir: join(root, 'b'), port, host: '127.0.0.1', failoverAfterMs: 60 });
  const looks: string[] = [];
  let answer: boolean | null = true;
  let over = false;
  const waiting = standBy(config, { pollMs: 10, lateMs: 100, look: async (address) => (looks.push(address), answer) }).then(() => (over = true));
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  for (let index = 0; index < 5; index += 1) {
    await pause(40);
    await a.panelStandby.beat();
  }
  assert.deepEqual([over, looks.length], [false, 0], 'while there are signs of life nobody looks');
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 503);
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/health`)).status, 200);
  await pause(250);
  assert.ok(!over && looks.length > 0 && looks.every((address) => address === '203.0.113.1'), 'the machine lives');
  answer = null;
  await pause(150);
  assert.equal(over, false, 'cut off from the internet itself');
  answer = false;
  await waiting;
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`), 'the port is free for the panel');

  assert.notEqual(applyRestore(config.dataDir, config.databasePath), null);
  // It was the panel once itself, and marks that name it are still on the servers.
  writeFileSync(join(root, 'b', 'installation'), 'former');
  const b = await open('b');
  b.connections.docker = async () => there.client;
  const told: string[] = [];
  b.notifier.panelTookOver = (old, now, switched) => void told.push(`${old.name} -> ${now.name} ${[...switched].join()}`);
  b.stores.settings.updatePlatform({ platformDomain: 'panel.example.uz' });
  b.stores.dnsAccounts.create(team.id, { name: 'Cloudflare', token: 'cloudflare-token', zones: [] });
  b.dns.client = () => ({ writableZones: async () => [], point: async (host, from, to) => (assert.deepEqual([host, from, to], ['panel.example.uz', '203.0.113.1', '203.0.113.2']), 'moved') });
  const old = await b.panelStandby.takeOver();
  await b.dns.follow();
  assert.deepEqual(told, ['main -> fra-1 panel.example.uz'], 'and the domain of the panel follows it');
  assert.equal(b.config.secretKey, a.config.secretKey);
  assert.equal(b.stores.servers.getLocal()?.id, second.id);
  assert.deepEqual([old?.kind, old?.host, old?.status, old?.standbyServerId, old?.standbyData, old?.teamId, old?.hostKey], ['ssh', '203.0.113.1', 'offline', second.id, true, team.id, null]);
  assert.equal(await b.panelStandby.takeOver(), null, 'once');
  assert.ok(!existsSync(join(root, 'b', 'installation')), 'those marks are not about the panel it is now');
  await b.panelStandby.fence(there.client);

  // A mark that is not signed with the key of the two panels changes nothing.
  let stopped = 0;
  a.panelStandby.stop = () => void (stopped += 1);
  const [name, labels] = [...there.volumes][0]!;
  there.volumes.set(name, { ...labels, 'ploy.key': 'ssh-ed25519 intruder' });
  await a.panelStandby.beat();
  assert.equal(stopped, 0);
  there.volumes.set(name, labels);
  await assert.rejects(a.panelStandby.beat(), /Another panel has taken over/);
  assert.equal(stopped, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'a', 'retired.json'), 'utf8')), { successor: '203.0.113.2' });
  const handover = here.state.created.at(-1)!;
  assert.ok(handover.name.startsWith('ploy-handover') && (handover.spec.Env as string[])[0] === `KEY=${old!.sshPublicKey}`, 'and it lets the new panel in');
  a.stores.db.close();
  b.stores.db.close();
});
