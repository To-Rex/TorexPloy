/**
 * Deployments to a cluster, against the fake API server: its controllers turn
 * a Deployment into pods, so a rollout here really rolls, stalls and goes back.
 *
 * The controllers do not run on a timer: each time the rollout is asked how it
 * is going they make one pass. So a test sees every step of a rollout, the
 * same ones on a busy machine as on an idle one.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../db/database.ts';
import type { AppConfig } from '../lib/config.ts';
import { AppError } from '../lib/errors.ts';
import { createLogger } from '../lib/logger.ts';
import { Secrets } from '../lib/secrets.ts';
import type { ConnectionManager } from '../servers/connections.ts';
import { createStores, type ApplicationPatch, type ApplicationRecord } from '../store/index.ts';
import { KubeClient, KubeError } from './client.ts';
import { startFakeCluster, type FakeObject } from './fake.fixture.ts';
import { APP_CAPABILITIES } from '../deploy/deployer.ts';
import { KubeWorkloads, ROLLOUT_SLACK_SEC, type KubeDeployInput, type KubePull } from './workloads.ts';

const IMAGE = 'registry.example.uz/shop/api:1';
const PULL: KubePull = { serverAddress: 'registry.example.uz', username: 'robot', password: 'first-password' };
/** Deployment ids as the store makes them; the first eight characters after the prefix name the env Secret. */
const dep = (n: number): string => `dep_${String(n).padStart(2, '0')}aaaaaaaaaaaa`;
const decode = (value: string): string => Buffer.from(value, 'base64').toString('utf8');
const isReady = (pod: FakeObject): boolean => (pod.status?.conditions ?? []).some((entry: { type: string; status: string }) => entry.type === 'Ready' && entry.status === 'True');

async function setup(t: TestContext, options: { version?: string; storageClass?: boolean } = {}) {
  const version = options.version ?? 'v1.37.4+k3s1';
  const fake = await startFakeCluster({ tickMs: 0, nodes: 2, version, storageClass: options.storageClass });
  const controllers = { paused: false };
  fake.on('GET', /^\/apis\/apps\/v1\/namespaces\/[^/]+\/deployments\/[^/]+$/, () => {
    if (!controllers.paused) fake.tick();
    return undefined;
  });
  const client = new KubeClient(fake.access);
  t.after(async () => {
    client.close();
    await fake.close();
  });
  const stores = createStores(openDatabase(':memory:'), new Secrets('k'.repeat(48)));
  const team = stores.teams.create('Acme');
  const project = stores.projects.create(team.id, 'Shop', null);
  const row = stores.servers.createKube({ teamId: team.id, name: 'Cluster', sealedKubeconfig: 'sealed' });
  stores.servers.setKubeInfo(row.id, { version, nodes: [], address: null, issue: null, issueDetail: null, metrics: true, storage: 'volume', expiresAt: null });
  const server = stores.servers.get(row.id)!;
  const logged: string[] = [];
  const workloads = new KubeWorkloads({
    stores,
    connections: { kube: async () => client } as unknown as ConnectionManager,
    config: { proxyImage: 'caddy:test' } as AppConfig,
    logger: createLogger({ level: 'debug', json: true, write: (_line, level) => logged.push(level) }),
    pollMs: 5,
  });
  const namespace = `ploy-${project.id.slice(project.id.indexOf('_') + 1)}`;
  const makeApp = (name: string, patch: ApplicationPatch = {}, kind: 'web' | 'worker' = 'web'): ApplicationRecord => {
    const created = stores.applications.create({
      projectId: project.id,
      teamId: team.id,
      serverId: server.id,
      name,
      slug: stores.projects.uniqueResourceSlug(project.id, name, 'app'),
      kind,
      sourceType: 'image',
      githubInstallationId: null,
      repository: null,
      gitUrl: null,
      branch: null,
      image: IMAGE,
      sealedHookToken: 'x',
    });
    return Object.keys(patch).length === 0 ? created : stores.applications.update(created.id, patch);
  };
  const lines: string[] = [];
  const input = (app: ApplicationRecord, deploymentId: string, overrides: Partial<KubeDeployInput> = {}): KubeDeployInput => ({
    server,
    app,
    teamId: team.id,
    deploymentId,
    image: IMAGE,
    port: app.kind === 'web' ? 3000 : null,
    env: { GREETING: 'salom' },
    command: null,
    arch: null,
    pull: null,
    disks: [],
    activeDeploymentId: null,
    activePort: null,
    activePull: null,
    log: (line) => lines.push(line),
    signal: new AbortController().signal,
    ...overrides,
  });
  const paths = (name: string) => ({
    deployment: `/apis/apps/v1/namespaces/${namespace}/deployments/${name}`,
    service: `/api/v1/namespaces/${namespace}/services/${name}`,
    pods: `/api/v1/namespaces/${namespace}/pods`,
    secret: (secret: string) => `/api/v1/namespaces/${namespace}/secrets/${secret}`,
  });
  const pods = (app: ApplicationRecord): FakeObject[] => fake.all('Pod', namespace).filter((pod) => pod.metadata.labels?.['ploy.app'] === app.id);
  const podsOf = (deploymentId: string): FakeObject[] => fake.all('Pod', namespace).filter((pod) => pod.metadata.labels?.['ploy.deployment'] === deploymentId);
  const named = (kind: string, name: string): FakeObject => {
    const object = fake.find(kind, namespace, name);
    assert.ok(object, `${kind} ${name} exists`);
    return object;
  };
  const labelled = (kind: string, app: ApplicationRecord): FakeObject[] => fake.all(kind, namespace).filter((object) => object.metadata.labels?.['ploy.app'] === app.id);
  return { fake, client, stores, team, project, server, workloads, namespace, makeApp, input, lines, logged, controllers, paths, pods, podsOf, named, labelled };
}

async function fails(work: Promise<void>, reason: string): Promise<AppError> {
  let caught: unknown;
  await assert.rejects(work, (error) => {
    caught = error;
    return true;
  });
  assert.ok(caught instanceof AppError, `an AppError, got ${String(caught)}`);
  assert.equal(caught.code, 'bad_request');
  assert.equal(caught.params?.reason, reason);
  return caught;
}

