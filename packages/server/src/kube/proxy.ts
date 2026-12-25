/**
 * The proxy of a cluster: the same Caddy with the same generated config, as a
 * Deployment in the system namespace behind a LoadBalancer Service.
 *
 * The config travels in a ConfigMap with two entries: the newest one, and the
 * last one Caddy accepted. A pod starts from the newest when Caddy validates
 * it and from the accepted one otherwise; a running pod is told to reload, and
 * only what it took is promoted. So a config Caddy rejects never takes the
 * proxy down, and a pod that is replaced comes back with what was served.
 */
import { createHash } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { text } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { LABEL_ROLE } from '../docker/naming.ts';
import type { AppConfig } from '../lib/config.ts';
import { AppError } from '../lib/errors.ts';
import type { Logger } from '../lib/logger.ts';
import type { ConnectionManager } from '../servers/connections.ts';
import type { Stores } from '../store/index.ts';
import type { ProxyInfo, ServerRecord } from '../store/servers.ts';
import { kubePath, type KubeClient } from './client.ts';
import { ANNOTATION_INSTALLATION, ANNOTATION_SERVER, PROXY_DATA_CLAIM, PROXY_NAME, SYSTEM_NAMESPACE, expandSafe, managedLabels } from './names.ts';
import { readPod } from './podstate.ts';
import type { KubePod, KubeStorage } from './types.ts';

/** The entries of the ConfigMap, and the annotations that carry the hash of each. */
const NEXT = 'next.json.gz';
const ACCEPTED = 'ploy.json.gz';
const ANNOTATION_NEXT = 'ploy.next';
const ANNOTATION_ACCEPTED = 'ploy.accepted';
/** On the pod: a change of it makes the kubelet refresh the mounted ConfigMap at once instead of within a minute. */
const ANNOTATION_CONFIG = 'ploy.config';

const ROLE = { [LABEL_ROLE]: 'proxy' };
const CONTAINER = 'proxy';
const DATA_VOLUME = 'data';
const MOUNT = '/etc/caddy-in';
const CONFIG_FILE = '/etc/caddy/ploy.json';
const NEXT_FILE = '/etc/caddy/next.json';
/** A ConfigMap holds 1 MiB and this one holds two configs, so each gets half of 900 KiB. */
const CONFIG_LIMIT = 450 * 1024;
/** What the reload script exits with when the kubelet did not bring the new config in time; a reload Caddy refuses exits with 1. */
const EXIT_NOT_MOUNTED = 75;
const RELOAD_TIMEOUT_MS = 200_000;

/** A pod never starts from a config Caddy rejects: the newest one is validated first, and the accepted one is the way back. */
const START_SCRIPT = [
  `if gunzip -c ${MOUNT}/${NEXT} > ${NEXT_FILE} && caddy validate --config ${NEXT_FILE}; then`,
  `  mv ${NEXT_FILE} ${CONFIG_FILE}`,
  'else',
  `  gunzip -c ${MOUNT}/${ACCEPTED} > ${CONFIG_FILE}`,
  'fi',
  `exec caddy run --config ${CONFIG_FILE}`,
].join('\n');

/** `$1` is the hash of the config to load: wait until the kubelet has mounted it (120 s), then hand it to the running Caddy. */
const RELOAD_SCRIPT = [
  'i=0',
  `until [ "$(gunzip -c ${MOUNT}/${NEXT} 2>/dev/null | sha256sum | cut -d' ' -f1)" = "$1" ]; do`,
  `  i=$((i + 1)); [ "$i" -gt 120 ] && exit ${EXIT_NOT_MOUNTED}`,
  '  sleep 1',
  'done',
  `gunzip -c ${MOUNT}/${NEXT} > ${NEXT_FILE} && caddy reload --config ${NEXT_FILE} --force`,
].join('\n');

const inNamespace = (...rest: string[]): string => kubePath('api', 'v1', 'namespaces', SYSTEM_NAMESPACE, ...rest);
const NAMESPACE_PATH = kubePath('api', 'v1', 'namespaces', SYSTEM_NAMESPACE);
const CONFIG_PATH = inNamespace('configmaps', PROXY_NAME);
const CLAIM_PATH = inNamespace('persistentvolumeclaims', PROXY_DATA_CLAIM);
const SERVICE_PATH = inNamespace('services', PROXY_NAME);
const DEPLOYMENT_PATH = kubePath('apis', 'apps', 'v1', 'namespaces', SYSTEM_NAMESPACE, 'deployments', PROXY_NAME);

