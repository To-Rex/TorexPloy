/**
 * A panel next to the fake cluster, for tests of a cluster as a server: the real context and HTTP stack, and
 * no server row until a test adds one.
 */
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { HttpBindings } from '@hono/node-server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { API_TOKEN_PREFIX } from '@ploy/shared';
import { createHttpApp } from '../http/app.ts';
import type { KubeWaits } from '../kube/cluster.ts';
import { startFakeCluster, type FakeCluster } from '../kube/fake.fixture.ts';
import { generateToken } from '../lib/crypto.ts';
import { createContext } from '../main.ts';
import type { ApplicationRecord, ServerRecord } from '../store/index.ts';

const BINDINGS = { incoming: { socket: { remoteAddress: '127.0.0.1' } } } as unknown as HttpBindings;

export const kubeconfig = (server: string, bearer = 'test-token'): string =>
  ['apiVersion: v1', 'kind: Config', 'clusters:', '- name: c', '  cluster:', `    server: ${server}`, 'contexts:', '- name: c', '  context: { cluster: c, user: u }', 'current-context: c', 'users:', '- name: u', '  user:', `    token: ${bearer}`, ''].join('\n');

/** The configuration the proxy in the cluster was last given. */
export const proxyConfig = (fake: FakeCluster): string => gunzipSync(Buffer.from(fake.find('ConfigMap', 'torexploy', 'ploy-proxy')!.binaryData['next.json.gz'] as string, 'base64')).toString('utf8');

export async function until(condition: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > timeoutMs) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export async function kubePanel(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-ks-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const fake = await startFakeCluster({ tickMs: 5 });
  // The proxy's pod: `caddy version` answers, and a reload is taken.
  fake.exec = (session) => (session.command[0] === 'caddy' ? { stdout: 'v2.11.9 h1:bhZtcRKQOq0fuLvEgCdPYvUxXyGn9kzjG4lh2332DTE=\n' } : { code: 0 });
  // No Docker listens on this socket: whatever asks one for a cluster fails the test.
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket: join(dir, 'docker.sock'), logLevel: 'error', kubeAllowLocal: true });
  Object.assign((ctx.kube.clusters as unknown as { waits: KubeWaits }).waits, { pollMs: 5, readyMs: 500 });
  const { stores } = ctx;

  // At this level only errors are written, by every logger of the panel: nothing a cluster does or fails to do may be one.
  const errors: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: never[]) =>
    String(chunk).startsWith('ERROR') ? (errors.push(String(chunk)), true) : write.call(process.stderr, chunk, ...rest)) as typeof write;

  const team = stores.teams.create('Acme');
  const user = stores.users.create({ email: 'owner@acme.uz', name: 'Owner', passwordHash: null, isInstanceAdmin: true });
  stores.teams.addMember(team.id, user.id, 'owner');
  stores.users.update(user.id, { currentTeamId: team.id });
  const token = stores.tokens.create({ userId: user.id, teamId: team.id, name: 'test', expiresAt: null, tokenPrefix: API_TOKEN_PREFIX }).token;
  const project = stores.projects.create(team.id, 'Shop', null);

  /** A cluster added by its kubeconfig and verified: `ready` when the fake has nothing against it. */
  const addCluster = async (name = 'Cluster'): Promise<ServerRecord> => ctx.servers.verify(ctx.servers.createKube(team.id, { name, kubeconfig: kubeconfig(fake.url) }).id);

  const application = (name: string, serverId: string): ApplicationRecord =>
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

  const http = createHttpApp(ctx);
  const call = async <T = Record<string, unknown>>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await http.request(
      path,
      { method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      BINDINGS,
    );
    return { status: response.status, body: (await response.json()) as T };
  };

  t.after(async () => {
    ctx.domains.stop();
    ctx.reconciler.stopAll();
    await ctx.deployer.shutdown();
    await ctx.connections.closeAll();
    await fake.close();
    stores.db.close();
    rmSync(dir, { recursive: true, force: true });
    process.stderr.write = write;
    assert.deepEqual(errors, []);
  });

  return { ctx, fake, team, user, project, addCluster, application, call };
}