test('a first deployment creates the namespace, its policy, the Secrets, the Service and the Deployment, all by apply', async (t) => {
  const { fake, stores, team, project, workloads, namespace, makeApp, input, lines, named, pods } = await setup(t);
  const app = makeApp('API', { replicas: 2, cpuLimit: 0.5, memoryLimitMb: 256, healthCheckPath: '/healthz' });
  stores.domains.create({ applicationId: app.id, teamId: team.id, host: 'admin.example.uz', https: true, port: 9090, isGenerated: false });
  stores.domains.create({ applicationId: app.id, teamId: team.id, host: 'www.example.uz', https: true, port: null, isGenerated: false });

  await workloads.deploy(input(app, dep(1), { pull: PULL, arch: 'amd64', command: ['sh', '-c', 'exec node server.js --home=$HOME'], env: { GREETING: 'salom', EMPTY: '' } }));

  const labels = { 'ploy.managed': 'true', 'ploy.app': app.id, 'ploy.project': project.id, 'ploy.team': team.id };
  const ns = fake.find('Namespace', null, namespace);
  assert.equal(ns?.metadata.labels?.['ploy.managed'], 'true');
  assert.equal(ns?.metadata.labels?.['ploy.project'], project.id);

  assert.deepEqual(named('NetworkPolicy', 'ploy-isolate').spec, {
    podSelector: {},
    policyTypes: ['Ingress'],
    ingress: [{ from: [{ podSelector: {} }, { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'torexploy' } } }] }],
  });

  const env = named('Secret', 'api-env-01aaaaaa');
  assert.equal(env.type, 'Opaque');
  assert.equal(env.immutable, true);
  assert.deepEqual(env.data, { GREETING: Buffer.from('salom').toString('base64'), EMPTY: '' });
  assert.deepEqual(env.metadata.labels, { ...labels, 'ploy.role': 'env', 'ploy.deployment': dep(1) });

  const pull = named('Secret', 'api-pull');
  assert.equal(pull.type, 'kubernetes.io/dockerconfigjson');
  assert.deepEqual(JSON.parse(decode(pull.data['.dockerconfigjson'])), { auths: { 'registry.example.uz': { username: 'robot', password: 'first-password', auth: Buffer.from('robot:first-password').toString('base64') } } });
  assert.match(pull.metadata.annotations?.['ploy.hash'] ?? '', /^[0-9a-f]{64}$/);
  assert.deepEqual(pull.metadata.labels, { ...labels, 'ploy.role': 'pull' });

  const service = named('Service', 'api');
  assert.equal(service.spec.type, 'ClusterIP');
  assert.deepEqual(service.spec.selector, { 'ploy.app': app.id });
  assert.deepEqual(service.spec.ports, [
    { name: 'p3000', port: 3000, protocol: 'TCP', targetPort: 'http' },
    { name: 'p9090', port: 9090, protocol: 'TCP', targetPort: 9090 },
  ]);
  assert.deepEqual(service.metadata.labels, labels);

  const deployment = named('Deployment', 'api');
  assert.deepEqual(deployment.metadata.labels, { ...labels, 'ploy.deployment': dep(1) });
  const { template, ...spec } = deployment.spec;
  assert.deepEqual(spec, {
    replicas: 2,
    revisionHistoryLimit: 2,
    progressDeadlineSeconds: app.healthCheckTimeoutSec + 600,
    strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: '25%' } },
    selector: { matchLabels: { 'ploy.app': app.id } },
  });
  assert.deepEqual(template.metadata.labels, { ...labels, 'ploy.deployment': dep(1) });
  const { containers, ...pod } = template.spec;
  assert.deepEqual(pod, {
    enableServiceLinks: false,
    automountServiceAccountToken: false,
    shareProcessNamespace: true,
    terminationGracePeriodSeconds: 30,
    securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
    topologySpreadConstraints: [{ maxSkew: 1, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'ScheduleAnyway', labelSelector: { matchLabels: { 'ploy.app': app.id } }, matchLabelKeys: ['pod-template-hash'] }],
    imagePullSecrets: [{ name: 'api-pull' }],
    nodeSelector: { 'kubernetes.io/arch': 'amd64' },
  });
  const probe = { httpGet: { path: '/healthz', port: 'http', httpHeaders: [{ name: 'X-Forwarded-Proto', value: 'https' }] } };
  assert.deepEqual(containers, [
    {
      name: 'app',
      image: IMAGE,
      imagePullPolicy: 'IfNotPresent',
      // Doubled, so the kubelet hands `$HOME` to the shell instead of expanding it itself.
      command: ['sh', '-c', 'exec node server.js --home=$$HOME'],
      envFrom: [{ secretRef: { name: 'api-env-01aaaaaa' } }],
      ports: [{ name: 'http', containerPort: 3000, protocol: 'TCP' }],
      resources: { requests: { cpu: '50m', memory: '64Mi' }, limits: { cpu: '500m', memory: '256Mi' } },
      securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'], add: APP_CAPABILITIES } },
      startupProbe: { ...probe, periodSeconds: 2, timeoutSeconds: 5, failureThreshold: app.healthCheckTimeoutSec / 2 + 5 },
      readinessProbe: { ...probe, periodSeconds: 5, timeoutSeconds: 5 },
      lifecycle: { preStop: { sleep: { seconds: 5 } } },
    },
  ]);
  assert.equal(fake.all('HorizontalPodAutoscaler', namespace).length, 0);

  assert.equal(pods(app).length, 2);
  assert.ok(pods(app).every(isReady), 'it returned only when the pods were ready');
  assert.deepEqual(new Set(pods(app).map((entry) => entry.spec.nodeName)).size, 2, 'the replicas are on two nodes');

  const writes = fake.calls.filter((call) => call.method !== 'GET' && call.method !== 'DELETE');
  assert.ok(writes.length >= 6);
  for (const call of writes) {
    assert.equal(call.method, 'PATCH', call.path);
    assert.equal(call.headers['content-type'], 'application/apply-patch+yaml', call.path);
    assert.deepEqual([call.query.fieldManager, call.query.force], ['torexploy', 'true'], call.path);
    assert.equal(call.body.stringData, undefined, 'a Secret is written with data, never stringData');
  }
  assert.deepEqual(lines, [`Applied api in namespace ${namespace} with 2 replica(s)`, 'Waiting for the new version to be ready: 0 of 2', 'The new version is running: 2 of 2 ready']);
});

