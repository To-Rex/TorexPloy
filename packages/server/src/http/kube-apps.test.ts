/**
 * An application on a Kubernetes cluster through the real HTTP stack, against
 * the fake API server: what the dashboard reads of it while it runs, what it
 * may be set to, and the refusal of everything only a Docker server does.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { ApiErrorBody, ApplicationDto, ContainerDto, VolumeBackupDto, VolumeDto } from '@ploy/shared';
import { resolveAppEnv } from '../deploy/env.ts';
import { KubeDisks } from '../kube/disks.ts';
import { diskClaim, projectNamespace, kubeName } from '../kube/names.ts';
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

test('logs: once the application is stopped and its last pod is gone the stream ends by itself, as it does for containers', { timeout: 60_000 }, async () => {
  const h = await kubePanel();
  try {
    const { applications } = h.ctx.stores;
    const app = h.application('API');
    const namespace = projectNamespace(app.projectId);
    const [pod] = h.deploy(app) as [string];
    applications.setStatus(app.id, 'running');
    h.fake.log(namespace, pod, 'listening on 8080', stamp(1));
    const stream = events(await h.request('GET', `/api/applications/${app.id}/logs`));
    await until(() => stream.lines().length === 1, 'the first line arrives');

    // Stopped: the cluster takes its pods away, and the panel knows why there are none.
    h.fake.find('Deployment', namespace, kubeName(app))!.spec.replicas = 0;
    h.fake.settle();
    h.fake.endLogs(namespace, pod);
    applications.setStatus(app.id, 'stopped');
    await until(() => stream.seen.at(-1)?.event === 'end', 'the stream ends', 20_000);
    await stream.ended;
    assert.equal(followed(h), 0);

    // Opened while it is stopped, it has nothing to wait for.
    const later = events(await h.request('GET', `/api/applications/${app.id}/logs`));
    await later.ended;
    assert.deepEqual(later.seen.map((entry) => entry.event), ['meta', 'end']);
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

test('volumes on a cluster: a disk of a size, copied and put back through a helper pod that is never one of the application, and proven when the copy was scheduled', async () => {
  const h = await kubePanel();
  try {
    const { stores } = h.ctx;
    const app = h.application('Files');
    const namespace = projectNamespace(app.projectId);
    h.ctx.kube.disks = new KubeDisks({ connections: h.ctx.connections, config: h.ctx.config, pollMs: 5, startMs: 2_000 });
    // The cluster moves on whenever a pod is looked at.
    h.fake.on('GET', /\/pods(\/|$)/, () => void h.fake.tick());

    const made = await h.call<VolumeDto>('POST', `/api/applications/${app.id}/volumes`, { name: 'data', mountPath: '/data', sizeGb: 20 });
    assert.deepEqual([made.status, made.body.sizeGb], [201, 20]);
    assert.equal((await h.call<VolumeDto>('POST', `/api/applications/${app.id}/volumes`, { name: 'cache', mountPath: '/cache' })).body.sizeGb, 10, 'a size of its own when none is asked for');
    const volume = stores.volumes.get(made.body.id)!;
    const claim = diskClaim(volume);
    assert.match(claim, /^vol-[a-z0-9]+$/);
    const path = `/api/applications/${app.id}/volumes/${volume.id}`;
    const backups = async (): Promise<VolumeBackupDto[]> => (await h.call<VolumeBackupDto[]>('GET', `${path}/backups`)).body;
    const finished = async (id: string): Promise<VolumeBackupDto> => {
      await until(() => stores.volumeBackups.get(id)!.status !== 'running', 'the backup ends');
      return (await backups()).find((entry) => entry.id === id)!;
    };

    // Before the first deployment there is no disk to copy.
    const early = await finished((await h.call<VolumeBackupDto>('POST', `${path}/backups`)).body.id);
    assert.deepEqual([early.status, /deploy the application first/.test(early.errorMessage ?? '')], ['failed', true]);

    // The disk, and what is on it: an archive the helper's tar hands over and takes.
    h.fake.put({ kind: 'PersistentVolumeClaim', metadata: { name: claim, namespace }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '20Gi' } } } });
    const [pod] = h.deploy(app) as [string];
    const node = h.fake.find('Pod', namespace, pod)!.spec.nodeName as string;
    // What the panel knows of it: a deployment that succeeded and runs.
    const active = stores.deployments.create({ application: app, trigger: 'manual', createdBy: null, imageTag: 'nginx:alpine' });
    stores.deployments.finish(active.id, 'succeeded');
    stores.applications.setActiveDeployment(app.id, active.id);
    stores.applications.setStatus(app.id, 'running');
    const replicas = (): number => h.fake.find('Deployment', namespace, kubeName(app))!.spec.replicas as number;
    let disk = Buffer.from('tar of the first files '.repeat(4_000));
    const helpers: { name: string; labels: Record<string, string>; node: unknown; volume: unknown; readOnly: unknown }[] = [];
    h.fake.exec = (session) => {
      const helper = h.fake.find('Pod', session.namespace, session.pod)!;
      if (!helpers.some((entry) => entry.name === session.pod)) helpers.push({ name: session.pod, labels: helper.metadata.labels ?? {}, node: helper.spec.nodeName, volume: helper.spec.volumes[0], readOnly: helper.spec.containers[0].volumeMounts[0].readOnly });
      const [program, ...rest] = session.command;
      if (program === 'tar') return void (session.stdout(disk), session.exit(0));
      if (program === 'find') return void ((disk = Buffer.alloc(0)), session.exit(0));
      if (program === 'ls') return { stdout: disk.length === 0 ? '' : 'in\n', code: 0 };
      const size = Number(/^head -c (\d+) \| tar -C \/ -xpf - --numeric-owner$/.exec(rest[1] ?? '')?.[1]);
      assert.ok(Number.isInteger(size), session.command.join(' '));
      const parts: Buffer[] = [];
      let got = 0;
      session.onInput = (data) => {
        parts.push(data);
        got += data.length;
        if (got < size) return;
        disk = Buffer.concat(parts);
        session.exit(0);
      };
      return undefined;
    };

    const first = await finished((await h.call<VolumeBackupDto>('POST', `${path}/backups`)).body.id);
    assert.deepEqual([first.status, first.errorMessage], ['succeeded', null]);
    const saved = disk;
    assert.equal(stores.volumeBackups.get(first.id)!.rawBytes, saved.length);
    assert.equal(helpers.length, 1);
    const [reader] = helpers as [(typeof helpers)[number]];
    assert.match(reader.name, /^ploy-volume-[a-z0-9]+-[a-z0-9]+$/);
    assert.equal(reader.labels['ploy.app'], undefined, 'the Service and the Deployment of the application must not take it for a pod of theirs');
    assert.deepEqual([reader.labels['ploy.managed'], reader.labels['ploy.role']], ['true', 'volume-helper']);
    assert.equal(reader.node, node, 'where the application runs, the disk is');
    assert.deepEqual([reader.volume, reader.readOnly], [{ name: 'disk', persistentVolumeClaim: { claimName: claim, readOnly: true } }, true]);
    assert.equal(h.fake.find('Pod', namespace, reader.name), undefined, 'removed when the copy is done');

    // A restore: the application stopped and its pods gone, a copy of what is there, then the disk emptied and the backup unpacked.
    disk = Buffer.from('later files');
    let podsWhileWritten = -1;
    const exec = h.fake.exec;
    h.fake.exec = (session) => {
      if (session.command[0] === 'find') podsWhileWritten = h.fake.all('Pod', namespace).filter((entry) => entry.metadata.labels?.['ploy.app'] === app.id).length;
      return exec(session);
    };
    const restored = await h.call<VolumeBackupDto>('POST', `${path}/backups/${first.id}/restore`);
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.ok(disk.equals(saved), 'the files of the backup are back');
    assert.equal(podsWhileWritten, 0, 'nothing of the application ran while its disk was replaced');
    assert.deepEqual([replicas(), stores.applications.get(app.id)!.status], [1, 'running'], 'and it was started again');
    const safety = (await backups()).find((entry) => entry.trigger === 'before_restore')!;
    assert.equal(safety.status, 'succeeded');
    assert.equal(stores.volumeBackups.get(safety.id)!.rawBytes, 'later files'.length);
    const writer = helpers.at(-1)!;
    assert.deepEqual([writer.volume, writer.readOnly], [{ name: 'disk', persistentVolumeClaim: { claimName: claim } }, undefined]);

    // A scheduled copy is proven on a disk of its own, which is not the application's.
    stores.volumes.setBackupPolicy(volume.id, { backupSchedule: '0 3 * * *' });
    h.ctx.volumeBackups.scheduled(stores.volumes.get(volume.id)!);
    const scheduled = await finished(stores.volumeBackups.listForVolume(volume.id).find((entry) => entry.trigger === 'schedule')!.id);
    assert.equal(scheduled.status, 'succeeded');
    await until(() => stores.volumeBackups.get(scheduled.id)!.checkedAt !== null, 'the scheduled copy is proven');
    const scratch = helpers.at(-1)!;
    assert.match(scratch.name, /^ploy-check-/);
    assert.deepEqual(scratch.volume, { name: 'disk', emptyDir: { sizeLimit: String(saved.length + 64 * 1024 ** 2) } });
    assert.ok(disk.equals(saved), 'the application\'s own disk was not touched... the fake has one disk, and it holds the same files');

    // A helper that cannot start says why, and is not left behind.
    h.fake.fault('pull', { labels: { 'ploy.role': 'volume-helper' } });
    const stuck = await finished((await h.call<VolumeBackupDto>('POST', `${path}/backups`)).body.id);
    assert.deepEqual([stuck.status, /helper pod for the disk could not start/.test(stuck.errorMessage ?? '')], ['failed', true]);
    assert.deepEqual(h.fake.all('Pod', namespace).filter((entry) => entry.metadata.labels?.['ploy.role'] === 'volume-helper'), []);

    // Removed with its data: the disk goes too.
    assert.equal((await h.call('DELETE', `${path}?removeData=true`)).status, 200);
    assert.equal(h.fake.find('PersistentVolumeClaim', namespace, claim), undefined);
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('an export carries a cluster application whole: its image fetched from the registry by the build server, its disk read through a helper pod', async () => {
  const h = await kubePanel();
  try {
    const { stores } = h.ctx;
    const app = h.application('Files');
    const namespace = projectNamespace(app.projectId);
    h.ctx.kube.disks = new KubeDisks({ connections: h.ctx.connections, config: h.ctx.config, pollMs: 5, startMs: 2_000 });
    h.fake.on('GET', /\/pods(\/|$)/, () => void h.fake.tick());
    stores.servers.setStatus(h.local.id, 'ready', null);
    stores.registries.create(h.team.id, { name: 'Hub', serverAddress: 'registry.example.uz', username: 'robot', password: 'secret' });
    const tag = 'registry.example.uz/shop/files:dep1';
    const volume = stores.volumes.get((await h.call<VolumeDto>('POST', `/api/applications/${app.id}/volumes`, { name: 'data', mountPath: '/data' })).body.id)!;
    h.fake.put({ kind: 'PersistentVolumeClaim', metadata: { name: diskClaim(volume), namespace }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '10Gi' } } } });
    h.deploy(app);
    const active = stores.deployments.create({ application: app, trigger: 'manual', createdBy: null, imageTag: tag });
    stores.deployments.finish(active.id, 'succeeded');
    stores.applications.setActiveDeployment(app.id, active.id);
    h.fake.exec = (session) => void (assert.equal(session.command[0], 'tar'), session.stdout(Buffer.from('tar of the files')), session.exit(0));

    // The Docker of the panel's own machine, which builds and pulls for the cluster: the image is not on it.
    const docker = { asked: [] as string[], has: false };
    const stub = {
      inspectImage: async () => (docker.has ? {} : null),
      pullImage: async (image: string, _line: unknown, auth?: string) => {
        docker.asked.push(`pull ${image} ${auth === undefined ? 'anonymous' : JSON.parse(Buffer.from(auth, 'base64url').toString('utf8')).username}`);
        docker.has = true;
      },
      saveImage: async (image: string) => (docker.asked.push(`save ${image}`), Readable.from([Buffer.from('layers of the image')])),
      removeImage: async (image: string) => (docker.asked.push(`remove ${image}`), true),
    };
    h.ctx.connections.docker = async (serverId: string) => (assert.equal(serverId, h.local.id), stub as never);

    const created = await h.call<{ transfer: { id: string } }>('POST', '/api/transfers/export', { projectId: h.project.id, include: { images: true } });
    assert.equal(created.status, 201);
    type Transfer = { status: string; error: unknown; warnings: unknown[]; steps: { kind: string; status: string }[] };
    let exported: Transfer = { status: 'queued', error: null, warnings: [], steps: [] };
    for (let attempt = 0; attempt < 600 && (exported.status === 'queued' || exported.status === 'running'); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      exported = (await h.call<Transfer>('GET', `/api/transfers/${created.body.transfer.id}`)).body;
    }
    assert.equal(exported.status, 'succeeded', JSON.stringify(exported.error));
    assert.deepEqual(exported.warnings, []);
    assert.deepEqual(exported.steps.filter((step) => step.kind === 'volume' || step.kind === 'image').map((step) => [step.kind, step.status]), [['volume', 'done'], ['image', 'done']]);
    // Signed in to the registry as the team is, and what was fetched for this alone does not stay on the machine.
    assert.deepEqual(docker.asked, [`pull ${tag} robot`, `save ${tag}`, `remove ${tag}`]);
    assert.deepEqual(h.fake.all('Pod', namespace).filter((pod) => pod.metadata.labels?.['ploy.role'] === 'volume-helper'), [], 'the helper pod is gone');
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('a database on a Docker server is linked to a cluster application over its public port, and keeps that port while it is', async () => {
  const h = await kubePanel();
  try {
    const { stores } = h.ctx;
    const app = h.application('API');
    const service = stores.services.create({ id: 'svc_linktest00001', projectId: h.project.id, teamId: h.team.id, serverId: h.local.id, name: 'db', slug: 'db', type: 'postgres', version: '17', credentials: { username: 'u', password: 'p', database: 'app' }, containerName: 'ploy-db', volumeName: 'ploy-db-data', internalPort: 5432, memoryLimitMb: null });
    stores.servers.setPublicIp(h.local.id, '203.0.113.7');
    const link = () => h.call<ApiErrorBody & { id: string }>('POST', `/api/applications/${app.id}/links`, { serviceId: service.id, prefix: '' });

    // Its name in the project's network means nothing in a cluster.
    assert.deepEqual(refused(await link()), [422, 'service_private', 'serviceId']);
    stores.services.update(service.id, { publicPort: 5433 });
    const linked = await link();
    assert.equal(linked.status, 201);
    const { env } = resolveAppEnv(stores, stores.applications.get(app.id)!);
    assert.deepEqual([env.PGHOST, env.PGPORT, env.DATABASE_URL], ['203.0.113.7', '5433', 'postgresql://u:p@203.0.113.7:5433/app']);

    // An application beside the database still names it as before.
    const beside = h.application('Beside', h.local.id);
    assert.equal((await h.call('POST', `/api/applications/${beside.id}/links`, { serviceId: service.id, prefix: '' })).status, 201);
    assert.deepEqual([resolveAppEnv(stores, beside).env.PGHOST, resolveAppEnv(stores, beside).env.PGPORT], ['db', '5432']);

    // The port stays while the cluster application depends on it, and a new one asks for a deployment.
    const closed = await h.call<ApiErrorBody>('PATCH', `/api/services/${service.id}`, { publicPort: null });
    assert.deepEqual([closed.status, closed.body.error.params?.reason], [409, 'service_linked']);
    h.ctx.services.provision = async () => undefined;
    assert.equal((await h.call('PATCH', `/api/services/${service.id}`, { publicPort: 5434 })).status, 200);
    assert.equal(resolveAppEnv(stores, stores.applications.get(app.id)!).env.PGPORT, '5434');
    assert.equal((await h.call('DELETE', `/api/applications/${app.id}/links/${linked.body.id}`)).status, 200);
    assert.equal((await h.call('PATCH', `/api/services/${service.id}`, { publicPort: null })).status, 200);
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('a scheduled job of a cluster application runs inside a pod of it that is running, by hand and when its time comes', async () => {
  const h = await kubePanel();
  try {
    const { stores } = h.ctx;
    const app = h.application('API');
    const made = await h.call<{ id: string }>('POST', `/api/applications/${app.id}/cron`, { name: 'Nightly', schedule: '0 3 * * *', command: 'node clean.js' });
    assert.equal(made.status, 201);
    const job = stores.cron.get(made.body.id)!;
    const ended = async (): Promise<{ status: string; exitCode: number | null }> => {
      await until(() => stores.cron.listRuns(job.id, 10).every((run) => run.status !== 'running'), 'the run ends');
      return stores.cron.listRuns(job.id, 10)[0]!;
    };
    const log = async (runId: string): Promise<string> => (await (await h.request('GET', `/api/applications/${app.id}/cron/${job.id}/runs/${runId}/log`)).text());

    // Nothing runs yet: the run fails and says why.
    const early = await h.call<{ id: string }>('POST', `/api/applications/${app.id}/cron/${job.id}/run`);
    assert.equal(early.status, 202);
    assert.deepEqual([(await ended()).status, stores.cron.listRuns(job.id, 10).length], ['failed', 1]);

    const [pod] = h.deploy(app) as [string];
    const active = stores.deployments.create({ application: app, trigger: 'manual', createdBy: null, imageTag: 'nginx:alpine' });
    stores.deployments.finish(active.id, 'succeeded');
    stores.applications.setActiveDeployment(app.id, active.id);
    const ran: string[] = [];
    let code = 0;
    h.fake.exec = (session) => (ran.push(`${session.pod}: ${session.command.join(' ')}`), { stdout: 'cleaned 3 rows\n', stderr: code === 0 ? '' : 'no table\n', code });
    const manual = await h.call<{ id: string }>('POST', `/api/applications/${app.id}/cron/${job.id}/run`);
    assert.deepEqual([(await ended()).status, (await ended()).exitCode], ['succeeded', 0]);
    assert.deepEqual(ran, [`${pod}: sh -c node clean.js`]);
    assert.match(await log(manual.body.id), /cleaned 3 rows/);

    // When its time comes; a command that fails is a failed run with its code.
    code = 3;
    stores.cron.update(job.id, { nextRunAt: new Date(Date.now() - 60_000).toISOString() });
    await h.ctx.cron.tick();
    assert.deepEqual([(await ended()).status, (await ended()).exitCode, ran.length], ['failed', 3, 2]);
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});

test('what only a Docker server does is refused for a cluster with the reason kubernetes, and nothing is created', async () => {
  const h = await kubePanel();
  try {
    const { stores } = h.ctx;
    h.application('API');
    const post = (path: string, body?: unknown) => h.call<ApiErrorBody>('POST', path, body);

    assert.deepEqual(refused(await post(`/api/projects/${h.project.id}/services`, { type: 'postgres', name: 'DB', serverId: h.cluster.id })), [422, 'kubernetes', 'serverId']);
    assert.deepEqual(refused(await post(`/api/projects/${h.project.id}/composes`, { name: 'Stack', serverId: h.cluster.id, source: { type: 'raw', content: 'services:\n  web:\n    image: nginx:alpine\n' } })), [422, 'kubernetes', 'serverId']);
    assert.deepEqual(refused(await post(`/api/projects/${h.project.id}/templates`, { templateId: 'n8n', serverId: h.cluster.id })), [422, 'kubernetes', 'serverId']);
    assert.deepEqual([stores.services.listForProject(h.project.id).length, stores.applications.listForProject(h.project.id).length], [0, 1]);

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
