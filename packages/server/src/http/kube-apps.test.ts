/**
 * An application on a Kubernetes cluster through the real HTTP stack, against
 * the fake API server: what the dashboard reads of it while it runs, what it
 * may be set to, and the refusal of everything only a Docker server does.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ApiErrorBody, ApplicationDto, ContainerDto } from '@ploy/shared';
import { projectNamespace, kubeName } from '../kube/names.ts';
import type { ApplicationRecord, TransferRecord } from '../store/index.ts';
import { analyzeImport } from '../transfer/importer.ts';
import type { Manifest } from '../transfer/manifest.ts';
import { kubePanel, until } from './kube-apps.fixture.ts';

type Panel = Awaited<ReturnType<typeof kubePanel>>;

/** The refusal an answer carries: its status, its reason, and the field it is about. */
const refused = (answer: { status: number; body: ApiErrorBody }): [number, unknown, string | undefined] => [answer.status, answer.body.error.params?.reason, answer.body.error.issues?.[0]?.path];

const stamp = (second: number): string => `2026-12-25T10:00:${String(second).padStart(2, '0')}.000000000Z`;

/** An event stream as it arrives, event by event. */
function events(response: Response) {
  const seen: { event: string; data: string }[] = [];
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const ended = (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (let cut = buffer.indexOf('\n\n'); cut !== -1; cut = buffer.indexOf('\n\n')) {
        const block = buffer.slice(0, cut).split('\n');
        buffer = buffer.slice(cut + 2);
        seen.push({ event: block.find((line) => line.startsWith('event: '))?.slice(7) ?? '', data: block.filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).join('\n') });
      }
    }
  })();
  const lines = (): { text: string; replica: number; t: number; stream: string }[] => seen.filter((entry) => entry.event === 'line').map((entry) => JSON.parse(entry.data));
  return { seen, lines, cancel: () => reader.cancel(), ended };
}

/** How many pod logs the fake cluster is still being followed on. */
const followed = (h: Panel): number => [...(h.fake as unknown as { followers: Map<string, Set<unknown>> }).followers.values()].reduce((sum, set) => sum + set.size, 0);