test('an old cluster gets no field it does not know, no path means a TCP probe, and requests stay under small limits', async (t) => {
  const { workloads, makeApp, input, named } = await setup(t, { version: 'v1.26.9' });
  const app = { ...makeApp('API'), cpuLimit: 0.03, memoryLimitMb: 32, strategy: 'recreate' as const };
  await workloads.deploy(input(app, dep(1)));
  const deployment = named('Deployment', 'api');
  const container = deployment.spec.template.spec.containers[0];
  assert.equal(container.lifecycle, undefined);
  assert.deepEqual(deployment.spec.template.spec.topologySpreadConstraints, [{ maxSkew: 1, topologyKey: 'kubernetes.io/hostname', whenUnsatisfiable: 'ScheduleAnyway', labelSelector: { matchLabels: { 'ploy.app': app.id } } }]);
  assert.deepEqual(container.startupProbe.tcpSocket, { port: 'http' });
  assert.deepEqual(container.readinessProbe, { tcpSocket: { port: 'http' }, periodSeconds: 5, timeoutSeconds: 5 });
  assert.deepEqual(container.resources, { requests: { cpu: '30m', memory: '32Mi' }, limits: { cpu: '30m', memory: '32Mi' } });
  assert.equal(container.command, undefined);
  assert.deepEqual(deployment.spec.strategy, { type: 'Recreate' });
  assert.equal(deployment.spec.template.spec.imagePullSecrets, undefined);
  assert.equal(deployment.spec.template.spec.nodeSelector, undefined);

  // Without any limit there is none in the pod either.
  await workloads.deploy(input({ ...app, cpuLimit: null, memoryLimitMb: null, strategy: 'rolling' }, dep(2), { activeDeploymentId: dep(1), activePort: 3000 }));
  assert.deepEqual(named('Deployment', 'api').spec.template.spec.containers[0].resources, { requests: { cpu: '50m', memory: '64Mi' } });
  assert.deepEqual(named('Deployment', 'api').spec.strategy, { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: '25%' } });
});

test('a second deployment is a rolling update of the one Deployment, and the old pods serve until the new ones are ready', async (t) => {
  const { fake, workloads, namespace, makeApp, input, lines, named, pods, podsOf, paths } = await setup(t);
  const app = makeApp('API', { replicas: 2 });
  await workloads.deploy(input(app, dep(1)));
  const uid = named('Deployment', 'api').metadata.uid;
  lines.length = 0;

  let fewest = Infinity;
  fake.on('GET', paths('api').deployment, () => {
    fewest = Math.min(fewest, pods(app).filter(isReady).length);
    return undefined;
  });
  await workloads.deploy(input(app, dep(2), { image: 'registry.example.uz/shop/api:2', env: { GREETING: 'xayr' }, activeDeploymentId: dep(1), activePort: 3000 }));

  assert.equal(fake.all('Deployment', namespace).length, 1);
  const deployment = named('Deployment', 'api');
  assert.equal(deployment.metadata.uid, uid, 'the same object, updated');
  assert.equal(deployment.spec.template.spec.containers[0].image, 'registry.example.uz/shop/api:2');
  assert.equal(deployment.spec.template.spec.containers[0].envFrom[0].secretRef.name, 'api-env-02aaaaaa');
  assert.equal(deployment.metadata.labels?.['ploy.deployment'], dep(2));
  assert.equal(fewest, 2, 'never fewer ready pods than the application wants');
  assert.deepEqual(lines, [
    `Applied api in namespace ${namespace} with 2 replica(s)`,
    'Waiting for the new version: 1 of 2 started',
    'Waiting for the old version to stop: 1 left',
    'The new version is running: 2 of 2 ready',
  ]);
  assert.equal(podsOf(dep(2)).filter(isReady).length, 2);
  assert.equal(podsOf(dep(1)).length, 0, 'it returned only when the old pods were gone');
  // Each deployment keeps its own environment: a rollback finds the one of its time.
  assert.equal(Buffer.from(named('Secret', 'api-env-01aaaaaa').data.GREETING, 'base64').toString(), 'salom');
  assert.equal(Buffer.from(named('Secret', 'api-env-02aaaaaa').data.GREETING, 'base64').toString(), 'xayr');
});

test('a status the controller has not brought up to date is not taken for the new version', async (t) => {
  const { fake, workloads, makeApp, input, controllers, named, podsOf, paths } = await setup(t);
  const app = makeApp('API', { replicas: 2 });
  await workloads.deploy(input(app, dep(1)));

  // A slow controller: for three polls the status still tells of the first rollout, which is complete.
  let stale = 0;
  controllers.paused = true;
  fake.on('GET', paths('api').deployment, () => {
    const deployment = named('Deployment', 'api');
    if (deployment.metadata.generation > deployment.status.observedGeneration && ++stale === 3) controllers.paused = false;
    return undefined;
  });
  await workloads.deploy(input(app, dep(2), { image: 'registry.example.uz/shop/api:2', activeDeploymentId: dep(1), activePort: 3000 }));
  assert.equal(stale, 3);
  assert.equal(podsOf(dep(2)).filter(isReady).length, 2, 'it waited for the pods of the new version');
});

test('a version that crashes is replaced: only the pods of the new deployment can fail it', async (t) => {
  const { fake, workloads, makeApp, input, pods, podsOf } = await setup(t);
  const app = makeApp('API', { replicas: 2 });
  await workloads.deploy(input(app, dep(1)));
  fake.fault('crash', { labels: { 'ploy.deployment': dep(1) } });
  fake.tick();
  assert.equal(pods(app).filter(isReady).length, 0, 'what runs is in a crash loop');

  await workloads.deploy(input(app, dep(2), { image: 'registry.example.uz/shop/api:2', activeDeploymentId: dep(1), activePort: 3000 }));
  assert.equal(podsOf(dep(2)).filter(isReady).length, 2);
  assert.equal(podsOf(dep(1)).length, 0);
});

test('a port change keeps the old port in the Service during the rollout; service() then leaves the active port and the domains', async (t) => {
  const { fake, stores, team, workloads, makeApp, input, named, podsOf, paths } = await setup(t);
  const app = makeApp('API');
  await workloads.deploy(input(app, dep(1), { port: 3000 }));
  assert.deepEqual(named('Service', 'api').spec.ports, [{ name: 'p3000', port: 3000, protocol: 'TCP', targetPort: 'http' }]);

  // From the first new pod on: the Service has to be ready for it before it is.
  const during: unknown[] = [];
  fake.on('GET', paths('api').deployment, () => {
    if (podsOf(dep(2)).length > 0) during.push(structuredClone(named('Service', 'api').spec.ports));
    return undefined;
  });
  await workloads.deploy(input(app, dep(2), { port: 8080, activeDeploymentId: dep(1), activePort: 3000 }));
  // Both by the name of the container port: an old pod answers on 3000 and a new one on 8080 whichever port the proxy still uses.
  const both = [
    { name: 'p8080', port: 8080, protocol: 'TCP', targetPort: 'http' },
    { name: 'p3000', port: 3000, protocol: 'TCP', targetPort: 'http' },
  ];
  assert.ok(during.length > 0);
  for (const ports of during) assert.deepEqual(ports, both);
  assert.equal(named('Deployment', 'api').spec.template.spec.containers[0].ports[0].containerPort, 8080);

  // What the deployer records after a deployment, then the proxy asks for the Service again.
  const record = stores.deployments.create({ application: app, trigger: 'manual', createdBy: null });
  stores.deployments.setContainers(record.id, ['api'], 8080);
  stores.applications.setActiveDeployment(app.id, record.id);
  stores.domains.create({ applicationId: app.id, teamId: team.id, host: 'metrics.example.uz', https: true, port: 9100, isGenerated: false });
  stores.domains.create({ applicationId: app.id, teamId: team.id, host: 'again.example.uz', https: true, port: 9100, isGenerated: false });
  stores.domains.create({ applicationId: app.id, teamId: team.id, host: 'main.example.uz', https: true, port: 8080, isGenerated: false });
  await workloads.service(stores.applications.get(app.id)!);
  assert.deepEqual(named('Service', 'api').spec.ports, [
    { name: 'p8080', port: 8080, protocol: 'TCP', targetPort: 'http' },
    { name: 'p9100', port: 9100, protocol: 'TCP', targetPort: 9100 },
  ]);

  // Nothing to do without an active deployment.
  const idle = makeApp('Idle');
  const before = fake.calls.length;
  await workloads.service(idle);
  assert.equal(fake.calls.length, before);
});

