/**
 * The panel against real Kubernetes, two ways at once: a cluster that exists already and is added by its
 * kubeconfig (two k3s containers), and two bare machines on which the panel installs k3s itself over SSH.
 * The unit tests use a stand-in API server for all of it.
 *
 *   node scripts/live/kube.ts start     the registry, the cluster and the machines (they come up while the panel is installed)
 *   node scripts/live/kube.ts           the test, against a freshly installed panel (`sudo sh deploy/install.sh`)
 *
 * The machine needs `127.0.0.1 kube-registry` in /etc/hosts and `kube-registry:5000` among the
 * `insecure-registries` of its Docker, which pushes there without HTTPS (the workflow does both).
 * It sets up the administrator, so it is for a throwaway machine (CI).
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { KUBE_ACCESS_SCRIPT, type ApplicationDto, type AppMetricPoint, type ContainerDto, type DeploymentDto, type HostMetricPoint, type ServerDto, type ServiceDto, type VolumeBackupDto, type VolumeDto } from '../../packages/shared/src/index.ts';
import { api, create, deployed, docker, loggedErrors, PANEL, session, step, terminal, until, uploadNode } from './panel.ts';

/** The release the panel installs on a machine (`PLOY_K3S_VERSION`), as the image of the same build. */
const K3S = 'rancher/k3s:v1.37.4-k3s1';
const REGISTRY = 'kube-registry:5000';
const SECRET = 'live-test-only';
/** The registry's own. Its length leaves the login a size that Docker only reads when the base64 of it is padded. */
const REGISTRY_SECRET = `${SECRET}-2`;
const WORK = '/tmp/ploy-kube';
const MACHINES = ['kube-machine-1', 'kube-machine-2'];

/** A runner's disk is nearly full by design; the kubelet would evict pods at its usual 15 %. */
const EVICTION = ['--kubelet-arg=eviction-hard=imagefs.available<1%,nodefs.available<1%', '--kubelet-arg=eviction-minimum-reclaim=imagefs.available=1%,nodefs.available=1%'];

function start(): void {
  mkdirSync(`${WORK}/auth`, { recursive: true });
  let line: string;
  try {
    line = execFileSync('htpasswd', ['-Bbn', 'live', REGISTRY_SECRET], { encoding: 'utf8' });
  } catch {
    line = docker('run', '--rm', '--entrypoint', 'htpasswd', 'httpd:2', '-Bbn', 'live', REGISTRY_SECRET);
  }
  writeFileSync(`${WORK}/auth/htpasswd`, `${line.trim()}\n`);
  // The nodes reach the registry by its container name, without HTTPS.
  writeFileSync(`${WORK}/registries.yaml`, `mirrors:\n  "${REGISTRY}":\n    endpoint:\n      - "http://${REGISTRY}"\n`);
  try {
    docker('network', 'inspect', 'ploy');
  } catch {
    docker('network', 'create', '--attachable', 'ploy');
  }
  docker('run', '-d', '--name', 'kube-registry', '--network', 'ploy', '-p', '127.0.0.1:5000:5000', '-v', `${WORK}/auth:/auth:ro`, '-e', 'REGISTRY_AUTH=htpasswd', '-e', 'REGISTRY_AUTH_HTPASSWD_REALM=live', '-e', 'REGISTRY_AUTH_HTPASSWD_PATH=/auth/htpasswd', 'registry:3');
  const token = randomBytes(16).toString('hex');
  const node = (name: string, env: string[], ...command: string[]): string =>
    docker('run', '-d', '--name', name, '--hostname', name, '--network', 'ploy', '--privileged', '--cgroupns=private', '--tmpfs', '/run', '--tmpfs', '/var/run', '-e', `K3S_TOKEN=${token}`, ...env, '-v', `${WORK}/registries.yaml:/etc/rancher/k3s/registries.yaml:ro`, K3S, ...command, ...EVICTION);
  // Traefik would hold ports 80 and 443 of every node, which the panel's proxy needs.
  node('kube-server', [], 'server', '--disable=traefik');
  node('kube-agent', ['-e', 'K3S_URL=https://kube-server:6443'], 'agent');
  docker('build', '-q', '-t', 'live-machine', '-f', 'scripts/live/machine.Dockerfile', 'scripts/live');
  for (const name of MACHINES) docker('run', '-d', '--name', name, '--hostname', name, '--network', 'ploy', '--privileged', '--cgroupns=private', '--tmpfs', '/run', '--tmpfs', '/tmp', '-v', '/lib/modules:/lib/modules:ro', 'live-machine');
}

