/**
 * A cluster as a server, against the fake cluster. The proxy is a stand-in that answers what a test tells it;
 * the machines k3s goes on are directories, played by a stand-in `ssh` on PATH.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parse } from 'yaml';
import { openDatabase } from '../db/database.ts';
import { loadConfig } from '../lib/config.ts';
import { AppError } from '../lib/errors.ts';
import { createLogger, type LogLevel } from '../lib/logger.ts';
import { Secrets } from '../lib/secrets.ts';
import { cpuBusyPercent } from '../metrics/host.ts';
import { EventBus } from '../realtime/bus.ts';
import { ConnectionManager } from '../servers/connections.ts';
import { installationId } from '../servers/standby.ts';
import { createStores } from '../store/index.ts';
import type { ServerRecord } from '../store/servers.ts';
import { KubeClient, KubeError } from './client.ts';
import { KubeClusters, type KubeWaits } from './cluster.ts';
import { startFakeCluster } from './fake.fixture.ts';
import { checkOwner, ownerDeps } from './owner.ts';
import type { KubeProxy } from './proxy.ts';
import type { KubePod } from './types.ts';

type ProxyState = Awaited<ReturnType<KubeProxy['state']>>;

const NO_ADDRESS = { ip: null, hostname: null };
const serving = (over: Partial<ProxyState> = {}): ProxyState => ({ available: true, pod: null, claim: 'bound', storage: 'volume', address: { ip: '203.0.113.10', hostname: null }, ...over });
const starting = (over: Partial<ProxyState> = {}): ProxyState => serving({ available: false, ...over });
/** A pod of the proxy that is two minutes old and not ready. */
const pod = (over: Partial<KubePod> = {}): KubePod => ({
  name: 'ploy-proxy-1',
  uid: 'uid-1',
  node: null,
  phase: 'Pending',
  ready: false,
  startedAt: null,
  createdAt: new Date(Date.now() - 120_000).toISOString(),
  restartCount: 0,
  waiting: null,
  lastExit: null,
  deployment: null,
  unschedulable: false,
  image: 'caddy:2.11-alpine',
  ...over,
});

const refused =
  (code: string, reason: string, text?: RegExp | string) =>
  (error: unknown): boolean =>
    error instanceof AppError && error.code === code && error.params?.reason === reason && (text === undefined || (typeof text === 'string' ? error.message === text : text.test(error.message)));

/** A token that ends `days` from now, and when that is. */
function token(days: number): { text: string; ends: string } {
  const exp = Math.floor(Date.now() / 1000) + days * 86_400;
  return { text: `e30.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.sig`, ends: new Date(exp * 1000).toISOString() };
}

function kubeconfig(server: string, bearer = 'test-token'): string {
  return ['apiVersion: v1', 'kind: Config', 'clusters:', '- name: c', '  cluster:', `    server: ${server}`, 'contexts:', '- name: c', '  context: { cluster: c, user: u }', 'current-context: c', 'users:', '- name: u', '  user:', `    token: ${bearer}`, ''].join('\n');
}

