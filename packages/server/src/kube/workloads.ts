/**
 * An application on a cluster: what a deployment writes there, and how it is taken back.
 *
 * Every object is written by server-side apply, so a deployment is the same
 * requests whether the application runs already or not: a new pod template
 * makes Kubernetes roll the pods over, and old ones serve until new ones are
 * ready. Kubernetes only reports a rollout that is stuck and never goes back
 * by itself, so the wait here decides, and on a failure applies what ran
 * before (or removes what a first deployment made).
 */
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { APP_CAPABILITIES, PROBE_INTERVAL_MS, STOP_TIMEOUT_SEC, WORKER_STABILITY_MS } from '../deploy/deployer.ts';
import { LABEL_APP, LABEL_DEPLOYMENT, LABEL_MANAGED, LABEL_PROJECT, LABEL_ROLE } from '../docker/naming.ts';
import type { AppConfig } from '../lib/config.ts';
import { sha256 } from '../lib/crypto.ts';
import { AppError, errorMessage } from '../lib/errors.ts';
import type { Logger } from '../lib/logger.ts';
import type { ConnectionManager } from '../servers/connections.ts';
import type { ApplicationRecord, ServerRecord, Stores } from '../store/index.ts';
import { KubeError, kubePath, type KubeClient } from './client.ts';
import { ANNOTATION_HASH, APP_CONTAINER, APP_PORT_NAME, ISOLATION_POLICY, SYSTEM_NAMESPACE, appLabels, envSecret, expandSafe, kubeName, managedLabels, projectNamespace, pullSecret, servicePortName, type KubeDisk } from './names.ts';
import { podProblem, readPod } from './podstate.ts';
import { isDefaultClass } from './proxy.ts';
import type { KubePod } from './types.ts';

/** How long a rollout may go without progress beyond the health check's own time; `progressDeadlineSeconds` and the wait share it. A backstop only. */
export const ROLLOUT_SLACK_SEC = 600;
const POLL_MS = 2_000;
const WORKER_STABILITY_SEC = WORKER_STABILITY_MS / 1000;
const PROBE_INTERVAL_SEC = PROBE_INTERVAL_MS / 1000;
/** A pod stays in the Service this long after it is told to stop, so the proxy has stopped sending to it. */
const PRESTOP_SLEEP_SEC = 5;
const LOG_TAIL = 40;
const LOG_TIMEOUT_MS = 10_000;
/** The label the Deployment controller adds to the template of a ReplicaSet. */
const TEMPLATE_HASH = 'pod-template-hash';
/** The label every node carries with its architecture, in Go's words. */
const ARCH_LABEL = 'kubernetes.io/arch';
const HOST_LABEL = 'kubernetes.io/hostname';
/**
 * A new disk belongs to root on most storage classes, and an application may run as anybody: one with nothing in it
 * is opened to all, as the disks of k3s are. One that holds files is left as it is, owners and all.
 */
const OPEN_DISKS = 'for disk in /disks/*; do [ -n "$(find "$disk" -mindepth 1 -maxdepth 1 ! -name lost+found | head -n 1)" ] || chmod 0777 "$disk" || true; done';

export interface KubePull {
  serverAddress: string;
  username: string;
  password: string;
}

export interface KubeDeployInput {
  server: ServerRecord;
  app: ApplicationRecord;
  teamId: string;
  deploymentId: string;
  image: string;
  /** `null` for a worker. */
  port: number | null;
  env: Record<string, string>;
  command: string[] | null;
  /** In Go's words; set for an image the panel built. */
  arch: string | null;
  pull: KubePull | null;
  disks: KubeDisk[];
  /** What runs now, if anything. */
  activeDeploymentId: string | null;
  activePort: number | null;
  /** The login the version that runs now pulls with: it stays beside the new one until the rollout is over, and alone after one that failed. */
  activePull: KubePull | null;
  log: (line: string) => void;
  signal: AbortSignal;
}

interface Labelled {
  metadata?: { name?: string; namespace?: string; generation?: number; labels?: Record<string, string>; annotations?: Record<string, string> };
}

interface PodTemplate {
  metadata?: { labels?: Record<string, string> };
  spec?: unknown;
}

interface RawDeployment extends Labelled {
  spec?: { replicas?: number; strategy?: unknown; template?: PodTemplate };
  status?: { observedGeneration?: number; replicas?: number; updatedReplicas?: number; availableReplicas?: number; conditions?: { type?: string; reason?: string }[] };
}

