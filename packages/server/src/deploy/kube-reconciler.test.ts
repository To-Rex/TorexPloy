/**
 * The reconciler on a cluster: what the cluster holds is compared with what the rows say, one case at a time.
 *
 * The cluster is the fake API server and the deployments are made by the real deployer, so "what the cluster holds" is
 * what a deployment really leaves there. No image is built: the builder only has to say an image exists.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { startFakeCluster, type FakeObject } from '../kube/fake.fixture.ts';
import { KubeWorkloads } from '../kube/workloads.ts';
import { generateToken } from '../lib/crypto.ts';
import { createContext } from '../main.ts';
import type { ApplicationRecord, DeploymentRecord, ProjectRecord } from '../store/index.ts';

const decode = (value: string): string => Buffer.from(value, 'base64').toString('utf8');

function kubeconfig(server: string): string {
  return ['apiVersion: v1', 'kind: Config', 'clusters:', '- name: c', '  cluster:', `    server: ${server}`, 'contexts:', '- name: c', '  context: { cluster: c, user: u }', 'current-context: c', 'users:', '- name: u', '  user:', '    token: test-token', ''].join('\n');
}

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-kube-reconcile-'));
  const fake = await startFakeCluster({ tickMs: 0, nodes: 2 });
  // The controllers make one pass each time somebody asks how a Deployment is doing.
  fake.on('GET', /^\/apis\/apps\/v1\/namespaces\/[^/]+\/deployments\/[^/]+$/, () => {
    fake.tick();
    return undefined;
  });
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket: join(dir, 'none.sock'), drainMs: 0, logLevel: 'error', kubeAllowLocal: true });
  const { stores } = ctx;
  ctx.kube.workloads = new KubeWorkloads({ stores, connections: ctx.connections, config: ctx.config, logger: ctx.logger, pollMs: 5 });

  const team = stores.teams.create('Ops');
  const project = stores.projects.create(team.id, 'Shop', null);
  const local = stores.servers.ensureLocal('local');
  stores.servers.setStatus(local.id, 'ready', null);
  const cluster = stores.servers.createKube({ teamId: team.id, name: 'Cluster', sealedKubeconfig: ctx.secrets.seal(kubeconfig(fake.url), 'kube') });
  stores.servers.setKubeInfo(cluster.id, {
    version: 'v1.37.4+k3s1',
    nodes: ['node-1', 'node-2'].map((name, index) => ({ name, ready: true, controlPlane: index === 0, arch: 'amd64', cpus: 4, memoryBytes: 8e9, address: `10.0.0.${index + 1}`, version: 'v1.37.4+k3s1' })),
    address: '203.0.113.10',
    issue: null,
    issueDetail: null,
    metrics: true,
    storage: 'volume',
    expiresAt: null,
  });
  stores.servers.setStatus(cluster.id, 'ready', null);

  // The builder has every image, and a Docker server next to the cluster runs nothing.
  const docker = { listed: 0 };
  ctx.connections.docker = (async () => ({
    pullImage: async () => undefined,
    inspectImage: async () => ({ Id: 'sha256:1', RepoDigests: [], Config: { ExposedPorts: { '80/tcp': {} } } }),
    listContainers: async () => {
      docker.listed += 1;
      return [];
    },
  })) as unknown as typeof ctx.connections.docker;
  const seen = { syncs: [] as string[], crashed: [] as string[], states: [] as string[], warnings: [] as string[], errors: [] as string[] };
  ctx.proxy.requestSync = async (serverId) => void seen.syncs.push(serverId);
  ctx.notifier.appCrashed = (app) => void seen.crashed.push(app.id);
  ctx.logger.warn = (message) => void seen.warnings.push(message);
  ctx.logger.error = (message) => void seen.errors.push(message);
  const state = ctx.kube.pods.state.bind(ctx.kube.pods);
  ctx.kube.pods.state = async (app) => {
    seen.states.push(app.id);
    return state(app);
  };

  t.after(async () => {
    await ctx.deployer.shutdown();
    ctx.reconciler.stopAll();
    await ctx.connections.closeAll();
    stores.db.close();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const namespaceOf = (owner: ProjectRecord): string => `ploy-${owner.id.slice(owner.id.indexOf('_') + 1)}`;
  const namespace = namespaceOf(project);
  const createApp = (name: string, image = 'nginx:alpine', owner = project): ApplicationRecord =>
    stores.applications.create({
      projectId: owner.id,
      teamId: team.id,
      serverId: cluster.id,
      name,
      slug: name.toLowerCase(),
      kind: 'web',
      sourceType: 'image',
      githubInstallationId: null,
      repository: null,
      gitUrl: null,
      branch: null,
      image,
      sealedHookToken: ctx.secrets.seal(generateToken(), 'hook'),
    });
  const fresh = (app: ApplicationRecord): ApplicationRecord => stores.applications.get(app.id)!;
  const settled = async (deployment: DeploymentRecord): Promise<DeploymentRecord> => {
    for (let waited = 0; waited < 50_000; waited += 20) {
      const current = stores.deployments.get(deployment.id)!;
      if (['succeeded', 'failed', 'cancelled'].includes(current.status) && !ctx.deployer.isRunning(current.applicationId)) return current;
      await sleep(20);
    }
    throw new Error('the deployment did not settle');
  };
  /** An application that runs on the cluster with two replicas. */
  const running = async (name: string, image?: string, owner?: ProjectRecord): Promise<{ app: ApplicationRecord; active: DeploymentRecord }> => {
    const app = createApp(name, image, owner);
    stores.applications.update(app.id, { replicas: 2 });
    const active = await settled(ctx.deployer.enqueue({ app: fresh(app), trigger: 'manual', createdBy: null }));
    assert.equal(active.status, 'succeeded', active.errorMessage ?? '');
    return { app: fresh(app), active };
  };
  const deploymentsOf = (app: ApplicationRecord): DeploymentRecord[] => stores.deployments.pageForApplication(app.id, undefined, 50).items;
  const labelled = (kind: string, app: ApplicationRecord, where = namespace): FakeObject[] => fake.all(kind, where).filter((object) => object.metadata.labels?.['ploy.app'] === app.id);
  const writes = (): number => fake.calls.filter((call) => call.method !== 'GET').length;
  const pass = (): Promise<void> => ctx.reconciler.reconcileServer(cluster.id);
  /** The pods of an application are replaced by new ones, which go wrong the given way. */
  const replacePods = (app: ApplicationRecord): void => {
    for (const pod of labelled('Pod', app)) fake.remove('Pod', namespace, pod.metadata.name);
    fake.settle();
  };
  return { ctx, stores, fake, docker, seen, team, project, local, cluster, namespace, namespaceOf, createApp, fresh, settled, running, deploymentsOf, labelled, writes, pass, replacePods };
}