async function setup(t: TestContext, options: { nodes?: number; waits?: Partial<KubeWaits> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-kc-'));
  process.env.PLOY_RUN_DIR = join(dir, 'r');
  const config = loadConfig({}, { dataDir: join(dir, 'data'), kubeAllowLocal: true });
  const lines: { level: LogLevel; line: string }[] = [];
  const logger = createLogger({ level: 'debug', json: true, write: (line, level) => lines.push({ level, line }) });
  const secrets = new Secrets(config.secretKey);
  const stores = createStores(openDatabase(':memory:'), secrets);
  const team = stores.teams.create('Acme');
  const fake = await startFakeCluster({ tickMs: 0, nodes: options.nodes });
  const real = new ConnectionManager(config, stores, secrets, logger);
  const client = new KubeClient(fake.access);
  const invalidated: string[] = [];
  const connections = {
    // A k3s row is reached through a tunnel, which has its own test: here its cluster is the fake, dialled directly.
    kube: async (serverId: string, check = true): Promise<KubeClient> => {
      const server = stores.servers.get(serverId)!;
      if (server.kubeInstall !== 'k3s') return real.kube(serverId, check);
      if (server.kubeconfig === null) throw new AppError('server_unreachable', 'Server has not been verified yet');
      if (check) await checkOwner(client, server, ownerDeps(config, stores));
      return client;
    },
    invalidate: async (serverId: string): Promise<void> => {
      invalidated.push(serverId);
      await real.invalidate(serverId);
    },
    sessionFor: (server: ServerRecord) => real.sessionFor(server),
  };
  const proxy = {
    /** What `state` answers: one after the other, and the last one for ever. */
    states: [serving()],
    withoutVolume: 0,
    /** How a command in the proxy's pod ends, and which ones ran. */
    ping: { exitCode: 0 as number | null, stdout: '', stderr: '' },
    ran: [] as string[][],
  };
  const ensured: string[] = [];
  /** What the dashboards are told while a row is being worked on. */
  const told: string[] = [];
  const bus = new EventBus();
  bus.onTeamEvent(({ event }) => event.type === 'server.updated' && told.push(`${event.status} ${stores.servers.get(event.id)?.statusReason}`));
  const clusters = new KubeClusters({
    stores,
    connections,
    config,
    logger,
    secrets,
    bus,
    proxy: {
      describe: async () => ({ running: true, version: '2.11.2', containerId: null }),
      state: async () => (proxy.states.length > 1 ? proxy.states.shift()! : proxy.states[0]!),
      withoutVolume: async () => {
        proxy.withoutVolume += 1;
        proxy.states = [serving({ claim: 'none', storage: 'none' })];
      },
      run: async (_server, command) => {
        proxy.ran.push(command);
        return proxy.ping;
      },
    },
    ensureProxy: async (serverId) => void ensured.push(serverId),
    waits: { pollMs: 5, nodesMs: 80, storageMs: 80, proxyMs: 150, claimMs: 40, addressMs: 60, pingMs: 60, readyMs: 500, ...options.waits },
  });
  t.after(async () => {
    client.close();
    await real.closeAll();
    await fake.close();
    stores.db.close();
    rmSync(dir, { recursive: true, force: true });
    // Everything these tests make go wrong is expected to go wrong somewhere.
    assert.deepEqual(lines.filter((entry) => entry.level === 'error'), []);
  });
  return {
    dir,
    config,
    stores,
    secrets,
    fake,
    client,
    real,
    connections,
    proxy,
    ensured,
    invalidated,
    told,
    clusters,
    lines,
    row: (server: ServerRecord): ServerRecord => stores.servers.get(server.id)!,
    pasted: (bearer?: string, url = fake.url): ServerRecord => stores.servers.createKube({ teamId: team.id, name: 'cluster', sealedKubeconfig: secrets.seal(kubeconfig(url, bearer), 'kube') }),
    k3s: (host: string): ServerRecord => stores.servers.createK3s({ teamId: team.id, name: 'k3s', host, port: 22, username: 'root', sealedPrivateKey: secrets.seal('KEY', 'ssh'), publicKey: 'ssh-ed25519 AAAA' }),
  };
}

// ---------------------------------------------------------------------------------------------- a cluster by its kubeconfig

test('verify stores what the cluster is, its nodes, its proxy and where its domains point', async (t) => {
  const h = await setup(t);
  const ends = token(200);
  const server = h.pasted(ends.text);
  await h.clusters.verify(server);
  assert.deepEqual(h.row(server).kubeInfo, {
    version: 'v1.37.4+k3s1',
    nodes: [{ name: 'node-1', ready: true, controlPlane: true, arch: 'amd64', cpus: 4, memoryBytes: 8145440 * 1024, address: '10.0.0.1', version: 'v1.37.4+k3s1' }],
    address: '203.0.113.10',
    issue: null,
    issueDetail: null,
    metrics: true,
    storage: 'volume',
    expiresAt: ends.ends,
  });
  assert.deepEqual(h.row(server).proxyInfo, { running: true, version: '2.11.2', containerId: null });
  assert.equal(h.row(server).publicIp, '203.0.113.10');
  assert.equal(h.row(server).status, 'pending', 'the caller makes it ready');
  assert.deepEqual(h.ensured, [server.id]);
  assert.deepEqual(h.invalidated, [server.id], 'dialled again: the kubeconfig may be a new one');

  // A load balancer known by a name: domains get a CNAME, and there is no IPv4 to make names from.
  h.proxy.states = [serving({ address: { ip: null, hostname: 'lb.example.com' } })];
  h.fake.metrics = false;
  await h.clusters.verify(h.row(server));
  assert.deepEqual([h.row(server).kubeInfo?.address, h.row(server).kubeInfo?.issue, h.row(server).publicIp], ['lb.example.com', null, null]);
  assert.equal(h.row(server).kubeInfo?.metrics, false);

  // No address in time: the cluster works, and says what is missing.
  h.proxy.states = [serving({ address: NO_ADDRESS })];
  h.fake.put({ kind: 'Service', metadata: { name: 'db', namespace: 'default' }, spec: { type: 'LoadBalancer', ports: [{ port: 5432 }] } });
  h.fake.put({ kind: 'Service', metadata: { name: 'web', namespace: 'default' }, spec: { type: 'ClusterIP', ports: [{ port: 80 }] } });
  h.fake.put({ kind: 'Service', metadata: { name: 'ploy-proxy', namespace: 'torexploy' }, spec: { type: 'LoadBalancer', ports: [{ port: 80 }, { port: 443 }] } });
  await h.clusters.verify(h.row(server));
  assert.deepEqual([h.row(server).kubeInfo?.address, h.row(server).kubeInfo?.issue, h.row(server).kubeInfo?.issueDetail, h.row(server).publicIp], [null, 'kube_no_address', null, null]);
  // Somebody else's load balancer holds the ports.
  h.fake.put({ kind: 'Service', metadata: { name: 'traefik', namespace: 'kube-system' }, spec: { type: 'LoadBalancer', ports: [{ port: 80 }, { port: 443 }] } });
  await h.clusters.verify(h.row(server));
  assert.deepEqual([h.row(server).kubeInfo?.issue, h.row(server).kubeInfo?.issueDetail], ['kube_ports_taken', 'kube-system/traefik']);

  // An address that comes a little after the proxy serves.
  h.proxy.states = [serving({ address: NO_ADDRESS }), serving({ address: NO_ADDRESS }), serving()];
  await h.clusters.verify(h.row(server));
  assert.deepEqual([h.row(server).kubeInfo?.address, h.row(server).kubeInfo?.issue, h.row(server).kubeInfo?.issueDetail, h.row(server).publicIp], ['203.0.113.10', null, null, '203.0.113.10']);

  // An address set by hand wins over what the cluster reports.
  h.stores.servers.setKubeAddress(server.id, '198.51.100.7');
  await h.clusters.verify(h.row(server));
  assert.deepEqual([h.row(server).kubeInfo?.address, h.row(server).publicIp], ['203.0.113.10', '198.51.100.7']);
  assert.ok(!h.lines.some((entry) => entry.line.includes(ends.text)), 'the token is in no log line');
});

test('verify refuses a cluster before it writes anything into it, in its own words', async (t) => {
  const h = await setup(t);
  const server = h.pasted();
  const verify = (): Promise<void> => h.clusters.verify(h.row(server));

  h.fake.allowed = false;
  await assert.rejects(verify(), refused('server_unreachable', 'kube_forbidden'));
  h.fake.allowed = true;

  // Something that is not Kubernetes answers there.
  let other = true;
  h.fake.on('GET', '/version', () => (other ? { status: 200, body: { server: 'nginx' } } : undefined));
  await assert.rejects(verify(), refused('bad_request', 'kube_api', /does not answer as a Kubernetes API/));
  other = false;

  // What the API says could quote what the cluster holds.
  h.fake.failNext('/api/v1/nodes', 500, { message: 'etcdserver: leader changed at 10.9.8.7' });
  await assert.rejects(verify(), refused('bad_request', 'kube_api', 'The cluster refused a request'));

  const node = h.fake.find('Node', null, 'node-1')!;
  node.status.conditions[0].status = 'False';
  await assert.rejects(verify(), refused('server_unreachable', 'kube_starting'));
  h.fake.remove('Node', null, 'node-1');
  await assert.rejects(verify(), refused('server_unreachable', 'kube_starting'), 'a cluster without a node is not ready either');

  h.fake.token = 'another';
  await assert.rejects(verify(), refused('server_unreachable', 'kube_unauthorized', 'The cluster did not accept the credentials'));
  await assert.rejects(h.clusters.verify(h.pasted(undefined, 'http://127.0.0.1:9')), refused('server_unreachable', 'kube_unreachable', 'The cluster did not answer'));

  assert.deepEqual(h.ensured, []);
  assert.deepEqual(h.fake.calls.filter((call) => call.method !== 'GET' && !call.path.endsWith('/selfsubjectaccessreviews')), []);
  assert.equal(h.row(server).kubeInfo, null);
});

test('verify waits for the proxy: a pod that cannot start ends the wait, a claim nobody binds is given up', async (t) => {
  const h = await setup(t);
  const server = h.pasted();
  const verify = (): Promise<void> => h.clusters.verify(h.row(server));

  // The image is not there: waiting longer does not bring it.
  h.proxy.states = [starting({ pod: pod({ waiting: 'ImagePullBackOff' }) })];
  await assert.rejects(verify(), refused('server_unreachable', 'kube_proxy', 'The image caddy:2.11-alpine could not be pulled (ImagePullBackOff)'));
  assert.deepEqual([h.row(server).status, h.row(server).statusReason], ['connecting', 'kube_starting'], 'the row says what it waits for');
  assert.deepEqual(h.told, ['connecting kube_starting'], 'and the dashboards hear of it');
  assert.equal(h.row(server).kubeInfo, null);

  // Nothing wrong to be seen, and still not serving when the time is up.
  h.proxy.states = [starting({ pod: pod() })];
  const before = Date.now();
  await assert.rejects(verify(), refused('server_unreachable', 'kube_proxy', 'The proxy did not start in the cluster'));
  assert.ok(Date.now() - before >= 150);

  // A pod that waits for its volume is not what is wrong: the claim is, and the proxy goes on without one.
  h.proxy.states = [starting({ claim: 'pending', pod: pod({ unschedulable: true }) })];
  await verify();
  assert.equal(h.proxy.withoutVolume, 1);
  assert.equal(h.row(server).kubeInfo?.storage, 'none');

  // A proxy that takes a moment to start is no failure.
  h.proxy.states = [starting(), starting({ pod: pod() }), serving({ storage: 'node' })];
  await verify();
  assert.equal(h.row(server).kubeInfo?.storage, 'node');
  assert.equal(h.proxy.withoutVolume, 1);
});

test('a ready cluster is looked at again: what changed is stored, and whether its address did is told', async (t) => {
  const h = await setup(t, { nodes: 2, waits: { readyMs: 80 } });
  const server = h.pasted(token(30).text);
  await h.clusters.verify(server);
  const { servers } = h.stores;
  const stored: string[] = [];
  const [info, proxyInfo, publicIp] = [servers.setKubeInfo.bind(servers), servers.setProxyInfo.bind(servers), servers.setPublicIp.bind(servers)];
  servers.setKubeInfo = (id, value) => (stored.push('kubeInfo'), info(id, value));
  servers.setProxyInfo = (id, value) => (stored.push('proxyInfo'), proxyInfo(id, value));
  servers.setPublicIp = (id, value) => (stored.push('publicIp'), publicIp(id, value));

  // Credentials of a pasted cluster that end soon are the operator's to replace.
  assert.deepEqual(await h.clusters.observe(h.row(server)), { addressChanged: false, expiring: false });
  assert.deepEqual(stored, [], 'nothing changed, nothing written');

  h.proxy.states = [serving({ address: { ip: '203.0.113.99', hostname: null } })];
  h.fake.find('Node', null, 'node-2')!.status.conditions[0].status = 'False';
  h.fake.addNode('node-3', { arch: 'arm64', cpus: 2 });
  assert.deepEqual(await h.clusters.observe(h.row(server)), { addressChanged: true, expiring: false });
  assert.deepEqual(stored, ['kubeInfo', 'publicIp']);
  assert.equal(h.row(server).publicIp, '203.0.113.99');
  assert.equal(h.row(server).kubeInfo?.address, '203.0.113.99');
  assert.deepEqual(h.row(server).kubeInfo?.nodes.map((node) => [node.name, node.ready, node.arch, node.cpus]), [['node-1', true, 'amd64', 4], ['node-2', false, 'amd64', 4], ['node-3', true, 'arm64', 2]]);
  assert.deepEqual(await h.clusters.observe(h.row(server)), { addressChanged: false, expiring: false });

  // Its load: what the nodes that report use, out of what those nodes have.
  h.fake.usage.node = (node) => ({ 'node-1': { cpu: '1500m', memory: '2Gi' }, 'node-3': { cpu: '1500m', memory: '1Gi' } })[node.metadata.name] ?? null;
  const first = await h.clusters.hostReading(h.row(server));
  await sleep(20);
  const second = await h.clusters.hostReading(h.row(server));
  assert.ok(first !== null && second !== null);
  assert.equal(Math.round(cpuBusyPercent(first.cpu!, second.cpu!)), 50, '3 of 6 cores');
  assert.equal(second.memTotal, 2 * 8145440 * 1024);
  assert.equal(second.memAvailable, second.memTotal - 3 * 2 ** 30);
  assert.deepEqual([second.diskTotal, second.diskUsed], [0, 0]);
  h.fake.usage.node = (node) => (node.metadata.name === 'node-1' ? { cpu: '1', memory: '1Gi' } : null);
  await sleep(20);
  const third = await h.clusters.hostReading(h.row(server));
  assert.equal(Math.round(cpuBusyPercent(second.cpu!, third!.cpu!)), 25, '1 of the 4 cores of the one node that reports');
  // No metrics API, no reading; and none is asked for where the row says there is none.
  h.fake.metrics = false;
  assert.equal(await h.clusters.hostReading(h.row(server)), null);
  const asked = h.fake.calls.length;
  assert.equal(await h.clusters.hostReading({ ...h.row(server), kubeInfo: { ...h.row(server).kubeInfo!, metrics: false } }), null);
  assert.equal(h.fake.calls.length, asked);

  // One machine that is switched off (node-2 here) does not take the cluster with it: verified again, it is not left waiting.
  await h.clusters.verify(h.row(server));
});

test('the agent of a machine that joined long ago is started again by a pod on that machine, one that failed is left alone for a while, and the server never', async (t) => {
  const h = await setup(t, { nodes: 3, waits: { agentMs: 200 } });
  const { fake } = h;
  const server = h.k3s('192.0.2.10');
  fake.put({ kind: 'Namespace', metadata: { name: 'torexploy' } });
  const long = new Date(Date.now() - 300 * 24 * 3_600_000).toISOString();
  const node = (name: string) => fake.find('Node', null, name)!;
  const started = (name: string): string | undefined => node(name).metadata.annotations?.['ploy.agent-started'];
  const pods = () => fake.all('Pod', 'torexploy').filter((pod) => pod.metadata.labels?.['ploy.role'] === 'agent-renew');
  const seen: { node: unknown; command: string[]; privileged: unknown; hostPID: unknown }[] = [];
  let ends = 'Succeeded';
  // The cluster runs the pod to its end as soon as it is looked at.
  fake.on('GET', /\/namespaces\/torexploy\/pods\/ploy-renew-/, () => {
    for (const pod of pods()) {
      if (pod.status?.phase !== ends) seen.push({ node: pod.spec.nodeName, command: pod.spec.containers[0].command, privileged: pod.spec.containers[0].securityContext?.privileged, hostPID: pod.spec.hostPID });
      pod.status = { ...pod.status, phase: ends };
    }
    return undefined;
  });

  // Machines that joined a moment ago: nothing to do.
  await h.clusters.renewAgents(server, h.client);
  assert.deepEqual([seen.length, pods().length], [0, 0]);

  // The server (node-1) and a machine that joined 300 days ago; node-3 is as old but switched off.
  for (const name of ['node-1', 'node-2', 'node-3']) node(name).metadata.creationTimestamp = long;
  node('node-3').status.conditions[0].status = 'False';
  await h.clusters.renewAgents(server, h.client);
  assert.deepEqual(seen.map((entry) => entry.node), ['node-2'], 'never the server, whose k3s the panel restarts over SSH, and not a machine that is off');
  assert.deepEqual([seen[0]!.privileged, seen[0]!.hostPID], [true, true]);
  assert.deepEqual(seen[0]!.command.slice(0, 7), ['nsenter', '-t', '1', '-m', '-u', '-i', '-n']);
  assert.match(seen[0]!.command.at(-1)!, /systemctl restart k3s-agent/);
  assert.ok(Date.now() - Date.parse(started('node-2')!) < 5_000, 'when it was done is kept on the node itself');
  assert.equal(pods().length, 0, 'the pod is removed');
  await h.clusters.renewAgents(server, h.client);
  assert.equal(seen.length, 1, 'not again for most of a year');

  // A time written on the node asks for it: that is how it is done by hand, and how it is tried out.
  node('node-2').metadata.annotations!['ploy.agent-started'] = long;
  ends = 'Failed';
  await h.clusters.renewAgents(server, h.client);
  assert.equal(seen.length, 2);
  assert.equal(started('node-2'), long, 'a restart that failed is not written down as done');
  assert.equal(pods().length, 0);
  ends = 'Succeeded';
  await h.clusters.renewAgents(server, h.client);
  assert.equal(seen.length, 2, 'and is not tried again at every look');
});

test('alive tells a cluster that answers from one that does not and from one that no longer lets the panel in', async (t) => {
  const h = await setup(t, { waits: { readyMs: 80 } });
  const server = h.pasted();
  const alive = (): Promise<string> => h.clusters.alive(h.row(server));
  assert.equal(await alive(), 'yes');

  h.fake.failNext('/readyz', 500);
  assert.equal(await alive(), 'no');
  h.fake.delayMs = 300;
  assert.equal(await alive(), 'no', 'an API that takes too long is not there');
  h.fake.delayMs = 0;

  h.fake.failNext('/readyz', 403);
  assert.equal(await alive(), 'unauthorized');
  h.fake.token = 'another';
  assert.equal(await alive(), 'unauthorized');
  h.fake.token = null;
  // A token that ended: the kubeconfig is not opened any more.
  h.stores.servers.setKubeconfig(server.id, h.secrets.seal(kubeconfig(h.fake.url, token(-1).text), 'kube'));
  await h.real.invalidate(server.id);
  assert.equal(await alive(), 'unauthorized');
  // A client certificate that ended shows in the handshake.
  const k3s = h.k3s('192.0.2.10');
  h.stores.servers.setKubeconfig(k3s.id, 'sealed');
  const kube = h.connections.kube;
  h.connections.kube = async () => {
    throw new KubeError('server_unreachable', 'The cluster did not answer', 'kube_unreachable', 502, Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }));
  };
  assert.equal(await h.clusters.alive(h.row(k3s)), 'unauthorized');
  h.connections.kube = kube;
  assert.equal(await h.clusters.alive(h.row(k3s)), 'yes');

  // Somebody else's mark on it is not "offline": it is said.
  h.stores.servers.setKubeconfig(server.id, h.secrets.seal(kubeconfig(h.fake.url), 'kube'));
  await h.real.invalidate(server.id);
  assert.equal(await alive(), 'yes');
  h.fake.put({ kind: 'Namespace', metadata: { name: 'torexploy', annotations: { 'ploy.installation': 'another-panel', 'ploy.server': 'srv_theirs' } } });
  await assert.rejects(alive(), refused('conflict', 'kube_other_panel'));
  assert.deepEqual(h.lines.filter((entry) => entry.level === 'warn'), [], 'a cluster that is down is what the check is for');
});

