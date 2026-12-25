/**
 * The server routes for a cluster, over HTTP: adding one, what an edit may and may not do to it, what only a
 * Docker server answers, and removing it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ServerDto } from '@ploy/shared';
import { HIDDEN, maskSecrets } from '../ai/secrets.ts';
import { kubeconfig, kubePanel } from '../servers/kube-panel.fixture.ts';

const THEIRS = { kind: 'Namespace', metadata: { name: 'torexploy', labels: { 'ploy.managed': 'true' }, annotations: { 'ploy.installation': 'another-panel', 'ploy.server': 'srv_theirs' } } };
const runsProgram = (server: string): string => kubeconfig(server).replace('    token: test-token', '    exec: { command: aws }');

type Refusal = { error: { code: string; params?: { reason?: string }; issues?: { path: string }[] } };
/** Status, code, and the reason or the field a refusal names. */
const refusal = (answer: { status: number; body: unknown }): (string | number | undefined)[] => {
  const { error } = answer.body as Refusal;
  return [answer.status, error.code, error.params?.reason ?? error.issues?.[0]?.path];
};

type Panel = Awaited<ReturnType<typeof kubePanel>>;
/** What was recorded, oldest first, without the token the test calls with. */
const recorded = ({ ctx, team }: Panel): unknown[] =>
  ctx.stores.audit
    .list(team.id, undefined, 50)
    .items.map(({ action, metadata: { viaToken, ...metadata } }) => [action, metadata])
    .reverse();

test('POST /api/servers/kubernetes adds a cluster, and its kubeconfig is never answered or audited', async (t) => {
  const panel = await kubePanel(t);
  const { ctx, fake, call } = panel;
  const created = await call<ServerDto>('POST', '/api/servers/kubernetes', { name: 'Cluster', kubeconfig: kubeconfig(fake.url) });
  assert.equal(created.status, 201);
  assert.deepEqual([created.body.kind, created.body.host, created.body.kubernetes?.install], ['kubernetes', null, null]);
  await ctx.servers.verify(created.body.id);
  const read = await call<ServerDto>('GET', `/api/servers/${created.body.id}`);
  assert.deepEqual([read.body.status, read.body.kubernetes?.address, read.body.kubernetes?.builds], ['ready', '203.0.113.10', 'registry_missing']);

  assert.deepEqual(recorded(panel), [['server.created', { kind: 'kubernetes' }]]);
  for (const text of [created.body, read.body, ctx.stores.audit.list(panel.team.id, undefined, 10).items].map((value) => JSON.stringify(value))) assert.ok(!text.includes('test-token') && !text.includes('current-context'));
  // What the assistant is shown of a request that carries one.
  assert.deepEqual(maskSecrets({ name: 'Cluster', kubeconfig: kubeconfig(fake.url) }).value, { name: 'Cluster', kubeconfig: HIDDEN });

  const refused = await call('POST', '/api/servers/kubernetes', { name: 'Other', kubeconfig: runsProgram(fake.url) });
  assert.deepEqual(refusal(refused), [422, 'validation_failed', 'kubeconfig_exec']);
  assert.equal((refused.body as Refusal).error.issues?.[0]?.path, 'kubeconfig');
  // `POST /api/servers` is still an SSH server and nothing else.
  assert.equal((await call('POST', '/api/servers', { name: 'Other', kubeconfig: kubeconfig(fake.url) })).status, 422);
  assert.equal(ctx.stores.servers.listAll().length, 1);
});

