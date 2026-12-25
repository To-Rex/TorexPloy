import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { openDatabase } from '../db/database.ts';
import type { AppConfig } from '../lib/config.ts';
import { AppError } from '../lib/errors.ts';
import { createLogger, type LogLevel } from '../lib/logger.ts';
import { Secrets } from '../lib/secrets.ts';
import { buildCaddyConfig } from '../proxy/caddy.ts';
import type { ConnectionManager } from '../servers/connections.ts';
import { createStores } from '../store/index.ts';
import { KubeClient } from './client.ts';
import { startFakeCluster, type FakeCluster, type FakeObject } from './fake.fixture.ts';
import { KubeProxy } from './proxy.ts';

const NS = 'torexploy';
const NAME = 'ploy-proxy';
const CLAIM = 'ploy-proxy-data';

async function setup(t: TestContext, options: { storageClass?: boolean; nodes?: number; k3s?: boolean } = {}) {
  const fake = await startFakeCluster({ tickMs: 0, storageClass: options.storageClass, nodes: options.nodes });
  const stores = createStores(openDatabase(':memory:'), new Secrets('k'.repeat(48)));
  const team = stores.teams.create('Acme');
  const server =
    options.k3s === true
      ? stores.servers.createK3s({ teamId: team.id, name: 'Cluster', host: '203.0.113.20', port: 22, username: 'root', sealedPrivateKey: 'sealed', publicKey: 'ssh-ed25519 AAAA' })
      : stores.servers.createKube({ teamId: team.id, name: 'Cluster', sealedKubeconfig: 'sealed' });
  const client = new KubeClient(fake.access);
  const lines: { level: LogLevel; line: string }[] = [];
  /** The proxy as a panel that has just started knows it: with nothing in its memory. */
  const started = (): KubeProxy =>
    new KubeProxy({
      stores,
      connections: { kube: async () => client } as unknown as ConnectionManager,
      config: { proxyImage: 'caddy:2.11-alpine' } as AppConfig,
      logger: createLogger({ level: 'debug', json: true, write: (line, level) => lines.push({ level, line }) }),
      installation: 'inst_this_panel',
    });
  const proxy = started();
  t.after(async () => {
    client.close();
    await fake.close();
  });
  const object = (kind: string, name = NAME): FakeObject => {
    const found = fake.find(kind, kind === 'Namespace' ? null : NS, name);
    assert.ok(found, `${kind} ${name} exists`);
    return found;
  };
  return { fake, proxy, started, server, lines, object, at: (level: LogLevel) => lines.filter((entry) => entry.level === level) };
}

/** The proxy only carries the config, so any text will do. */
const config = (name: string): string => JSON.stringify({ apps: { http: { servers: { http: { listen: [':80'], routes: [] } } } }, name }, null, 2);
const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const unpack = (map: FakeObject, entry: string): string => gunzipSync(Buffer.from(map.binaryData[entry] as string, 'base64')).toString('utf8');
/** What the ConfigMap holds: the newest config and the accepted one, each checked against the hash it is annotated with. */
function held(map: FakeObject): { next: string; accepted: string } {
  const next = unpack(map, 'next.json.gz');
  const accepted = unpack(map, 'ploy.json.gz');
  assert.equal(map.metadata.annotations?.['ploy.next'], hash(next));
  assert.equal(map.metadata.annotations?.['ploy.accepted'], hash(accepted));
  return { next, accepted };
}
/** The requests since `from`, as `METHOD resource/name`. */
const trail = (fake: FakeCluster, from: number): string[] => fake.calls.slice(from).map((call) => `${call.method} ${call.path.split('/').slice(-2).join('/')}`);
const isProxyError = (pattern: RegExp) => (error: unknown) => error instanceof AppError && error.code === 'proxy_error' && pattern.test(error.message);

/** The proxy pod: `caddy version` answers, and a reload ends the way the test says Caddy takes it. */
function playPod(fake: FakeCluster, reload: { code: number } = { code: 0 }): { code: number } {
  fake.exec = (session) => {
    if (session.command[0] === 'caddy') return { stdout: 'v2.11.9 h1:bhZtcRKQOq0fuLvEgCdPYvUxXyGn9kzjG4lh2332DTE=\n' };
    return reload.code === 1 ? { stderr: 'Error: sending configuration to instance: caddy responded with error: HTTP 400: {"error":"loading config: no such module"}\n', code: 1 } : reload;
  };
  return reload;
}