test('a cluster is taken over on purpose only, and what the platform put into it goes with its row', async (t) => {
  const h = await setup(t);
  const server = h.pasted();
  const namespaces = (): string[] => h.fake.all('Namespace').map((entry) => entry.metadata.name);
  h.fake.put({ kind: 'Namespace', metadata: { name: 'torexploy', labels: { 'ploy.managed': 'true' }, annotations: { 'ploy.installation': 'another-panel', 'ploy.server': 'srv_theirs' } } });
  h.fake.put({ kind: 'Namespace', metadata: { name: 'ploy-abc123', labels: { 'ploy.managed': 'true' } } });
  h.fake.put({ kind: 'ConfigMap', metadata: { name: 'theirs', namespace: 'ploy-abc123' }, data: { a: 'b' } });

  // Another panel's cluster: not verified, and not cleaned.
  await assert.rejects(h.clusters.verify(server), refused('conflict', 'kube_other_panel'));
  assert.equal(await h.clusters.cleanup(server), false);
  assert.deepEqual(namespaces(), ['default', 'kube-system', 'ploy-abc123', 'torexploy']);
  assert.deepEqual(h.ensured, []);

  // A take-over that fails leaves the next one who asks to the check.
  h.fake.failNext('/api/v1/namespaces/torexploy', 500, { method: 'PATCH' });
  await assert.rejects(h.clusters.takeOver(server), refused('bad_request', 'kube_api', 'The cluster refused a request'));
  await assert.rejects(h.real.kube(server.id), refused('conflict', 'kube_other_panel'));

  await h.clusters.takeOver(server);
  const mark = h.fake.find('Namespace', null, 'torexploy')!.metadata;
  assert.deepEqual(mark.annotations, { 'ploy.installation': installationId(h.config.dataDir), 'ploy.server': server.id });
  assert.equal(mark.labels?.['ploy.managed'], 'true');
  await h.clusters.verify(server);
  assert.deepEqual(h.ensured, [server.id]);

  // A cluster that does not answer is left as it is, and the row can still go.
  h.fake.failNext('/api/v1/namespaces', 500);
  assert.equal(await h.clusters.cleanup(server), false);
  assert.equal(await h.clusters.cleanup(server), true);
  assert.deepEqual(namespaces(), ['default', 'kube-system'], 'only what carries the platform\'s label');
  assert.equal(h.fake.all('ConfigMap').length, 0);
  assert.equal(h.lines.filter((entry) => entry.level === 'warn').length, 2, 'each cluster that was left is told once');
});