interface List<T> {
  items?: T[];
}

/** What a failed deployment puts back. */
interface Remembered {
  deployment: string;
  template: PodTemplate;
  strategy: unknown;
  replicas: number;
}

interface DeploymentBody {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace: string; labels: Record<string, string> };
  spec: Record<string, unknown>;
}

const core = (namespace: string, resource: string, ...name: string[]): string => kubePath('api', 'v1', 'namespaces', namespace, resource, ...name);
const grouped = (group: string, namespace: string, resource: string, ...name: string[]): string => kubePath('apis', ...group.split('/'), 'namespaces', namespace, resource, ...name);
const deploymentPath = (namespace: string, name: string): string => grouped('apps/v1', namespace, 'deployments', name);
const base64 = (value: string): string => Buffer.from(value, 'utf8').toString('base64');
const isGone = (error: unknown): boolean => error instanceof KubeError && error.status === 404;
const failure = (reason: string, message: string): AppError => new AppError('bad_request', message, { params: { reason } });

function atLeast(version: string | undefined, major: number, minor: number): boolean {
  const match = /^v?(\d+)\.(\d+)/.exec(version ?? '');
  return match !== null && (Number(match[1]) > major || (Number(match[1]) === major && Number(match[2]) >= minor));
}

/** A later login for the same registry replaces an earlier one. */
function dockerConfig(pulls: KubePull[]): string {
  return JSON.stringify({ auths: Object.fromEntries(pulls.map((pull) => [pull.serverAddress, { username: pull.username, password: pull.password, auth: base64(`${pull.username}:${pull.password}`) }])) });
}

const present = (...pulls: (KubePull | null)[]): KubePull[] => pulls.filter((pull) => pull !== null);