test('an application that runs as its row says is left alone: one look at it, no write, and the proxy is synced', async (t) => {
  const { stores, fake, seen, cluster, namespace, fresh, running, deploymentsOf, writes, pass } = await setup(t);
  const { app, active } = await running('Web');
  const other = await running('Api');
  seen.syncs.length = 0;
  const before = writes();

  await pass();
  assert.deepEqual(seen.states.sort(), [app.id, other.app.id].sort(), 'each application is asked about once in a pass');
  assert.equal(writes(), before);
  assert.deepEqual([fresh(app).status, fresh(app).activeDeploymentId, deploymentsOf(app).length], ['running', active.id, 1]);
  assert.equal(fake.find('Deployment', namespace, 'web')!.spec.replicas, 2);
  assert.deepEqual(seen.syncs, [cluster.id]);
  assert.deepEqual([seen.warnings, seen.errors], [[], []]);

  // An application with a deployment under way is that deployment's: whatever the cluster holds of it, nobody looks.
  const open = stores.deployments.create({ application: other.app, trigger: 'manual', createdBy: null, imageTag: null });
  fake.remove('Deployment', namespace, 'api');
  seen.states.length = 0;
  await pass();
  assert.deepEqual(seen.states, [app.id]);
  assert.deepEqual(deploymentsOf(other.app).map((deployment) => deployment.id), [open.id, other.active.id]);
  assert.equal(fresh(other.app).status, 'running');
});