test('containers: the pods of a cluster application as the containers card reads them, and none while the cluster does not answer', async () => {
  const h = await kubePanel();
  try {
    const app = h.application('API');
    assert.deepEqual((await h.call<ContainerDto[]>('GET', `/api/applications/${app.id}/containers`)).body, [], 'nothing deployed yet');

    const pods = h.deploy(app, 2);
    const listed = await h.call<ContainerDto[]>('GET', `/api/applications/${app.id}/containers`);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.map((entry) => [entry.replica, entry.name, entry.state, entry.health, entry.service]), pods.map((name, replica) => [replica, name, 'running', 'healthy', null]));
    assert.ok(listed.body.every((entry) => typeof entry.node === 'string' && entry.startedAt !== null), 'each says which node it runs on');

    // A cluster nothing listens on: the route the dashboard asks every 15 seconds answers, and nothing is logged as an error.
    const gone = h.addCluster('Gone', 'http://127.0.0.1:1');
    const lost = h.application('Lost', gone.id);
    const away = await h.call<ContainerDto[]>('GET', `/api/applications/${lost.id}/containers`);
    assert.deepEqual([away.status, away.body], [200, []]);
    const stream = events(await h.request('GET', `/api/applications/${lost.id}/logs`));
    await until(() => stream.seen.length > 0, 'the log stream of an unreachable cluster opens');
    assert.deepEqual(JSON.parse(stream.seen[0]!.data), { deploymentId: null, replicas: 0, sources: null });
    await stream.cancel();
    await stream.ended;
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('logs: lines arrive as they do from containers, a new pod is picked up, a stream that ended goes on after its last line, and leaving ends it all', { timeout: 60_000 }, async () => {
  const h = await kubePanel();
  try {
    const app = h.application('API');
    const namespace = projectNamespace(app.projectId);
    const [first] = h.deploy(app) as [string];
    h.fake.log(namespace, first, 'listening on 8080', stamp(1));

    const stream = events(await h.request('GET', `/api/applications/${app.id}/logs`));
    await until(() => stream.lines().length === 1, 'the first line arrives');
    assert.deepEqual(stream.seen.slice(0, 2).map((entry) => entry.event), ['meta', 'line']);
    assert.deepEqual(JSON.parse(stream.seen[0]!.data), { deploymentId: null, replicas: 1, sources: null });
    assert.deepEqual(stream.lines()[0], { seq: 1, t: Date.parse(stamp(1)), stream: 'stdout', text: 'listening on 8080', replica: 0 });
    h.fake.log(namespace, first, 'GET / 200', stamp(2));
    await until(() => stream.lines().length === 2, 'a line printed later arrives');

    // The cluster adds a pod, and the first pod's stream breaks; both are found at the next listing.
    h.fake.find('Deployment', namespace, kubeName(app))!.spec.replicas = 2;
    h.fake.settle();
    const second = h.fake.all('Pod', namespace).map((pod) => pod.metadata.name).find((name) => name !== first)!;
    h.fake.log(namespace, second, 'second pod up', stamp(3));
    h.fake.endLogs(namespace, first);
    await until(() => followed(h) === 0, 'the first stream ends');
    h.fake.log(namespace, first, 'GET /health 200', stamp(4));
    await until(() => stream.lines().length === 4, 'the new pod and the reopened stream are read', 15_000);
    assert.deepEqual(stream.lines().map((line) => line.text).sort(), ['GET / 200', 'GET /health 200', 'listening on 8080', 'second pod up'], 'no line twice');
    // A replica is a pod's place among the live ones, as the containers card numbers them.
    const order = (await h.call<ContainerDto[]>('GET', `/api/applications/${app.id}/containers`)).body.map((entry) => entry.name);
    assert.deepEqual(stream.lines().slice(2).map((line) => [line.text, line.replica]).sort(), [['GET /health 200', order.indexOf(first)], ['second pod up', order.indexOf(second)]]);
    assert.equal(followed(h), 2, 'both pods are followed now');

    await stream.cancel();
    await stream.ended;
    await until(() => followed(h) === 0, 'the pod logs are let go when the client leaves');
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('creating an application on a cluster: it must be ready, and a source that is built needs the registry and the architecture', async () => {
  const h = await kubePanel();
  try {
    const { stores } = h.ctx;
    const create = (serverId: string, source: unknown) => h.call<ApiErrorBody & { application: ApplicationDto; deploymentId: string | null }>('POST', `/api/projects/${h.project.id}/applications`, { name: 'Shop', serverId, source });
    const upload = { type: 'upload' };

    assert.deepEqual(refused(await create(h.cluster.id, upload)), [422, 'kube_registry_missing', 'serverId']);
    const registry = stores.registries.create(h.team.id, { name: 'Hub', serverAddress: 'registry.example.uz', username: 'robot', password: 'secret' });
    stores.servers.setRegistry(h.cluster.id, registry.id, 'acme/apps');

    // The panel's own machine builds for the cluster: its architecture has to be one a node has.
    stores.servers.setKubeInfo(h.cluster.id, { ...h.cluster.kubeInfo!, nodes: [{ name: 'n1', ready: true, controlPlane: true, arch: 'amd64', cpus: 2, memoryBytes: 4 * 1024 ** 3, address: '10.0.0.1', version: 'v1.33.1' }] });
    stores.servers.setDockerInfo(h.local.id, { version: '28.0.1', apiVersion: '1.47', os: 'linux', arch: 'aarch64', cpus: 4, memoryBytes: 8 * 1024 ** 3 });
    assert.deepEqual(refused(await create(h.cluster.id, upload)), [422, 'kube_arch_mismatch', 'serverId']);
    stores.servers.setDockerInfo(h.local.id, { version: '28.0.1', apiVersion: '1.47', os: 'linux', arch: 'x86_64', cpus: 4, memoryBytes: 8 * 1024 ** 3 });

    // Why it is not ready is the cluster's own reason, when it has one.
    stores.servers.setStatus(h.cluster.id, 'offline', 'no answer', 'kube_unreachable');
    assert.deepEqual(refused(await create(h.cluster.id, upload)), [422, 'kube_unreachable', 'serverId']);
    stores.servers.setStatus(h.cluster.id, 'pending', null);
    assert.deepEqual(refused(await create(h.cluster.id, { type: 'image', image: 'nginx:alpine' })), [422, 'server_not_ready', 'serverId']);
    stores.servers.setStatus(h.cluster.id, 'ready', null);

    const created = await create(h.cluster.id, upload);
    assert.equal(created.status, 201);
    assert.deepEqual([created.body.application.serverKind, created.body.application.kind, created.body.deploymentId], ['kubernetes', 'web', null]);
    assert.equal(stores.applications.listForProject(h.project.id).length, 1, 'a refusal leaves no row behind');
  } finally {
    await h.close();
  }
});

test('autoscaleMax: set on a cluster that has a metrics API, and refused on a Docker server, without metrics, and when it is not above the replicas', async () => {
  const h = await kubePanel();
  try {
    const patch = (app: ApplicationRecord, body: unknown) => h.call<ApplicationDto & ApiErrorBody>('PATCH', `/api/applications/${app.id}`, body);
    const app = h.application('API');

    const scaled = await patch(app, { replicas: 2, autoscaleMax: 6 });
    assert.deepEqual([scaled.status, scaled.body.replicas, scaled.body.autoscaleMax], [200, 2, 6]);

    const low = await patch(app, { autoscaleMax: 2 });
    assert.deepEqual([low.status, low.body.error.issues], [422, [{ path: 'autoscaleMax', code: 'too_small', message: 'The most replicas must be above the replicas that always run', params: { origin: 'number', minimum: 3 } }]]);
    const crowded = await patch(app, { replicas: 6 });
    assert.deepEqual([crowded.status, crowded.body.error.issues?.[0]?.path, crowded.body.error.issues?.[0]?.params], [422, 'replicas', { origin: 'number', maximum: 5 }]);
    assert.equal((await patch(app, { replicas: 5 })).status, 200);

    const blind = h.application('Blind', h.addCluster('No metrics', h.fake.url, false).id);
    assert.deepEqual(refused(await patch(blind, { autoscaleMax: 4 })), [422, 'kube_metrics_missing', 'autoscaleMax']);
    assert.equal((await patch(blind, { autoscaleMax: null, replicas: 3 })).status, 200, 'switching it off needs nothing');

    const onDocker = h.application('Docker', h.local.id);
    assert.deepEqual(refused(await patch(onDocker, { autoscaleMax: 4 })), [422, 'not_kubernetes', 'autoscaleMax']);
    const plain = await patch(onDocker, { autoscaleMax: null, replicas: 4 });
    assert.deepEqual([plain.status, plain.body.replicas, plain.body.autoscaleMax], [200, 4, null]);

    assert.equal((await patch(app, { autoscaleMax: null })).body.autoscaleMax, null);
    assert.deepEqual([h.ctx.stores.applications.get(blind.id)!.autoscaleMax, h.ctx.stores.applications.get(onDocker.id)!.autoscaleMax], [null, null]);
  } finally {
    await h.close();
  }
});

test('what only a Docker server does is refused for a cluster with the reason kubernetes, and nothing is created', async () => {
  const h = await kubePanel();
  try {
    const { stores } = h.ctx;
    const app = h.application('API');
    const post = (path: string, body?: unknown) => h.call<ApiErrorBody>('POST', path, body);

    assert.deepEqual(refused(await post(`/api/projects/${h.project.id}/services`, { type: 'postgres', name: 'DB', serverId: h.cluster.id })), [422, 'kubernetes', 'serverId']);
    assert.deepEqual(refused(await post(`/api/projects/${h.project.id}/composes`, { name: 'Stack', serverId: h.cluster.id, source: { type: 'raw', content: 'services:\n  web:\n    image: nginx:alpine\n' } })), [422, 'kubernetes', 'serverId']);
    assert.deepEqual(refused(await post(`/api/projects/${h.project.id}/templates`, { templateId: 'n8n', serverId: h.cluster.id })), [422, 'kubernetes', 'serverId']);
    assert.deepEqual(refused(await post(`/api/applications/${app.id}/volumes`, { name: 'data', mountPath: '/data' })), [400, 'kubernetes', undefined]);
    assert.deepEqual(refused(await post(`/api/applications/${app.id}/cron`, { name: 'Nightly', schedule: '0 3 * * *', command: 'true' })), [400, 'kubernetes', undefined]);
    assert.deepEqual([stores.services.listForProject(h.project.id).length, stores.applications.listForProject(h.project.id).length, stores.volumes.listForApplication(app.id).length, stores.cron.listForApplication(app.id).length], [0, 1, 0, 0]);

    // A job that got there some other way neither runs when asked nor when its time comes.
    const job = stores.cron.create({ applicationId: app.id, name: 'Old', schedule: '* * * * *', command: 'true', enabled: true, timeoutSec: 60, nextRunAt: new Date(Date.now() - 60_000).toISOString() });
    assert.deepEqual(refused(await post(`/api/applications/${app.id}/cron/${job.id}/run`)), [400, 'kubernetes', undefined]);
    await h.ctx.cron.tick();
    assert.equal(stores.cron.listRuns(job.id, 10).length, 0);
    assert.ok(Date.parse(stores.cron.get(job.id)!.nextRunAt!) > Date.now(), 'its slot is passed over, not tried again every tick');

    // An import: a cluster is neither offered nor the default, and naming one anyway is refused.
    const manifest = { createdAt: '', panel: { version: '0', origin: null }, include: {}, project: { name: 'Moved', description: null, variables: [] }, services: [], applications: [], registries: [], warnings: [] } as unknown as Manifest;
    const transfer = { id: 'tr_1', kind: 'import', status: 'ready', teamId: h.team.id } as TransferRecord;
    const analysis = await analyzeImport(h.ctx, transfer, manifest, { createdAt: '', panelVersion: '0', size: 0 }, h.cluster.id, new Map());
    assert.deepEqual([analysis.servers.map((server) => server.id), analysis.serverId], [[h.local.id], h.local.id]);
    await assert.rejects(h.ctx.transfers.startImport(transfer, { serverId: h.cluster.id } as Parameters<typeof h.ctx.transfers.startImport>[1]), (error: { code?: string; params?: { reason?: string }; issues?: { path: string }[] }) => {
      assert.deepEqual([error.code, error.params?.reason, error.issues?.[0]?.path], ['validation_failed', 'kubernetes', 'serverId']);
      return true;
    });
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});
