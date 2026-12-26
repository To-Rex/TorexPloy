/**
 * A panel with a Kubernetes cluster, for tests: the real context and HTTP
 * stack, and behind a cluster row that is ready the fake API server.
 */
import type { HttpBindings } from '@hono/node-server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_TOKEN_PREFIX } from '@ploy/shared';
import { LABEL_APP, LABEL_DEPLOYMENT } from '../docker/naming.ts';
import { startFakeCluster } from '../kube/fake.fixture.ts';
import { appLabels, kubeName, projectNamespace } from '../kube/names.ts';
import { generateToken } from '../lib/crypto.ts';
import { createContext } from '../main.ts';
import type { ApplicationRecord, ServerRecord } from '../store/index.ts';
import { createHttpApp } from './app.ts';

const BINDINGS = { incoming: { socket: { remoteAddress: '127.0.0.1' } } } as unknown as HttpBindings;

const kubeconfig = (server: string): string =>
  ['apiVersion: v1', 'kind: Config', 'clusters:', '- name: c', '  cluster:', `    server: ${server}`, 'contexts:', '- name: c', '  context: { cluster: c, user: u }', 'current-context: c', 'users:', '- name: u', '  user:', '    token: test-token', ''].join('\n');

export async function until(condition: () => boolean, what: string, timeoutMs = 5_000): Promise<void> {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > timeoutMs) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function kubePanel(options: { nodes?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-kube-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const fake = await startFakeCluster({ tickMs: 0, nodes: options.nodes ?? 2 });
  // No Docker listens on this socket: whatever asks one for a cluster's application fails the test.
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket: join(dir, 'docker.sock'), logLevel: 'error', kubeAllowLocal: true });
  const { stores } = ctx;
  /** What the panel logged at error level: nothing a cluster does or fails to do may land here. */
  const errors: string[] = [];
  ctx.logger.error = (message) => void errors.push(message);

  const local = stores.servers.ensureLocal('local');
  const team = stores.teams.create('Acme');
  const user = stores.users.create({ email: 'owner@acme.uz', name: 'Owner', passwordHash: null, isInstanceAdmin: true });
  stores.teams.addMember(team.id, user.id, 'owner');
  stores.users.update(user.id, { currentTeamId: team.id });
  const token = stores.tokens.create({ userId: user.id, teamId: team.id, name: 'test', expiresAt: null, tokenPrefix: API_TOKEN_PREFIX }).token;
  const project = stores.projects.create(team.id, 'Shop', null);

  /** A cluster row that is ready, reached at `url`: the fake, unless a test wants one that does not answer. */
  const addCluster = (name: string, url = fake.url, metrics = true): ServerRecord => {
    const created = stores.servers.createKube({ teamId: team.id, name, sealedKubeconfig: ctx.secrets.seal(kubeconfig(url), 'kube') });
    stores.servers.setKubeInfo(created.id, { version: 'v1.33.1', nodes: [], address: '203.0.113.10', issue: null, issueDetail: null, metrics, storage: 'volume', expiresAt: null });
    stores.servers.setStatus(created.id, 'ready', null);
    return stores.servers.get(created.id)!;
  };
  const cluster = addCluster('Cluster');

  const application = (name: string, serverId = cluster.id): ApplicationRecord =>
    stores.applications.create({
      projectId: project.id,
      teamId: team.id,
      serverId,
      name,
      slug: stores.projects.uniqueResourceSlug(project.id, name, 'app'),
      kind: 'web',
      sourceType: 'image',
      githubInstallationId: null,
      repository: null,
      gitUrl: null,
      branch: null,
      image: 'nginx:alpine',
      sealedHookToken: ctx.secrets.seal(generateToken(), 'hook'),
    });

  /** The application's Deployment as the platform makes one, rolled out; answers the names of its pods, oldest first. */
  const deploy = (app: ApplicationRecord, replicas = 1): string[] => {
    const namespace = projectNamespace(app.projectId);
    if (fake.find('Namespace', null, namespace) === undefined) fake.put({ kind: 'Namespace', metadata: { name: namespace } });
    const labels = appLabels(app, team.id);
    fake.put({
      kind: 'Deployment',
      metadata: { name: kubeName(app), namespace, labels },
      spec: { replicas, selector: { matchLabels: { [LABEL_APP]: app.id } }, template: { metadata: { labels: { ...labels, [LABEL_DEPLOYMENT]: 'dep_1' } }, spec: { containers: [{ name: 'app', image: 'nginx:alpine' }] } } },
    });
    fake.settle();
    return fake
      .all('Pod', namespace)
      .filter((pod) => pod.metadata.labels?.[LABEL_APP] === app.id)
      .sort((a, b) => (a.metadata.creationTimestamp < b.metadata.creationTimestamp ? -1 : a.metadata.creationTimestamp > b.metadata.creationTimestamp ? 1 : a.metadata.name < b.metadata.name ? -1 : 1))
      .map((pod) => pod.metadata.name);
  };

  const http = createHttpApp(ctx);
  const request = (method: string, path: string, body?: unknown, signal?: AbortSignal): Response | Promise<Response> =>
    http.request(
      path,
      { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal === undefined ? {} : { signal }) },
      BINDINGS,
    );
  const call = async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await request(method, path, body);
    return { status: response.status, body: (await response.json()) as T };
  };

  return {
    ctx,
    fake,
    errors,
    local,
    team,
    user,
    project,
    cluster,
    addCluster,
    application,
    deploy,
    request,
    call,
    close: async () => {
      ctx.domains.stop();
      // A run that has just ended still closes its log and trims its history.
      await ctx.cron.stopAll();
      await ctx.deployer.shutdown();
      await ctx.connections.closeAll();
      await fake.close();
      stores.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