test('a stopped application is scaled to nothing, and one without an active deployment loses what is left of it', async (t) => {
  const { stores, fake, namespace, fresh, running, deploymentsOf, labelled, writes, pass } = await setup(t);
  const { app } = await running('Web');
  const debris = await running('Left');

  // Stopped in the panel while the cluster could not be told.
  stores.applications.setStatus(app.id, 'stopped');
  // A deployment that never became active left its objects behind.
  stores.applications.setActiveDeployment(debris.app.id, null);
  await pass();
  assert.equal(fake.find('Deployment', namespace, 'web')!.spec.replicas, 0);
  assert.equal(fresh(app).status, 'stopped');
  for (const kind of ['Deployment', 'Service', 'Secret']) assert.deepEqual(labelled(kind, debris.app), [], kind);
  assert.equal(labelled('Secret', app).length > 0, true, 'what belongs to another application stays');
  assert.deepEqual([deploymentsOf(app).length, deploymentsOf(debris.app).length], [1, 1], 'nothing was deployed for either');

  const before = writes();
  await pass();
  assert.equal(writes(), before, 'what is already so is not written again');
});

test('a Deployment that is gone, or is not of the active deployment, is deployed again from the active image', async (t) => {
  const { stores, fake, namespace, fresh, settled, running, deploymentsOf, pass } = await setup(t);
  const { app, active } = await running('Web');

  fake.remove('Deployment', namespace, 'web');
  await pass();
  const healed = deploymentsOf(app)[0]!;
  assert.deepEqual([healed.trigger, healed.createdBy, healed.sourceDeploymentId, healed.imageTag], ['restart', null, active.id, active.imageTag]);
  assert.equal((await settled(healed)).status, 'succeeded');
  const back = fake.find('Deployment', namespace, 'web')!;
  assert.deepEqual([back.spec.replicas, back.spec.template.metadata.labels['ploy.deployment']], [2, healed.id]);
  assert.deepEqual([fresh(app).activeDeploymentId, fresh(app).status], [healed.id, 'running']);

  await pass();
  assert.equal(deploymentsOf(app).length, 2, 'healed once');

  // Left in the middle of a rollout the panel did not see the end of: the pods are of a deployment that is not the active one.
  const stale = structuredClone(fake.find('Deployment', namespace, 'web')!);
  stale.spec.template.metadata.labels['ploy.deployment'] = 'dep_somethingelse';
  fake.put(stale);
  await pass();
  const again = deploymentsOf(app)[0]!;
  assert.deepEqual([again.trigger, again.sourceDeploymentId], ['restart', healed.id]);
  assert.equal((await settled(again)).status, 'succeeded');
  assert.equal(fake.find('Deployment', namespace, 'web')!.spec.template.metadata.labels['ploy.deployment'], again.id);

  // An image that is known to be gone cannot be deployed again: the application says so instead.
  stores.deployments.markImageRemoved(again.id);
  fake.remove('Deployment', namespace, 'web');
  await pass();
  assert.equal(deploymentsOf(app).length, 3);
  assert.equal(fresh(app).status, 'failed');
});

test('self-healing that just failed is not tried again for ten minutes', async (t) => {
  const { stores, fake, namespace, fresh, settled, running, deploymentsOf, pass } = await setup(t);
  const { app } = await running('Web');
  stores.applications.update(app.id, { healthCheckTimeoutSec: 1 });

  // The pods of every new deployment never get ready.
  const heal = fake.fault('unready', { labels: { 'ploy.app': app.id } });
  fake.remove('Deployment', namespace, 'web');
  await pass();
  const first = await settled(deploymentsOf(app)[0]!);
  assert.deepEqual([first.trigger, first.status, first.errorCode], ['restart', 'failed', 'health_timeout']);
  assert.equal(fake.find('Deployment', namespace, 'web'), undefined, 'nothing ran before, so nothing is left');

  await pass();
  await pass();
  assert.equal(deploymentsOf(app).length, 2, 'no deployment each pass');
  assert.equal(fresh(app).status, 'failed');

  // Ten minutes later it is tried once more, and by then the cause is gone.
  heal();
  stores.db.run('UPDATE deployments SET created_at = ? WHERE id = ?', new Date(Date.now() - 11 * 60_000).toISOString(), first.id);
  await pass();
  assert.equal(deploymentsOf(app).length, 3);
  assert.equal((await settled(deploymentsOf(app)[0]!)).status, 'succeeded');
  assert.equal(fresh(app).status, 'running');
});

