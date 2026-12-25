/**
 * The proxy of a cluster: what the database says an application is reached at, as far as the ConfigMap
 * Caddy reads in the fake cluster.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kubeName, projectNamespace } from '../kube/names.ts';
import { kubeconfig, kubePanel, proxyConfig } from '../servers/kube-panel.fixture.ts';
import type { ApplicationRecord } from '../store/index.ts';

type Panel = Awaited<ReturnType<typeof kubePanel>>;

/** The application as a deployment that went through leaves it: active, listening on `port`. */
function deployed(panel: Panel, app: ApplicationRecord, port: number): ApplicationRecord {
  const { stores } = panel.ctx;
  const deployment = stores.deployments.create({ application: app, trigger: 'manual', createdBy: null });
  stores.deployments.setContainers(deployment.id, [kubeName(app)], port);
  stores.applications.setActiveDeployment(app.id, deployment.id);
  return stores.applications.get(app.id)!;
}

test('the routes of a cluster reach the proxy in it: one upstream, the Service, without HTTP/3 and health checks of its own', async (t) => {
  const panel = await kubePanel(t);
  const { ctx, fake, team } = panel;
  const server = await panel.addCluster();
  const api = deployed(panel, panel.application('api', server.id), 8080);
  const idle = panel.application('idle', server.id);
  ctx.stores.domains.create({ applicationId: api.id, teamId: team.id, host: 'api.dokon.uz', https: true, port: null, isGenerated: false });
  ctx.stores.domains.create({ applicationId: idle.id, teamId: team.id, host: 'idle.dokon.uz', https: true, port: null, isGenerated: false });
  assert.equal(ctx.proxy.overview(server.id).inSync, false);

  await ctx.proxy.requestSync(server.id);
  const upstream = `${kubeName(api)}.${projectNamespace(api.projectId)}.svc:8080`;
  const routes = ctx.proxy.overview(server.id).routes.map((route) => [route.host, route.upstreams]);
  assert.deepEqual(routes, [['api.dokon.uz', [upstream]], ['idle.dokon.uz', []]]);

  const config = proxyConfig(fake);
  assert.equal(config, ctx.proxy.overview(server.id).config);
  assert.ok(config.includes('"api.dokon.uz"') && config.includes(`"dial": "${upstream}"`));
  assert.ok(!config.includes('"h3"') && !config.includes('health_checks'));
  const map = fake.find('ConfigMap', 'torexploy', 'ploy-proxy')!;
  assert.equal(map.metadata.annotations?.['ploy.accepted'], map.metadata.annotations?.['ploy.next']);
  assert.equal(ctx.proxy.overview(server.id).inSync, true);
});

test('a domain with a port of its own opens that port on the Service of its application', async (t) => {
  const panel = await kubePanel(t);
  const { ctx, fake, team } = panel;
  const server = await panel.addCluster();
  const app = deployed(panel, panel.application('api', server.id), 8080);
  const namespace = projectNamespace(app.projectId);
  fake.put({ kind: 'Namespace', metadata: { name: namespace } });
  ctx.stores.domains.create({ applicationId: app.id, teamId: team.id, host: 'admin.dokon.uz', https: true, port: 9000, isGenerated: false });

  await ctx.proxy.requestSync(server.id);
  const ports = (fake.find('Service', namespace, kubeName(app))!.spec.ports as { port: number }[]).map((entry) => entry.port);
  assert.deepEqual(ports.sort(), [8080, 9000]);
  assert.ok(proxyConfig(fake).includes(`"dial": "${kubeName(app)}.${namespace}.svc:9000"`));
});

test('a configuration Caddy has not taken yet is not in sync, and the next pass brings it', async (t) => {
  const panel = await kubePanel(t);
  const { ctx, fake, team } = panel;
  const server = await panel.addCluster();
  const reload = fake.exec;
  // The kubelet was late: not Caddy's verdict on the configuration.
  fake.exec = (session) => (session.command[0] === 'caddy' ? reload(session) : { code: 137 });
  ctx.stores.domains.create({ applicationId: panel.application('api', server.id).id, teamId: team.id, host: 'api.dokon.uz', https: true, port: null, isGenerated: false });

  await ctx.proxy.requestSync(server.id);
  assert.ok(proxyConfig(fake).includes('"api.dokon.uz"'));
  assert.equal(ctx.proxy.overview(server.id).inSync, false);

  fake.exec = reload;
  await ctx.proxy.requestSync(server.id);
  assert.equal(ctx.proxy.overview(server.id).inSync, true);
});

test('a cluster that does not answer fails its own sync and nobody else\'s', async (t) => {
  const panel = await kubePanel(t);
  const { ctx, fake, team } = panel;
  const server = await panel.addCluster();
  // Nothing listens there.
  const dead = ctx.stores.servers.createKube({ teamId: team.id, name: 'Dead', sealedKubeconfig: ctx.secrets.seal(kubeconfig('http://127.0.0.1:1'), 'kube') });
  ctx.stores.servers.setStatus(dead.id, 'ready', null);
  for (const [serverId, host] of [[dead.id, 'dead.dokon.uz'], [server.id, 'api.dokon.uz']] as const) {
    ctx.stores.domains.create({ applicationId: panel.application(host.split('.')[0]!, serverId).id, teamId: team.id, host, https: true, port: null, isGenerated: false });
  }

  const [lost, served] = await Promise.allSettled([ctx.proxy.requestSync(dead.id), ctx.proxy.requestSync(server.id)]);
  assert.deepEqual([lost.status, served.status], ['rejected', 'fulfilled']);
  assert.deepEqual([ctx.proxy.overview(dead.id).inSync, ctx.proxy.overview(server.id).inSync], [false, true]);
  assert.ok(proxyConfig(fake).includes('"api.dokon.uz"') && !proxyConfig(fake).includes('dead.dokon.uz'));
});