function deploymentBody(input: KubeDeployInput, replicas: number, helperImage: string): DeploymentBody {
  const { app, deploymentId, port, disks } = input;
  const version = input.server.kubeInfo?.version;
  const labels = { ...appLabels(app, input.teamId), [LABEL_DEPLOYMENT]: deploymentId };
  const cpuMilli = app.cpuLimit === null ? null : Math.round(app.cpuLimit * 1000);
  const probe =
    app.healthCheckPath === null
      ? { tcpSocket: { port: APP_PORT_NAME } }
      : // The header the proxy sends, so an application that redirects plain HTTP answers the probe itself.
        { httpGet: { path: app.healthCheckPath, port: APP_PORT_NAME, httpHeaders: [{ name: 'X-Forwarded-Proto', value: 'https' }] } };
  const container = {
    name: APP_CONTAINER,
    image: input.image,
    imagePullPolicy: 'IfNotPresent',
    ...(input.command === null ? {} : { command: expandSafe(input.command) }),
    envFrom: [{ secretRef: { name: envSecret(app, deploymentId) } }],
    ...(port === null ? {} : { ports: [{ name: APP_PORT_NAME, containerPort: port, protocol: 'TCP' }] }),
    resources: {
      // Small on purpose: they only place the pod; never above a limit, which the API refuses.
      requests: { cpu: `${Math.min(50, cpuMilli ?? 50)}m`, memory: `${Math.min(64, app.memoryLimitMb ?? 64)}Mi` },
      ...(cpuMilli === null && app.memoryLimitMb === null ? {} : { limits: { ...(cpuMilli === null ? {} : { cpu: `${cpuMilli}m` }), ...(app.memoryLimitMb === null ? {} : { memory: `${app.memoryLimitMb}Mi` }) } }),
    },
    securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'], add: APP_CAPABILITIES } },
    ...(disks.length === 0 ? {} : { volumeMounts: disks.map((disk) => ({ name: disk.claim, mountPath: disk.mountPath })) }),
    ...(port === null
      ? {}
      : {
          // Ten seconds more than the wait gives a pod: the panel's verdict (`health_timeout`) comes before the kubelet restarts the container, which would read as a crash.
          startupProbe: { ...probe, periodSeconds: PROBE_INTERVAL_SEC, timeoutSeconds: 5, failureThreshold: Math.max(1, Math.ceil(app.healthCheckTimeoutSec / PROBE_INTERVAL_SEC) + 5) },
          readinessProbe: { ...probe, periodSeconds: 5, timeoutSeconds: 5 },
          // The field exists from 1.30 on, and an apply with a field the cluster does not know is refused.
          ...(atLeast(version, 1, 30) ? { lifecycle: { preStop: { sleep: { seconds: PRESTOP_SLEEP_SEC } } } } : {}),
        }),
  };
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    // The deployment is named on the object too, for a reader that does not look into the template.
    metadata: { name: kubeName(app), namespace: projectNamespace(app.projectId), labels },
    spec: {
      replicas,
      revisionHistoryLimit: 2,
      progressDeadlineSeconds: app.healthCheckTimeoutSec + ROLLOUT_SLACK_SEC,
      // A worker has no probe: it counts once it has run this long without stopping.
      ...(port === null ? { minReadySeconds: WORKER_STABILITY_SEC } : {}),
      strategy: app.strategy === 'recreate' ? { type: 'Recreate' } : { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: '25%' } },
      selector: { matchLabels: { [LABEL_APP]: app.id } },
      template: {
        metadata: { labels },
        spec: {
          enableServiceLinks: false,
          automountServiceAccountToken: false,
          // The application is not PID 1, as with Docker's init.
          shareProcessNamespace: true,
          terminationGracePeriodSeconds: STOP_TIMEOUT_SEC,
          securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
          ...(disks.length === 0
            ? // Soft: replicas go to different nodes where there are some. From 1.27 on each version is spread by itself, or the old pods would decide where the new ones go.
              { topologySpreadConstraints: [{ maxSkew: 1, topologyKey: HOST_LABEL, whenUnsatisfiable: 'ScheduleAnyway', labelSelector: { matchLabels: { [LABEL_APP]: app.id } }, ...(atLeast(version, 1, 27) ? { matchLabelKeys: [TEMPLATE_HASH] } : {}) }] }
            : {
                // A disk is on one node at a time: every pod goes where the others are, the new version beside the old one while it takes over.
                // Soft, so that a node that died does not hold on to the pods that replace its own.
                // shortcut: a disk is asked for as ReadWriteOnce, so replicas share a node; ask for ReadWriteMany when a cluster with shared storage wants them apart
                affinity: { podAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [{ weight: 100, podAffinityTerm: { topologyKey: HOST_LABEL, labelSelector: { matchLabels: { [LABEL_APP]: app.id } } } }] } },
                volumes: disks.map((disk) => ({ name: disk.claim, persistentVolumeClaim: { claimName: disk.claim } })),
                initContainers: [
                  {
                    name: 'disks',
                    image: helperImage,
                    imagePullPolicy: 'IfNotPresent',
                    command: expandSafe(['sh', '-c', OPEN_DISKS]),
                    securityContext: { runAsUser: 0, allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
                    resources: { requests: { cpu: '10m', memory: '16Mi' } },
                    volumeMounts: disks.map((disk) => ({ name: disk.claim, mountPath: `/disks/${disk.claim}` })),
                  },
                ],
              }),
          ...(input.pull === null ? {} : { imagePullSecrets: [{ name: pullSecret(app) }] }),
          ...(input.arch === null ? {} : { nodeSelector: { [ARCH_LABEL]: input.arch } }),
          containers: [container],
        },
      },
    },
  };
}

export class KubeWorkloads {
  private readonly stores: Stores;
  private readonly connections: ConnectionManager;
  private readonly logger: Logger;
  private readonly pollMs: number;
  /** The proxy's image, which every cluster pulls anyway: what opens a new disk runs from it. */
  private readonly helperImage: string;

  constructor(deps: { stores: Stores; connections: ConnectionManager; config: AppConfig; logger: Logger; pollMs?: number }) {
    this.stores = deps.stores;
    this.connections = deps.connections;
    this.helperImage = deps.config.proxyImage;
    this.logger = deps.logger.child({ component: 'kube-workloads' });
    this.pollMs = deps.pollMs ?? POLL_MS;
  }