test('a worker gets no Service and no probes, and counts after ten seconds of running', async (t) => {
  const { fake, workloads, namespace, makeApp, input, named } = await setup(t);
  const worker = makeApp('Queue', {}, 'worker');
  await workloads.deploy(input(worker, dep(1)));
  assert.equal(fake.all('Service', namespace).length, 0);
  const deployment = named('Deployment', 'queue');
  const container = deployment.spec.template.spec.containers[0];
  assert.deepEqual([container.startupProbe, container.readinessProbe, container.lifecycle, container.ports], [undefined, undefined, undefined, undefined]);
  assert.equal(deployment.spec.minReadySeconds, 10);
  const before = fake.calls.length;
  await workloads.service(worker);
  assert.equal(fake.calls.length, before, 'service() has nothing to do for a worker');

});

test('pods that never get ready fail the rollout with health_timeout, and the previous template, strategy and replicas are back', async (t) => {
  const { fake, workloads, makeApp, input, lines, named, pods, podsOf } = await setup(t);
  const app = makeApp('API', { replicas: 2 });
  await workloads.deploy(input(app, dep(1)));
  assert.equal(await workloads.scale(app, 3), true);
  const before = structuredClone(named('Deployment', 'api').spec);

  fake.fault('unready', { labels: { 'ploy.deployment': dep(2) } });
  const error = await fails(workloads.deploy(input({ ...app, healthCheckTimeoutSec: 1, strategy: 'recreate' }, dep(2), { image: 'registry.example.uz/shop/api:2', activeDeploymentId: dep(1), activePort: 3000 })), 'health_timeout');
  assert.match(error.message, /health check within 1 seconds/);

  const after = named('Deployment', 'api');
  assert.deepEqual(after.spec.template, before.template);
  assert.deepEqual(after.spec.strategy, before.strategy);
  assert.equal(after.spec.replicas, 3);
  assert.equal(after.metadata.labels?.['ploy.deployment'], dep(1));
  assert.equal(fake.find('Secret', after.metadata.namespace ?? '', 'api-env-02aaaaaa'), undefined, 'the environment of the failed deployment is gone');
  assert.ok(fake.find('Secret', after.metadata.namespace ?? '', 'api-env-01aaaaaa'));
  assert.equal(lines.at(-1), 'The previous version was put back');
  fake.settle();
  assert.equal(podsOf(dep(2)).length, 0);
  assert.equal(pods(app).filter(isReady).length, 3, 'the previous version serves again');
});

test('a pod that cannot start ends the rollout early with its reason, and the last output of a crashing pod is in the log', async (t) => {
  const { fake, workloads, namespace, makeApp, input, lines, named, pods, podsOf, paths } = await setup(t);
  const app = makeApp('API', { replicas: 2 });
  await workloads.deploy(input(app, dep(1)));
  const before = structuredClone(named('Deployment', 'api').spec.template);

  let current = '';
  const spoke = new Set<string>();
  fake.on('GET', paths('api').pods, () => {
    for (const pod of podsOf(current)) {
      // The cluster waits 30 seconds before it calls a pod unschedulable for good; the test does not.
      pod.metadata.creationTimestamp = new Date(Date.now() - 60_000).toISOString();
      if (pod.status?.phase === 'Running' && !spoke.has(pod.metadata.name)) {
        spoke.add(pod.metadata.name);
        for (let line = 1; line <= 50; line++) fake.log(namespace, pod.metadata.name, `output ${line}`);
      }
    }
    return undefined;
  });

  const cases = [
    ['pull', 'pull_failed'],
    ['crash', 'crash'],
    ['oom', 'oom'],
    ['unschedulable', 'unschedulable'],
  ] as const;
  for (const [index, [fault, reason]] of cases.entries()) {
    current = dep(index + 2);
    lines.length = 0;
    fake.fault(fault, { labels: { 'ploy.deployment': current } });
    const started = Date.now();
    await fails(workloads.deploy(input(app, current, { image: `registry.example.uz/shop/api:${fault}`, activeDeploymentId: dep(1), activePort: 3000 })), reason);
    assert.ok(Date.now() - started < 5_000, `${fault} is noticed without waiting for the health check to time out`);
    assert.deepEqual(named('Deployment', 'api').spec.template, before, `${fault}: the previous template is back`);
    assert.equal(named('Deployment', 'api').spec.replicas, 2);
    if (fault === 'crash' || fault === 'oom') {
      const at = lines.findIndex((line) => line.startsWith('Application output (api-'));
      assert.ok(at >= 0, lines.join('\n'));
      assert.deepEqual(lines.slice(at + 1, at + 41), Array.from({ length: 40 }, (_, line) => `  output ${line + 11}`), 'the last 40 lines');
    } else {
      assert.ok(!lines.some((line) => line.startsWith('Application output')), 'a pod that never started has no output');
    }
    fake.settle();
    assert.equal(pods(app).filter(isReady).length, 2, `${fault}: the previous version still serves`);
    assert.equal(podsOf(current).length, 0);
  }
});