// ---------------------------------------------------------------------------------------------- k3s on a machine

/** A stand-in `ssh`: `user@host` is the directory `machines/<host>`, and what runs there sees that directory as its root. */
const SSH = (dir: string): string => String.raw`#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
if (args.includes('-O')) process.exit(0);
const at = args.indexOf('--');
const host = args[at - 1].split('@')[1];
const root = dir + '/machines/' + host;
const refuse = (text) => { process.stderr.write(text + '\n'); process.exit(255); };
let stdin = '';
process.stdin.setEncoding('utf8').on('data', (chunk) => { stdin += chunk; }).on('end', () => {
  appendFileSync(dir + '/calls', JSON.stringify({ host, args, stdin }) + '\n');
  if (!existsSync(root)) refuse('ssh: connect to host ' + host + ' port 22: Connection refused');
  if (existsSync(root + '/password')) {
    const given = process.env.SSH_ASKPASS_REQUIRE === 'force' ? spawnSync(process.env.SSH_ASKPASS, ['Password:'], { encoding: 'utf8' }).stdout.trim() : '';
    if (given !== readFileSync(root + '/password', 'utf8')) refuse('root@' + host + ': Permission denied (publickey,password).');
  }
  const known = args.find((arg) => arg.startsWith('UserKnownHostsFile=')).slice(19);
  if (!existsSync(known)) {
    if (!args.includes('StrictHostKeyChecking=accept-new')) refuse('Host key verification failed.');
    writeFileSync(known, host + ' ' + readFileSync(dir + '/hostkey.pub', 'utf8'));
  }
  const there = (text) => text.replace(/(?<![\w.:\/])\/(etc|var|usr\/local|opt|proc|sys|sbin)\//g, root + '/$1/');
  const done = spawnSync('/bin/sh', ['-c', there(args[at + 1])], { input: there(stdin), env: { PATH: root + '/bin', ROOT: root, TMPDIR: root }, stdio: ['pipe', 'inherit', 'inherit'] });
  process.exit(done.status ?? 1);
});
`;

