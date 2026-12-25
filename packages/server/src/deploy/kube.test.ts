/**
 * The pipeline for an application on a cluster.
 *
 * The cluster is the fake API server, whose controllers really roll pods over, and the builder is a stand-in for the
 * Engine API that keeps images by name: pulls, tags, pushes and removals are the real requests of the real client.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { concatZip, createZip } from '@ploy/shared';
import { startFakeCluster, type FakeObject } from '../kube/fake.fixture.ts';
import { KubeWorkloads } from '../kube/workloads.ts';
import { generateToken } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import { createContext } from '../main.ts';
import type { ApplicationRecord, DeploymentRecord } from '../store/index.ts';
import { uploadPath } from './uploads.ts';

const digestOf = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const decode = (value: string): string => Buffer.from(value, 'base64').toString('utf8');
const isReady = (pod: FakeObject): boolean => (pod.status?.conditions ?? []).some((entry: { type: string; status: string }) => entry.type === 'Ready' && entry.status === 'True');

/** The Engine API as far as a cluster's builder is asked: images by name, and what was pulled and pushed with which login. */
class FakeDocker {
  readonly images = new Set<string>();
  /** What `RepoDigests` holds for an image once it was pulled. */
  readonly digests = new Map<string, string[]>();
  readonly pulls: { image: string; auth: string | null }[] = [];
  readonly pushes: { reference: string; auth: string | null }[] = [];
  /** What the registry refuses a push with. */
  pushError: string | null = null;
  /** What a pull ends with instead of an image. */
  pullError: string | null = null;
  requests = 0;
  server!: Server;

  private handle(method: string, rawUrl: string, headers: IncomingHttpHeaders): { status: number; json?: unknown; lines?: unknown[] } {
    const url = new URL(rawUrl, 'http://docker');
    const path = url.pathname.replace(/^\/v1\.\d+/, '');
    const auth = typeof headers['x-registry-auth'] === 'string' ? headers['x-registry-auth'] : null;
    if (path === '/version') return { status: 200, json: { Version: '28.0.1', ApiVersion: '1.47', Os: 'linux', Arch: 'amd64' } };
    if (path === '/images/create') {
      const image = `${url.searchParams.get('fromImage')}:${url.searchParams.get('tag')}`;
      if (this.pullError !== null) return { status: 200, lines: [{ errorDetail: { message: this.pullError }, error: this.pullError }] };
      this.images.add(image);
      this.pulls.push({ image, auth });
      return { status: 200, lines: [{ status: 'Pull complete' }] };
    }
    const image = /^\/images\/(.+)\/(json|tag|push)$/.exec(path);
    if (image !== null) {
      const name = decodeURIComponent(image[1]!);
      if (image[2] === 'push') {
        const tag = url.searchParams.get('tag');
        if (!this.images.has(`${name}:${tag}`)) return { status: 404, json: { message: `No such image: ${name}:${tag}` } };
        this.pushes.push({ reference: `${name}:${tag}`, auth });
        const first = { status: `The push refers to repository [${name}]` };
        if (this.pushError !== null) return { status: 200, lines: [first, { errorDetail: { message: this.pushError }, error: this.pushError }] };
        const digest = digestOf(`${name}:${tag}`);
        return { status: 200, lines: [first, { status: 'Pushed', id: '5f70bf18a086' }, { status: `${tag}: digest: ${digest} size: 1234` }, { progressDetail: {}, aux: { Tag: tag, Digest: digest, Size: 1234 } }] };
      }
      if (!this.images.has(name)) return { status: 404, json: { message: `No such image: ${name}` } };
      if (image[2] === 'tag') {
        this.images.add(`${url.searchParams.get('repo')}:${url.searchParams.get('tag')}`);
        return { status: 201 };
      }
      return { status: 200, json: { Id: digestOf(name), RepoTags: [name], RepoDigests: this.digests.get(name) ?? [], Architecture: 'amd64', Size: 1, Created: '', Config: { ExposedPorts: { '80/tcp': {} } } } };
    }
    const removed = /^\/images\/(.+)$/.exec(path);
    if (removed !== null && method === 'DELETE') return this.images.delete(decodeURIComponent(removed[1]!)) ? { status: 200, json: [] } : { status: 404, json: { message: 'No such image' } };
    return { status: 404, json: { message: `fake daemon: unhandled ${method} ${path}` } };
  }

  async listen(socket: string): Promise<void> {
    this.server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        this.requests += 1;
        const result = this.handle(req.method ?? 'GET', req.url ?? '/', req.headers);
        res.statusCode = result.status;
        if (result.json !== undefined) res.setHeader('content-type', 'application/json');
        res.end(result.json !== undefined ? JSON.stringify(result.json) : (result.lines ?? []).map((line) => `${JSON.stringify(line)}\n`).join(''));
      });
    });
    await new Promise<void>((resolve) => this.server.listen(socket, resolve));
  }
}