test('ensure creates the namespace with the owner mark, the ConfigMap, the claim, the Deployment and the Service', async (t) => {
  const { fake, proxy, server, object, at } = await setup(t);
  await proxy.ensure(server, config('one'));

  const namespace = object('Namespace', NS);
  assert.equal(namespace.metadata.annotations?.['ploy.installation'], 'inst_this_panel');
  assert.equal(namespace.metadata.annotations?.['ploy.server'], server.id);
  assert.equal(namespace.metadata.labels?.['ploy.managed'], 'true');

  // A ConfigMap that is new starts with both entries alike.
  assert.deepEqual(held(object('ConfigMap')), { next: config('one'), accepted: config('one') });
  assert.deepEqual(object('PersistentVolumeClaim', CLAIM).spec, { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } });

  const deployment = object('Deployment');
  assert.equal(deployment.spec.replicas, 1);
  assert.deepEqual(deployment.spec.strategy, { type: 'Recreate' });
  const pod = deployment.spec.template.spec;
  assert.equal(pod.nodeSelector, undefined);
  assert.deepEqual(pod.securityContext, { seccompProfile: { type: 'RuntimeDefault' } });
  const [container] = pod.containers;
  assert.equal(container.image, 'caddy:2.11-alpine');
  assert.deepEqual(container.resources, { requests: { cpu: '50m', memory: '64Mi' } });
  assert.deepEqual(container.readinessProbe, { tcpSocket: { port: 80 } });
  assert.deepEqual(container.volumeMounts, [
    { name: 'config-in', mountPath: '/etc/caddy-in', readOnly: true },
    { name: 'config', mountPath: '/etc/caddy' },
    { name: 'autosave', mountPath: '/config' },
    { name: 'data', mountPath: '/data' },
  ]);
  assert.deepEqual(pod.volumes, [
    { name: 'config-in', configMap: { name: NAME } },
    { name: 'config', emptyDir: {} },
    { name: 'autosave', emptyDir: {} },
    { name: 'data', persistentVolumeClaim: { claimName: CLAIM } },
  ]);
  // The newest config when Caddy validates it, else the accepted one; nothing the kubelet would expand.
  assert.deepEqual(container.command.slice(0, 2), ['sh', '-c']);
  assert.deepEqual(container.command[2].split('\n'), [
    'if gunzip -c /etc/caddy-in/next.json.gz > /etc/caddy/next.json && caddy validate --config /etc/caddy/next.json; then',
    '  mv /etc/caddy/next.json /etc/caddy/ploy.json',
    'else',
    '  gunzip -c /etc/caddy-in/ploy.json.gz > /etc/caddy/ploy.json',
    'fi',
    'exec caddy run --config /etc/caddy/ploy.json',
  ]);

  const service = object('Service');
  assert.equal(service.spec.type, 'LoadBalancer');
  assert.equal(service.spec.externalTrafficPolicy, 'Local');
  assert.deepEqual(service.spec.ports, [
    { name: 'http', port: 80, targetPort: 80, protocol: 'TCP' },
    { name: 'https', port: 443, targetPort: 443, protocol: 'TCP' },
  ]);
  assert.deepEqual(service.spec.selector, deployment.spec.selector.matchLabels);
  for (const kind of ['ConfigMap', 'Deployment', 'Service']) assert.equal(object(kind).metadata.labels?.['ploy.managed'], 'true', kind);

  // The pod mounts the ConfigMap, so that is written before the Deployment.
  const writes = trail(fake, 0).filter((entry) => entry.startsWith('PATCH'));
  assert.deepEqual(writes, [`PATCH namespaces/${NS}`, `PATCH configmaps/${NAME}`, `PATCH persistentvolumeclaims/${CLAIM}`, `PATCH deployments/${NAME}`, `PATCH services/${NAME}`]);

  // The objects fit together: the claim gets bound, the pod runs, the Service gets its address.
  fake.settle();
  assert.equal(object('PersistentVolumeClaim', CLAIM).status.phase, 'Bound');
  assert.equal(object('Deployment').status.availableReplicas, 1);
  assert.equal(at('error').length, 0);
});