test('pods in a crash loop, or unavailable for longer than a deployment may take, make the application crashed; it recovers by itself', async (t) => {
  const { stores, fake, seen, namespace, fresh, running, deploymentsOf, pass, replacePods } = await setup(t);
  const { app } = await running('Web');

  const crash = fake.fault('crash', { labels: { 'ploy.app': app.id } });
  replacePods(app);
  await pass();
  assert.equal(fresh(app).status, 'crashed');
  await pass();
  assert.deepEqual(seen.crashed, [app.id], 'said once, not every pass');
  crash();
  replacePods(app);
  await pass();
  assert.equal(fresh(app).status, 'running');

  // Not ready, and not crashing: a moment of that is a rollout or a node that went, longer is an application that is down.
  const unready = fake.fault('unready', { labels: { 'ploy.app': app.id } });
  replacePods(app);
  await pass();
  assert.equal(fresh(app).status, 'running');
  const available = fake.find('Deployment', namespace, 'web')!.status.conditions.find((condition: { type: string }) => condition.type === 'Available');
  assert.equal(available.status, 'False');
  available.lastTransitionTime = new Date(Date.now() - (stores.applications.get(app.id)!.healthCheckTimeoutSec + 31) * 1000).toISOString();
  await pass();
  assert.equal(fresh(app).status, 'crashed');
  assert.deepEqual(seen.crashed, [app.id, app.id]);
  unready();
  replacePods(app);
  await pass();
  assert.equal(fresh(app).status, 'running');
  assert.equal(deploymentsOf(app).length, 1, 'the cluster restarts pods; nothing is deployed for that');

  // Scaled to nothing with kubectl: the row says it runs, so it is scaled back.
  fake.find('Deployment', namespace, 'web')!.spec.replicas = 0;
  await pass();
  assert.equal(fake.find('Deployment', namespace, 'web')!.spec.replicas, 2);
});

test('what no row names any more is removed from the cluster, and the namespace of the platform is never touched', async (t) => {
  const { stores, fake, team, local, cluster, namespace, namespaceOf, running, labelled, pass } = await setup(t);
  const kept = await running('Kept');
  const deleted = await running('Deleted');
  const moved = await running('Moved');
  const elsewhere = stores.projects.create(team.id, 'Old', null);
  const last = await running('Last', undefined, elsewhere);
  // The platform's own namespace, with labels that would make it look like an orphan of each kind.
  fake.put({ kind: 'Namespace', metadata: { name: 'torexploy', labels: { 'ploy.managed': 'true', 'ploy.project': 'prj_gone' } } });
  fake.put({
    kind: 'Deployment',
    metadata: { name: 'torexploy-proxy', namespace: 'torexploy', labels: { 'ploy.managed': 'true', 'ploy.app': 'app_gone' } },
    spec: { replicas: 1, selector: { matchLabels: { app: 'proxy' } }, template: { metadata: { labels: { app: 'proxy' } }, spec: { containers: [{ name: 'proxy', image: 'caddy:2' }] } } },
  });
  // Somebody else's: no label of the platform.
  fake.put({ kind: 'Namespace', metadata: { name: 'theirs' } });

  stores.applications.delete(deleted.app.id);
  stores.applications.moveTo(moved.app.id, local.id);
  stores.applications.delete(last.app.id);
  stores.projects.delete(elsewhere.id);
  await pass();

  for (const kind of ['Deployment', 'Service', 'Secret']) {
    assert.deepEqual(labelled(kind, deleted.app), [], `${kind} of a deleted application`);
    assert.deepEqual(labelled(kind, moved.app), [], `${kind} of an application that moved away`);
  }
  assert.equal(fake.find('Namespace', null, namespaceOf(elsewhere)), undefined, 'the namespace of a deleted project');
  assert.equal(labelled('Deployment', last.app, namespaceOf(elsewhere)).length, 0);
  assert.equal(labelled('Deployment', kept.app).length, 1);
  assert.ok(fake.find('Namespace', null, namespace));
  assert.ok(fake.find('Namespace', null, 'torexploy'));
  assert.ok(fake.find('Deployment', 'torexploy', 'torexploy-proxy'));
  assert.ok(fake.find('Namespace', null, 'theirs'));
  assert.equal(stores.servers.get(cluster.id)!.status, 'ready');
});