test('a rollout the cluster calls stalled, and one scaled to zero on the way, both fail with health_timeout', async (t) => {
  const { fake, workloads, makeApp, input, named, podsOf, paths } = await setup(t);
  const app = makeApp('API', { replicas: 2 });
  await workloads.deploy(input(app, dep(1)));

  let act: (() => void) | null = null;
  fake.on('GET', paths('api').deployment, () => {
    act?.();
    return undefined;
  });

  fake.fault('unready', { labels: { 'ploy.deployment': dep(2) } });
  act = () => {
    const deployment = named('Deployment', 'api');
    // A status set by hand stays until the object moves: what a cluster reports once `progressDeadlineSeconds` is over.
    if (podsOf(dep(2)).length > 0 && deployment.status?.observedGeneration === deployment.metadata.generation) {
      deployment.status.conditions = [{ type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded' }];
    }
  };
  const stalled = await fails(workloads.deploy(input(app, dep(2), { activeDeploymentId: dep(1), activePort: 3000 })), 'health_timeout');
  assert.match(stalled.message, /no progress/);
  assert.equal(named('Deployment', 'api').metadata.labels?.['ploy.deployment'], dep(1));

  fake.fault('unready', { labels: { 'ploy.deployment': dep(3) } });
  act = () => {
    if (podsOf(dep(3)).length > 0) named('Deployment', 'api').spec.replicas = 0;
  };
  const zero = await fails(workloads.deploy(input(app, dep(3), { activeDeploymentId: dep(1), activePort: 3000 })), 'health_timeout');
  assert.match(zero.message, /scaled to zero/);
  act = null;
  assert.equal(named('Deployment', 'api').spec.replicas, 2, 'the count it had before is back');
});

test('a poll that fails is asked again; a cluster that stays silent ends the wait with its own error', async (t) => {
  const { fake, workloads, namespace, makeApp, input, lines, named, podsOf, paths } = await setup(t);
  const app = makeApp('API');
  let failures = 2;
  fake.on('PATCH', paths('api').deployment, () => {
    fake.failNext(paths('api').deployment, 503, { times: failures, method: 'GET' });
    return undefined;
  });
  await workloads.deploy(input(app, dep(1)));
  assert.equal(lines.filter((line) => line === 'The rollout could not be read from the cluster; asking again').length, 1, 'said once, not for every poll');
  assert.equal(named('Deployment', 'api').metadata.labels?.['ploy.deployment'], dep(1));

  // The time a rollout may go without progress is the health check's plus ROLLOUT_SLACK_SEC: one second here.
  failures = 1_000_000;
  const started = Date.now();
  const impatient = { ...makeApp('Other'), healthCheckTimeoutSec: 1 - ROLLOUT_SLACK_SEC };
  fake.on('PATCH', paths('other').deployment, () => {
    fake.failNext(paths('other').deployment, 503, { times: failures, method: 'GET' });
    return undefined;
  });
  await assert.rejects(workloads.deploy(input(impatient, dep(2))), (error) => error instanceof KubeError && error.status === 503 && error.reason === 'kube_api');
  assert.ok(Date.now() - started >= 1_000);
  assert.equal(fake.find('Deployment', namespace, 'other'), undefined, 'a first deployment that failed is removed');

  // A Deployment that somebody deletes on the way is not waited for.
  const third = makeApp('Third');
  fake.fault('unready', { labels: { 'ploy.deployment': dep(3) } });
  fake.on('GET', paths('third').pods, () => {
    if (podsOf(dep(3)).length > 0) fake.remove('Deployment', namespace, 'third');
    return undefined;
  });
  const deleted = Date.now();
  await assert.rejects(workloads.deploy(input(third, dep(3))), (error) => error instanceof KubeError && error.status === 404);
  assert.ok(Date.now() - deleted < 5_000);
});

test('a first deployment that fails leaves nothing of the application behind', async (t) => {
  const { fake, workloads, namespace, makeApp, input, lines, labelled } = await setup(t);
  const app = makeApp('API', { replicas: 2, autoscaleMax: 4 });
  fake.fault('pull');
  await fails(workloads.deploy(input(app, dep(1), { pull: PULL })), 'pull_failed');
  for (const kind of ['Deployment', 'ReplicaSet', 'Pod', 'Service', 'HorizontalPodAutoscaler', 'Secret']) assert.deepEqual(labelled(kind, app), [], kind);
  assert.equal(lines.at(-1), 'Nothing ran before: what this deployment created was removed');
  // The project's namespace is shared with its other applications; it goes when the project does.
  assert.ok(fake.find('Namespace', null, namespace));
});

test('an abort ends the wait at once with the caller\'s own reason and puts the previous version back', async (t) => {
  const { fake, workloads, namespace, makeApp, input, lines, named, pods, podsOf, paths } = await setup(t);
  const app = makeApp('API', { replicas: 2 });

  const never = new AbortController();
  const early = new Error('cancelled before it began');
  never.abort(early);
  await assert.rejects(workloads.deploy(input(app, dep(1), { signal: never.signal })), (error) => error === early);
  assert.equal(fake.calls.filter((call) => call.method !== 'GET').length, 0, 'nothing was written');

  await workloads.deploy(input(app, dep(1)));
  const before = structuredClone(named('Deployment', 'api').spec.template);
  const controller = new AbortController();
  const reason = new Error('the user cancelled');
  fake.fault('unready', { labels: { 'ploy.deployment': dep(2) } });
  fake.on('GET', paths('api').pods, () => {
    const pod = podsOf(dep(2)).find((entry) => entry.status?.phase === 'Running');
    if (pod !== undefined && !controller.signal.aborted) {
      fake.log(namespace, pod.metadata.name, 'listening on 8080, not 3000');
      controller.abort(reason);
    }
    return undefined;
  });
  const started = Date.now();
  await assert.rejects(workloads.deploy(input(app, dep(2), { image: 'registry.example.uz/shop/api:2', activeDeploymentId: dep(1), activePort: 3000, signal: controller.signal })), (error) => error === reason);
  assert.ok(Date.now() - started < 5_000);
  // The requests that undo it do not carry the aborted signal, or they would all have failed.
  assert.deepEqual(named('Deployment', 'api').spec.template, before);
  assert.deepEqual(lines.slice(-3).map((line) => line.replace(/api-[^)]+/, 'api-pod')), ['Application output (api-pod):', '  listening on 8080, not 3000', 'The previous version was put back']);
  fake.settle();
  assert.equal(podsOf(dep(2)).length, 0);
  assert.equal(pods(app).filter(isReady).length, 2);

  // Aborted on a first deployment: nothing stays.
  const other = makeApp('Other');
  const second = new AbortController();
  fake.fault('unready', { labels: { 'ploy.deployment': dep(3) } });
  fake.on('GET', paths('other').pods, () => {
    if (podsOf(dep(3)).length > 0 && !second.signal.aborted) second.abort(reason);
    return undefined;
  });
  await assert.rejects(workloads.deploy(input(other, dep(3), { signal: second.signal })), (error) => error === reason);
  assert.equal(fake.find('Deployment', named('Deployment', 'api').metadata.namespace ?? '', 'other'), undefined);
});

test('an interrupted rollout is undone from the ReplicaSet of the active deployment, and a failed undo does not hide the first error', async (t) => {
  const { fake, workloads, makeApp, input, lines, logged, named, pods, podsOf, paths } = await setup(t);
  const app = makeApp('API', { replicas: 2 });
  await workloads.deploy(input(app, dep(1)));
  const first = structuredClone(named('Deployment', 'api').spec.template);

  // The second deployment is cancelled and the cluster refuses the request that would put the first one back.
  const controller = new AbortController();
  const reason = new Error('cancelled');
  fake.fault('unready', { labels: { 'ploy.deployment': dep(2) } });
  fake.on('GET', paths('api').pods, () => {
    if (podsOf(dep(2)).length > 0 && !controller.signal.aborted) {
      fake.failNext(paths('api').deployment, 500, { method: 'PATCH', message: 'etcdserver: request timed out' });
      controller.abort(reason);
    }
    return undefined;
  });
  await assert.rejects(workloads.deploy(input(app, dep(2), { activeDeploymentId: dep(1), activePort: 3000, signal: controller.signal })), (error) => error === reason);
  assert.equal(lines.at(-1), 'The previous version could not be put back: etcdserver: request timed out');
  assert.deepEqual([logged.includes('warn'), logged.includes('error')], [true, false], 'a warning for the panel, never an error-level line');
  assert.equal(named('Deployment', 'api').spec.template.metadata.labels['ploy.deployment'], dep(2), 'the cluster is left in the middle of that rollout');

  // The third one fails too. What runs is still the first, and only its ReplicaSet knows its template.
  fake.fault('pull', { labels: { 'ploy.deployment': dep(3) } });
  await fails(workloads.deploy(input(app, dep(3), { activeDeploymentId: dep(1), activePort: 3000 })), 'pull_failed');
  const deployment = named('Deployment', 'api');
  assert.deepEqual(deployment.spec.template, first, 'without the label the controller added to the ReplicaSet');
  assert.equal(deployment.metadata.labels?.['ploy.deployment'], dep(1));
  fake.settle();
  assert.deepEqual([podsOf(dep(2)).length, podsOf(dep(3)).length, pods(app).filter(isReady).length], [0, 0, 2]);
});

test('replicas are always sent: the application\'s own count, or with autoscaling the live one kept inside its bounds', async (t) => {
  const { fake, workloads, makeApp, input, named, paths } = await setup(t);
  const app = makeApp('API', { replicas: 2 });
  const next = (() => {
    let n = 0;
    let active: string | null = null;
    return async (record: ApplicationRecord): Promise<number> => {
      const id = dep(++n);
      await workloads.deploy(input(record, id, { activeDeploymentId: active, activePort: active === null ? null : 3000 }));
      active = id;
      return named('Deployment', 'api').spec.replicas;
    };
  })();

  assert.equal(await next(app), 2);
  await workloads.scale(app, 5);
  assert.equal(await next(app), 2, 'without autoscaling a count set on the cluster is not kept');

  const scaling = { ...app, autoscaleMax: 6 };
  await workloads.scale(app, 4);
  assert.equal(await next(scaling), 4, 'what the autoscaler chose stays');
  await workloads.scale(app, 9);
  assert.equal(await next(scaling), 6, 'not above the most');
  await workloads.scale(app, 1);
  assert.equal(await next(scaling), 2, 'not below the fewest');
  await workloads.scale(app, 0);
  assert.equal(await next(scaling), 2, 'a stopped application starts again with its own count');

  const applied = fake.calls.filter((call) => call.method === 'PATCH' && call.path === paths('api').deployment && call.headers['content-type'] === 'application/apply-patch+yaml');
  assert.equal(applied.length, 6);
  assert.deepEqual(applied.map((call) => call.body.spec.replicas), [2, 2, 4, 6, 2, 2]);
});

test('the autoscaler is created with the application\'s bounds and a CPU amount, and removed when autoscaling is off', async (t) => {
  const { fake, team, project, workloads, namespace, makeApp, input, named } = await setup(t);
  const app = makeApp('API', { replicas: 2, autoscaleMax: 5, cpuLimit: 0.5 });
  await workloads.deploy(input(app, dep(1)));
  const autoscaler = named('HorizontalPodAutoscaler', 'api');
  assert.equal(autoscaler.apiVersion, 'autoscaling/v2');
  assert.deepEqual(autoscaler.metadata.labels, { 'ploy.managed': 'true', 'ploy.app': app.id, 'ploy.project': project.id, 'ploy.team': team.id });
  assert.deepEqual(autoscaler.spec, {
    scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'api' },
    minReplicas: 2,
    maxReplicas: 5,
    // 70 % of half a core.
    metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'AverageValue', averageValue: '350m' } } }],
  });

  await workloads.deploy(input({ ...app, cpuLimit: null, replicas: 3, autoscaleMax: 8 }, dep(2), { activeDeploymentId: dep(1), activePort: 3000 }));
  const changed = named('HorizontalPodAutoscaler', 'api').spec;
  assert.deepEqual([changed.minReplicas, changed.maxReplicas, changed.metrics[0].resource.target.averageValue], [3, 8, '700m'], 'without a limit: 70 % of one core');

  await workloads.deploy(input({ ...app, autoscaleMax: null }, dep(3), { activeDeploymentId: dep(2), activePort: 3000 }));
  assert.equal(fake.find('HorizontalPodAutoscaler', namespace, 'api'), undefined);
});