test('ensure twice changes nothing', async (t) => {
  const { fake, proxy, server, object } = await setup(t);
  await proxy.ensure(server, config('one'));
  fake.settle();
  const versions = (): string[] =>
    [object('Namespace', NS), object('ConfigMap'), object('PersistentVolumeClaim', CLAIM), object('Deployment'), object('Service'), ...fake.all('Pod', NS)].map((entry) => `${entry.kind} ${entry.metadata.uid} ${entry.metadata.resourceVersion}`);
  const before = versions();
  assert.equal(before.length, 6);

  await proxy.ensure(server, config('one'));
  fake.settle();
  assert.deepEqual(versions(), before);
});

test('ensure offers a new config and leaves the one Caddy accepted alone', async (t) => {
  const { proxy, server, object } = await setup(t);
  await proxy.ensure(server, config('one'));
  await proxy.ensure(server, config('two'));
  assert.deepEqual(held(object('ConfigMap')), { next: config('two'), accepted: config('one') });
});

test('without a default StorageClass the certificates live in an emptyDir', async (t) => {
  const { fake, proxy, server, object } = await setup(t, { storageClass: false });
  await proxy.ensure(server, config('one'));
  assert.equal(fake.find('PersistentVolumeClaim', NS, CLAIM), undefined);
  assert.deepEqual(object('Deployment').spec.template.spec.volumes.at(-1), { name: 'data', emptyDir: {} });
  fake.settle();
  assert.equal(object('Deployment').status.availableReplicas, 1);
  assert.deepEqual(await proxy.state(server).then((state) => [state.claim, state.storage]), ['none', 'none']);
});

test('on a k3s row the proxy stays on the server machine', async (t) => {
  const { fake, proxy, server, object } = await setup(t, { k3s: true, nodes: 3 });
  // The server machine is the fullest node, so nothing but the selector sends the proxy there.
  fake.put({ kind: 'Pod', metadata: { name: 'other', namespace: 'default' }, spec: { nodeName: 'node-1', containers: [{ name: 'app', image: 'nginx' }] } });
  await proxy.ensure(server, config('one'));
  assert.deepEqual(object('Deployment').spec.template.spec.nodeSelector, { 'node-role.kubernetes.io/control-plane': 'true' });
  fake.settle();
  assert.deepEqual(fake.all('Pod', NS).map((pod) => pod.spec.nodeName), ['node-1']);
});

test('sync with nothing new reads twice and writes nothing; the first one after a start also asks the pods what they were told', async (t) => {
  const { fake, proxy, server } = await setup(t);
  await proxy.ensure(server, config('one'));
  fake.settle();
  const first = fake.calls.length;
  await proxy.sync(server, config('one'));
  assert.deepEqual(trail(fake, first).sort(), [`GET configmaps/${NAME}`, `GET deployments/${NAME}`, `GET ${NS}/pods`]);
  const from = fake.calls.length;
  await proxy.sync(server, config('one'));
  assert.deepEqual(trail(fake, from).sort(), [`GET configmaps/${NAME}`, `GET deployments/${NAME}`]);
  assert.equal(fake.execs.length, 0);
});

test('a panel that was restarted while a reload was under way finds it written on the pod, and has the accepted config loaded again', async (t) => {
  const { fake, proxy, started, server, object } = await setup(t);
  await proxy.ensure(server, config('one'));
  fake.settle();
  playPod(fake);
  await proxy.sync(server, config('one'));
  // The outcome of this reload never arrives, and the panel is restarted before it asks again.
  fake.exec = (session) => session.drop();
  await proxy.sync(server, config('two'));
  assert.deepEqual(held(object('ConfigMap')), { next: config('two'), accepted: config('one') });
  const execs = fake.execs.length;

  const again = started();
  playPod(fake);
  // Back to the config that was accepted: Caddy may run the other one, so this is a reload and not "nothing new".
  assert.equal(await again.sync(server, config('one')), true);
  assert.equal(fake.execs.length, execs + 1);
  assert.deepEqual(held(object('ConfigMap')), { next: config('one'), accepted: config('one') });
  assert.equal(await again.sync(server, config('one')), true);
  assert.equal(fake.execs.length, execs + 1, 'and then it is settled');
});