  /** Brings a deployment up and returns when it serves. A failure or an abort leaves what ran before, and throws. */
  async deploy(input: KubeDeployInput): Promise<void> {
    const { server, app, teamId, deploymentId, log, signal } = input;
    const client = await this.connections.kube(server.id);
    const namespace = projectNamespace(app.projectId);
    const name = kubeName(app);

    const live = await this.claim<RawDeployment>(client, app, deploymentPath(namespace, name));
    if (input.port !== null) await this.claim(client, app, core(namespace, 'services', name));
    const remembered = await this.remember(client, app, input.activeDeploymentId, live);
    const most = app.autoscaleMax === null ? null : Math.max(app.autoscaleMax, app.replicas);
    const running = live?.spec?.replicas ?? 0;
    // The autoscaler owns the count while it runs; a stopped application (0) starts again with its own.
    const replicas = most !== null && running > 0 ? Math.min(Math.max(running, app.replicas), most) : app.replicas;
    const body = deploymentBody(input, replicas, this.helperImage);
    signal.throwIfAborted();

    try {
      await client.apply(kubePath('api', 'v1', 'namespaces', namespace), { apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace, labels: { ...managedLabels(), [LABEL_PROJECT]: app.projectId } } });
      await client.apply(grouped('networking.k8s.io/v1', namespace, 'networkpolicies', ISOLATION_POLICY), {
        apiVersion: 'networking.k8s.io/v1',
        kind: 'NetworkPolicy',
        metadata: { name: ISOLATION_POLICY, namespace, labels: managedLabels() },
        // Only the project's own pods and the proxy reach a pod.
        spec: { podSelector: {}, policyTypes: ['Ingress'], ingress: [{ from: [{ podSelector: {} }, { namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': SYSTEM_NAMESPACE } } }] }] },
      });
      // The login of the version that runs stays beside the new one until the new one serves: its pods may still have to pull.
      if (input.pull !== null) await this.writePull(client, app, teamId, present(input.activePull, input.pull));
      await this.writeDisks(client, app, teamId, input.disks);
      await client.apply(core(namespace, 'secrets', envSecret(app, deploymentId)), {
        apiVersion: 'v1',
        kind: 'Secret',
        metadata: { name: envSecret(app, deploymentId), namespace, labels: { ...appLabels(app, teamId), [LABEL_ROLE]: 'env', [LABEL_DEPLOYMENT]: deploymentId } },
        type: 'Opaque',
        immutable: true,
        data: Object.fromEntries(Object.entries(input.env).map(([key, value]) => [key, base64(value)])),
      });
      if (input.port !== null) await this.writeService(client, app, teamId, [input.port, ...(input.activePort === null ? [] : [input.activePort])]);
      signal.throwIfAborted();
      await client.apply(deploymentPath(namespace, name), body);
      await this.writeAutoscaler(client, app, teamId, most);
      log(`Applied ${name} in namespace ${namespace} with ${replicas} replica(s)`);
      await this.wait(client, input, namespace, name);
    } catch (error) {
      await this.undo(client, input, namespace, body, remembered);
      // An abort arrives here as the reason the caller gave it.
      throw error;
    }
    // Not a reason to fail what runs: the reconciler's own look does the same.
    await this.writePull(client, app, teamId, present(input.pull)).catch(() => undefined);
  }

  /** Applies the Service again: the active port and the ports of the application's domains. Nothing for a worker or without an active deployment. */
  async service(app: ApplicationRecord): Promise<void> {
    if (app.kind !== 'web' || app.activeDeploymentId === null) return;
    const port = this.stores.deployments.get(app.activeDeploymentId)?.port ?? null;
    if (port === null) return;
    const client = await this.connections.kube(app.serverId);
    try {
      await this.writeService(client, app, app.teamId, [port]);
    } catch (error) {
      // No namespace: nothing of the application is there.
      if (!isGone(error)) throw error;
    }
  }

  /** `false` when there is no Deployment. */
  async scale(app: ApplicationRecord, replicas: number): Promise<boolean> {
    const client = await this.connections.kube(app.serverId);
    try {
      // Not an apply: one that names only `replicas` would take every other field of the Deployment away.
      await client.patch(deploymentPath(projectNamespace(app.projectId), kubeName(app)), { spec: { replicas } });
      return true;
    } catch (error) {
      if (isGone(error)) return false;
      throw error;
    }
  }

  /** Deployment, Service, autoscaler and Secrets of an application. */
  async remove(app: ApplicationRecord): Promise<void> {
    await this.removeLabelled(await this.connections.kube(app.serverId), projectNamespace(app.projectId), app.id);
  }

  /** Removes the env Secrets of deployments whose ids are not in `keep`. */
  async pruneSecrets(app: ApplicationRecord, keep: string[]): Promise<void> {
    const client = await this.connections.kube(app.serverId);
    const namespace = projectNamespace(app.projectId);
    const secrets = await client.get<List<Labelled>>(core(namespace, 'secrets'), { labelSelector: `${LABEL_APP}=${app.id},${LABEL_ROLE}=env` });
    for (const secret of secrets?.items ?? []) {
      const deployment = secret.metadata?.labels?.[LABEL_DEPLOYMENT];
      if (secret.metadata?.name !== undefined && deployment !== undefined && !keep.includes(deployment)) await client.delete(core(namespace, 'secrets', secret.metadata.name));
    }
  }

  /** Writes the pull Secret again only when what it should hold changed (a registry password); without credentials there is none. */
  async refreshPull(app: ApplicationRecord, pull: KubePull | null): Promise<void> {
    const client = await this.connections.kube(app.serverId);
    try {
      await this.writePull(client, app, app.teamId, present(pull));
    } catch (error) {
      if (!isGone(error)) throw error;
    }
  }

  /** Removes the disk of a volume, with everything on it. The cluster waits with that until no pod has it mounted. */
  async removeDisk(app: ApplicationRecord, claim: string): Promise<void> {
    const client = await this.connections.kube(app.serverId);
    await client.delete(core(projectNamespace(app.projectId), 'persistentvolumeclaims', claim));
  }

  /**
   * The node architecture an image was deployed for, as the cluster remembers it: a reused image comes without the one it was built for.
   * shortcut: known while a ReplicaSet with that image is kept (the one that runs and two before it), so a rollback further back goes to any node; store the architecture with the deployment when a cluster with nodes of several kinds needs that
   */
  async archOf(app: ApplicationRecord, image: string): Promise<string | null> {
    const client = await this.connections.kube(app.serverId);
    const sets = await client.get<List<{ spec?: { template?: { spec?: { nodeSelector?: Record<string, string>; containers?: { image?: string }[] } } } }>>(grouped('apps/v1', projectNamespace(app.projectId), 'replicasets'), { labelSelector: `${LABEL_APP}=${app.id}` });
    const pod = sets?.items?.map((set) => set.spec?.template?.spec).find((spec) => spec?.containers?.[0]?.image === image);
    return pod?.nodeSelector?.[ARCH_LABEL] ?? null;
  }

  /**
   * What carries the panel's labels in a cluster: the Deployments of applications, and the namespaces of projects.
   * shortcut: only Deployments are looked for, so a Service or Secret left without one stays until its namespace goes; list those too when such leftovers show up
   */
  async found(server: ServerRecord): Promise<{ apps: Array<{ appId: string; namespace: string; name: string; deployment: string | null; replicas: number }>; projects: Array<{ projectId: string; namespace: string }> }> {
    const client = await this.connections.kube(server.id);
    const deployments = await client.get<List<RawDeployment>>(kubePath('apis', 'apps', 'v1', 'deployments'), { labelSelector: `${LABEL_MANAGED}=true,${LABEL_APP}` });
    const namespaces = await client.get<List<Labelled>>(kubePath('api', 'v1', 'namespaces'), { labelSelector: `${LABEL_MANAGED}=true,${LABEL_PROJECT}` });
    return {
      apps: (deployments?.items ?? [])
        .filter((entry) => entry.metadata?.namespace !== SYSTEM_NAMESPACE)
        .map((entry) => ({
          appId: entry.metadata?.labels?.[LABEL_APP] ?? '',
          namespace: entry.metadata?.namespace ?? '',
          name: entry.metadata?.name ?? '',
          deployment: entry.spec?.template?.metadata?.labels?.[LABEL_DEPLOYMENT] ?? null,
          replicas: entry.spec?.replicas ?? 1,
        })),
      projects: (namespaces?.items ?? [])
        .filter((entry) => entry.metadata?.name !== SYSTEM_NAMESPACE)
        .map((entry) => ({ projectId: entry.metadata?.labels?.[LABEL_PROJECT] ?? '', namespace: entry.metadata?.name ?? '' })),
    };
  }

  /** Everything in that namespace labelled `ploy.app=<appId>`. */
  async removeFound(server: ServerRecord, namespace: string, appId: string): Promise<void> {
    await this.removeLabelled(await this.connections.kube(server.id), namespace, appId);
  }

  async removeNamespace(server: ServerRecord, namespace: string): Promise<void> {
    const client = await this.connections.kube(server.id);
    const path = kubePath('api', 'v1', 'namespaces', namespace);
    const labels = (await client.get<Labelled>(path))?.metadata?.labels;
    // Deleting a namespace deletes all that is in it: only one the panel made for a project, never the system's or somebody else's.
    if (labels?.[LABEL_MANAGED] !== 'true' || labels[LABEL_PROJECT] === undefined) return;
    await client.delete(path);
  }

  /**
   * The object at `path` when it is this application's. One left by an application that is gone
   * (or moved to another server) is removed first; one of another application ends the deployment.
   */
  private async claim<T extends Labelled = Labelled>(client: KubeClient, app: ApplicationRecord, path: string): Promise<T | null> {
    const found = await client.get<T>(path);
    const owner = found?.metadata?.labels?.[LABEL_APP];
    if (found === null || owner === app.id) return found;
    if (owner === undefined) {
      await client.delete(path);
      return null;
    }
    if (this.stores.applications.get(owner)?.serverId === app.serverId) throw failure('name_taken', `Another application of the project already uses the name ${kubeName(app)} on the cluster`);
    await this.removeLabelled(client, projectNamespace(app.projectId), owner);
    return null;
  }

  /** The version that runs now, as the cluster has it: from the Deployment, or from its ReplicaSet when an interrupted rollout left another template there. */
  private async remember(client: KubeClient, app: ApplicationRecord, active: string | null, live: RawDeployment | null): Promise<Remembered | null> {
    if (live === null || active === null) return null;
    const rest = { deployment: active, strategy: live.spec?.strategy, replicas: live.spec?.replicas ?? 1 };
    const current = live.spec?.template;
    if (current?.metadata?.labels?.[LABEL_DEPLOYMENT] === active) return { ...rest, template: current };
    const sets = await client.get<List<{ spec?: { template?: PodTemplate } }>>(grouped('apps/v1', projectNamespace(app.projectId), 'replicasets'), { labelSelector: `${LABEL_APP}=${app.id},${LABEL_DEPLOYMENT}=${active}` });
    const kept = sets?.items?.[0]?.spec?.template;
    if (kept === undefined) return null;
    const labels = Object.fromEntries(Object.entries(kept.metadata?.labels ?? {}).filter(([key]) => key !== TEMPLATE_HASH));
    return { ...rest, template: { ...kept, metadata: { ...kept.metadata, labels } } };
  }

  /**
   * A disk for every volume that has none yet. One that is there is never written again: a claim cannot change,
   * and what is on it is the application's.
   */
  private async writeDisks(client: KubeClient, app: ApplicationRecord, teamId: string, disks: KubeDisk[]): Promise<void> {
    const namespace = projectNamespace(app.projectId);
    let classes: { items?: { metadata?: { annotations?: Record<string, string> } }[] } | null | undefined;
    for (const disk of disks) {
      const path = core(namespace, 'persistentvolumeclaims', disk.claim);
      if ((await client.get(path)) !== null) continue;
      // Without a class that is the default, the claim would wait for ever and the pods with it.
      classes ??= await client.get(kubePath('apis', 'storage.k8s.io', 'v1', 'storageclasses'));
      if (!(classes?.items ?? []).some(isDefaultClass)) throw failure('no_storage_class', 'The cluster has no default storage class, so it has no disk to give the application for its volumes');
      await client.apply(path, {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: { name: disk.claim, namespace, labels: { ...appLabels(app, teamId), [LABEL_ROLE]: 'volume' } },
        spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: `${disk.sizeGb}Gi` } } },
      });
    }
  }

  private async writePull(client: KubeClient, app: ApplicationRecord, teamId: string, pulls: KubePull[]): Promise<void> {
    const namespace = projectNamespace(app.projectId);
    const path = core(namespace, 'secrets', pullSecret(app));
    const live = await client.get<Labelled>(path);
    if (pulls.length === 0) {
      if (live !== null) await client.delete(path);
      return;
    }
    const config = dockerConfig(pulls);
    const hash = sha256(config);
    if (live?.metadata?.annotations?.[ANNOTATION_HASH] === hash && live.metadata.labels?.[LABEL_APP] === app.id) return;
    await client.apply(path, {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: { name: pullSecret(app), namespace, labels: { ...appLabels(app, teamId), [LABEL_ROLE]: 'pull' }, annotations: { [ANNOTATION_HASH]: hash } },
      type: 'kubernetes.io/dockerconfigjson',
      data: { '.dockerconfigjson': base64(config) },
    });
  }

  /** `own` are the ports the pods themselves listen on, by the name of the container port: it resolves per pod, so old and new pods are both reached during a rollout. */
  private writeService(client: KubeClient, app: ApplicationRecord, teamId: string, own: number[]): Promise<unknown> {
    const namespace = projectNamespace(app.projectId);
    const name = kubeName(app);
    const routed = this.stores.domains.listForApplication(app.id).flatMap((domain) => (domain.port === null ? [] : [domain.port]));
    const ports = [...new Set([...own, ...routed])].map((port) => ({ name: servicePortName(port), port, protocol: 'TCP', targetPort: own.includes(port) ? APP_PORT_NAME : port }));
    return client.apply(core(namespace, 'services', name), {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name, namespace, labels: appLabels(app, teamId) },
      spec: { type: 'ClusterIP', selector: { [LABEL_APP]: app.id }, ports },
    });
  }