interface RawConfigMap {
  metadata?: { annotations?: Record<string, string> };
  binaryData?: Record<string, string>;
}

interface RawDeployment {
  spec?: { template?: { spec?: { volumes?: { name?: string; persistentVolumeClaim?: unknown }[] } } };
  status?: { availableReplicas?: number };
}

interface RawClaim {
  spec?: { volumeName?: string };
  status?: { phase?: string };
}

interface RawService {
  status?: { loadBalancer?: { ingress?: { ip?: string; hostname?: string }[] } };
}

/** A config as the ConfigMap keeps it: gzip in base64, and the hash the Docker path gives the same text. */
interface Packed {
  data: string;
  hash: string;
}

function pack(config: string): Packed {
  const zipped = gzipSync(config);
  if (zipped.length > CONFIG_LIMIT) {
    throw new AppError('proxy_error', `The proxy configuration is too large for a cluster: ${Math.ceil(zipped.length / 1024)} KiB compressed, and ${CONFIG_LIMIT / 1024} KiB fit in its ConfigMap`);
  }
  return { data: zipped.toString('base64'), hash: createHash('sha256').update(config).digest('hex') };
}

function stored(map: RawConfigMap | null, entry: string, annotation: string): Packed | null {
  const data = map?.binaryData?.[entry];
  const hash = map?.metadata?.annotations?.[annotation];
  return data === undefined || hash === undefined ? null : { data, hash };
}

const usesClaim = (deployment: RawDeployment): boolean =>
  deployment.spec?.template?.spec?.volumes?.some((volume) => volume.name === DATA_VOLUME && volume.persistentVolumeClaim !== undefined) === true;
const available = (deployment: RawDeployment | null): boolean => (deployment?.status?.availableReplicas ?? 0) >= 1;
/** Ready means Caddy listens, so its admin endpoint answers a reload. */
const serving = (pod: KubePod): boolean => pod.phase === 'Running' && pod.ready;

/** Kubernetes still honours the older of the two keys. */
export const isDefaultClass = (entry: { metadata?: { annotations?: Record<string, string> } }): boolean =>
  ['storageclass.kubernetes.io/is-default-class', 'storageclass.beta.kubernetes.io/is-default-class'].some((key) => entry.metadata?.annotations?.[key] === 'true');

export class KubeProxy {
  private readonly config: AppConfig;
  private readonly connections: ConnectionManager;
  private readonly logger: Logger;
  private readonly installation: string;
  /** Per server, the config Caddy refused: it is not offered, and not reported, again on every pass. */
  private readonly rejected = new Map<string, string>();
  /** Per server, the config handed to a reload whose outcome never arrived: Caddy may run it, whatever the ConfigMap says was accepted. */
  private readonly unsettled = new Map<string, string>();
  /** Servers whose pods were asked, once since the panel started, what they were last told to load. */
  private readonly recalled = new Set<string>();
  private readonly versions = new Map<string, { uid: string; version: string }>();

  constructor(deps: { stores: Stores; connections: ConnectionManager; config: AppConfig; logger: Logger; installation: string }) {
    this.config = deps.config;
    this.connections = deps.connections;
    this.logger = deps.logger.child({ component: 'kube-proxy' });
    this.installation = deps.installation;
  }