test('sync offers a new config, has the running pod reload it, and only then makes it the accepted one', async (t) => {
  const { fake, proxy, server, object, at } = await setup(t);
  await proxy.ensure(server, config('one'));
  fake.settle();
  playPod(fake);
  const [pod] = fake.all('Pod', NS);
  assert.ok(pod);
  // What the ConfigMap held at the moment the pod was asked: the new config offered, the old one still the accepted one.
  let asked: { next: string; accepted: string } | undefined;
  const play = fake.exec;
  fake.exec = (session) => {
    asked = held(object('ConfigMap'));
    return play(session);
  };

  const from = fake.calls.length;
  await proxy.sync(server, config('two'));
  const calls = trail(fake, from);
  assert.deepEqual(calls.slice(0, 2).sort(), [`GET configmaps/${NAME}`, `GET deployments/${NAME}`]);
  assert.deepEqual(calls.slice(2), [`PATCH configmaps/${NAME}`, `GET ${NS}/pods`, `PATCH pods/${pod.metadata.name}`, `GET ${pod.metadata.name}/exec`, `PATCH configmaps/${NAME}`]);
  assert.deepEqual(asked, { next: config('two'), accepted: config('one') });
  assert.deepEqual(held(object('ConfigMap')), { next: config('two'), accepted: config('two') });

  // The annotation is what makes the kubelet bring the new ConfigMap at once; the script waits for exactly that config.
  assert.equal(pod.metadata.annotations?.['ploy.config'], hash(config('two')));
  const [session] = fake.execs;
  assert.ok(session);
  assert.equal(session.container, 'proxy');
  assert.deepEqual([session.command[0], session.command[1], session.command[3], session.command[4]], ['sh', '-c', 'sh', hash(config('two'))]);
  assert.deepEqual(session.command[2]!.split('\n'), [
    'i=0',
    `until [ "$(gunzip -c /etc/caddy-in/next.json.gz 2>/dev/null | sha256sum | cut -d' ' -f1)" = "$1" ]; do`,
    '  i=$((i + 1)); [ "$i" -gt 120 ] && exit 75',
    '  sleep 1',
    'done',
    'gunzip -c /etc/caddy-in/next.json.gz > /etc/caddy/next.json && caddy reload --config /etc/caddy/next.json --force',
  ]);

  // In step again: the next pass only looks.
  const again = fake.calls.length;
  await proxy.sync(server, config('two'));
  assert.equal(trail(fake, again).length, 2);
  assert.equal(fake.execs.length, 1);
  assert.equal(at('error').length + at('warn').length, 0);
});

test('a config Caddy rejects keeps the accepted one, is reported once and is not offered again', async (t) => {
  const { fake, proxy, server, object, at } = await setup(t);
  await proxy.ensure(server, config('one'));
  fake.settle();
  const reload = playPod(fake, { code: 1 });

  await assert.rejects(proxy.sync(server, config('bad')), isProxyError(/rejected the configuration.*loading config: no such module/));
  assert.deepEqual(held(object('ConfigMap')), { next: config('bad'), accepted: config('one') });
  assert.equal(at('error').length, 1);

  // The same config on the next pass: no reload, no write, no second error line, and nothing thrown.
  const from = fake.calls.length;
  await proxy.sync(server, config('bad'));
  await proxy.sync(server, config('bad'));
  assert.equal(trail(fake, from).some((entry) => !entry.startsWith('GET') || entry.endsWith('/exec')), false);
  assert.equal(fake.execs.length, 1);
  assert.equal(at('error').length, 1);

  // A config that changed is tried, and after it the refused one would be tried again too.
  reload.code = 0;
  await proxy.sync(server, config('good'));
  assert.deepEqual(held(object('ConfigMap')), { next: config('good'), accepted: config('good') });
  reload.code = 1;
  await assert.rejects(proxy.sync(server, config('bad')), isProxyError(/rejected/));
  assert.deepEqual(held(object('ConfigMap')), { next: config('bad'), accepted: config('good') });
  assert.equal(at('error').length, 2);
});