if (process.argv[2] === 'start') {
  start();
  process.exit(0);
}

const kubectl = (...args: string[]): string => docker('exec', 'kube-server', 'kubectl', ...args);
const address = (container: string): string => docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', container);
/** What a visitor gets from the proxy of a cluster, asked at the address the panel says DNS should point to. */
const visit = (server: ServerDto, host: string): string => execFileSync('curl', ['-fsS', '--max-time', '10', '-H', `Host: ${host}`, `http://${server.publicIp}/`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const containers = (app: ApplicationDto): Promise<ContainerDto[]> => api<ContainerDto[]>('GET', `/api/applications/${app.id}/containers`);
const status = async (app: ApplicationDto): Promise<string> => (await api<ApplicationDto>('GET', `/api/applications/${app.id}`)).status;

/** A cluster the panel has verified, with its proxy running. A cluster in `error` waits for a person, so the test ends there. */
async function ready(id: string, seconds: number): Promise<ServerDto> {
  return until('the cluster to be ready', seconds, async () => {
    const server = await api<ServerDto>('GET', `/api/servers/${id}`);
    if (server.status === 'error') {
      console.error(`${server.name} ended in ${server.statusReason}: ${server.statusMessage}`);
      process.exit(1);
    }
    return server.status === 'ready' && server.proxy?.running === true && server;
  });
}

/** The replicas of an application once `count` of them run, with the machines they run on. */
const running = (app: ApplicationDto, count: number): Promise<ContainerDto[]> =>
  until(`${count} replicas of ${app.name}`, 180, async () => {
    const list = await containers(app);
    return list.length === count && list.every((container) => container.state === 'running') && list;
  });

async function imageApp(project: string, server: ServerDto, name: string): Promise<ApplicationDto> {
  const { application: app, deploymentId } = await create(project, { name, serverId: server.id, source: { type: 'image', image: 'nginx:1.27-alpine' }, port: 80 });
  await api('POST', `/api/applications/${app.id}/domains`, { host: `${name}.kube.example.com`, https: false });
  await deployed(app, deploymentId!);
  return app;
}

/** A Node application built from an uploaded archive on this machine and pushed to the registry. */
async function nodeApp(project: string, server: ServerDto, name: string): Promise<{ app: ApplicationDto; first: DeploymentDto }> {
  const { application: app } = await create(project, { name, serverId: server.id, source: { type: 'upload' }, port: 3000 });
  await api('POST', `/api/applications/${app.id}/domains`, { host: `${name}.kube.example.com`, https: false });
  const first = await deployed(app, (await uploadNode(app)).id);
  return { app, first };
}

/** A command in a pod of the application that runs and is not on its way out. */
function inPod(app: ApplicationDto, command: string): string {
  const { items } = JSON.parse(kubectl('get', 'pods', '-A', '-l', `ploy.app=${app.id}`, '-o', 'json')) as { items: { metadata: { name: string; namespace: string; deletionTimestamp?: string }; status: { phase: string } }[] };
  const pod = items.find((entry) => entry.metadata.deletionTimestamp === undefined && entry.status.phase === 'Running');
  assert.ok(pod, `no pod of ${app.name} runs`);
  return kubectl('-n', pod.metadata.namespace, 'exec', pod.metadata.name, '--', 'sh', '-c', command);
}

const restarted = async (app: ApplicationDto): Promise<DeploymentDto> => deployed(app, (await api<DeploymentDto>('POST', `/api/applications/${app.id}/restart`)).id);

/** Type one line into a terminal of the application and leave: for a command that ends the container it runs in. */
async function type(app: ApplicationDto, line: string): Promise<void> {
  const socket = new WebSocket(`${PANEL.replace('http', 'ws')}/api/applications/${app.id}/terminal?cols=80&rows=24&shell=sh`, { headers: { cookie: session.cookie, origin: PANEL } });
  let open = false;
  socket.on('error', () => undefined);
  socket.on('message', (data: Buffer, binary: boolean) => {
    if (!binary && (JSON.parse(data.toString('utf8')) as { type: string }).type === 'ready') open = true;
  });
  try {
    await until('the terminal to open', 20, () => open);
    socket.send(Buffer.from(line));
    await sleep(2_000);
  } finally {
    socket.terminate();
  }
}

/** The first lines of an application's live log. */
async function logLines(app: ApplicationDto, wanted: RegExp): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  let text = '';
  try {
    const response = await fetch(`${session.panel}/api/applications/${app.id}/logs?tail=100`, { headers: { cookie: session.cookie }, signal: controller.signal });
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      text += Buffer.from(chunk).toString('utf8');
      if (wanted.test(text)) return text;
    }
  } catch {
    // Ended by the timer: what arrived is judged below.
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  throw new Error(`The log never showed ${wanted}: ${text.slice(-600)}`);
}

// ---------------------------------------------------------------------------

/** A cluster that exists already, added by a kubeconfig of the panel's own account on it. */
async function pasted(project: string, registry: string, local: ServerDto): Promise<void> {
  const kubeconfig = await step('A: a cluster of two nodes is up, and gives the panel an account of its own', async () => {
    await until('both nodes', 240, () => kubectl('get', 'nodes', '-o', 'jsonpath={range .items[*]}{.status.conditions[?(@.type=="Ready")].status}{end}') === 'TrueTrue');
    // k3s reports ready before its add-ons run: the storage class and the metrics API come a minute later.
    await until('its add-ons', 300, () => kubectl('-n', 'kube-system', 'get', 'deploy', 'coredns', 'local-path-provisioner', 'metrics-server', '-o', 'jsonpath={.items[*].status.availableReplicas}') === '1 1 1');
    await until('its metrics API', 180, () => kubectl('get', '--raw', '/apis/metrics.k8s.io/v1beta1/nodes').length > 0);
    // The script the dashboard shows for managed clouds, run where kubectl works; the panel is on the cluster's network.
    return execFileSync('docker', ['exec', '-i', 'kube-server', 'sh'], { input: KUBE_ACCESS_SCRIPT, encoding: 'utf8' }).replace('https://127.0.0.1:6443', 'https://kube-server:6443');
  });

  await step('A: a kubeconfig that signs in through a program is refused with its reason', async () => {
    const program = kubeconfig.replace(/^ {4}token: .*$/m, '    exec:\n      apiVersion: client.authentication.k8s.io/v1\n      command: aws');
    assert.notEqual(program, kubeconfig);
    await assert.rejects(api('POST', '/api/servers/kubernetes', { name: 'cloud', kubeconfig: program }), /kubeconfig_exec/);
  });

  const cluster = await step('A: the cluster is added by its kubeconfig and gets its proxy', async () => {
    const created = await api<ServerDto>('POST', '/api/servers/kubernetes', { name: 'cluster', kubeconfig });
    assert.ok(!JSON.stringify(created).includes(/token: (\S+)/.exec(kubeconfig)![1]!), 'the kubeconfig is not given back');
    const server = await ready(created.id, 600);
    assert.equal(server.kubernetes?.nodes.length, 2);
    assert.equal(server.kubernetes?.metrics, true);
    assert.equal(server.kubernetes?.issue, null);
    assert.equal(server.kubernetes?.builds, 'registry_missing');
    return server;
  });

  const web = await step('A: an image is deployed and answers through the proxy inside the cluster', async () => {
    const app = await imageApp(project, cluster, 'web');
    await until('the page', 60, () => /Welcome to nginx/.test(visit(cluster, 'web.kube.example.com')));
    return app;
  });

  await step('A: the log is followed and a terminal opens in the pod', async () => {
    await logLines(web, /GET \/ HTTP/);
    const { exit } = await terminal(web, ['echo live-$((40 + 2))\n'], /live-42/);
    assert.equal(exit, 7);
  });

  await step('A: a volume is a disk of the cluster: its files outlive the pods, and a backup brings them back with their owners and permissions', async () => {
    const app = await imageApp(project, cluster, 'files');
    const volume = await api<VolumeDto>('POST', `/api/applications/${app.id}/volumes`, { name: 'data', mountPath: '/data', sizeGb: 1 });
    assert.equal(volume.sizeGb, 1);
    await deployed(app, (await api<DeploymentDto>('POST', `/api/applications/${app.id}/deploy`, {})).id);
    const state = 'cd /data && stat -c "%n %u:%g %a" . in in/note && cat in/note && readlink in/link';
    await until('a pod with the disk', 120, () => inPod(app, 'cd /data && mkdir -p in && echo kept > in/note && ln -sf note in/link && chown -R 1000:1001 . && chmod 750 in && chmod 640 in/note && echo done') === 'done');
    const before = inPod(app, state);
    // New pods, the same disk.
    await restarted(app);
    assert.equal(await until('the files in the new pod', 120, () => inPod(app, state)), before);

    const path = `/api/applications/${app.id}/volumes/${volume.id}`;
    const backup = await api<VolumeBackupDto>('POST', `${path}/backups`);
    const saved = await until('the backup', 240, async () => {
      const entry = (await api<VolumeBackupDto[]>('GET', `${path}/backups`)).find((candidate) => candidate.id === backup.id);
      if (entry?.status === 'failed') console.error(`The backup says: ${entry.errorMessage}`);
      return entry?.status === 'succeeded' && entry;
    });
    inPod(app, 'rm -rf /data/in && echo later > /data/later');
    // Refused while the deployment above still retires the previous pods.
    await until('the restore', 120, async () => (await api('POST', `${path}/backups/${backup.id}/restore`), true));
    assert.equal(await until('the files', 240, () => inPod(app, state)), before);
    assert.equal(inPod(app, 'ls /data'), 'in');
    assert.equal(kubectl('get', 'pods', '-A', '-l', 'ploy.role=volume-helper', '-o', 'name'), '', 'the pods that read and wrote the disk are gone');

    await api('DELETE', `/api/applications/${app.id}?removeData=true`);
    await until('its disk to go', 180, () => kubectl('get', 'pvc', '-A', '-l', `ploy.app=${app.id}`, '-o', 'name') === '');
    return `${saved.sizeBytes} bytes saved`;
  });

  await step('A: a database on this machine is linked to an application on the cluster over its public port', async () => {
    const service = await api<ServiceDto>('POST', `/api/projects/${project}/services`, { type: 'redis', name: 'cache', serverId: local.id });
    const up = async () => (await api<ServiceDto>('GET', `/api/services/${service.id}`)).status === 'running';
    await until('Redis', 180, up);
    const link = () => api('POST', `/api/applications/${web.id}/links`, { serviceId: service.id, prefix: '' });
    // Its name in the project's network means nothing inside a cluster.
    await assert.rejects(link(), /service_private/);
    await api('PATCH', `/api/services/${service.id}`, { publicPort: 16379 });
    await until('Redis on its public port', 180, up);
    // Where the panel could not learn its own public address, there is nothing a cluster could be told.
    if ((await api<ServerDto>('GET', `/api/servers/${local.id}`)).publicIp === null) return 'skipped: this machine has no public address';
    await link();
    await restarted(web);
    const address = await api<ServerDto>('GET', `/api/servers/${local.id}`);
    assert.equal(await until('the address in the pod', 120, () => inPod(web, 'echo "$REDIS_HOST:$REDIS_PORT"')), `${address.publicIp}:16379`);
    await assert.rejects(api('PATCH', `/api/services/${service.id}`, { publicPort: null }), /service_linked/);
    return undefined;
  });

  const { app: node, first } = await step('A: an application is built from an archive here, pushed to the registry and pulled by the nodes', async () => {
    const pointed = await api<ServerDto>('PATCH', `/api/servers/${cluster.id}`, { registryId: registry, registryRepository: 'live' });
    assert.equal(pointed.kubernetes?.builds, 'ok');
    const built = await nodeApp(project, cluster, 'node');
    await until('the application', 60, () => /^built v\d+/.test(visit(cluster, 'node.kube.example.com')));
    return built;
  });

  await step('A: three replicas run on both nodes', async () => {
    await api('PATCH', `/api/applications/${node.id}`, { replicas: 3 });
    await restarted(node);
    const list = await running(node, 3);
    assert.equal(new Set(list.map((container) => container.node)).size, 2, `on ${list.map((container) => container.node).join(', ')}`);
  });

  await step('A: a changed variable arrives with no failed request while the replicas are replaced', async () => {
    await api('PUT', `/api/applications/${node.id}/variables`, { variables: [{ key: 'LIVE_WORD', value: 'changed' }] });
    const deployment = await api<DeploymentDto>('POST', `/api/applications/${node.id}/restart`);
    let finished = false;
    const rollout = deployed(node, deployment.id).then(() => (finished = true));
    let requests = 0;
    const failures: string[] = [];
    while (!finished) {
      requests += 1;
      try {
        visit(cluster, 'node.kube.example.com');
      } catch (error) {
        failures.push(String(error).slice(0, 200));
      }
      await sleep(100);
    }
    await rollout;
    assert.deepEqual(failures, [], `${failures.length} of ${requests} requests failed`);
    const { output } = await terminal(node, ['echo got-$LIVE_WORD\n'], /got-changed/);
    assert.match(output, /got-changed/);
    return `${requests} requests`;
  });

  await step('A: a version that never becomes healthy is given up and the old one keeps answering', async () => {
    await api('PATCH', `/api/applications/${web.id}`, { healthCheckPath: '/nothing-here', healthCheckTimeoutSec: 5 });
    const { id } = await api<DeploymentDto>('POST', `/api/applications/${web.id}/restart`);
    const failed = await until('the deployment to fail', 240, async () => {
      const deployment = await api<DeploymentDto>('GET', `/api/deployments/${id}`);
      assert.notEqual(deployment.status, 'succeeded');
      return deployment.status === 'failed' && deployment;
    });
    assert.match(visit(cluster, 'web.kube.example.com'), /Welcome to nginx/);
    await api('PATCH', `/api/applications/${web.id}`, { healthCheckPath: null, healthCheckTimeoutSec: 120 });
    await restarted(web);
    assert.equal((await running(web, 1)).length, 1);
    return failed.errorMessage ?? '';
  });

  await step('A: a new version is deployed and the one before it is brought back', async () => {
    await deployed(node, (await uploadNode(node, 'second')).id);
    await until('the new version', 60, () => /^second v\d+/.test(visit(cluster, 'node.kube.example.com')));
    await deployed(node, (await api<DeploymentDto>('POST', `/api/deployments/${first.id}/redeploy`)).id);
    await until('the version before it', 60, () => /^built v\d+/.test(visit(cluster, 'node.kube.example.com')));
  });

  await step('A: the application and the cluster are measured', async () => {
    await until('a measurement of the application', 180, async () => (await api<{ points: AppMetricPoint[] }>('GET', `/api/applications/${node.id}/metrics?range=1h`)).points.some((point) => point.mem > 0));
    await until('a measurement of the cluster', 180, async () => (await api<{ points: HostMetricPoint[] }>('GET', `/api/servers/${cluster.id}/metrics?range=1h`)).points.some((point) => point.memTotal > 0));
  });

  await step('A: the load may add replicas, and the cluster is measuring it', async () => {
    await api('PATCH', `/api/applications/${node.id}`, { autoscaleMax: 5 });
    await restarted(node);
    return until('an autoscaler that reads the load', 240, () => {
      const scaler = (JSON.parse(kubectl('get', 'hpa', '-A', '-o', 'json')) as { items: { spec: { minReplicas: number; maxReplicas: number }; status?: { conditions?: { type: string; status: string }[]; currentMetrics?: unknown[] } }[] }).items[0];
      const active = scaler?.status?.conditions?.some((condition) => condition.type === 'ScalingActive' && condition.status === 'True') === true;
      return active && (scaler?.status?.currentMetrics?.length ?? 0) > 0 && `${scaler!.spec.minReplicas} to ${scaler!.spec.maxReplicas} replicas`;
    });
  });

  await step('A: an application is stopped and started again', async () => {
    await api('POST', `/api/applications/${web.id}/stop`);
    await until('no replica', 120, async () => (await containers(web)).length === 0);
    assert.throws(() => visit(cluster, 'web.kube.example.com'));
    const { deploymentId } = await api<{ deploymentId: string | null }>('POST', `/api/applications/${web.id}/start`);
    if (deploymentId !== null) await deployed(web, deploymentId);
    await until('the page again', 120, () => /Welcome to nginx/.test(visit(cluster, 'web.kube.example.com')));
  });

  await step('A: an application whose process dies is reported as crashed and comes back', async () => {
    // Right after the start, before the panel has looked at the new pod once: its first restart is a crash all the same.
    await type(web, 'kill -9 $(pidof nginx)\n');
    await until('the crash to be noticed', 120, async () => (await status(web)) === 'crashed');
    await until('it to run again', 240, async () => (await status(web)) === 'running' && /Welcome to nginx/.test(visit(cluster, 'web.kube.example.com')));
  });

  await step('A: deleting the applications and the cluster leaves nothing of the panel behind', async () => {
    for (const app of [web, node]) await api('DELETE', `/api/applications/${app.id}`);
    const { cleaned } = await api<{ ok: boolean; cleaned: boolean }>('DELETE', `/api/servers/${cluster.id}`);
    assert.equal(cleaned, true);
    await until('its namespaces to go', 240, () => kubectl('get', 'namespaces', '-l', 'ploy.managed=true', '-o', 'name') === '');
  });
}

/** Two bare machines: the panel installs k3s on the first over SSH, and joins the second. */
async function installed(project: string, registry: string): Promise<void> {
  await step('B: two bare machines answer over SSH', async () => {
    for (const machine of MACHINES) await until(`sshd in ${machine}`, 120, () => docker('exec', machine, 'systemctl', 'is-active', 'ssh') === 'active');
  });

  const cluster = await step('B: the panel installs k3s on a machine and makes it a cluster', async () => {
    const created = await api<ServerDto>('POST', '/api/servers/k3s', { name: 'k3s', host: address(MACHINES[0]!), auth: { method: 'password', password: SECRET } });
    const server = await ready(created.id, 900);
    assert.equal(server.kubernetes?.install, 'k3s');
    assert.equal(server.kubernetes?.nodes.length, 1);
    assert.equal(server.kubernetes?.issue, null);
    return api<ServerDto>('PATCH', `/api/servers/${server.id}`, { registryId: registry, registryRepository: 'live' });
  });

  const { app } = await step('B: an application built here runs on it and answers', async () => {
    const built = await nodeApp(project, cluster, 'machine');
    await until('the application', 60, () => /^built v\d+/.test(visit(cluster, 'machine.kube.example.com')));
    return built;
  });

  await step('B: a second machine joins the cluster', async () => {
    const joined = await api<{ ok: boolean; reason: string | null; output: string; server: ServerDto }>('POST', `/api/servers/${cluster.id}/nodes`, { host: address(MACHINES[1]!), port: 22, username: 'root', auth: { method: 'password', password: SECRET } });
    assert.equal(joined.ok, true, `${joined.reason}: ${joined.output.slice(-1500)}`);
    await until('both nodes to be ready', 180, async () => {
      const nodes = (await api<ServerDto>('GET', `/api/servers/${cluster.id}`)).kubernetes?.nodes ?? [];
      return nodes.length === 2 && nodes.every((node) => node.ready);
    });
  });

  await step('B: the application is scaled and runs on both machines', async () => {
    await api('PATCH', `/api/applications/${app.id}`, { replicas: 2 });
    await restarted(app);
    const list = await running(app, 2);
    assert.equal(new Set(list.map((container) => container.node)).size, 2, `on ${list.map((container) => container.node).join(', ')}`);
    assert.match(visit(cluster, 'machine.kube.example.com'), /^built v\d+/);
  });

  await step('B: the panel starts the k3s agent of the joined machine again, which is what renews its certificates', async () => {
    const k3s = (...args: string[]): string => docker('exec', MACHINES[0]!, 'k3s', 'kubectl', ...args);
    const joined = (await api<ServerDto>('GET', `/api/servers/${cluster.id}`)).kubernetes!.nodes.find((entry) => !entry.controlPlane)!.name;
    const since = (): string => docker('exec', MACHINES[1]!, 'systemctl', 'show', 'k3s-agent', '-p', 'ActiveEnterTimestampMonotonic', '--value');
    const marked = (): string => k3s('get', 'node', joined, '-o', 'jsonpath={.metadata.annotations.ploy\\.agent-started}');
    const before = since();
    // What the panel would find ten months after the machine joined.
    k3s('annotate', 'node', joined, 'ploy.agent-started=2020-01-01T00:00:00Z', '--overwrite');
    await until('the agent to be started again', 300, () => since() !== before && !marked().startsWith('2020'));
    await until('both nodes to be ready', 180, async () => ((await api<ServerDto>('GET', `/api/servers/${cluster.id}`)).kubernetes?.nodes ?? []).filter((entry) => entry.ready).length === 2);
    // The pods on it never stopped.
    await running(app, 2);
    assert.match(visit(cluster, 'machine.kube.example.com'), /^built v\d+/);
    assert.equal(k3s('-n', 'torexploy', 'get', 'pods', '-l', 'ploy.role=agent-renew', '-o', 'name'), '', 'the pod that did it is gone');
  });
}

await step('the panel answers and is set up', async () => {
  await until('the panel', 60, () => api('GET', '/api/health'));
  await api('POST', '/api/setup', { name: 'Live', email: 'live@example.com', password: randomBytes(18).toString('base64url'), teamName: 'Live' });
});
// Its Docker builds the images and pushes them to the registry.
const local = await step('this machine becomes the first server', () => until('the local server', 180, async () => (await api<ServerDto[]>('GET', '/api/servers')).find((server) => server.status === 'ready' && server.proxy?.running === true)));
const project = await api<{ id: string }>('POST', '/api/projects', { name: 'Kube' });
const registry = await step('a registry with a password is connected', () => api<{ id: string }>('POST', '/api/registries', { name: 'live', serverAddress: REGISTRY, username: 'live', password: REGISTRY_SECRET }));

await Promise.all([pasted(project.id, registry.id, local), installed(project.id, registry.id)]);

await step('nothing was logged as an error', async () => {
  assert.deepEqual(loggedErrors(), []);
});
console.log('The Kubernetes live test passed.');