const sh = (...lines: string[]): string => ['#!/bin/sh', ...lines, ''].join('\n');
/** The real tools the scripts use, and nothing else of this computer. */
const TOOLS = ['sh', 'true', 'cat', 'awk', 'grep', 'head', 'mkdir', 'mktemp', 'rm', 'sleep', 'chmod', 'cp', 'env', 'sort'];
/** What a machine is asked about itself: each answers from a file a test writes. */
const COMMANDS: Record<string, string> = {
  id: sh('cat "$ROOT/uid"'),
  uname: sh('cat "$ROOT/arch"'),
  hostname: sh('cat "$ROOT/hostname"'),
  modprobe: sh('exit 0'),
  docker: sh('cat "$ROOT/containers" 2>/dev/null', 'exit 0'),
  ufw: sh('cat "$ROOT/ufw" 2>/dev/null', 'exit 0'),
  ss: sh('cat "$ROOT/listening" 2>/dev/null', 'exit 0'),
  sudo: sh('if [ -e "$ROOT/nosudo" ]; then echo "sudo: a password is required" >&2; exit 1; fi', 'echo "sudo $*" >> "$ROOT/log"', 'shift', 'exec "$@"'),
  systemctl: sh('echo "systemctl $*" >> "$ROOT/log"', 'if [ "$*" = "restart k3s" ] && [ -e "$ROOT/renewed.yaml" ]; then cp "$ROOT/renewed.yaml" "$ROOT/etc/rancher/k3s/k3s.yaml"; fi'),
  curl: sh(
    'echo "curl $*" >> "$ROOT/log"',
    // The server of the cluster, asked whether it can be reached at all.
    'case "$*" in *:6443/ping*) [ ! -e "$ROOT/cutoff" ]; exit ;; esac',
    'case "$(cat "$ROOT/download" 2>/dev/null)" in',
    '  fails) echo "curl: (22) The requested URL returned error: 503" >&2; exit 22 ;;',
    '  empty) : > "$4"; exit 0 ;;',
    'esac',
    'cp "$ROOT/installer" "$4"',
  ),
};
/** What get.k3s.io serves here: it records what it was run with and leaves the files k3s leaves. */
const INSTALLER = sh(
  `env | grep -E '^(INSTALL_K3S|K3S)_' | sort > "$ROOT/installed"`,
  'if [ -e "$ROOT/broken" ]; then echo "[ERROR]  no space left on device" >&2; exit 1; fi',
  'mkdir -p "$ROOT/usr/local/bin"',
  'cp "$ROOT/bin/modprobe" "$ROOT/usr/local/bin/k3s"',
  'if [ -n "$K3S_URL" ]; then',
  '  cp "$ROOT/uninstall" "$ROOT/usr/local/bin/k3s-agent-uninstall.sh"',
  '  echo "[INFO]  systemd: Starting k3s-agent"',
  'else',
  '  mkdir -p "$ROOT/etc/systemd/system" "$ROOT/var/lib/rancher/k3s/server"',
  '  : > "$ROOT/etc/systemd/system/k3s.service"',
  '  cp "$ROOT/kubeconfig.yaml" "$ROOT/etc/rancher/k3s/k3s.yaml"',
  `  echo "K10abc::node:$(awk '/^agent-token:/ {print $2}' "$ROOT/etc/rancher/k3s/config.yaml")" > "$ROOT/var/lib/rancher/k3s/server/agent-token"`,
  '  echo "[INFO]  systemd: Starting k3s"',
  'fi',
);
const UNINSTALL = sh('echo uninstalled >> "$ROOT/log"', 'rm -f "$ROOT/usr/local/bin/k3s"');

