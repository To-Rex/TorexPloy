/**
 * A cluster as a server, from the row to `ready` and back: the real context against the fake cluster.
 * What the cluster module does by itself (k3s on a machine, nodes, the owner mark) has its own test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateDomain } from '../domains/generate.ts';
import { AppError } from '../lib/errors.ts';
import type { ServerRecord } from '../store/index.ts';
import { kubeconfig, kubePanel, proxyConfig, until } from './kube-panel.fixture.ts';

const NS = 'torexploy';
const THEIRS = { kind: 'Namespace', metadata: { name: NS, labels: { 'ploy.managed': 'true' }, annotations: { 'ploy.installation': 'another-panel', 'ploy.server': 'srv_theirs' } } };
const state = (server: ServerRecord | undefined): (string | null | undefined)[] => [server?.status, server?.statusReason];

test('a cluster added by its kubeconfig is verified to ready, with the proxy in it', async (t) => {
  const { ctx, fake, team } = await kubePanel(t);
  const told: string[] = [];
  ctx.bus.onTeamEvent(({ event }) => event.type === 'server.updated' && told.push(event.status));

  const created = ctx.servers.createKube(team.id, { name: 'Cluster', kubeconfig: kubeconfig(fake.url) });
  assert.deepEqual([created.kind, created.kubeInstall, created.host], ['kubernetes', null, null]);
  assert.equal(ctx.secrets.open(created.kubeconfig!, 'kube'), kubeconfig(fake.url));
  const server = await ctx.servers.verify(created.id);
  assert.deepEqual(state(server), ['ready', null]);

  const namespace = fake.find('Namespace', null, NS)!;
  assert.equal(namespace.metadata.annotations?.['ploy.server'], server.id);
  for (const kind of ['ConfigMap', 'Deployment', 'Service']) assert.ok(fake.find(kind, NS, 'ploy-proxy'), `${kind} ploy-proxy exists`);
  assert.match(server.kubeInfo!.version, /^v\d+\.\d+/);
  assert.ok(server.kubeInfo!.nodes.length > 0);
  assert.deepEqual([server.kubeInfo!.address, server.kubeInfo!.issue, server.publicIp], ['203.0.113.10', null, '203.0.113.10']);
  assert.deepEqual(server.proxyInfo, { running: true, version: 'v2.11.9', containerId: null });
  assert.equal(ctx.proxy.overview(server.id).inSync, true);
  assert.deepEqual([told[0], told.at(-1)], ['connecting', 'ready']);
});

test('a kubeconfig the platform cannot use is refused before anything is stored', async (t) => {
  const { ctx, fake, team, addCluster } = await kubePanel(t);
  const runsProgram = kubeconfig(fake.url).replace('    token: test-token', '    exec: { command: aws }');
  const refused = (error: unknown): boolean =>
    error instanceof AppError && error.code === 'validation_failed' && error.params?.reason === 'kubeconfig_exec' && error.issues?.[0]?.path === 'kubeconfig' && !error.message.includes(fake.url);
  assert.throws(() => ctx.servers.createKube(team.id, { name: 'Cluster', kubeconfig: runsProgram }), refused);
  assert.deepEqual(ctx.stores.servers.listAll(), []);

  const server = await addCluster();
  await assert.rejects(ctx.servers.setKubeconfig(server, runsProgram), refused);
  assert.equal(ctx.secrets.open(ctx.stores.servers.get(server.id)!.kubeconfig!, 'kube'), kubeconfig(fake.url));
  assert.deepEqual(state(ctx.stores.servers.get(server.id)), ['ready', null]);
});

test('a cluster that stops answering goes offline, and is verified again when it answers', async (t) => {
  const { ctx, fake, addCluster } = await kubePanel(t);
  const server = await addCluster();

  fake.failNext('/readyz', 500);
  await ctx.servers.refresh();
  assert.deepEqual(state(ctx.stores.servers.get(server.id)), ['offline', 'not_responding']);

  await ctx.servers.refresh();
  // The look started it; asking for one more joins the one that runs.
  assert.equal(ctx.stores.servers.get(server.id)!.status, 'connecting');
  assert.deepEqual(state(await ctx.servers.verify(server.id)), ['ready', null]);
});

test('credentials that ended leave a pasted cluster in error until a new kubeconfig comes', async (t) => {
  const { ctx, fake, addCluster } = await kubePanel(t);
  const server = await addCluster();

  fake.token = 'another';
  await ctx.servers.refresh();
  assert.deepEqual(state(ctx.stores.servers.get(server.id)), ['error', 'kube_unauthorized']);
  // Not a cluster that is gone, and not one to verify over and over.
  await ctx.servers.refresh();
  assert.deepEqual(state(ctx.stores.servers.get(server.id)), ['error', 'kube_unauthorized']);

  await ctx.servers.setKubeconfig(ctx.stores.servers.get(server.id)!, kubeconfig(fake.url, 'another'));
  assert.deepEqual(state(await ctx.servers.verify(server.id)), ['ready', null]);
});

test('generated names follow the address of the cluster, the one it reports and the one set by hand', async (t) => {
  const { ctx, fake, project, addCluster, application } = await kubePanel(t);
  const server = await addCluster();
  const app = application('web', server.id);
  const label = generateDomain(ctx, app, project)!.host.split('.')[0]!;
  const hosts = (): string[] => ctx.stores.domains.listForApplication(app.id).map((domain) => domain.host);
  assert.deepEqual(hosts(), [`${label}.203-0-113-10.sslip.io`]);

  fake.loadBalancer = '203.0.113.99';
  fake.tick();
  await ctx.servers.refresh();
  const moved = ctx.stores.servers.get(server.id)!;
  assert.deepEqual([moved.status, moved.publicIp, moved.kubeInfo!.address], ['ready', '203.0.113.99', '203.0.113.99']);
  assert.deepEqual(hosts(), [`${label}.203-0-113-99.sslip.io`]);
  await until(() => proxyConfig(fake).includes(`${label}.203-0-113-99.sslip.io`), 'the proxy has the new name');

  await ctx.servers.setAddress(moved, '198.51.100.7');
  assert.equal(ctx.stores.servers.get(server.id)!.publicIp, '198.51.100.7');
  assert.deepEqual(hosts(), [`${label}.198-51-100-7.sslip.io`]);
  await until(() => proxyConfig(fake).includes(`${label}.198-51-100-7.sslip.io`), 'the proxy has the name of the address set by hand');
});

test('a cluster that carries the mark of another panel waits for a person, who takes it over', async (t) => {
  const { ctx, fake, addCluster } = await kubePanel(t);
  fake.put(THEIRS);
  const server = await addCluster();
  assert.deepEqual(state(server), ['error', 'kube_other_panel']);
  assert.equal(ctx.servers.waitsForPerson(server), true);

  const before = fake.calls.length;
  await ctx.servers.refresh();
  assert.equal(fake.calls.length, before, 'nobody asks it again until a person decides');
  assert.equal(fake.find('Deployment', NS, 'ploy-proxy'), undefined);

  assert.deepEqual(state(await ctx.servers.takeOver(server)), ['ready', null]);
  assert.equal(fake.find('Namespace', null, NS)!.metadata.annotations?.['ploy.server'], server.id);
  assert.ok(fake.find('Deployment', NS, 'ploy-proxy'));
});

test('removing a cluster deletes what the platform put there, and says when it was left as it is', async (t) => {
  const { ctx, fake, addCluster } = await kubePanel(t);
  const server = await addCluster();
  assert.equal(await ctx.servers.remove(server), true);
  assert.equal(ctx.stores.servers.get(server.id), undefined);
  assert.equal(fake.find('Namespace', null, NS), undefined);

  // Another panel took this one since: it is not this row's to delete from.
  const second = await addCluster('Second');
  fake.put(THEIRS);
  assert.equal(await ctx.servers.remove(second), false);
  assert.equal(ctx.stores.servers.get(second.id), undefined);
  assert.ok(fake.find('Namespace', null, NS));

  // And one that is not ready is not written to at all.
  const third = await addCluster('Third');
  assert.deepEqual(state(third), ['error', 'kube_other_panel']);
  const before = fake.calls.length;
  assert.equal(await ctx.servers.remove(third), false);
  assert.equal(fake.calls.length, before);
});

test('a cluster the platform installs waits for its key, and its machine belongs to no other server', async (t) => {
  const { ctx, team } = await kubePanel(t);
  const machine = { host: '192.0.2.10', port: 22, username: 'root', auth: { method: 'key' as const } };
  const server = await ctx.servers.createK3s(team.id, { name: 'K3s', ...machine });
  assert.deepEqual([server.kind, server.kubeInstall, server.status, server.hostKey], ['kubernetes', 'k3s', 'pending', null]);
  assert.equal(ctx.servers.waitsForPerson(server), true);
  // The periodic look leaves it alone: there is no machine it could sign in to yet.
  await ctx.servers.refresh();
  assert.equal(ctx.stores.servers.get(server.id)!.status, 'pending');

  const taken = (error: unknown): boolean => error instanceof AppError && error.code === 'conflict' && error.params?.reason === 'k3s_machine_in_use';
  await assert.rejects(ctx.servers.createSsh(team.id, { name: 'Same machine', ...machine }), taken);
  await assert.rejects(ctx.servers.createK3s(team.id, { name: 'Again', ...machine }), taken);
  assert.equal(ctx.stores.servers.listAll().length, 1);
});