  /** Creates or repairs everything the proxy is made of. Idempotent. */
  async ensure(server: ServerRecord, config: string): Promise<void> {
    const fresh = pack(config);
    const client = await this.connections.kube(server.id);
    const namespace = await client.apply<{ metadata?: { deletionTimestamp?: string } }>(NAMESPACE_PATH, {
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: { name: SYSTEM_NAMESPACE, labels: managedLabels(), annotations: { [ANNOTATION_INSTALLATION]: this.installation, [ANNOTATION_SERVER]: server.id } },
    });
    // Removed a moment ago and added again: nothing can be created in it yet, and the cluster would call that forbidden.
    if (namespace?.metadata?.deletionTimestamp !== undefined) {
      throw new AppError('server_unreachable', 'The cluster is still removing what the platform had there before. It is tried again by itself', { params: { reason: 'kube_starting' } });
    }
    const [map, live] = await Promise.all([client.get<RawConfigMap>(CONFIG_PATH), client.get<RawDeployment>(DEPLOYMENT_PATH)]);
    // The Deployment mounts it, so it comes first. What Caddy accepted stays; only a new ConfigMap starts with both alike.
    await this.write(client, fresh, stored(map, ACCEPTED, ANNOTATION_ACCEPTED) ?? fresh);
    // A proxy that runs keeps the volume it has: after `withoutVolume` the claim must not come back.
    const claim = live === null ? await this.hasDefaultClass(client) : usesClaim(live);
    if (claim) {
      await client.apply(CLAIM_PATH, {
        apiVersion: 'v1',
        kind: 'PersistentVolumeClaim',
        metadata: { name: PROXY_DATA_CLAIM, namespace: SYSTEM_NAMESPACE, labels: managedLabels() },
        spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } },
      });
    }
    await client.apply(DEPLOYMENT_PATH, this.deployment(server, claim));
    await client.apply(SERVICE_PATH, {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name: PROXY_NAME, namespace: SYSTEM_NAMESPACE, labels: managedLabels() },
      spec: {
        type: 'LoadBalancer',
        // The visitor's address reaches the proxy, and so the applications, where the load balancer passes it on.
        externalTrafficPolicy: 'Local',
        selector: ROLE,
        ports: [
          { name: 'http', port: 80, targetPort: 80, protocol: 'TCP' },
          { name: 'https', port: 443, targetPort: 443, protocol: 'TCP' },
        ],
      },
    });
  }

  /**
   * Brings the proxy to `config`: the ConfigMap first, then the running pod, and what Caddy took becomes the accepted one.
   * Answers whether the proxy serves `config` now; false is not a failure, the next pass asks again.
   */
  async sync(server: ServerRecord, config: string): Promise<boolean> {
    const fresh = pack(config);
    const client = await this.connections.kube(server.id);
    const [live, map] = await Promise.all([client.get<RawDeployment>(DEPLOYMENT_PATH), client.get<RawConfigMap>(CONFIG_PATH)]);
    const accepted = stored(map, ACCEPTED, ANNOTATION_ACCEPTED);
    if (live === null || map === null) await this.ensure(server, config);
    else if (map.metadata?.annotations?.[ANNOTATION_NEXT] !== fresh.hash) await this.write(client, fresh, accepted ?? fresh);
    // A panel that was restarted while a reload was under way no longer knows of it; the pod it told still carries the hash.
    if (accepted?.hash === fresh.hash && live !== null && map !== null && !this.recalled.has(server.id)) {
      const told = await this.told(client);
      if (!this.unsettled.has(server.id) && told.some((hash) => hash !== fresh.hash)) this.unsettled.set(server.id, told.find((hash) => hash !== fresh.hash)!);
      this.recalled.add(server.id);
    }
    if (accepted?.hash === fresh.hash && (this.unsettled.get(server.id) ?? fresh.hash) === fresh.hash) return true;
    if (this.rejected.get(server.id) === fresh.hash) return false;

    // Without a pod that serves there is nobody to tell: a pod reads the ConfigMap when it starts.
    const pod = (await this.pods(client)).find(serving);
    if (pod === undefined) return false;
    await client.patch(inNamespace('pods', pod.name), { metadata: { annotations: { [ANNOTATION_CONFIG]: fresh.hash } } });
    this.unsettled.set(server.id, fresh.hash);
    const result = await this.exec(client, pod.name, ['sh', '-c', RELOAD_SCRIPT, 'sh', fresh.hash], RELOAD_TIMEOUT_MS);
    // Either verdict of Caddy is an outcome this panel saw itself.
    if (result.exitCode === 0 || result.exitCode === 1) this.recalled.add(server.id);
    if (result.exitCode === 0) {
      await this.write(client, fresh, fresh);
      this.unsettled.delete(server.id);
      this.rejected.delete(server.id);
      this.logger.debug('Proxy configuration loaded', { serverId: server.id, hash: fresh.hash.slice(0, 12) });
      return true;
    }
    // Caddy says no with 1. Anything else is not its verdict: the kubelet was late, the pod was on its way out, the connection was lost.
    if (result.exitCode !== 1) {
      // Nothing is lost: the next pass finds the accepted hash still behind and asks again.
      this.logger.warn('Proxy has not loaded the new configuration yet', { serverId: server.id, hash: fresh.hash.slice(0, 12), exitCode: result.exitCode });
      return false;
    }
    const detail = (result.stderr || result.stdout).trim().split('\n').slice(-3).join(' ').slice(0, 500);
    // A refusal is an outcome: Caddy kept what it had.
    this.unsettled.delete(server.id);
    this.rejected.set(server.id, fresh.hash);
    this.logger.error('Proxy reload failed', { serverId: server.id, detail });
    throw new AppError('proxy_error', `Proxy rejected the configuration: ${detail}`);
  }

  async describe(server: ServerRecord): Promise<ProxyInfo> {
    const client = await this.connections.kube(server.id);
    const running = available(await client.get<RawDeployment>(DEPLOYMENT_PATH));
    return { running, version: running ? await this.version(client, server.id) : null, containerId: null };
  }

  async state(server: ServerRecord): Promise<{ available: boolean; pod: KubePod | null; claim: 'bound' | 'pending' | 'none'; storage: KubeStorage; address: { ip: string | null; hostname: string | null } }> {
    const client = await this.connections.kube(server.id);
    const [live, pods, claim, service] = await Promise.all([
      client.get<RawDeployment>(DEPLOYMENT_PATH),
      this.pods(client),
      client.get<RawClaim>(CLAIM_PATH),
      client.get<RawService>(SERVICE_PATH),
    ]);
    const bound = claim?.status?.phase === 'Bound';
    const volumeName = bound ? claim.spec?.volumeName : undefined;
    const volume = volumeName === undefined ? null : await client.get<{ spec?: { nodeAffinity?: unknown } }>(kubePath('api', 'v1', 'persistentvolumes', volumeName));
    const ingress = service?.status?.loadBalancer?.ingress ?? [];
    const ips = ingress.flatMap((entry) => (entry.ip === undefined ? [] : [entry.ip]));
    return {
      available: available(live),
      pod: pods.find(serving) ?? pods[0] ?? null,
      claim: claim === null ? 'none' : bound ? 'bound' : 'pending',
      // A cloud volume is bound to its zone, which is no single machine: only one that names a host is.
      storage: live === null || !usesClaim(live) ? 'none' : JSON.stringify(volume?.spec?.nodeAffinity ?? null).includes('"kubernetes.io/hostname"') ? 'node' : 'volume',
      // Generated names and the DNS check want IPv4, so it wins over an IPv6 address listed first.
      address: { ip: ips.find((ip) => isIPv4(ip)) ?? ips[0] ?? null, hostname: ingress.find((entry) => entry.hostname !== undefined)?.hostname ?? null },
    };
  }

  /** For a claim that never got bound: the certificates then live and die with the pod. */
  async withoutVolume(server: ServerRecord): Promise<void> {
    const client = await this.connections.kube(server.id);
    await client.apply(DEPLOYMENT_PATH, this.deployment(server, false));
    await client.delete(CLAIM_PATH);
  }

  /** Runs a command in the proxy pod: the place in the cluster's network real traffic comes from. */
  async run(server: ServerRecord, command: string[], timeoutMs = 60_000): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    const client = await this.connections.kube(server.id);
    const pod = (await this.pods(client)).find(serving);
    if (pod === undefined) throw new AppError('proxy_error', 'The proxy of the cluster is not running');
    return this.exec(client, pod.name, command, timeoutMs);
  }

  private deployment(server: ServerRecord, claim: boolean): unknown {
    const labels = { ...managedLabels(), ...ROLE };
    return {
      apiVersion: 'apps/v1',
      kind: 'Deployment',
      metadata: { name: PROXY_NAME, namespace: SYSTEM_NAMESPACE, labels },
      spec: {
        replicas: 1,
        // One pod holds the certificates, so the old one goes before the new one comes.
        strategy: { type: 'Recreate' },
        selector: { matchLabels: ROLE },
        template: {
          metadata: { labels },
          spec: {
            // k3s answers on the addresses of its nodes, and the row's address is the server machine.
            ...(server.kubeInstall === 'k3s' ? { nodeSelector: { 'node-role.kubernetes.io/control-plane': 'true' } } : {}),
            securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
            containers: [
              {
                name: CONTAINER,
                image: this.config.proxyImage,
                command: expandSafe(['sh', '-c', START_SCRIPT]),
                resources: { requests: { cpu: '50m', memory: '64Mi' } },
                readinessProbe: { tcpSocket: { port: 80 } },
                // As `no-new-privileges` on the Docker proxy.
                securityContext: { allowPrivilegeEscalation: false },
                volumeMounts: [
                  { name: 'config-in', mountPath: MOUNT, readOnly: true },
                  { name: 'config', mountPath: '/etc/caddy' },
                  // Caddy saves the running config there (`admin.config.persist`), so it has to be writable.
                  { name: 'autosave', mountPath: '/config' },
                  { name: DATA_VOLUME, mountPath: '/data' },
                ],
              },
            ],
            volumes: [
              { name: 'config-in', configMap: { name: PROXY_NAME } },
              { name: 'config', emptyDir: {} },
              { name: 'autosave', emptyDir: {} },
              { name: DATA_VOLUME, ...(claim ? { persistentVolumeClaim: { claimName: PROXY_DATA_CLAIM } } : { emptyDir: {} }) },
            ],
          },
        },
      },
    };
  }

  /** Both entries go in every time: an apply that leaves one out removes it. */
  private async write(client: KubeClient, next: Packed, accepted: Packed): Promise<void> {
    await client.apply(CONFIG_PATH, {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { name: PROXY_NAME, namespace: SYSTEM_NAMESPACE, labels: managedLabels(), annotations: { [ANNOTATION_NEXT]: next.hash, [ANNOTATION_ACCEPTED]: accepted.hash } },
      binaryData: { [NEXT]: next.data, [ACCEPTED]: accepted.data },
    });
  }

  private async hasDefaultClass(client: KubeClient): Promise<boolean> {
    const list = await client.get<{ items?: { metadata?: { annotations?: Record<string, string> } }[] }>(kubePath('apis', 'storage.k8s.io', 'v1', 'storageclasses'));
    return (list?.items ?? []).some(isDefaultClass);
  }

  /** The pods of the proxy that are not on their way out, newest first: an evicted one stays listed behind its successor. */
  /** The configs the proxy's pods were last told to load, by their hashes; a pod that was told nothing runs the accepted one. */
  private async told(client: KubeClient): Promise<string[]> {
    const list = await client.get<{ items?: { metadata?: { deletionTimestamp?: string; annotations?: Record<string, string> } }[] }>(inNamespace('pods'), { labelSelector: `${LABEL_ROLE}=proxy` });
    return (list?.items ?? []).flatMap((raw) => (raw.metadata?.deletionTimestamp === undefined ? [raw.metadata?.annotations?.[ANNOTATION_CONFIG]] : [])).filter((hash) => hash !== undefined);
  }

  private async pods(client: KubeClient): Promise<KubePod[]> {
    const list = await client.get<{ items?: { metadata?: { deletionTimestamp?: string } }[] }>(inNamespace('pods'), { labelSelector: `${LABEL_ROLE}=proxy` });
    return (list?.items ?? [])
      .filter((raw) => raw.metadata?.deletionTimestamp === undefined)
      .map(readPod)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private async version(client: KubeClient, serverId: string): Promise<string | null> {
    const pod = (await this.pods(client)).find(serving);
    if (pod === undefined) return null;
    const known = this.versions.get(serverId);
    if (known?.uid === pod.uid) return known.version;
    const result = await this.exec(client, pod.name, ['caddy', 'version'], 15_000).catch(() => null);
    const version = result?.exitCode === 0 ? result.stdout.trim().split(' ')[0] : undefined;
    if (version === undefined || version === '') return null;
    this.versions.set(serverId, { uid: pod.uid, version });
    return version;
  }

  /** `exitCode` is null when no exit code came: the time ran out, or the connection was lost. */
  private async exec(client: KubeClient, pod: string, command: string[], timeoutMs: number): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
    const session = await client.exec(inNamespace('pods', pod, 'exec'), command, { container: CONTAINER, tty: false, stdin: false });
    const timer = setTimeout(() => session.close(), timeoutMs);
    try {
      const [stdout, stderr, exitCode] = await Promise.all([text(session.stdout), text(session.stderr), session.exit]);
      return { exitCode, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  }
}