test('a kubelet that is late, a pod on its way out or a lost connection is a warning and is tried again on the next pass', async (t) => {
  const { fake, proxy, server, object, at } = await setup(t);
  await proxy.ensure(server, config('one'));
  fake.settle();
  const reload = playPod(fake, { code: 75 });

  await proxy.sync(server, config('two'));
  assert.deepEqual(held(object('ConfigMap')), { next: config('two'), accepted: config('one') });
  assert.equal(at('warn').length, 1);

  // The script was ended by the signal that stops the pod.
  reload.code = 143;
  await proxy.sync(server, config('two'));
  fake.exec = (session) => session.drop();
  await proxy.sync(server, config('two'));
  assert.equal(at('warn').length, 3);
  assert.deepEqual(held(object('ConfigMap')), { next: config('two'), accepted: config('one') });

  playPod(fake, reload).code = 0;
  await proxy.sync(server, config('two'));
  assert.deepEqual(held(object('ConfigMap')), { next: config('two'), accepted: config('two') });
  assert.equal(fake.execs.length, 4);
  assert.equal(at('error').length, 0);

  // A reload whose outcome was lost may have been taken. Going back to the accepted config is then a reload too, not "nothing new".
  fake.exec = (session) => session.drop();
  await proxy.sync(server, config('three'));
  playPod(fake);
  assert.equal(await proxy.sync(server, config('two')), true);
  assert.equal(fake.execs.length, 6, 'the pod was told to load the accepted config again');
  assert.equal(await proxy.sync(server, config('two')), true);
  assert.equal(fake.execs.length, 6);
});

test('sync without a pod that serves only writes the ConfigMap', async (t) => {
  const { fake, proxy, server, object, at } = await setup(t);
  await proxy.ensure(server, config('one'));

  // No pod yet.
  let from = fake.calls.length;
  await proxy.sync(server, config('two'));
  assert.deepEqual(trail(fake, from).filter((entry) => !entry.startsWith('GET')), [`PATCH configmaps/${NAME}`]);
  assert.deepEqual(held(object('ConfigMap')), { next: config('two'), accepted: config('one') });

  // A pod that runs but does not listen yet: its Caddy would not answer a reload.
  fake.fault('unready');
  fake.settle();
  assert.equal(fake.all('Pod', NS)[0]?.status.phase, 'Running');
  from = fake.calls.length;
  await proxy.sync(server, config('three'));
  assert.deepEqual(trail(fake, from).filter((entry) => !entry.startsWith('GET')), [`PATCH configmaps/${NAME}`]);
  assert.deepEqual(held(object('ConfigMap')), { next: config('three'), accepted: config('one') });
  assert.equal(fake.execs.length, 0);
  assert.equal(at('error').length + at('warn').length, 0);
});

test('sync puts back a Deployment or a ConfigMap that was deleted', async (t) => {
  const { fake, proxy, server, object } = await setup(t);
  await proxy.ensure(server, config('one'));
  fake.settle();
  playPod(fake);

  fake.remove('Deployment', NS, NAME);
  assert.equal(fake.all('Pod', NS).length, 0);
  await proxy.sync(server, config('one'));
  fake.settle();
  assert.equal(object('Deployment').status.availableReplicas, 1);
  assert.equal(fake.execs.length, 0);

  // Nobody knows what the running Caddy holds once the ConfigMap is gone, so it is told to load the config again.
  fake.remove('ConfigMap', NS, NAME);
  await proxy.sync(server, config('two'));
  assert.deepEqual(held(object('ConfigMap')), { next: config('two'), accepted: config('two') });
  assert.equal(fake.execs.length, 1);
  assert.equal(fake.execs[0]!.command[4], hash(config('two')));
});

test('a config too large for a ConfigMap is refused in clear words before anything is written', async (t) => {
  const { fake, proxy, server, object } = await setup(t);
  // Random text does not compress: about 600 KiB, and the ConfigMap would have to hold it twice.
  const huge = JSON.stringify({ junk: randomBytes(600 * 1024).toString('base64') });
  await assert.rejects(proxy.ensure(server, huge), isProxyError(/too large for a cluster: \d+ KiB compressed, and 450 KiB fit/));
  assert.equal(fake.calls.length, 0);

  await proxy.ensure(server, config('one'));
  const version = object('ConfigMap').metadata.resourceVersion;
  await assert.rejects(proxy.sync(server, huge), isProxyError(/too large/));
  assert.equal(object('ConfigMap').metadata.resourceVersion, version);
});