function kubeconfig(server: string): string {
  return ['apiVersion: v1', 'kind: Config', 'clusters:', '- name: c', '  cluster:', `    server: ${server}`, 'contexts:', '- name: c', '  context: { cluster: c, user: u }', 'current-context: c', 'users:', '- name: u', '  user:', '    token: test-token', ''].join('\n');
}

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-kube-'));
  const docker = new FakeDocker();
  await docker.listen(join(dir, 'docker.sock'));
  const fake = await startFakeCluster({ tickMs: 0, nodes: 2 });
  // The controllers make one pass each time a rollout is asked how it is going.
  fake.on('GET', /^\/apis\/apps\/v1\/namespaces\/[^/]+\/deployments\/[^/]+$/, () => {
    fake.tick();
    return undefined;
  });
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket: join(dir, 'docker.sock'), drainMs: 0, logLevel: 'error', kubeAllowLocal: true });
  const { stores } = ctx;
  ctx.kube.workloads = new KubeWorkloads({ stores, connections: ctx.connections, config: ctx.config, logger: ctx.logger, pollMs: 5 });
  // The proxy of a cluster has its own tests; here it is asked, and may be told to fail.
  const proxy = { syncs: 0, error: null as Error | null };
  ctx.proxy.requestSync = async () => {
    proxy.syncs += 1;
    if (proxy.error !== null) throw proxy.error;
  };
  const warnings: string[] = [];
  ctx.logger.warn = (message) => void warnings.push(message);

  const team = stores.teams.create('Ops');
  const project = stores.projects.create(team.id, 'Shop', null);
  // The panel's own machine pulls and builds for the cluster.
  const local = stores.servers.ensureLocal('local');
  stores.servers.setStatus(local.id, 'ready', null);
  stores.servers.setDockerInfo(local.id, { version: '28.0.1', apiVersion: '1.47', os: 'linux', arch: 'x86_64', cpus: 4, memoryBytes: 8e9 });
  const row = stores.servers.createKube({ teamId: team.id, name: 'Cluster', sealedKubeconfig: ctx.secrets.seal(kubeconfig(fake.url), 'kube') });
  const nodes = (arch: string) => ['node-1', 'node-2'].map((name, index) => ({ name, ready: true, controlPlane: index === 0, arch, cpus: 4, memoryBytes: 8e9, address: `10.0.0.${index + 1}`, version: 'v1.37.4+k3s1' }));
  const setNodes = (arch: string): void => stores.servers.setKubeInfo(row.id, { version: 'v1.37.4+k3s1', nodes: nodes(arch), address: '203.0.113.10', issue: null, issueDetail: null, metrics: true, storage: 'volume', expiresAt: null });
  setNodes('amd64');
  stores.servers.setStatus(row.id, 'ready', null);
  const namespace = `ploy-${project.id.slice(project.id.indexOf('_') + 1)}`;

  t.after(async () => {
    await ctx.deployer.shutdown();
    await ctx.connections.closeAll();
    stores.db.close();
    docker.server.close();
    await fake.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const createApp = (name: string, image: string | null = 'nginx:alpine', kind: 'web' | 'worker' | 'compose' = 'web'): ApplicationRecord =>
    stores.applications.create({
      projectId: project.id,
      teamId: team.id,
      serverId: row.id,
      name,
      slug: name.toLowerCase(),
      kind,
      sourceType: kind === 'compose' ? 'raw' : image === null ? 'upload' : 'image',
      githubInstallationId: null,
      repository: null,
      gitUrl: null,
      branch: null,
      image,
      sealedHookToken: ctx.secrets.seal(generateToken(), 'hook'),
      ...(kind === 'compose' ? { composeFile: 'services:\n  web:\n    image: nginx:alpine\n' } : {}),
    });
  /** An archive to build from, and a `docker` command that "builds" by creating the image in the daemon `DOCKER_HOST` names. */
  const withSources = async (app: ApplicationRecord): Promise<void> => {
    const archive = uploadPath(ctx.config.dataDir, app.id, 'upl_1');
    mkdirSync(dirname(archive), { recursive: true });
    writeFileSync(archive, concatZip(await createZip([{ path: 'index.html', data: new TextEncoder().encode('hi') }])));
    stores.applications.setUpload(app.id, { id: 'upl_1', name: 'site.zip', size: 10, files: 1, bytes: 2, uploadedAt: new Date().toISOString() });
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'docker'), `#!/bin/sh
tag=''; while [ $# -gt 0 ]; do case "$1" in --tag|-t) tag="$2";; --tag=*) tag="\${1#--tag=}";; esac; shift; done
[ -z "$tag" ] || curl -sf --unix-socket "\${DOCKER_HOST#unix://}" -X POST "http://docker/images/create?fromImage=\${tag%:*}&tag=\${tag##*:}" >/dev/null
`);
    chmodSync(join(bin, 'docker'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    t.after(() => void (process.env.PATH = path));
  };
  const fresh = (app: ApplicationRecord): ApplicationRecord => stores.applications.get(app.id)!;
  const settled = async (deployment: DeploymentRecord): Promise<DeploymentRecord> => {
    for (let waited = 0; waited < 50_000; waited += 20) {
      const current = stores.deployments.get(deployment.id)!;
      if (['succeeded', 'failed', 'cancelled'].includes(current.status) && !ctx.deployer.isRunning(current.applicationId)) return current;
      await sleep(20);
    }
    throw new Error('the deployment did not settle');
  };
  const deploy = (app: ApplicationRecord): Promise<DeploymentRecord> => settled(ctx.deployer.enqueue({ app: fresh(app), trigger: 'manual', createdBy: null }));
  const logOf = (deployment: DeploymentRecord): { text: string; stage?: string }[] =>
    readFileSync(join(ctx.config.dataDir, 'logs', 'deployments', `${deployment.id}.log`), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { text: string; stage?: string });
  const textOf = (deployment: DeploymentRecord): string => logOf(deployment).map((line) => line.text).join('\n');
  const named = (kind: string, name: string): FakeObject => {
    const object = fake.find(kind, namespace, name);
    assert.ok(object, `${kind} ${name} exists`);
    return object;
  };
  const labelled = (kind: string, app: ApplicationRecord): FakeObject[] => fake.all(kind, namespace).filter((object) => object.metadata.labels?.['ploy.app'] === app.id);
  const podsOf = (deployment: DeploymentRecord): FakeObject[] => fake.all('Pod', namespace).filter((pod) => pod.metadata.labels?.['ploy.deployment'] === deployment.id);
  /** A deployment whose pods never get ready, once the first of them is there: the rollout is waiting. */
  const stuck = async (app: ApplicationRecord): Promise<DeploymentRecord> => {
    const deployment = ctx.deployer.enqueue({ app: fresh(app), trigger: 'manual', createdBy: null });
    fake.fault('unready', { labels: { 'ploy.deployment': deployment.id } });
    while (podsOf(deployment).length === 0) await sleep(10);
    return deployment;
  };
  return { ctx, stores, docker, fake, proxy, warnings, team, project, local, cluster: row, setNodes, namespace, createApp, withSources, fresh, settled, deploy, logOf, textOf, named, labelled, podsOf, stuck };
}

test('an image is pulled by the builder, pinned to its digest in its own repository, and rolled out by the cluster', async (t) => {
  const { ctx, stores, docker, fake, proxy, team, namespace, createApp, fresh, deploy, logOf, textOf, named, labelled } = await setup(t);
  const app = createApp('Web', 'ghcr.io/acme/web:1.0');
  stores.applications.update(app.id, { replicas: 2, healthCheckPath: '/healthz' });
  stores.domains.create({ applicationId: app.id, teamId: team.id, host: 'shop.example.uz', https: true, port: null, isGenerated: false });
  stores.env.replace({ applicationId: app.id }, [{ key: 'SECRET_TOKEN', value: 'super-secret-value-123' }]);
  stores.registries.create(team.id, { name: 'GitHub', serverAddress: 'ghcr.io', username: 'robot', password: 'ghp_registry_secret_1' });
  // The builder is shared: it holds the same content from somebody's mirror too, and lists that first.
  const pinned = `ghcr.io/acme/web@${digestOf('web 1.0')}`;
  docker.digests.set('ghcr.io/acme/web:1.0', [`mirror.example.com/acme/web@${digestOf('web 1.0')}`, pinned]);

  const first = await deploy(app);
  assert.equal(first.status, 'succeeded', first.errorMessage ?? '');
  assert.equal(first.imageTag, pinned);
  assert.deepEqual(first.containers, ['web'], 'the name of the Deployment, never a container');
  assert.equal(first.port, 80, 'the port comes from the image EXPOSE when not configured');
  assert.deepEqual([fresh(app).activeDeploymentId, fresh(app).status], [first.id, 'running']);
  assert.equal(proxy.syncs, 1);

  assert.deepEqual(docker.pulls.map((pull) => pull.image), ['ghcr.io/acme/web:1.0']);
  assert.deepEqual(JSON.parse(Buffer.from(docker.pulls[0]!.auth!, 'base64url').toString('utf8')), { username: 'robot', password: 'ghp_registry_secret_1', serveraddress: 'ghcr.io' });
  assert.ok(docker.images.has('ghcr.io/acme/web:1.0'), 'the pulled tag is left on the builder');
  assert.equal(docker.pushes.length, 0);

  const deployment = named('Deployment', 'web');
  assert.equal(deployment.metadata.labels?.['ploy.deployment'], first.id);
  assert.equal(deployment.spec.replicas, 2);
  const pod = deployment.spec.template.spec;
  assert.equal(pod.containers[0].image, pinned);
  assert.equal(pod.containers[0].command, undefined);
  assert.equal(pod.containers[0].ports[0].containerPort, 80);
  assert.equal(pod.containers[0].readinessProbe.httpGet.path, '/healthz');
  assert.equal(pod.nodeSelector, undefined, 'an image that was not built here may be for any node');
  assert.deepEqual(pod.imagePullSecrets, [{ name: 'web-pull' }]);
  assert.deepEqual(JSON.parse(decode(named('Secret', 'web-pull').data['.dockerconfigjson'])).auths['ghcr.io'], { username: 'robot', password: 'ghp_registry_secret_1', auth: Buffer.from('robot:ghp_registry_secret_1').toString('base64') });
  const envName = `web-env-${first.id.slice(first.id.indexOf('_') + 1).slice(0, 8)}`;
  assert.equal(pod.containers[0].envFrom[0].secretRef.name, envName);
  const env = Object.fromEntries(Object.entries(named('Secret', envName).data as Record<string, string>).map(([key, value]) => [key, decode(value)]));
  assert.deepEqual(
    { SECRET_TOKEN: env.SECRET_TOKEN, PORT: env.PORT, HOST: env.HOST, PLOY_APP: env.PLOY_APP, PLOY_DEPLOYMENT_ID: env.PLOY_DEPLOYMENT_ID, PLOY_PUBLIC_URL: env.PLOY_PUBLIC_URL, TZ: env.TZ },
    { SECRET_TOKEN: 'super-secret-value-123', PORT: '80', HOST: '0.0.0.0', PLOY_APP: 'web', PLOY_DEPLOYMENT_ID: first.id, PLOY_PUBLIC_URL: 'https://shop.example.uz', TZ: stores.settings.timezone() },
  );
  assert.equal(named('Service', 'web').spec.ports[0].port, 80);
  assert.equal(labelled('Pod', app).filter(isReady).length, 2, 'it succeeded only when the pods were ready');

  // The log has the shape of every deployment's: the same stages, in order, and no secret.
  assert.deepEqual(
    logOf(first).filter((line) => line.stage !== undefined).map((line) => [line.stage, line.text]),
    [
      ['fetch', 'Pulling ghcr.io/acme/web:1.0 (signed in to ghcr.io as robot)'],
      ['start', 'Starting 2 replica(s) on port 80'],
      ['health', 'Health check: GET /healthz on port 80'],
      ['switch', 'Switching traffic to the new deployment'],
    ],
  );
  const text = textOf(first);
  assert.match(text, new RegExp(`^Deployment ${first.id} · manual · Web on Cluster\\n`));
  assert.match(text, new RegExp(`Pinned to ${pinned}\\n`));
  assert.match(text, new RegExp(`Applied web in namespace ${namespace} with 2 replica\\(s\\)\\nHealth check`));
  assert.match(text, /The new version is running: 2 of 2 ready\nSwitching traffic[\s\S]*✓ Traffic switched to the new deployment\n✓ Deployed in \d+s$/);
  assert.ok(!text.includes('super-secret-value-123') && !text.includes('ghp_registry_secret_1'));

  // A second and a third deployment are rolling updates of the one Deployment. Each has its environment in a Secret
  // of its own; the one that runs and the one before it keep theirs.
  stores.env.replace({ applicationId: app.id }, [{ key: 'SECRET_TOKEN', value: 'another-secret-value-456' }]);
  const second = await deploy(app);
  assert.equal(second.status, 'succeeded', second.errorMessage ?? '');
  assert.equal(fake.all('Deployment', namespace).length, 1);
  assert.equal(labelled('Secret', app).filter((secret) => secret.metadata.labels?.['ploy.role'] === 'env').length, 2);
  assert.deepEqual(logOf(second).at(-2), { ...logOf(second).at(-2), stage: 'drain', text: 'Nothing to retire: the cluster stopped the previous pods as the new ones became ready' });
  const third = await deploy(app);
  assert.equal(third.status, 'succeeded', third.errorMessage ?? '');
  assert.deepEqual(labelled('Secret', app).map((secret) => secret.metadata.labels?.['ploy.deployment']).filter((id) => id !== undefined).sort(), [second.id, third.id].sort());
  assert.equal(named('Deployment', 'web').metadata.labels?.['ploy.deployment'], third.id);
  assert.equal(fresh(app).activeDeploymentId, third.id);
  assert.equal(ctx.deployer.isRunning(app.id), false);
});

test('an image on Docker Hub is pinned whatever way it is written; one without a digest of its own repository stays as it is; a worker gets no port', async (t) => {
  const { stores, docker, fake, namespace, createApp, deploy, named } = await setup(t);
  const hub = createApp('Hub', 'docker.io/library/nginx:1.27');
  docker.digests.set('docker.io/library/nginx:1.27', [`nginx@${digestOf('nginx')}`]);
  const pinned = await deploy(hub);
  assert.equal(pinned.imageTag, `nginx@${digestOf('nginx')}`);
  assert.equal(named('Deployment', 'hub').spec.template.spec.imagePullSecrets, undefined, 'no stored login: an anonymous pull, and no Secret');
  assert.equal(fake.find('Secret', namespace, 'hub-pull'), undefined);

  // Built on the builder and never pulled, or only known from another registry: nothing to pin to.
  const plain = createApp('Plain', 'registry.example.uz:5000/team/app:latest');
  docker.digests.set('registry.example.uz:5000/team/app:latest', [`mirror.example.com/team/app@${digestOf('other')}`]);
  assert.equal((await deploy(plain)).imageTag, 'registry.example.uz:5000/team/app:latest');

  const worker = createApp('Queue', 'ghcr.io/acme/queue:2', 'worker');
  stores.applications.update(worker.id, { startCommand: 'node queue.js --home=$HOME' });
  const queued = await deploy(worker);
  assert.deepEqual([queued.status, queued.port], ['succeeded', null]);
  assert.equal(fake.find('Service', namespace, 'queue'), undefined);
  // The command rule of every deployment, as an argv, with `$` kept for the shell.
  assert.deepEqual(named('Deployment', 'queue').spec.template.spec.containers[0].command, ['sh', '-c', 'node queue.js --home=$$HOME']);

  // An image made for the nodes' processor only: the builder cannot hold it, the cluster can run it.
  docker.pullError = 'no matching manifest for linux/amd64 in the manifest list entries';
  const arm = await deploy(createApp('Arm', 'ghcr.io/acme/arm-only:1'));
  assert.deepEqual([arm.status, arm.imageTag], ['succeeded', 'ghcr.io/acme/arm-only:1'], arm.errorMessage ?? '');
  // Any other failed pull is the deployment's.
  docker.pullError = 'pull access denied for acme/private';
  const denied = await deploy(createApp('Denied', 'ghcr.io/acme/private:1'));
  assert.deepEqual([denied.status, denied.errorCode], ['failed', 'pull_failed']);
});

test('sources are built on the builder, pushed to the registry of the cluster and deployed by digest; a restart needs no Docker', async (t) => {
  const { ctx, stores, docker, team, cluster, createApp, withSources, fresh, settled, deploy, textOf, named } = await setup(t);
  const registry = stores.registries.create(team.id, { name: 'Ours', serverAddress: 'registry.example.uz', username: 'pusher', password: 'registry-push-secret-1' });
  stores.servers.setRegistry(cluster.id, registry.id, 'team/apps');
  const app = createApp('Site', null);
  await withSources(app);

  const built = await deploy(app);
  assert.equal(built.status, 'succeeded', textOf(built));
  const tag = `site-${app.id.slice(app.id.indexOf('_') + 1).slice(0, 6)}-${built.id.slice(built.id.indexOf('_') + 1).slice(0, 14)}`;
  assert.deepEqual(docker.pushes.map((push) => push.reference), [`registry.example.uz/team/apps:${tag}`]);
  assert.deepEqual(JSON.parse(Buffer.from(docker.pushes[0]!.auth!, 'base64url').toString('utf8')), { username: 'pusher', password: 'registry-push-secret-1', serveraddress: 'registry.example.uz' });
  const reference = `registry.example.uz/team/apps@${digestOf(`registry.example.uz/team/apps:${tag}`)}`;
  assert.equal(built.imageTag, reference, 'what runs is named by its digest, not by a tag somebody could move');
  assert.ok(built.buildDurationMs !== null);
  assert.deepEqual([...docker.images], [], 'the build cache stays on the builder; neither tag of the image does');

  const pod = named('Deployment', 'site').spec.template.spec;
  assert.equal(pod.containers[0].image, reference);
  assert.deepEqual(pod.nodeSelector, { 'kubernetes.io/arch': 'amd64' }, 'a built image runs on nodes of the kind it was built for');
  assert.deepEqual(pod.imagePullSecrets, [{ name: 'site-pull' }]);
  assert.equal(JSON.parse(decode(named('Secret', 'site-pull').data['.dockerconfigjson'])).auths['registry.example.uz'].username, 'pusher');
  const text = textOf(built);
  assert.match(text, /Unpacking site\.zip[\s\S]*Building on local[\s\S]*✓ Built in [\d.]+s\nPushing registry\.example\.uz\/team\/apps:site-[\s\S]*✓ Pushed in [\d.]+s\nStarting 1 replica/);
  assert.ok(!text.includes('registry-push-secret-1'));

  // A restart is a rolling update of the same image. No Docker is asked: the builder may be away.
  const requests = docker.requests;
  stores.servers.setStatus(stores.servers.getLocal()!.id, 'offline', 'gone');
  const restart = await settled(ctx.deployer.restart(fresh(app), null));
  assert.equal(restart.status, 'succeeded', restart.errorMessage ?? '');
  assert.deepEqual([restart.trigger, restart.imageTag, restart.port], ['restart', reference, built.port]);
  assert.equal(docker.requests, requests);
  assert.match(textOf(restart), new RegExp(`Reusing image ${reference.replace(/[.]/g, '\\.')} — no build needed`));
  const again = named('Deployment', 'site');
  assert.equal(again.metadata.labels?.['ploy.deployment'], restart.id);
  assert.deepEqual(again.spec.template.spec.nodeSelector, { 'kubernetes.io/arch': 'amd64' }, 'the cluster remembers what the image was built for');
  assert.equal(fresh(app).activeDeploymentId, restart.id);

  // A registry that refuses the push fails the deployment with its own reason, and what runs is not touched.
  stores.servers.setStatus(stores.servers.getLocal()!.id, 'ready', null);
  docker.pushError = 'denied: requested access to the resource is denied';
  const refused = await deploy(app);
  assert.deepEqual([refused.status, refused.errorCode], ['failed', 'push_failed']);
  assert.match(refused.errorMessage ?? '', /^Could not push registry\.example\.uz\/team\/apps:site-.*: denied: requested access/);
  assert.deepEqual([...docker.images], []);
  assert.equal(named('Deployment', 'site').metadata.labels?.['ploy.deployment'], restart.id);
  assert.deepEqual([fresh(app).activeDeploymentId, fresh(app).status], [restart.id, 'running']);
});

test('a build is refused before it starts without a registry, or when no node is of the builder\'s kind; a Compose stack is refused at once', async (t) => {
  const { stores, docker, fake, team, cluster, setNodes, namespace, createApp, withSources, deploy, textOf } = await setup(t);
  const app = createApp('Site', null);
  await withSources(app);

  const bare = await deploy(app);
  assert.deepEqual([bare.status, bare.errorCode], ['failed', 'kube_registry_missing']);
  assert.match(bare.errorMessage ?? '', /^Cluster has no registry for built images/);

  const registry = stores.registries.create(team.id, { name: 'Ours', serverAddress: 'registry.example.uz', username: 'pusher', password: 'registry-push-secret-1' });
  stores.servers.setRegistry(cluster.id, registry.id, 'team/apps');
  setNodes('arm64');
  const other = await deploy(app);
  assert.deepEqual([other.status, other.errorCode], ['failed', 'kube_arch_mismatch']);
  assert.match(other.errorMessage ?? '', /^The build server local builds for amd64 and the nodes of Cluster are arm64/);
  assert.doesNotMatch(textOf(other), /Building on|Build plan/);

  // A build server of the right kind that is away is said plainly, as on a Docker server.
  setNodes('amd64');
  const builder = stores.servers.createSsh({ teamId: team.id, name: 'strong', host: '192.0.2.1', port: 22, username: 'root', sealedPrivateKey: 'x', publicKey: 'x', hostKey: 'x' });
  stores.servers.update(cluster.id, { buildServerId: builder.id });
  const away = await deploy(app);
  assert.equal(away.status, 'failed');
  assert.match(away.errorMessage ?? '', /^The build server strong is not ready, and Cluster has no Docker of its own/);

  const stack = createApp('Stack', null, 'compose');
  const refused = await deploy(stack);
  assert.deepEqual([refused.status, refused.errorCode], ['failed', 'kubernetes']);

  assert.equal(docker.pushes.length, 0);
  assert.deepEqual(docker.pulls, [], 'nothing was built or pulled');
  assert.equal(fake.all('Deployment', namespace).length, 0);
});

test('a rollout that fails leaves the previous version serving, with the reason and the cluster\'s account in the log', async (t) => {
  const { ctx, stores, fake, createApp, fresh, settled, deploy, textOf, named, labelled, podsOf } = await setup(t);
  const app = createApp('Web');
  stores.applications.update(app.id, { replicas: 2 });
  const good = await deploy(app);
  assert.equal(good.status, 'succeeded', good.errorMessage ?? '');
  const before = structuredClone(named('Deployment', 'web').spec.template);

  // Pods that run and never get ready.
  stores.applications.update(app.id, { healthCheckTimeoutSec: 1 });
  const bad = ctx.deployer.enqueue({ app: fresh(app), trigger: 'manual', createdBy: null });
  fake.fault('unready', { labels: { 'ploy.deployment': bad.id } });
  const failed = await settled(bad);
  assert.deepEqual([failed.status, failed.errorCode], ['failed', 'health_timeout']);
  assert.equal(failed.errorMessage, 'The new version did not pass its health check within 1 seconds');
  assert.match(textOf(failed), /Health check: GET|Waiting for the app to accept connections on port 80/);
  assert.match(textOf(failed), /The previous version was put back\n✗ The new version did not pass its health check within 1 seconds$/);
  assert.deepEqual([fresh(app).activeDeploymentId, fresh(app).status], [good.id, 'running']);
  assert.deepEqual(named('Deployment', 'web').spec.template, before);
  assert.deepEqual(failed.containers, [], 'a deployment that never served names nothing');
  fake.settle();
  assert.deepEqual([podsOf(failed).length, labelled('Pod', app).filter(isReady).length], [0, 2]);

  // A rollback whose image the cluster cannot pull: the version that runs stays, and the old one is not written off,
  // because a registry that timed out fails the same way as one that lost the image.
  stores.applications.update(app.id, { image: 'nginx:1.27' });
  const newer = await deploy(app);
  assert.equal(newer.status, 'succeeded', newer.errorMessage ?? '');
  const rollback = ctx.deployer.redeploy(fresh(app), stores.deployments.get(good.id)!, null);
  fake.fault('pull', { labels: { 'ploy.deployment': rollback.id } });
  const gone = await settled(rollback);
  assert.deepEqual([gone.trigger, gone.status, gone.errorCode], ['rollback', 'failed', 'pull_failed']);
  assert.equal(stores.deployments.get(good.id)!.imageRemoved, false);
  assert.equal(stores.deployments.get(newer.id)!.imageRemoved, false);
  assert.equal(named('Deployment', 'web').metadata.labels?.['ploy.deployment'], newer.id);
  assert.equal(fresh(app).activeDeploymentId, newer.id);
});

test('a proxy that cannot be synced after the rollout is a warning in the log, not a failed deployment', async (t) => {
  const { proxy, createApp, fresh, deploy, textOf, named } = await setup(t);
  const app = createApp('Web');
  proxy.error = new Error('the proxy pod did not take the configuration');
  const deployment = await deploy(app);
  assert.equal(deployment.status, 'succeeded', deployment.errorMessage ?? '');
  assert.match(textOf(deployment), /Switching traffic to the new deployment\nRouting warning: the proxy pod did not take the configuration\n✓ Deployed in/);
  assert.deepEqual([fresh(app).activeDeploymentId, fresh(app).status], [deployment.id, 'running']);
  assert.equal(named('Deployment', 'web').metadata.labels?.['ploy.deployment'], deployment.id);
});

test('stop scales to nothing, start scales back or deploys again, restart and rollback are rolling updates, history is rows and logs only', async (t) => {
  const { ctx, stores, docker, fake, proxy, namespace, createApp, fresh, settled, deploy, named } = await setup(t);
  const app = createApp('Web');
  stores.applications.update(app.id, { replicas: 2 });
  const v1 = await deploy(app);
  stores.applications.update(app.id, { image: 'nginx:1.27' });
  const v2 = await deploy(app);
  assert.deepEqual([v1.status, v2.status], ['succeeded', 'succeeded']);

  let syncs = proxy.syncs;
  await ctx.deployer.stop(fresh(app));
  assert.equal(fresh(app).status, 'stopped');
  assert.equal(named('Deployment', 'web').spec.replicas, 0);
  assert.equal(proxy.syncs, syncs + 1, 'the proxy shows the unavailable page');
  fake.settle();
  assert.equal(fake.all('Pod', namespace).length, 0);

  syncs = proxy.syncs;
  assert.equal(await ctx.deployer.start(fresh(app), null), null);
  assert.deepEqual([fresh(app).status, named('Deployment', 'web').spec.replicas, proxy.syncs], ['running', 2, syncs + 1]);
  assert.equal(named('Deployment', 'web').metadata.labels?.['ploy.deployment'], v2.id, 'the same Deployment, scaled back');

  // Stopped, and the Deployment is gone from the cluster: starting deploys the active image again.
  await ctx.deployer.stop(fresh(app));
  fake.remove('Deployment', namespace, 'web');
  const started = await ctx.deployer.start(fresh(app), null);
  assert.ok(started !== null);
  const revived = await settled(started);
  assert.deepEqual([revived.trigger, revived.status, revived.imageTag], ['restart', 'succeeded', v2.imageTag]);
  assert.deepEqual([fresh(app).status, named('Deployment', 'web').spec.replicas], ['running', 2]);

  const uid = named('Deployment', 'web').metadata.uid;
  const restart = await settled(ctx.deployer.restart(fresh(app), null));
  assert.deepEqual([restart.status, restart.imageTag], ['succeeded', v2.imageTag]);
  assert.equal(named('Deployment', 'web').metadata.uid, uid, 'the same object, rolled over');
  assert.equal(named('Deployment', 'web').metadata.labels?.['ploy.deployment'], restart.id);

  const rollback = await settled(ctx.deployer.redeploy(fresh(app), stores.deployments.get(v1.id)!, null));
  assert.deepEqual([rollback.trigger, rollback.status, rollback.imageTag], ['rollback', 'succeeded', v1.imageTag]);
  assert.equal(named('Deployment', 'web').spec.template.spec.containers[0].image, 'nginx:alpine');
  assert.equal(fresh(app).activeDeploymentId, rollback.id);

  // Deleting deployments asks neither Docker nor the cluster.
  const requests = [docker.requests, fake.calls.length];
  assert.deepEqual(await ctx.deployer.deleteDeployment(fresh(app), stores.deployments.get(v2.id)!), { imageRemoved: false });
  assert.equal(stores.deployments.get(v2.id), undefined);
  const cleaned = await ctx.deployer.cleanupHistory(fresh(app));
  assert.deepEqual([cleaned.imagesRemoved, cleaned.removed > 0], [0, true]);
  assert.deepEqual([docker.requests, fake.calls.length], requests);
  assert.ok(stores.deployments.get(rollback.id), 'the active deployment stays');

  // Nothing is written to a cluster that is not ready.
  stores.servers.setStatus(fresh(app).serverId, 'error', 'Another panel runs this cluster', 'kube_other_panel');
  const writes = (): number => fake.calls.filter((call) => call.method !== 'GET').length;
  const quiet = writes();
  const unreachable = (error: unknown): boolean => error instanceof AppError && error.code === 'server_unreachable' && /Cluster is not ready: Another panel/.test(error.message);
  await assert.rejects(ctx.deployer.stop(fresh(app)), unreachable);
  assert.equal(fresh(app).status, 'running');
  await assert.rejects(ctx.deployer.start(fresh(app), null), unreachable);
  assert.equal(writes(), quiet);
});

test('stop and delete wait for a cancelled deployment to put the previous version back, so that it does not undo them', async (t) => {
  const { ctx, stores, fake, warnings, namespace, createApp, fresh, deploy, named, labelled, stuck } = await setup(t);
  const app = createApp('Web');
  stores.applications.update(app.id, { replicas: 2 });
  const good = await deploy(app);
  assert.equal(good.status, 'succeeded', good.errorMessage ?? '');

  // A deployment that is not cancelled is still in the way.
  const first = await stuck(app);
  await assert.rejects(ctx.deployer.stop(fresh(app)), (error: unknown) => error instanceof AppError && error.code === 'deployment_in_progress');
  assert.equal(ctx.deployer.cancel(first.id), true);
  await ctx.deployer.stop(fresh(app));
  assert.equal(stores.deployments.get(first.id)!.status, 'cancelled');
  const deployment = named('Deployment', 'web');
  assert.deepEqual([deployment.spec.replicas, deployment.metadata.labels?.['ploy.deployment'], fresh(app).status], [0, good.id, 'stopped']);

  // Deleted in the middle of a rollout: nothing of the application is left, not even what the cancelled rollout put back.
  assert.equal(await ctx.deployer.start(fresh(app), null), null);
  const second = await stuck(app);
  await ctx.deployer.remove(fresh(app), false);
  assert.equal(ctx.deployer.isRunning(app.id), false);
  assert.equal(stores.applications.get(app.id), undefined);
  assert.equal(stores.deployments.get(second.id), undefined);
  for (const kind of ['Deployment', 'Service', 'Secret', 'HorizontalPodAutoscaler']) assert.deepEqual(labelled(kind, app), [], kind);
  assert.ok(fake.find('Namespace', null, namespace), 'the namespace is the project\'s');

  // A cluster that is not ready is left alone, and the application goes all the same: the reconciler removes what stays.
  const other = createApp('Other');
  assert.equal((await deploy(other)).status, 'succeeded');
  stores.servers.setStatus(other.serverId, 'offline', 'gone');
  await ctx.deployer.remove(fresh(other), false);
  assert.equal(stores.applications.get(other.id), undefined);
  assert.equal(labelled('Deployment', other).length, 1);
  assert.deepEqual(warnings, ['Could not clean up application workloads']);
});