function machines(t: TestContext, dir: string) {
  mkdirSync(join(dir, 'bin'));
  // A real key, so that what is recorded of the machine has a fingerprint.
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, 'hostkey')]);
  writeFileSync(join(dir, 'bin', 'ssh'), SSH(dir), { mode: 0o755 });
  // Written once and linked into every machine: macOS checks each new program the first time it runs, a second a machine.
  mkdirSync(join(dir, 'commands'));
  for (const [name, body] of Object.entries(COMMANDS)) writeFileSync(join(dir, 'commands', name), body, { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = [join(dir, 'bin'), previous].join(delimiter);
  t.after(() => {
    process.env.PATH = previous;
  });
  const root = (host: string): string => join(dir, 'machines', host);
  /** Writes files of a machine; null takes one away. */
  const put = (host: string, files: Record<string, string | null>): void => {
    for (const [name, content] of Object.entries(files)) {
      const path = join(root(host), name);
      rmSync(path, { recursive: true, force: true });
      if (content === null) continue;
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, { mode: 0o755 });
    }
  };
  /** A machine k3s can go on: root, 4 GB, x86_64, systemd, curl, WireGuard, and nothing else on it. */
  const fresh = (host: string, files: Record<string, string | null> = {}): void => {
    rmSync(root(host), { recursive: true, force: true });
    mkdirSync(join(root(host), 'sys/module/wireguard'), { recursive: true });
    mkdirSync(join(root(host), 'bin'));
    for (const tool of TOOLS) symlinkSync(['/bin', '/usr/bin'].map((at) => join(at, tool)).find((path) => existsSync(path))!, join(root(host), 'bin', tool));
    for (const name of Object.keys(COMMANDS)) symlinkSync(join(dir, 'commands', name), join(root(host), 'bin', name));
    put(host, { uid: '0\n', arch: 'x86_64\n', hostname: 'machine\n', 'proc/meminfo': 'MemTotal:        4018328 kB\n', installer: INSTALLER, uninstall: UNINSTALL, ...files });
  };
  const read = (host: string, name: string): string | null => (existsSync(join(root(host), name)) ? readFileSync(join(root(host), name), 'utf8') : null);
  /** Every `ssh` that ran: where to, its command line, and what it was fed. */
  const calls = (): { host: string; args: string[]; stdin: string }[] =>
    existsSync(join(dir, 'calls'))
      ? readFileSync(join(dir, 'calls'), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { host: string; args: string[]; stdin: string })
      : [];
  return { root, put, fresh, read, calls };
}

const MAIN = '192.0.2.10';

test('k3s is installed on a machine that can take it, and a cluster the platform installed is verified from that machine', async (t) => {
  const h = await setup(t);
  const m = machines(t, h.dir);
  const server = h.k3s(MAIN);
  const install = (): Promise<{ ok: boolean; output: string }> => h.clusters.install(h.row(server));
  const state = (): (string | null)[] => [h.row(server).status, h.row(server).statusReason];
  /** The kubeconfig k3s writes on the machine, with credentials that end in so many days. */
  const [long, soon, renewed] = [token(300), token(30), token(365)];
  const onMachine = (bearer: { text: string }): string => kubeconfig('https://127.0.0.1:6443', bearer.text);

  await assert.rejects(h.clusters.install(h.pasted()), refused('bad_request', 'kubernetes'));
  // Nothing answers at that address.
  assert.deepEqual(await install(), { ok: false, output: 'Connection refused. Is SSH running on that port?' });
  assert.deepEqual(state(), ['error', 'ssh_refused']);
  assert.deepEqual(h.told, ['connecting k3s_installing', 'error ssh_refused'], 'the dashboards hear of both');

  const refusals: [Record<string, string | null>, string, RegExp][] = [
    [{ uid: '1000\n', nosudo: '' }, 'sudo_required', /sudo without a password/],
    [{ 'bin/systemctl': null }, 'k3s_unsupported', /systemd or OpenRC/],
    [{ 'bin/curl': null }, 'k3s_unsupported', /curl or wget/],
    [{ arch: 'armv7l\n' }, 'k3s_unsupported', /armv7l/],
    [{ 'sys/module/wireguard': null }, 'k3s_unsupported', /WireGuard/],
    [{ 'proc/meminfo': 'MemTotal:        1009000 kB\n' }, 'k3s_too_small', /2 GB/],
    [{ containers: 'f3a9c1d2e4b5\n' }, 'k3s_machine_in_use', /Docker server/],
    [{ listening: 'LISTEN 0 511 0.0.0.0:443 0.0.0.0:*\n' }, 'k3s_machine_in_use', /Port 80 or 443/],
    [{ ufw: 'Status: active\n' }, 'k3s_firewall', /ufw allow from 10\.42\.0\.0\/16 to any/],
  ];
  for (const [files, reason, text] of refusals) {
    m.fresh(MAIN, files);
    const answer = await install();
    assert.equal(answer.ok, false, reason);
    assert.match(answer.output, text);
    assert.deepEqual(state(), ['error', reason]);
    assert.equal(h.row(server).statusMessage, answer.output);
    assert.equal(m.read(MAIN, 'log')?.includes('curl') ?? false, false, `${reason}: nothing was downloaded`);
  }
  assert.ok(h.row(server).hostKeyFingerprint?.startsWith('SHA256:'), 'the host key is recorded on first contact');

  // A firewall that lets the cluster's networks through is no reason. A download that brings nothing is not run.
  m.fresh(MAIN, { uid: '1000\n', ufw: 'Status: active\n\nAnywhere ALLOW 10.42.0.0/16\n', download: 'empty', 'kubeconfig.yaml': onMachine(long) });
  assert.deepEqual(await install(), { ok: false, output: 'The k3s installer failed' });
  assert.deepEqual(state(), ['error', 'k3s_install_failed']);
  assert.equal(m.read(MAIN, 'installed'), null);
  const written = m.read(MAIN, 'etc/rancher/k3s/config.yaml')!;
  const settings = parse(written) as Record<string, unknown>;
  assert.match(String(settings['agent-token']), /^[0-9a-f]{64}$/);
  assert.deepEqual(settings, { disable: ['traefik'], 'tls-san': [MAIN], 'flannel-backend': 'wireguard-native', 'agent-token': settings['agent-token'], 'kubelet-arg': ['pod-max-pids=4096'] });
  assert.equal(statSync(join(m.root(MAIN), 'etc/rancher/k3s/config.yaml')).mode & 0o777, 0o600);

  // An installer that fails says why in its own last lines.
  m.put(MAIN, { download: null, broken: '' });
  const failed = await install();
  assert.equal(failed.ok, false);
  assert.match(failed.output, /no space left on device/);
  assert.deepEqual(state(), ['error', 'k3s_install_failed']);

  m.put(MAIN, { broken: null });
  const done = await install();
  assert.equal(done.ok, true, done.output);
  assert.match(done.output, /Starting k3s/);
  assert.equal(m.read(MAIN, 'installed'), 'INSTALL_K3S_VERSION=v1.37.4+k3s1\n');
  assert.equal(m.read(MAIN, 'etc/rancher/k3s/config.yaml'), written, 'the config of an earlier attempt is kept, and its token with it');
  assert.match(m.read(MAIN, 'log')!, /^sudo -n sh -s$/m, 'an account that is not root goes through sudo');
  assert.deepEqual(state(), ['connecting', 'k3s_installing'], 'installed is not ready: the caller verifies');

  // Verified from the machine: its kubeconfig is read there and kept sealed, and domains point at the machine.
  await h.clusters.verify(h.row(server));
  assert.equal(h.secrets.open(h.row(server).kubeconfig!, 'kube'), onMachine(long));
  assert.equal(h.row(server).kubeInfo?.expiresAt, long.ends);
  assert.deepEqual([h.row(server).publicIp, h.row(server).kubeInfo?.address], [MAIN, '203.0.113.10']);
  assert.deepEqual(h.ensured, [server.id]);
  assert.equal(m.read(MAIN, 'log')!.includes('systemctl restart'), false);
  assert.deepEqual(await h.clusters.observe(h.row(server)), { addressChanged: false, expiring: false });

  // Credentials that end within 60 days: k3s renews them when it starts, so it is restarted once and read again.
  m.put(MAIN, { 'etc/rancher/k3s/k3s.yaml': onMachine(soon), 'renewed.yaml': onMachine(renewed) });
  await h.clusters.verify(h.row(server));
  assert.equal(m.read(MAIN, 'log')!.match(/systemctl restart k3s/g)?.length, 1);
  assert.equal(h.row(server).kubeInfo?.expiresAt, renewed.ends);
  // A restart that renewed nothing: the cluster still works, and the next look says so again.
  m.put(MAIN, { 'etc/rancher/k3s/k3s.yaml': onMachine(soon), 'renewed.yaml': null });
  await h.clusters.verify(h.row(server));
  assert.equal(h.row(server).kubeInfo?.expiresAt, soon.ends);
  assert.deepEqual(await h.clusters.observe(h.row(server)), { addressChanged: false, expiring: true });

  m.put(MAIN, { nosudo: '' });
  await assert.rejects(h.clusters.verify(h.row(server)), refused('server_unreachable', 'sudo_required'));
  m.put(MAIN, { nosudo: null, 'etc/systemd/system/k3s.service': null });
  await assert.rejects(h.clusters.verify(h.row(server)), refused('server_unreachable', 'k3s_missing', 'k3s is not installed on this machine'));

  assert.deepEqual(readdirSync(join(h.dir, 'r')).filter((name) => name.startsWith('ssh-')), [], 'no session outlives what it was opened for');
  for (const secret of [String(settings['agent-token']), long.text, soon.text, renewed.text]) {
    assert.ok(!h.lines.some((entry) => entry.line.includes(secret)), 'no secret in a log line');
    assert.ok(!m.calls().some((call) => call.args.join(' ').includes(secret)), 'and none on a command line');
  }
});