test('the pull Secret is written once, again when the password changes, and removed with the credentials', async (t) => {
  const { fake, workloads, namespace, makeApp, input, named, paths } = await setup(t);
  const app = makeApp('API');
  const written = (): number => fake.calls.filter((call) => call.method === 'PATCH' && call.path === paths('api').secret('api-pull')).length;

  await workloads.deploy(input(app, dep(1), { pull: PULL }));
  assert.equal(written(), 1);
  const hash = named('Secret', 'api-pull').metadata.annotations?.['ploy.hash'];
  await workloads.deploy(input(app, dep(2), { pull: PULL, activeDeploymentId: dep(1), activePort: 3000 }));
  await workloads.refreshPull(app, { ...PULL });
  assert.equal(written(), 1, 'the same credentials are not written again');

  await workloads.refreshPull(app, { ...PULL, password: 'second-password' });
  assert.equal(written(), 2);
  const secret = named('Secret', 'api-pull');
  assert.notEqual(secret.metadata.annotations?.['ploy.hash'], hash);
  assert.equal(JSON.parse(decode(secret.data['.dockerconfigjson'])).auths['registry.example.uz'].password, 'second-password');

  await workloads.refreshPull(app, null);
  assert.equal(fake.find('Secret', namespace, 'api-pull'), undefined);
  await workloads.refreshPull(app, null);
  await workloads.deploy(input(app, dep(3), { activeDeploymentId: dep(2), activePort: 3000 }));
  assert.equal(named('Deployment', 'api').spec.template.spec.imagePullSecrets, undefined);
  assert.equal(written(), 2);
});