test('a registry password that changed reaches the pull Secret, compared once a minute', async (t) => {
  const { stores, fake, team, namespace, running, writes, pass } = await setup(t);
  const registry = stores.registries.create(team.id, { name: 'GitHub', serverAddress: 'ghcr.io', username: 'robot', password: 'first-password-1' });
  await running('Web', 'ghcr.io/acme/web:1.0');
  const password = (): string => JSON.parse(decode(fake.find('Secret', namespace, 'web-pull')!.data['.dockerconfigjson'])).auths['ghcr.io'].password;
  assert.equal(password(), 'first-password-1');

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const before = writes();
  await pass();
  assert.equal(writes(), before, 'a Secret that is the same is not written');

  stores.registries.update(registry.id, { password: 'second-password-2' });
  await pass();
  assert.equal(password(), 'first-password-1', 'not compared again within the minute');
  t.mock.timers.tick(61_000);
  await pass();
  assert.equal(password(), 'second-password-2');
  assert.equal(fake.find('Deployment', namespace, 'web')!.spec.replicas, 2);
});

test('a cluster that does not answer fails its own pass quietly and leaves the other servers to theirs', async (t) => {
  const { ctx, stores, fake, docker, seen, team, fresh, running } = await setup(t);
  const { app } = await running('Web');
  const other = stores.servers.createSsh({ teamId: team.id, name: 'docker', host: '192.0.2.1', port: 22, username: 'root', sealedPrivateKey: 'x', publicKey: 'x', hostKey: 'x' });
  stores.servers.setStatus(other.id, 'ready', null);
  seen.syncs.length = 0;

  fake.failNext(/./, 503, { times: 1000, message: 'the API server is starting' });
  await ctx.reconciler.reconcileAll();
  await ctx.reconciler.reconcileAll();
  assert.deepEqual(seen.errors, [], 'nothing expected is logged as an error');
  assert.deepEqual(seen.warnings, ['Reconcile failed', 'Reconcile failed']);
  assert.equal(docker.listed >= 2, true, 'the Docker servers were visited both times');
  assert.equal(seen.syncs.filter((id) => id === other.id).length, 2);
  assert.equal(fresh(app).status, 'running', 'an application nobody could look at is not judged');
});

test('a cluster is looked at every 15 seconds until its row is gone', async (t) => {
  const { ctx, stores, cluster } = await setup(t);
  const passes: string[] = [];
  ctx.reconciler.reconcileServer = async (serverId) => void passes.push(serverId);
  const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.enable({ apis: ['setTimeout'] });

  ctx.reconciler.watch(cluster.id);
  ctx.reconciler.watch(cluster.id);
  await turn();
  assert.deepEqual(passes, [], 'the first look is the caller\'s');
  t.mock.timers.tick(14_000);
  await turn();
  assert.deepEqual(passes, []);
  t.mock.timers.tick(1_000);
  await turn();
  assert.deepEqual(passes, [cluster.id]);
  t.mock.timers.tick(15_000);
  await turn();
  assert.deepEqual(passes, [cluster.id, cluster.id]);

  stores.servers.delete(cluster.id);
  for (let index = 0; index < 4; index++) {
    t.mock.timers.tick(15_000);
    await turn();
  }
  assert.deepEqual(passes, [cluster.id, cluster.id], 'the timer ended with the row');
});