test('a machine joins a k3s cluster once pods on it can be reached, and a node that is gone is taken out', async (t) => {
  const h = await setup(t);
  const m = machines(t, h.dir);
  m.fresh(MAIN, { 'kubeconfig.yaml': kubeconfig('https://127.0.0.1:6443', token(300).text) });
  const server = h.k3s(MAIN);
  assert.equal((await h.clusters.install(server)).ok, true);
  await h.clusters.verify(h.row(server));
  const agentToken = m.read(MAIN, 'var/lib/rancher/k3s/server/agent-token')!.trim();
  assert.match(agentToken, /^K10abc::node:[0-9a-f]{64}$/);

  const PASSWORD = 'correct horse battery';
  const join_ = (host: string, password = PASSWORD) => h.clusters.addNode(h.row(server), { host, auth: { method: 'password', password } });
  const nodeOf = (host: string): string => /^K3S_NODE_NAME=(.+)$/m.exec(m.read(host, 'installed') ?? '')?.[1] ?? '';
  /** By name, as the API lists them: the names of the workers end in something random. */
  const nodes = (): string[] => h.row(server).kubeInfo!.nodes.map((node) => node.name);
  const sorted = (...names: string[]): string[] => names.sort();
  // The agent that was installed joins: its Node is there once somebody asks for it.
  let joining = '';
  h.fake.on('GET', /^\/api\/v1\/nodes\/[^/]+$/, (call) => {
    const name = call.path.split('/').pop()!;
    if (name === nodeOf(joining) && m.read(joining, 'usr/local/bin/k3s') !== null && m.read(joining, 'silent') === null && h.fake.find('Node', null, name) === undefined) h.fake.addNode(name);
    return undefined;
  });
  const worker = (host: string, files: Record<string, string | null> = {}): string => {
    m.fresh(host, { password: PASSWORD, hostname: 'Worker_1.local\n', ...files });
    joining = host;
    return host;
  };

  await assert.rejects(h.clusters.addNode(h.pasted(), { host: '192.0.2.11', auth: { method: 'password', password: PASSWORD } }), refused('bad_request', 'kubernetes'));
  // A password the machine does not take is the form's to show.
  worker('192.0.2.11');
  await assert.rejects(join_('192.0.2.11', 'nope'), (error: unknown) => {
    assert.ok(error instanceof AppError && error.code === 'validation_failed');
    assert.deepEqual(error.issues?.map((issue) => [issue.path, issue.params?.reason]), [['auth.password', 'ssh_auth']]);
    return true;
  });
  // The same refusals as for the first machine, before the cluster is asked for its token.
  worker('192.0.2.11', { 'proc/meminfo': 'MemTotal:        1009000 kB\n' });
  const before = m.calls().filter((call) => call.host === MAIN).length;
  assert.deepEqual(await join_('192.0.2.11'), { ok: false, reason: 'k3s_too_small', output: 'k3s needs a machine with at least 2 GB of memory' });
  assert.equal(m.calls().filter((call) => call.host === MAIN).length, before);

  // It joins: with the cluster's own release, its address, a name of its own and the token for agents.
  worker('192.0.2.11');
  const added = await join_('192.0.2.11');
  assert.deepEqual([added.ok, added.reason], [true, null], added.output);
  assert.match(added.output, /Starting k3s-agent/);
  const name = nodeOf('192.0.2.11');
  assert.match(name, /^worker-1-local-[0-9a-f]{4}$/);
  assert.equal(m.read('192.0.2.11', 'installed'), `INSTALL_K3S_VERSION=v1.37.4+k3s1\nK3S_NODE_NAME=${name}\nK3S_TOKEN=${agentToken}\nK3S_URL=https://${MAIN}:6443\n`);
  assert.deepEqual(parse(m.read('192.0.2.11', 'etc/rancher/k3s/config.yaml')!), { 'kubelet-arg': ['pod-max-pids=4096'] }, 'the limit on processes holds on every node; the rest of the config is the server\'s');
  // Asked from where traffic comes from, for the address Flannel gives the node itself.
  assert.deepEqual(h.proxy.ran, [['ping', '-c', '2', '-W', '2', '10.42.1.0']]);
  assert.deepEqual(nodes(), sorted('node-1', name), 'the row knows its new node at once');
  assert.deepEqual(await join_('192.0.2.11'), { ok: false, reason: 'kube_node_exists', output: 'k3s is already installed on this machine' });

  // Joined, but pods on it do not answer: it would take its share of every application and serve none.
  worker('192.0.2.12');
  h.proxy.ping = { exitCode: 1, stdout: '2 packets transmitted, 0 received', stderr: '' };
  const cut = await join_('192.0.2.12');
  assert.deepEqual([cut.ok, cut.reason], [false, 'kube_node_network']);
  assert.match(cut.output, /UDP 51820/);
  assert.match(m.read('192.0.2.12', 'log')!, /uninstalled/);
  assert.equal(h.fake.find('Node', null, nodeOf('192.0.2.12')), undefined, 'and it is not left in the cluster');
  assert.deepEqual(nodes(), sorted('node-1', name));
  // An agent that never shows up ends the same way.
  worker('192.0.2.13', { silent: '' });
  assert.equal((await join_('192.0.2.13')).reason, 'kube_node_network');
  assert.match(m.read('192.0.2.13', 'log')!, /uninstalled/);
  // No ping to be had in the proxy's pod is not a network that fails.
  worker('192.0.2.14');
  h.proxy.ping = { exitCode: 127, stdout: '', stderr: 'sh: ping: not found' };
  assert.equal((await join_('192.0.2.14')).ok, true);
  assert.equal(h.lines.filter((entry) => entry.level === 'warn' && entry.line.includes('could not be checked')).length, 1);
  h.proxy.ping = { exitCode: 0, stdout: '', stderr: '' };
  // The installer that cannot be downloaded is not run.
  worker('192.0.2.15', { download: 'fails' });
  const offline = await join_('192.0.2.15');
  assert.deepEqual([offline.ok, offline.reason], [false, 'k3s_install_failed']);
  assert.match(offline.output, /503/);
  assert.equal(m.read('192.0.2.15', 'installed'), null);
  // An installer that fails half way leaves nothing that would refuse the next try.
  worker('192.0.2.16', { broken: '', 'usr/local/bin/k3s-agent-uninstall.sh': UNINSTALL });
  assert.equal((await join_('192.0.2.16')).reason, 'k3s_install_failed');
  assert.match(m.read('192.0.2.16', 'log')!, /uninstalled/);
  // A machine behind a firewall that hides the server: the installer would wait for it for ever, so it is not started.
  worker('192.0.2.17', { cutoff: '' });
  const hidden = await join_('192.0.2.17');
  assert.deepEqual([hidden.ok, hidden.reason], [false, 'kube_node_network']);
  assert.match(hidden.output, /cannot reach the server of the cluster at https:\/\/[^ ]+:6443\. .*UDP 51820/);
  assert.equal(m.read('192.0.2.17', 'installed'), null);

  // The token goes over stdin only, and the password nowhere at all.
  assert.ok(m.calls().some((call) => call.stdin.includes(agentToken)));
  for (const secret of [agentToken, agentToken.split(':').pop()!, PASSWORD]) {
    assert.ok(!m.calls().some((call) => call.args.join(' ').includes(secret)), 'not on a command line');
    assert.ok(!h.lines.some((entry) => entry.line.includes(secret)), 'not in a log line');
    assert.ok(![added, cut, offline].some((answer) => answer.output.includes(secret)), 'not in what the operator is shown');
  }
  assert.ok(!JSON.stringify(h.stores.db.all('SELECT * FROM servers')).includes(PASSWORD), 'the password is not kept');
  assert.deepEqual(readdirSync(join(h.dir, 'r')).filter((entry) => entry.startsWith('ssh-')), []);

  // Taking a node out: only one the row knows, that is not the server and no longer answers.
  const second = nodeOf('192.0.2.14');
  assert.deepEqual(nodes(), sorted('node-1', name, second));
  const condition = (node: string): { status: string } => h.fake.find('Node', null, node)!.status.conditions[0];
  await assert.rejects(h.clusters.removeNode(h.row(server), 'somebody-else'), (error: unknown) => error instanceof AppError && error.code === 'not_found');
  await assert.rejects(h.clusters.removeNode(h.row(server), name), refused('conflict', 'kube_node_running', /k3s-agent-uninstall\.sh/));
  condition('node-1').status = 'False';
  await assert.rejects(h.clusters.removeNode(h.row(server), 'node-1'), refused('conflict', 'kube_node_running'));
  condition('node-1').status = 'True';
  condition(name).status = 'False';
  for (const [podName, nodeName] of [['web-1', name], ['web-2', 'node-1']]) {
    h.fake.put({ kind: 'Pod', metadata: { name: podName!, namespace: 'default' }, spec: { nodeName, containers: [{ name: 'app', image: 'nginx' }] }, status: { phase: 'Running' } });
  }
  await h.clusters.removeNode(h.row(server), name);
  assert.equal(h.fake.find('Node', null, name), undefined);
  assert.deepEqual(h.fake.all('Pod').map((entry) => entry.metadata.name), ['web-2'], 'its pods go with it, and no others');
  assert.equal(h.fake.calls.find((call) => call.method === 'DELETE' && call.path.endsWith('/pods/web-1'))?.query.gracePeriodSeconds, '0');
  assert.deepEqual(nodes(), sorted('node-1', second));
  // One the cluster forgot by itself only leaves the row.
  h.fake.remove('Node', null, second);
  await h.clusters.removeNode(h.row(server), second);
  assert.deepEqual(nodes(), ['node-1']);
});