test('a rollout keeps the login of the version that runs beside the new one, and a failed one leaves only the old login', async (t) => {
  const { fake, workloads, namespace, makeApp, input, named } = await setup(t);
  const app = makeApp('API');
  const other: KubePull = { serverAddress: 'ghcr.io', username: 'bot', password: 'token' };
  const auths = (): string[] => Object.keys(JSON.parse(decode(named('Secret', 'api-pull').data['.dockerconfigjson'])).auths);

  await workloads.deploy(input(app, dep(1), { pull: PULL }));
  assert.deepEqual(auths(), ['registry.example.uz']);

  // While the new version starts, a pod of the old one that has to pull again still can.
  const during: string[][] = [];
  fake.on('PATCH', /\/deployments\/api$/, () => void during.push(auths()));
  await workloads.deploy(input(app, dep(2), { pull: other, activeDeploymentId: dep(1), activePort: 3000, activePull: PULL }));
  assert.deepEqual(during.at(-1), ['registry.example.uz', 'ghcr.io']);
  assert.deepEqual(auths(), ['ghcr.io'], 'once it serves, only its own');

  fake.fault('unready', { labels: { 'ploy.deployment': dep(3) } });
  await fails(workloads.deploy(input({ ...app, healthCheckTimeoutSec: 1 }, dep(3), { pull: PULL, activeDeploymentId: dep(2), activePort: 3000, activePull: other })), 'health_timeout');
  assert.deepEqual(auths(), ['ghcr.io'], 'the version that is back pulls with its own login');
  assert.equal(named('Deployment', 'api').spec.template.metadata.labels['ploy.deployment'], dep(2));
  assert.ok(fake.find('Namespace', null, namespace));
});