test('describe reports whether the proxy is available and asks a pod for its version once', async (t) => {
  const { fake, proxy, server } = await setup(t);
  assert.deepEqual(await proxy.describe(server), { running: false, version: null, containerId: null });

  await proxy.ensure(server, config('one'));
  assert.deepEqual(await proxy.describe(server), { running: false, version: null, containerId: null });
  fake.settle();
  playPod(fake);
  assert.deepEqual(await proxy.describe(server), { running: true, version: 'v2.11.9', containerId: null });
  assert.deepEqual(fake.execs[0]!.command, ['caddy', 'version']);
  await proxy.describe(server);
  assert.equal(fake.execs.length, 1);

  // Another pod may run another image.
  fake.remove('Pod', NS, fake.all('Pod', NS)[0]!.metadata.name);
  fake.settle();
  assert.deepEqual(await proxy.describe(server), { running: true, version: 'v2.11.9', containerId: null });
  assert.equal(fake.execs.length, 2);
});

test('state reports the pod, the claim, where the certificates live and the address of the load balancer', async (t) => {
  const { fake, proxy, server, object } = await setup(t);
  assert.deepEqual(await proxy.state(server), { available: false, pod: null, claim: 'none', storage: 'none', address: { ip: null, hostname: null } });

  await proxy.ensure(server, config('one'));
  assert.deepEqual(await proxy.state(server), { available: false, pod: null, claim: 'pending', storage: 'volume', address: { ip: null, hostname: null } });

  fake.settle();
  const state = await proxy.state(server);
  assert.deepEqual({ ...state, pod: null }, { available: true, pod: null, claim: 'bound', storage: 'volume', address: { ip: '203.0.113.10', hostname: null } });
  assert.deepEqual([state.pod?.name, state.pod?.phase, state.pod?.ready, state.pod?.image], [fake.all('Pod', NS)[0]!.metadata.name, 'Running', true, 'caddy:2.11-alpine']);

  // A volume that lives on one node, as the local-path volumes of k3s do.
  fake.put({ kind: 'PersistentVolume', metadata: { name: object('PersistentVolumeClaim', CLAIM).spec.volumeName }, spec: { nodeAffinity: { required: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'kubernetes.io/hostname', operator: 'In', values: ['node-1'] }] }] } } } });
  assert.equal((await proxy.state(server)).storage, 'node');

  // A cloud volume is bound to its zone, and goes wherever the pod goes inside it.
  const zoned = { nodeAffinity: { required: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'topology.kubernetes.io/zone', operator: 'In', values: ['eu-1a'] }] }] } } };
  const pinned = fake.find('PersistentVolume', null, object('PersistentVolumeClaim', CLAIM).spec.volumeName)!.spec;
  fake.put({ kind: 'PersistentVolume', metadata: { name: object('PersistentVolumeClaim', CLAIM).spec.volumeName }, spec: zoned });
  assert.equal((await proxy.state(server)).storage, 'volume');
  fake.put({ kind: 'PersistentVolume', metadata: { name: object('PersistentVolumeClaim', CLAIM).spec.volumeName }, spec: pinned });

  // A cloud load balancer that is known by a name.
  fake.loadBalancer = 'lb-1234.elb.example.com';
  fake.tick();
  assert.deepEqual((await proxy.state(server)).address, { ip: null, hostname: 'lb-1234.elb.example.com' });
  // Two address families: IPv4 is the one generated names and the DNS check can use.
  object('Service').status = { loadBalancer: { ingress: [{ ip: '2001:db8::10' }, { ip: '203.0.113.7' }] } };
  assert.deepEqual((await proxy.state(server)).address, { ip: '203.0.113.7', hostname: null });

  // A pod that was evicted stays listed, here even first; the one that came after it is the proxy.
  fake.fault('unready');
  fake.remove('Pod', NS, state.pod!.name);
  fake.settle();
  const evicted = fake.put({ kind: 'Pod', metadata: { name: 'ploy-proxy-0evicted', namespace: NS, labels: { 'ploy.role': 'proxy' } }, spec: { nodeName: 'node-1', containers: [{ name: 'proxy', image: 'caddy:2.10-alpine' }] }, status: { phase: 'Failed', reason: 'Evicted' } });
  evicted.metadata.creationTimestamp = '2026-01-01T00:00:00Z';
  const later = await proxy.state(server);
  assert.deepEqual([later.available, later.pod?.phase, later.pod?.ready, later.pod?.image], [false, 'Running', false, 'caddy:2.11-alpine']);
});

