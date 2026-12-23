/**
 * Reconciling many servers: they are visited side by side, one that fails does
 * not stop the others, and each keeps the restart counts that tell a crash loop.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { generateToken } from '../lib/crypto.ts';
import { createContext } from '../main.ts';

/** A panel with `count` ready servers, each running one deployed application in one container. */
async function fleet(count: number, delayMs: number) {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-reconcile-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const { stores } = ctx;
  const team = stores.teams.create('Ops');
  const project = stores.projects.create(team.id, 'Shop', null);
  const state = { busy: 0, peak: 0, restarts: new Map<string, number>(), broken: new Set<string>() };
  const apps = Array.from({ length: count }, (_item, index) => {
    const server = stores.servers.createSsh({ teamId: team.id, name: `srv-${index}`, host: `10.0.0.${index + 1}`, port: 22, username: 'root', sealedPrivateKey: 'x', publicKey: 'x', hostKey: 'x' });
    stores.servers.setStatus(server.id, 'ready', null);
    const app = stores.applications.create({
      projectId: project.id,
      teamId: team.id,
      serverId: server.id,
      name: `web-${index}`,
      slug: `web-${index}`,
      kind: 'web',
      sourceType: 'image',
      githubInstallationId: null,
      repository: null,
      gitUrl: null,
      branch: null,
      image: 'nginx:1.27',
      sealedHookToken: ctx.secrets.seal(generateToken(), 'hook'),
    });
    const deployment = stores.deployments.create({ application: app, trigger: 'manual', createdBy: null, imageTag: 'nginx:1.27' });
    stores.deployments.setContainers(deployment.id, [`web-${index}-1`], 80);
    stores.deployments.finish(deployment.id, 'succeeded');
    stores.applications.setActiveDeployment(app.id, deployment.id);
    return { id: app.id, serverId: server.id, container: `web-${index}-1`, deploymentId: deployment.id };
  });
  ctx.connections.docker = (async (serverId: string) => {
    const app = apps.find((candidate) => candidate.serverId === serverId);
    if (app === undefined) throw new Error('unknown server');
    return {
      listContainers: async () => {
        state.busy += 1;
        state.peak = Math.max(state.peak, state.busy);
        await sleep(delayMs);
        state.busy -= 1;
        if (state.broken.has(serverId)) throw new Error('the daemon does not answer');
        return [{ Id: `id-${app.container}`, Names: [`/${app.container}`], State: 'running', Created: Date.now() / 1000, Labels: { 'ploy.managed': 'true', 'ploy.role': 'app', 'ploy.app': app.id, 'ploy.deployment': app.deploymentId } }];
      },
      inspectContainer: async (id: string) => ({ Id: id, RestartCount: state.restarts.get(serverId) ?? 0, State: { Running: true, Restarting: false, ExitCode: 0 } }),
      startContainer: async () => undefined,
      removeContainer: async () => assert.fail('nothing here is debris'),
    };
  }) as unknown as typeof ctx.connections.docker;
  ctx.proxy.requestSync = async () => {};
  ctx.notifier.appCrashed = () => {};
  const status = (index: number): string | undefined => stores.applications.get((apps[index] as { id: string }).id)?.status;
  return { ctx, apps, state, status, close: () => (stores.db.close(), rmSync(dir, { recursive: true, force: true })) };
}

test('servers are reconciled side by side, and one that fails does not stop the others', async () => {
  const { ctx, apps, state, status, close } = await fleet(12, 20);
  try {
    state.broken.add((apps[0] as { serverId: string }).serverId);
    await ctx.reconciler.reconcileAll();
    assert.ok(state.peak > 1, 'the servers were visited one after another');
    assert.ok(state.peak <= 8, `${state.peak} servers were visited at once`);
    assert.notEqual(status(0), 'running', 'the server that failed was not judged');
    assert.deepEqual(apps.slice(1).map((_app, index) => status(index + 1)), Array(11).fill('running'));
  } finally {
    close();
  }
});

test('a crash loop is noticed on every server, not only when there is one', async () => {
  const { ctx, apps, state, status, close } = await fleet(3, 0);
  try {
    await ctx.reconciler.reconcileAll();
    assert.deepEqual([status(0), status(1), status(2)], ['running', 'running', 'running']);
    // The container on the second server restarted since the last pass, and happens to be up at this moment.
    state.restarts.set((apps[1] as { serverId: string }).serverId, 4);
    await ctx.reconciler.reconcileAll();
    assert.deepEqual([status(0), status(1), status(2)], ['running', 'crashed', 'running']);
    await ctx.reconciler.reconcileAll();
    assert.deepEqual([status(0), status(1), status(2)], ['running', 'running', 'running'], 'stable again once the count stops growing');
  } finally {
    close();
  }
});