test('a volume is a disk of the cluster: asked for once, mounted in every pod, kept through a deployment and a removal, and gone only when it is removed', async (t) => {
  const { fake, workloads, namespace, makeApp, input, named, pods } = await setup(t);
  const app = makeApp('Files');
  const disks = [
    { claim: 'vol-aaaa', mountPath: '/data', sizeGb: 5 },
    { claim: 'vol-bbbb', mountPath: '/var/cache/app', sizeGb: 10 },
  ];
  const claims = (): string[] => fake.all('PersistentVolumeClaim', namespace).map((claim) => claim.metadata.name);
  const written = (): number => fake.calls.filter((call) => call.method === 'PATCH' && call.path.includes('/persistentvolumeclaims/')).length;

  await workloads.deploy(input(app, dep(1), { disks }));
  assert.deepEqual(claims().sort(), ['vol-aaaa', 'vol-bbbb']);
  const claim = named('PersistentVolumeClaim', 'vol-aaaa');
  assert.deepEqual(claim.spec.accessModes, ['ReadWriteOnce']);
  assert.equal(claim.spec.resources.requests.storage, '5Gi');
  assert.equal(claim.metadata.labels?.['ploy.app'], app.id);
  const { spec } = named('Deployment', 'files').spec.template;
  assert.deepEqual(spec.volumes, [
    { name: 'vol-aaaa', persistentVolumeClaim: { claimName: 'vol-aaaa' } },
    { name: 'vol-bbbb', persistentVolumeClaim: { claimName: 'vol-bbbb' } },
  ]);
  assert.deepEqual(spec.containers[0].volumeMounts, [
    { name: 'vol-aaaa', mountPath: '/data' },
    { name: 'vol-bbbb', mountPath: '/var/cache/app' },
  ]);
  // A disk is on one node: the pods are drawn to each other, and not spread.
  assert.equal(spec.topologySpreadConstraints, undefined);
  assert.equal(spec.affinity.podAffinity.preferredDuringSchedulingIgnoredDuringExecution[0].podAffinityTerm.labelSelector.matchLabels['ploy.app'], app.id);
  assert.equal(spec.affinity.podAffinity.requiredDuringSchedulingIgnoredDuringExecution, undefined, 'a dead node must not hold the pods that replace its own');
  // What opens a new disk to an application that is not root: as root, with nothing it could use on the node.
  const [opener] = spec.initContainers;
  assert.equal(opener.image, 'caddy:test');
  assert.deepEqual(opener.securityContext, { runAsUser: 0, allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
  assert.deepEqual(opener.volumeMounts.map((mount: { mountPath: string }) => mount.mountPath), ['/disks/vol-aaaa', '/disks/vol-bbbb']);
  assert.match(opener.command[2], /lost\+found/);
  assert.ok(!opener.command[2].includes('$(') || opener.command[2].includes('$$('), 'the kubelet must not take the script for a variable');
  assert.ok(pods(app).length > 0 && pods(app).every((pod) => pod.status?.phase === 'Running'));

  // A disk that is there is the application's: never written again, whatever the volume says now.
  await workloads.deploy(input(app, dep(2), { disks: [{ ...disks[0]!, sizeGb: 50 }, disks[1]!], activeDeploymentId: dep(1), activePort: 3000 }));
  assert.equal(written(), 2);
  assert.equal(named('PersistentVolumeClaim', 'vol-aaaa').spec.resources.requests.storage, '5Gi');

  // An application without volumes is spread as before, and has no helper.
  const plain = makeApp('Plain');
  await workloads.deploy(input(plain, dep(3)));
  const bare = named('Deployment', 'plain').spec.template.spec;
  assert.ok(bare.topologySpreadConstraints.length === 1 && bare.affinity === undefined && bare.initContainers === undefined && bare.volumes === undefined);

  await workloads.remove(app);
  assert.equal(fake.find('Deployment', namespace, 'files'), undefined);
  assert.deepEqual(claims().sort(), ['vol-aaaa', 'vol-bbbb'], 'the files outlive what ran on them');
  await workloads.removeDisk(app, 'vol-aaaa');
  await workloads.removeDisk(app, 'vol-aaaa');
  assert.deepEqual(claims(), ['vol-bbbb']);
});

test('a cluster with no default storage class has no disk to give: the deployment says so and leaves nothing behind', async (t) => {
  const { fake, workloads, namespace, makeApp, input } = await setup(t, { storageClass: false });
  const app = makeApp('Files');
  const error = await fails(workloads.deploy(input(app, dep(1), { disks: [{ claim: 'vol-aaaa', mountPath: '/data', sizeGb: 5 }] })), 'no_storage_class');
  assert.match(error.message, /no default storage class/);
  assert.deepEqual(fake.all('PersistentVolumeClaim', namespace), []);
  assert.equal(fake.find('Deployment', namespace, 'files'), undefined);
});

test('a name another application holds ends the deployment with name_taken; what a deleted application left is replaced', async (t) => {
  const { fake, stores, workloads, namespace, makeApp, input, named, labelled } = await setup(t);
  const holder = makeApp('API');
  await workloads.deploy(input(holder, dep(1)));
  const uid = named('Deployment', 'api').metadata.uid;

  // A second application whose objects would get the same name.
  const rival = { ...makeApp('Other'), slug: 'api' };
  const writes = fake.calls.filter((call) => call.method !== 'GET').length;
  const error = await fails(workloads.deploy(input(rival, dep(2))), 'name_taken');
  assert.match(error.message, /name api/);
  assert.equal(fake.calls.filter((call) => call.method !== 'GET').length, writes, 'nothing was touched');
  assert.equal(named('Deployment', 'api').metadata.uid, uid);

  stores.applications.delete(holder.id);
  await workloads.deploy(input(rival, dep(2)));
  const deployment = named('Deployment', 'api');
  assert.notEqual(deployment.metadata.uid, uid);
  assert.equal(deployment.metadata.labels?.['ploy.app'], rival.id);
  assert.equal(named('Service', 'api').metadata.labels?.['ploy.app'], rival.id);
  assert.deepEqual(labelled('Secret', holder), [], 'the Secrets of the application that is gone went with it');
  assert.equal(fake.all('Pod', namespace).every((pod) => pod.metadata.labels?.['ploy.app'] === rival.id), true);

  // Something by that name that carries no label of the panel is in the panel's namespace by mistake.
  const third = { ...makeApp('Third'), slug: 'legacy' };
  fake.put({ kind: 'Service', metadata: { name: 'legacy', namespace }, spec: { type: 'ClusterIP', selector: { app: 'legacy' }, ports: [{ port: 80 }] } });
  await workloads.deploy(input(third, dep(3)));
  assert.deepEqual(named('Service', 'legacy').spec.selector, { 'ploy.app': third.id });
});

test('scale, pruneSecrets, found, removeFound, remove and removeNamespace; what is not there is never an error', async (t) => {
  const { fake, stores, team, project, server, workloads, namespace, makeApp, input, named, labelled } = await setup(t);
  const app = makeApp('API', { replicas: 2, autoscaleMax: 4 });
  const worker = makeApp('Queue', {}, 'worker');

  // Before anything exists: the namespace itself is missing.
  assert.equal(await workloads.scale(app, 3), false);
  await workloads.remove(app);
  await workloads.pruneSecrets(app, []);
  await workloads.refreshPull(app, PULL);
  await workloads.removeFound(server, namespace, app.id);
  await workloads.removeNamespace(server, namespace);
  const record = stores.deployments.create({ application: app, trigger: 'manual', createdBy: null });
  stores.deployments.setContainers(record.id, ['api'], 3000);
  stores.applications.setActiveDeployment(app.id, record.id);
  await workloads.service(stores.applications.get(app.id)!);
  assert.equal(fake.find('Namespace', null, namespace), undefined);
  assert.deepEqual(await workloads.found(server), { apps: [], projects: [] });

  await workloads.deploy(input(app, dep(1), { pull: PULL }));
  await workloads.deploy(input(app, dep(2), { pull: PULL, activeDeploymentId: dep(1), activePort: 3000 }));
  await workloads.deploy(input(app, dep(3), { pull: PULL, activeDeploymentId: dep(2), activePort: 3000 }));
  await workloads.deploy(input(worker, dep(4)));

  assert.equal(await workloads.scale(app, 3), true);
  assert.equal(named('Deployment', 'api').spec.replicas, 3);
  assert.equal(await workloads.scale(app, 0), true);
  fake.settle();
  assert.equal(labelled('Pod', app).length, 0, 'stopped');

  assert.deepEqual(labelled('Secret', app).map((secret) => secret.metadata.name), ['api-env-01aaaaaa', 'api-env-02aaaaaa', 'api-env-03aaaaaa', 'api-pull']);
  await workloads.pruneSecrets(app, [dep(3), dep(2)]);
  assert.deepEqual(labelled('Secret', app).map((secret) => secret.metadata.name), ['api-env-02aaaaaa', 'api-env-03aaaaaa', 'api-pull']);
  assert.ok(fake.find('Secret', namespace, 'queue-env-04aaaaaa'), 'another application is not touched');

  // The proxy's own namespace and what somebody else runs on the cluster are not the panel's applications.
  fake.put({ kind: 'Namespace', metadata: { name: 'torexploy', labels: { 'ploy.managed': 'true' } } });
  fake.put({ kind: 'Deployment', metadata: { name: 'ploy-proxy', namespace: 'torexploy', labels: { 'ploy.managed': 'true' } }, spec: { replicas: 1, selector: { matchLabels: { a: 'b' } }, template: { metadata: { labels: { a: 'b' } }, spec: { containers: [] } } } });
  fake.put({ kind: 'Deployment', metadata: { name: 'theirs', namespace: 'default', labels: { 'ploy.app': 'app_notmanaged' } }, spec: { replicas: 1, selector: { matchLabels: { a: 'b' } }, template: { metadata: { labels: { a: 'b' } }, spec: { containers: [] } } } });
  assert.deepEqual(await workloads.found(server), {
    apps: [
      { appId: app.id, namespace, name: 'api', deployment: dep(3), replicas: 0 },
      { appId: worker.id, namespace, name: 'queue', deployment: dep(4), replicas: 1 },
    ],
    projects: [{ projectId: project.id, namespace }],
  });

  await workloads.removeFound(server, namespace, app.id);
  for (const kind of ['Deployment', 'Service', 'HorizontalPodAutoscaler', 'Secret', 'Pod']) assert.deepEqual(labelled(kind, app), [], kind);
  assert.equal(labelled('Deployment', worker).length, 1);
  assert.equal(labelled('Secret', worker).length, 1);

  await workloads.remove(worker);
  await workloads.remove(worker);
  for (const kind of ['Deployment', 'Secret', 'Pod']) assert.deepEqual(labelled(kind, worker), [], kind);

  // Only a namespace the panel made for a project is ever deleted.
  for (const name of ['kube-system', 'default', 'torexploy', 'no-such-namespace']) await workloads.removeNamespace(server, name);
  assert.deepEqual(fake.all('Namespace').map((entry) => entry.metadata.name).sort(), ['default', 'kube-system', namespace, 'torexploy'].sort());
  await workloads.removeNamespace(server, namespace);
  assert.equal(fake.find('Namespace', null, namespace), undefined);
  assert.equal(fake.all('NetworkPolicy').length, 0);
  assert.equal(team.id, app.teamId);
});