test('withoutVolume moves a proxy whose claim never got bound to an emptyDir, and ensure leaves it there', async (t) => {
  const { fake, proxy, server, object } = await setup(t);
  await proxy.ensure(server, config('one'));
  // A class that cannot make a volume.
  fake.remove('StorageClass', null, 'local-path');
  fake.settle();
  const stuck = await proxy.state(server);
  assert.deepEqual([stuck.available, stuck.claim, stuck.pod?.phase, stuck.pod?.unschedulable], [false, 'pending', 'Pending', true]);

  await proxy.withoutVolume(server);
  fake.settle();
  assert.equal(fake.find('PersistentVolumeClaim', NS, CLAIM), undefined);
  assert.deepEqual(object('Deployment').spec.template.spec.volumes.at(-1), { name: 'data', emptyDir: {} });
  const moved = await proxy.state(server);
  assert.deepEqual([moved.available, moved.claim, moved.storage, moved.pod?.ready], [true, 'none', 'none', true]);

  // The class is back, and the proxy that runs still keeps what it has: no claim comes back, no pod is replaced.
  fake.put({ kind: 'StorageClass', metadata: { name: 'local-path', annotations: { 'storageclass.kubernetes.io/is-default-class': 'true' } }, provisioner: 'rancher.io/local-path', volumeBindingMode: 'WaitForFirstConsumer' });
  const version = object('Deployment').metadata.resourceVersion;
  await proxy.ensure(server, config('one'));
  assert.equal(fake.find('PersistentVolumeClaim', NS, CLAIM), undefined);
  assert.equal(object('Deployment').metadata.resourceVersion, version);
});

test('run executes a command in the proxy pod', async (t) => {
  const { fake, proxy, server } = await setup(t);
  await assert.rejects(proxy.run(server, ['true']), isProxyError(/not running/));

  await proxy.ensure(server, config('one'));
  fake.settle();
  fake.exec = () => ({ stdout: '2 packets transmitted, 2 packets received\n', stderr: 'ping: warning\n', code: 3 });
  assert.deepEqual(await proxy.run(server, ['ping', '-c', '2', '-W', '2', '10.42.1.1']), { exitCode: 3, stdout: '2 packets transmitted, 2 packets received\n', stderr: 'ping: warning\n' });
  assert.deepEqual([fake.execs[0]!.pod, fake.execs[0]!.command], [fake.all('Pod', NS)[0]!.metadata.name, ['ping', '-c', '2', '-W', '2', '10.42.1.1']]);

  // A command that does not end in time has no exit code.
  fake.exec = (session) => session.stdout('still going');
  assert.deepEqual(await proxy.run(server, ['sleep', '600'], 100), { exitCode: null, stdout: 'still going', stderr: '' });
});

/** A real Caddy binary, when available (`PLOY_TEST_CADDY` or PATH). */
function caddyBinary(): string | null {
  const candidates = [process.env.PLOY_TEST_CADDY, 'caddy'].filter((value): value is string => value !== undefined);
  return candidates.find((candidate) => spawnSync(candidate, ['version']).status === 0) ?? null;
}

function freePort(): Promise<number> {
  return new Promise((done) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => done(typeof address === 'object' && address !== null ? address.port : 0));
    });
  });
}

/** The page the proxy answers `app.test` with; an empty text while nothing listens. */
function page(port: number): Promise<string> {
  return new Promise((done) => {
    const req = request({ host: '127.0.0.1', port, path: '/', headers: { host: 'app.test' }, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => done(body));
    });
    req.on('error', () => done(''));
    req.end();
  });
}