test('PATCH /api/servers/:id refuses what a cluster cannot be before it changes anything', async (t) => {
  const { ctx, fake, team, call, addCluster } = await kubePanel(t);
  const { stores } = ctx;
  const cluster = await addCluster();
  const machine = (name: string, arch: string) => {
    const row = stores.servers.createSsh({ teamId: team.id, name, host: `${name.toLowerCase()}.dokon.uz`, port: 22, username: 'root', sealedPrivateKey: 'sealed', publicKey: 'ssh-ed25519 AAAA' });
    stores.servers.setDockerInfo(row.id, { version: '28.0.0', apiVersion: '1.48', os: 'Ubuntu', arch, cpus: 2, memoryBytes: 4 * 1024 ** 3 });
    return row;
  };
  const builder = machine('Builder', 'x86_64');
  const arm = machine('Arm', 'aarch64');
  const patch = (id: string, body: unknown) => call('PATCH', `/api/servers/${id}`, body);

  // Failover and a standby are Docker's; the name sent along must not arrive either.
  assert.deepEqual(refusal(await patch(cluster.id, { name: 'Renamed', standbyServerId: builder.id })), [400, 'bad_request', 'kubernetes']);
  assert.deepEqual(refusal(await patch(cluster.id, { standbyData: true })), [400, 'bad_request', 'kubernetes']);
  assert.deepEqual(refusal(await patch(builder.id, { standbyServerId: cluster.id })), [400, 'bad_request', 'kubernetes']);
  assert.deepEqual(refusal(await patch(builder.id, { buildServerId: cluster.id })), [400, 'bad_request', 'kubernetes']);
  // Nothing the dashboard offers: a machine for a pasted cluster, a cluster's settings for a Docker server.
  assert.deepEqual(refusal(await patch(cluster.id, { host: 'cluster.dokon.uz' })), [400, 'bad_request', undefined]);
  assert.deepEqual(refusal(await patch(builder.id, { address: '198.51.100.7' })), [400, 'bad_request', undefined]);
  assert.deepEqual(refusal(await patch(builder.id, { kubeconfig: kubeconfig(fake.url) })), [400, 'bad_request', undefined]);

  // The fake's nodes are amd64.
  assert.deepEqual(refusal(await patch(cluster.id, { buildServerId: arm.id })), [400, 'bad_request', 'kube_arch_mismatch']);
  assert.equal((await patch(cluster.id, { buildServerId: builder.id })).status, 200);

  const registry = stores.registries.create(team.id, { name: 'GHCR', serverAddress: 'ghcr.io', username: 'acme', password: 'p'.repeat(20) });
  const own = stores.registries.create(team.id, { name: 'Own', serverAddress: 'localhost:5000', username: 'acme', password: 'p'.repeat(20) });
  assert.deepEqual(refusal(await patch(cluster.id, { registryId: registry.id })), [422, 'validation_failed', 'registryRepository']);
  assert.deepEqual(refusal(await patch(cluster.id, { registryRepository: 'acme/apps' })), [422, 'validation_failed', 'registryId']);
  assert.deepEqual(refusal(await patch(cluster.id, { registryId: 'reg_nobody', registryRepository: 'acme/apps' })).slice(0, 2), [404, 'not_found']);
  assert.deepEqual(refusal(await patch(cluster.id, { registryId: own.id, registryRepository: 'acme/apps' })), [400, 'bad_request', 'registry_local']);
  assert.deepEqual(refusal(await patch(cluster.id, { kubeconfig: runsProgram(fake.url) })), [422, 'validation_failed', 'kubeconfig_exec']);

  const row = stores.servers.get(cluster.id)!;
  assert.deepEqual([row.name, row.status, row.buildServerId, row.registryId, row.kubeAddress], ['Cluster', 'ready', builder.id, null, null]);
  assert.equal(ctx.secrets.open(row.kubeconfig!, 'kube'), kubeconfig(fake.url));

  const set = await call<ServerDto>('PATCH', `/api/servers/${cluster.id}`, { name: 'Production', registryId: registry.id, registryRepository: 'acme/apps', address: '198.51.100.7' });
  assert.equal(set.status, 200);
  const { kubernetes } = set.body;
  assert.deepEqual([set.body.name, set.body.publicIp, kubernetes?.manualAddress, kubernetes?.registryId, kubernetes?.registryRepository, kubernetes?.builds], ['Production', '198.51.100.7', '198.51.100.7', registry.id, 'acme/apps', 'ok']);

  // A registry a cluster pushes to stays until the cluster points elsewhere.
  assert.deepEqual(refusal(await call('DELETE', `/api/registries/${registry.id}`)), [409, 'conflict', 'registry_in_use']);
  assert.ok(stores.registries.get(registry.id));
  assert.equal((await patch(cluster.id, { registryId: null, registryRepository: null })).status, 200);
  assert.equal((await call('DELETE', `/api/registries/${registry.id}`)).status, 200);

  // The kubeconfig of the audit entries is a word, never the text.
  const audit = JSON.stringify(stores.audit.list(team.id, undefined, 50).items);
  assert.ok(!audit.includes('test-token') && !audit.includes('current-context'));
});

test('a cluster answers what only a Docker server has with a reason, and a pasted one has no machine', async (t) => {
  const panel = await kubePanel(t);
  const { ctx, call } = panel;
  const cluster = await panel.addCluster();
  const at = (path: string): string => `/api/servers/${cluster.id}${path}`;
  for (const [method, path] of [['GET', '/docker'], ['GET', '/containers'], ['POST', '/cleanup'], ['POST', '/install-docker']] as const) {
    assert.deepEqual(refusal(await call(method, at(path))), [400, 'bad_request', 'not_docker'], `${method} ${path}`);
  }
  assert.deepEqual(refusal(await call('POST', at('/install-k3s'))), [400, 'bad_request', 'kubernetes']);
  assert.deepEqual(refusal(await call('POST', at('/nodes'), { host: '192.0.2.11', auth: { method: 'password', password: 'secret-enough' } })), [400, 'bad_request', 'kubernetes']);
  assert.deepEqual(refusal(await call('DELETE', at('/nodes/node-1'))), [400, 'bad_request', 'kubernetes']);
  assert.equal(ctx.stores.servers.get(cluster.id)!.status, 'ready');
  // Refused before anything happened: nothing to keep a record of.
  assert.deepEqual(recorded(panel), []);
});

test('take-over makes a cluster with another panel\'s mark this row\'s, and DELETE says whether the cluster was cleaned', async (t) => {
  const panel = await kubePanel(t);
  const { ctx, fake, call, addCluster } = panel;
  fake.put(THEIRS);
  const cluster = await addCluster();
  assert.equal(cluster.statusReason, 'kube_other_panel');

  const taken = await call<ServerDto>('POST', `/api/servers/${cluster.id}/take-over`);
  assert.deepEqual([taken.status, taken.body.status, taken.body.statusReason], [200, 'ready', null]);
  assert.equal(fake.find('Namespace', null, 'torexploy')!.metadata.annotations?.['ploy.server'], cluster.id);

  assert.deepEqual(await call('DELETE', `/api/servers/${cluster.id}`), { status: 200, body: { ok: true, cleaned: true } });
  assert.equal(fake.find('Namespace', null, 'torexploy'), undefined);
  assert.equal(ctx.stores.servers.get(cluster.id), undefined);

  // One that is somebody else's is deleted here and left as it is there.
  fake.put(THEIRS);
  const other = await addCluster('Other');
  assert.deepEqual(await call('DELETE', `/api/servers/${other.id}`), { status: 200, body: { ok: true, cleaned: false } });
  assert.ok(fake.find('Namespace', null, 'torexploy'));
  assert.deepEqual(recorded(panel), [['server.taken_over', { status: 'ready' }], ['server.deleted', { cleaned: true }], ['server.deleted', { cleaned: false }]]);
});