  private async writeAutoscaler(client: KubeClient, app: ApplicationRecord, teamId: string, most: number | null): Promise<void> {
    const namespace = projectNamespace(app.projectId);
    const name = kubeName(app);
    const path = grouped('autoscaling/v2', namespace, 'horizontalpodautoscalers', name);
    if (most === null) {
      await client.delete(path);
      return;
    }
    await client.apply(path, {
      apiVersion: 'autoscaling/v2',
      kind: 'HorizontalPodAutoscaler',
      metadata: { name, namespace, labels: appLabels(app, teamId) },
      spec: {
        scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name },
        minReplicas: app.replicas,
        maxReplicas: most,
        // An amount of CPU, not a share of the request: the requests are small on purpose and say nothing about the load.
        // shortcut: the CPU target is fixed at 70 %; make it a setting when someone needs another
        metrics: [{ type: 'Resource', resource: { name: 'cpu', target: { type: 'AverageValue', averageValue: `${Math.round((app.cpuLimit ?? 1) * 700)}m` } } }],
      },
    });
  }

  private async removeLabelled(client: KubeClient, namespace: string, appId: string): Promise<void> {
    const query = { labelSelector: `${LABEL_APP}=${appId}`, propagationPolicy: 'Background' };
    // The autoscaler first, so that it does not scale what is going away.
    for (const path of [grouped('autoscaling/v2', namespace, 'horizontalpodautoscalers'), grouped('apps/v1', namespace, 'deployments'), core(namespace, 'services'), core(namespace, 'secrets')]) {
      await client.delete(path, query);
    }
  }

  /** The pods of the deployment that is being brought up; never those of the version before. */
  private async newPods(client: KubeClient, input: KubeDeployInput, namespace: string, signal?: AbortSignal): Promise<KubePod[]> {
    const query = { labelSelector: `${LABEL_APP}=${input.app.id},${LABEL_DEPLOYMENT}=${input.deploymentId}` };
    return ((await client.request<List<unknown>>('GET', core(namespace, 'pods'), { query, signal })).items ?? []).map(readPod);
  }

  /** `kubectl rollout status`, plus what the panel knows will not get better: a pod that cannot start, and one that runs without getting ready. */
  private async wait(client: KubeClient, input: KubeDeployInput, namespace: string, name: string): Promise<void> {
    const { app, log, signal } = input;
    const patienceMs = (app.healthCheckTimeoutSec + ROLLOUT_SLACK_SEC) * 1000;
    let progressAt = Date.now();
    let said = '';
    let lost: unknown = null;
    // When the panel first saw each start of a container: its own clock, because a node's may be seconds away from it.
    const seenRunning = new Map<string, number>();
    for (;;) {
      let deployment: RawDeployment | null = null;
      let pods: KubePod[] = [];
      try {
        deployment = await client.request<RawDeployment>('GET', deploymentPath(namespace, name), { signal });
        pods = await this.newPods(client, input, namespace, signal);
        lost = null;
      } catch (error) {
        signal.throwIfAborted();
        // Gone is an answer, not a silence: a Deployment somebody deleted will not finish.
        if (isGone(error)) throw error;
        // A cluster that misses one answer is asked again, until the time is up.
        if (lost === null) log('The rollout could not be read from the cluster; asking again');
        lost = error;
      }
      const now = Date.now();
      if (deployment !== null) {
        const desired = deployment.spec?.replicas ?? 1;
        // Nothing to wait for would count as done.
        if (desired === 0) throw failure('health_timeout', 'The application was scaled to zero while the new version was starting');
        for (const pod of pods) {
          const problem = podProblem(pod, now);
          if (problem !== null) throw failure(problem.reason, problem.text);
          if (pod.ready || pod.startedAt === null) continue;
          const start = `${pod.uid} ${pod.startedAt}`;
          const since = seenRunning.get(start) ?? now;
          seenRunning.set(start, since);
          if (now - since >= app.healthCheckTimeoutSec * 1000) throw failure('health_timeout', `The new version did not pass its health check within ${app.healthCheckTimeoutSec} seconds`);
        }
        const status = deployment.status ?? {};
        // Until the controller has seen the new template, the status is that of the rollout before.
        if ((deployment.metadata?.generation ?? 0) <= (status.observedGeneration ?? 0)) {
          if (status.conditions?.some((entry) => entry.type === 'Progressing' && entry.reason === 'ProgressDeadlineExceeded') === true) throw failure('health_timeout', 'The new version made no progress in time');
          const updated = status.updatedReplicas ?? 0;
          const all = status.replicas ?? 0;
          const available = status.availableReplicas ?? 0;
          const line =
            updated < desired
              ? `Waiting for the new version: ${updated} of ${desired} started`
              : all > updated
                ? `Waiting for the old version to stop: ${all - updated} left`
                : available < updated
                  ? `Waiting for the new version to be ready: ${available} of ${updated}`
                  : null;
          if (line === null) {
            log(`The new version is running: ${available} of ${desired} ready`);
            return;
          }
          if (line !== said) {
            said = line;
            progressAt = now;
            log(line);
          }
        }
      }
      if (now - progressAt > patienceMs) throw lost ?? failure('health_timeout', 'The new version made no progress in time');
      await sleep(this.pollMs, undefined, { signal }).catch(() => signal.throwIfAborted());
    }
  }

  /** After a failure or an abort. None of its requests carries the deployment's signal, and none of its own failures hides the first one. */
  private async undo(client: KubeClient, input: KubeDeployInput, namespace: string, body: DeploymentBody, remembered: Remembered | null): Promise<void> {
    const { app, log } = input;
    try {
      const pods = await this.newPods(client, input, namespace);
      const now = Date.now();
      const pod = pods.find((entry) => podProblem(entry, now) !== null) ?? pods.find((entry) => !entry.ready);
      if (pod !== undefined) {
        const read = async (previous: boolean): Promise<string> =>
          text(await client.stream(core(namespace, 'pods', pod.name, 'log'), { container: APP_CONTAINER, tailLines: LOG_TAIL, ...(previous ? { previous: true } : {}) }, AbortSignal.timeout(LOG_TIMEOUT_MS)));
        // A container that has just been started again has said nothing yet; the one before it has.
        const output = (await read(false)) || (pod.restartCount > 0 ? await read(true) : '');
        const lines = output.split('\n').filter((line) => line !== '').slice(-LOG_TAIL);
        if (lines.length > 0) log(`Application output (${pod.name}):`);
        for (const line of lines) log(`  ${line}`);
      }
    } catch {
      // A pod that never started has no log; the output is a help, not a step.
    }
    try {
      if (remembered === null) {
        await this.removeLabelled(client, namespace, app.id);
        log('Nothing ran before: what this deployment created was removed');
        return;
      }
      await client.apply(deploymentPath(namespace, body.metadata.name), {
        ...body,
        metadata: { ...body.metadata, labels: { ...body.metadata.labels, [LABEL_DEPLOYMENT]: remembered.deployment } },
        spec: { ...body.spec, template: remembered.template, strategy: remembered.strategy, replicas: remembered.replicas },
      });
      await client.delete(core(namespace, 'secrets', envSecret(app, input.deploymentId)));
      // Its pods pull with the login of their own image, not with the one of the version that failed.
      await this.writePull(client, app, input.teamId, present(input.activePull));
      log('The previous version was put back');
    } catch (error) {
      // The reconciler finds a Deployment that is not the active one and deploys that again.
      log(`The previous version could not be put back: ${errorMessage(error)}`);
      this.logger.warn('undoing a cluster deployment failed', { applicationId: app.id, deploymentId: input.deploymentId, error: errorMessage(error) });
    }
  }
}