test('a real shell and a real Caddy as the proxy pod: start, reload, a rejected config, and a pod that is replaced', async (t) => {
  const binary = caddyBinary();
  if (binary === null || spawnSync('sh', ['-c', 'command -v gunzip sha256sum cut']).status !== 0) {
    t.skip('caddy binary not available (set PLOY_TEST_CADDY)');
    return;
  }
  const { fake, proxy, server, object } = await setup(t);
  const dir = mkdtempSync(join(tmpdir(), 'ploy-kube-proxy-'));
  for (const name of ['in', 'etc', 'bin']) mkdirSync(join(dir, name));
  if (binary !== 'caddy') symlinkSync(resolve(binary), join(dir, 'bin', 'caddy'));
  // As in the image: Caddy keeps its data and its saved config where the pod mounts `/data` and `/config`.
  const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir };
  const [httpPort, adminPort] = await Promise.all([freePort(), freePort()]);
  const real = (label: string): string => {
    const built = buildCaddyConfig({ acmeEmail: null, httpPort, http3: false, passiveHealth: false, routes: [{ host: 'app.test', https: false, upstreams: [], label }] });
    (built.admin as { listen: string }).listen = `localhost:${adminPort}`;
    return JSON.stringify(built, null, 2);
  };
  const broken = JSON.stringify({ admin: { listen: `localhost:${adminPort}` }, apps: { http: { servers: { x: { listen: [`:${httpPort}`], routes: [{ handle: [{ handler: 'no_such_handler' }] }] } } } } });

  /** The kubelet: the entries of the ConfigMap as files, and the paths of the pod inside the test's directory. */
  const mount = (): void => {
    for (const [name, data] of Object.entries(object('ConfigMap').binaryData as Record<string, string>)) writeFileSync(join(dir, 'in', name), Buffer.from(data, 'base64'));
  };
  const local = (script: string): string => script.replaceAll('/etc/caddy-in', join(dir, 'in')).replaceAll('/etc/caddy/', `${join(dir, 'etc')}/`);
  const start = (): ChildProcess => {
    mount();
    // The kubelet turns `$$` into `$` before it runs a command.
    const [shell, flag, script] = (object('Deployment').spec.template.spec.containers[0].command as string[]).map((part) => part.replaceAll('$$', '$'));
    return spawn(shell!, [flag!, local(script!)], { env, stdio: 'ignore' });
  };
  const serves = async (pattern: RegExp): Promise<void> => {
    let body = '';
    for (let attempt = 0; attempt < 100 && !pattern.test(body); attempt += 1) {
      await new Promise((done) => setTimeout(done, 100));
      body = await page(httpPort);
    }
    assert.match(body, pattern);
  };
  fake.exec = (session) => {
    mount();
    const [shell, flag, script, ...rest] = session.command;
    const result = spawnSync(shell!, [flag!, local(script!), ...rest], { env, encoding: 'utf8' });
    return { stdout: result.stdout, stderr: result.stderr, code: result.status ?? 1 };
  };

  await proxy.ensure(server, real('One'));
  fake.settle();
  let caddy = start();
  t.after(() => {
    caddy.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });
  await serves(/One is not running/);

  await proxy.sync(server, real('Two'));
  assert.match(await page(httpPort), /Two is not running/);
  assert.deepEqual(held(object('ConfigMap')), { next: real('Two'), accepted: real('Two') });

  // Caddy refuses it: the running config keeps serving and stays the accepted one.
  await assert.rejects(proxy.sync(server, broken), isProxyError(/rejected the configuration/));
  assert.match(await page(httpPort), /Two is not running/);
  assert.deepEqual(held(object('ConfigMap')), { next: broken, accepted: real('Two') });

  // A pod that replaces this one finds the refused config as the newest, and starts from the accepted one.
  caddy.kill('SIGTERM');
  await once(caddy, 'exit');
  assert.equal(await page(httpPort), '');
  caddy = start();
  await serves(/Two is not running/);
  assert.equal(readFileSync(join(dir, 'etc', 'ploy.json'), 'utf8'), real('Two'));
});
