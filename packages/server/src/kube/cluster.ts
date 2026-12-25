/**
 * A cluster as a server: installing k3s on a machine, bringing a cluster to
 * `ready`, looking at it afterwards, and its nodes.
 *
 * `ServerManager` keeps the status of the row and decides when to call what;
 * this class knows what a cluster needs. Everything it runs on a machine is a
 * script fed to a shell on stdin, never a command line: a command line is
 * visible to every user of that machine, and some of these carry the join token.
 *
 * A failure is an `AppError` with a reason the dashboard translates and a text
 * made here: what the API answered could quote what the cluster holds.
 */
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { AddKubeNodeInput, KubeNodeReason, KubeServerReason, ServerStatus } from '@ploy/shared';
import { LABEL_MANAGED, LABEL_ROLE } from '../docker/naming.ts';
import type { AppConfig } from '../lib/config.ts';
import { AppError, errorMessage, reasonOf } from '../lib/errors.ts';
import type { Logger } from '../lib/logger.ts';
import type { ProcessResult } from '../lib/process.ts';
import type { Secrets } from '../lib/secrets.ts';
import type { HostReading } from '../metrics/host.ts';
import type { EventBus } from '../realtime/bus.ts';
import type { ConnectionManager } from '../servers/connections.ts';
import { describeSshFailure, importPrivateKey, SshError, sshFailureReason, SshKeyError, SshSession, type SshAuth } from '../servers/ssh.ts';
import type { Stores } from '../store/index.ts';
import type { ServerRecord } from '../store/servers.ts';
import { KubeError, kubePath, type KubeClient } from './client.ts';
import { parseKubeconfig } from './config.ts';
import { ANNOTATION_INSTALLATION, ANNOTATION_SERVER, managedLabels, PROXY_NAME, SYSTEM_NAMESPACE } from './names.ts';
import { checkOwner, ownerDeps } from './owner.ts';
import { parseQuantity, podProblem } from './podstate.ts';
import { isDefaultClass, type KubeProxy } from './proxy.ts';
import type { KubeInfo, KubeNode } from './types.ts';

/** How long each wait lasts; a test makes them short. */
export interface KubeWaits {
  /** Between two looks at what is awaited. */
  pollMs: number;
  /** For at least one node, and every node ready. */
  nodesMs: number;
  /** A k3s row: for the default StorageClass, which arrives after k3s reports ready. */
  storageMs: number;
  /** For the proxy to serve. */
  proxyMs: number;
  /** For the proxy's volume claim to be bound, before the proxy goes on without a volume. */
  claimMs: number;
  /** For the load balancer to report an address. */
  addressMs: number;
  /** For a new node to answer over the pod network. */
  pingMs: number;
  /** For the API to answer the periodic check. */
  readyMs: number;
  /** For a machine's agent to have started again. */
  agentMs?: number;
}

const WAITS: KubeWaits = { pollMs: 2_000, nodesMs: 180_000, storageMs: 120_000, proxyMs: 600_000, claimMs: 300_000, addressMs: 60_000, pingMs: 30_000, readyMs: 5_000 };
const INSTALL_TIMEOUT_MS = 15 * 60_000;
/** k3s renews what ends within 120 days whenever it starts, so a restart this close to the end always does. */
const RENEW_MS = 60 * 24 * 3_600_000;
/**
 * A machine that joined has certificates of its own, for a year, and k3s renews them only when its agent starts
 * (and only those that end within 90 days, or 120 in newer releases). This long after its last start the agent
 * is started again: inside that window on every release, with ten weeks to spare.
 */
const AGENT_RENEW_MS = 290 * 24 * 3_600_000;
/** After a restart that failed, how long until the next try. */
const AGENT_RETRY_MS = 6 * 3_600_000;
const AGENT_RESTART_MS = 180_000;
/** On a node: when the panel last started its agent again. Set to an earlier time, it asks for a restart now. */
export const ANNOTATION_AGENT_STARTED = 'ploy.agent-started';
/** Run in the machine's own namespaces, as its root: the pods on it keep running while the agent starts again. */
const RESTART_AGENT = 'if [ -x /sbin/openrc-run ]; then rc-service k3s-agent restart; else systemctl restart k3s-agent; fi';
/** Less than this is not the 2 GB k3s asks for: a machine sold as 2 GB reports a little under. */
const MIN_MEMORY_KB = 1.7 * 1024 * 1024;
const K3S_VERSION = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?\+k3s\d+$/;
const NODE_PORTS = 'The machines of a cluster must reach each other directly: open UDP 51820 and TCP 6443 and 10250 between them';

type Reason = KubeServerReason | KubeNodeReason;

const TEXT: Partial<Record<Reason, string>> = {
  kube_unreachable: 'The cluster did not answer',
  kube_unauthorized: 'The cluster did not accept the credentials',
  kube_forbidden: 'The credentials do not allow everything the platform has to do in the cluster',
  kube_api: 'The cluster refused a request',
  kube_starting: 'The nodes of the cluster are not ready yet',
  kube_proxy: 'The proxy did not start in the cluster',
  k3s_missing: 'k3s is not installed on this machine',
  k3s_install_failed: 'The k3s installer failed',
  sudo_required: 'This account is not root and cannot use sudo without a password',
  k3s_too_small: 'k3s needs a machine with at least 2 GB of memory',
  k3s_firewall:
    'A firewall is active on this machine. Turn it off (ufw disable; systemctl disable firewalld --now), or let k3s through and try again: ' +
    'ufw allow 6443/tcp; ufw allow from 10.42.0.0/16 to any; ufw allow from 10.43.0.0/16 to any. With firewalld: ' +
    'firewall-cmd --permanent --add-port=6443/tcp; firewall-cmd --permanent --zone=trusted --add-source=10.42.0.0/16; firewall-cmd --permanent --zone=trusted --add-source=10.43.0.0/16; firewall-cmd --reload',
  kube_node_network: `The new machine joined, but pods on it cannot be reached. ${NODE_PORTS}`,
  kube_node_running: 'This node still answers. Run /usr/local/bin/k3s-agent-uninstall.sh on that machine first',
  kube_node_exists: 'k3s is already installed on this machine',
};

function fail(reason: Reason, text?: string, cause?: unknown): AppError {
  return new AppError(reason === 'kube_api' ? 'bad_request' : 'server_unreachable', text ?? TEXT[reason] ?? TEXT.kube_api!, { params: { reason }, ...(cause === undefined ? {} : { cause }) });
}

/** An ssh that could not run the script at all. */
function unreachable(result: ProcessResult): AppError {
  return new AppError('server_unreachable', describeSshFailure(result), { params: { reason: sshFailureReason(result) } });
}

const tail = (result: ProcessResult): string => `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-40).join('\n');
const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

// ---------------------------------------------------------------------------------------------- scripts

/** A root shell that reads its script from stdin, whatever the login shell of the account is. */
const AS_ROOT = `sh -c 'if [ "$(id -u)" = 0 ]; then exec sh -s; else exec sudo -n sh -s; fi'`;

/** What a machine is, one `key=value` a line. It refuses nothing itself and changes nothing but loading the WireGuard module. */
const PROBE = `
SUDO=""; sudo=1; uid=$(id -u)
if [ "$uid" != 0 ]; then SUDO="sudo -n"; sudo -n true >/dev/null 2>&1 || sudo=0; fi
echo "uid=$uid"
echo "sudo=$sudo"
echo "mem=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null)"
echo "arch=$(uname -m)"
echo "host=$(hostname 2>/dev/null)"
if [ -x /sbin/openrc-run ]; then echo init=openrc; elif command -v systemctl >/dev/null 2>&1; then echo init=systemd; else echo init=none; fi
if command -v curl >/dev/null 2>&1; then echo fetch=curl; elif command -v wget >/dev/null 2>&1; then echo fetch=wget; else echo fetch=none; fi
$SUDO modprobe wireguard >/dev/null 2>&1
if [ -d /sys/module/wireguard ]; then echo wireguard=1; else echo wireguard=0; fi
if [ -n "$($SUDO docker ps -q --filter label=${LABEL_MANAGED}=true 2>/dev/null | head -n 1)" ]; then echo containers=1; else echo containers=0; fi
firewall=0
case "$($SUDO ufw status 2>/dev/null)" in *10.42.0.0/16*) ;; *"Status: active"*) firewall=1 ;; esac
if [ "$($SUDO firewall-cmd --state 2>/dev/null)" = running ]; then
  case "$($SUDO firewall-cmd --zone=trusted --list-sources 2>/dev/null)" in *10.42.0.0/16*) ;; *) firewall=1 ;; esac
fi
echo "firewall=$firewall"
echo "ports=$( ($SUDO ss -ltnH 2>/dev/null || $SUDO netstat -ltn 2>/dev/null) | awk '{print $4}' | grep -cE ':(80|443)$')"
if [ -x /usr/local/bin/k3s ] || [ -x /opt/bin/k3s ]; then echo k3s=1; else echo k3s=0; fi
`;

/** Until the API of the k3s on this machine answers. The binary by its full path: a shell that was not logged into may not look there. */
const WAIT_READY = `
k3s=/usr/local/bin/k3s; [ -x "$k3s" ] || k3s=/opt/bin/k3s
tries=0
until "$k3s" kubectl get --raw /readyz >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -ge 60 ]; then echo 'k3s runs, but its API did not answer within two minutes' >&2; exit 1; fi
  sleep 2
done
`;

const MISSING = '__K3S_MISSING__';
const READ_KUBECONFIG = `
if [ ! -e /etc/systemd/system/k3s.service ] && [ ! -e /etc/init.d/k3s ]; then echo ${MISSING}; exit 0; fi
if [ ! -f /etc/rancher/k3s/k3s.yaml ]; then echo ${MISSING}; exit 0; fi
cat /etc/rancher/k3s/k3s.yaml
`;
const RESTART = `set -e\nif [ -x /sbin/openrc-run ]; then rc-service k3s restart; else systemctl restart k3s; fi\n${WAIT_READY}`;
const READ_TOKEN = 'cat /var/lib/rancher/k3s/server/agent-token\n';
/** k3s answers `/ping` without a login, and with a certificate the new machine does not know yet. */
const REACH = 'if command -v curl >/dev/null 2>&1; then curl -ksf --max-time 10 -o /dev/null "URL"; else wget -q --no-check-certificate -T 10 -O /dev/null "URL"; fi\n';
const UNINSTALL_AGENT = 'script=/usr/local/bin/k3s-agent-uninstall.sh; [ -x "$script" ] || script=/opt/bin/k3s-agent-uninstall.sh\n"$script"\n';

/** For the kubelet of every node, the server's and those that join: a pod cannot take all the process ids of its machine. */
const KUBELET_CONFIG = ['kubelet-arg:', '  - "pod-max-pids=4096"'];

/** What the server is started with. It lives in the file the installer never touches, so it outlives a reinstall. */
function k3sConfig(host: string): string {
  return [
    // The platform brings its own proxy; ServiceLB stays and gives it the machine's ports 80 and 443.
    'disable:',
    '  - traefik',
    'tls-san:',
    `  - ${JSON.stringify(host)}`,
    // Traffic between nodes is encrypted; it needs UDP 51820 between the machines.
    'flannel-backend: wireguard-native',
    // Its own token for machines that join: the server token would let them read the whole cluster's secrets.
    `agent-token: ${randomBytes(32).toString('hex')}`,
    ...KUBELET_CONFIG,
  ].join('\n');
}

/** Downloads the k3s installer and runs it with `env`, after writing `config` where there is none yet. */
function installScript(env: Record<string, string>, config: string): string {
  const lines = ['set -e', 'mkdir -p /etc/rancher/k3s', 'if [ ! -e /etc/rancher/k3s/config.yaml ]; then', "(umask 077; cat > /etc/rancher/k3s/config.yaml) <<'PLOY_CONFIG'", config, 'PLOY_CONFIG', 'fi'];
  for (const [key, value] of Object.entries(env)) lines.push(`export ${key}=${quote(value)}`);
  lines.push(
    'installer=$(mktemp)',
    `trap 'rm -f "$installer"' EXIT`,
    'if command -v curl >/dev/null 2>&1; then curl -sfL https://get.k3s.io -o "$installer"; else wget -qO "$installer" https://get.k3s.io; fi',
    // Only a download that arrived, and whole, is run.
    '[ -s "$installer" ]',
    'sh "$installer"',
  );
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------- readings

interface Machine {
  sudo: boolean;
  memKb: number;
  arch: string;
  host: string;
  init: string;
  fetch: string;
  wireguard: boolean;
  containers: boolean;
  firewall: boolean;
  ports: boolean;
  k3s: boolean;
}

function readMachine(output: string): Machine {
  const said = new Map(output.split('\n').map((line): [string, string] => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]));
  const flag = (key: string): boolean => Number(said.get(key) ?? 0) > 0;
  return {
    sudo: flag('sudo'),
    memKb: Number(said.get('mem') ?? 0) || 0,
    arch: said.get('arch') ?? '',
    host: said.get('host') ?? '',
    init: said.get('init') ?? 'none',
    fetch: said.get('fetch') ?? 'none',
    wireguard: flag('wireguard'),
    containers: flag('containers'),
    firewall: flag('firewall'),
    ports: flag('ports'),
    k3s: flag('k3s'),
  };
}

/** Why k3s is not put on a machine; null when it may be. */
function refusal(machine: Machine): { reason: KubeServerReason; text: string } | null {
  const refuse = (reason: KubeServerReason, text = TEXT[reason] ?? ''): { reason: KubeServerReason; text: string } => ({ reason, text });
  if (!machine.sudo) return refuse('sudo_required');
  if (machine.init === 'none') return refuse('k3s_unsupported', 'k3s needs systemd or OpenRC, and this machine has neither');
  if (machine.fetch === 'none') return refuse('k3s_unsupported', 'k3s is downloaded with curl or wget, and this machine has neither');
  if (machine.arch !== 'x86_64' && machine.arch !== 'aarch64') return refuse('k3s_unsupported', `The platform installs k3s on x86_64 and aarch64 machines, and this one is ${machine.arch || 'neither'}`);
  if (!machine.wireguard) return refuse('k3s_unsupported', 'The WireGuard kernel module, which encrypts the traffic between nodes, cannot be loaded on this machine');
  if (machine.memKb < MIN_MEMORY_KB) return refuse('k3s_too_small');
  if (machine.containers) return refuse('k3s_machine_in_use', 'This machine runs applications of a Docker server. Kubernetes needs a machine of its own');
  // Where k3s already runs, it is k3s that holds them.
  if (machine.ports && !machine.k3s) return refuse('k3s_machine_in_use', 'Port 80 or 443 is taken on this machine. Kubernetes needs a machine of its own');
  if (machine.firewall) return refuse('k3s_firewall');
  return null;
}

interface RawNode {
  metadata?: { name?: string; labels?: Record<string, string>; annotations?: Record<string, string>; creationTimestamp?: string };
  spec?: { podCIDR?: string };
  status?: {
    capacity?: { cpu?: string; memory?: string };
    conditions?: { type?: string; status?: string }[];
    addresses?: { type?: string; address?: string }[];
    nodeInfo?: { architecture?: string; kubeletVersion?: string };
  };
}

function readNode(raw: RawNode): KubeNode {
  const labels = raw.metadata?.labels ?? {};
  const address = (type: string): string | undefined => raw.status?.addresses?.find((entry) => entry.type === type)?.address;
  return {
    name: raw.metadata?.name ?? '',
    ready: raw.status?.conditions?.some((entry) => entry.type === 'Ready' && entry.status === 'True') === true,
    controlPlane: 'node-role.kubernetes.io/control-plane' in labels,
    arch: labels['kubernetes.io/arch'] ?? raw.status?.nodeInfo?.architecture ?? '',
    cpus: parseQuantity(raw.status?.capacity?.cpu ?? ''),
    memoryBytes: parseQuantity(raw.status?.capacity?.memory ?? ''),
    address: address('ExternalIP') ?? address('InternalIP') ?? null,
    version: raw.status?.nodeInfo?.kubeletVersion ?? '',
  };
}

/** A name for a node: the machine's own, plus four characters that keep two machines of one name apart. */
function nodeName(hostname: string): string {
  const own = hostname.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return `${own === '' ? 'node' : own}-${randomBytes(2).toString('hex')}`;
}

type ProxyState = Awaited<ReturnType<KubeProxy['state']>>;
const addressOf = (state: ProxyState): string | null => state.address.ip ?? state.address.hostname;

// ---------------------------------------------------------------------------------------------- the class

export class KubeClusters {
  private readonly stores: Stores;
  private readonly connections: Pick<ConnectionManager, 'kube' | 'invalidate' | 'sessionFor'>;
  private readonly config: AppConfig;
  private readonly logger: Logger;
  private readonly secrets: Secrets;
  private readonly bus: EventBus;
  private readonly proxy: Pick<KubeProxy, 'describe' | 'state' | 'withoutVolume' | 'run'>;
  private readonly ensureProxy: (serverId: string) => Promise<void>;
  private readonly waits: KubeWaits;
  /** Per cluster, CPU counters made from the rates the metrics API gives. */
  private readonly cpu = new Map<string, { at: number; idle: number; total: number }>();
  /** Clusters whose agents are being started again, and when a node's restart last failed. */
  private readonly renewing = new Set<string>();
  private readonly renewFailed = new Map<string, number>();

  constructor(deps: {
    stores: Stores;
    connections: Pick<ConnectionManager, 'kube' | 'invalidate' | 'sessionFor'>;
    config: AppConfig;
    logger: Logger;
    secrets: Secrets;
    bus: EventBus;
    proxy: Pick<KubeProxy, 'describe' | 'state' | 'withoutVolume' | 'run'>;
    ensureProxy: (serverId: string) => Promise<void>;
    waits?: Partial<KubeWaits>;
  }) {
    this.stores = deps.stores;
    this.connections = deps.connections;
    this.config = deps.config;
    this.logger = deps.logger.child({ component: 'kube-clusters' });
    this.secrets = deps.secrets;
    this.bus = deps.bus;
    this.proxy = deps.proxy;
    this.ensureProxy = deps.ensureProxy;
    this.waits = { ...WAITS, ...deps.waits };
  }

  /** What a long step is at, for the dashboards that watch the row: installing and starting take minutes. */
  private status(server: ServerRecord, status: ServerStatus, message: string, reason: string): void {
    this.stores.servers.setStatus(server.id, status, message, reason);
    if (server.teamId !== null) this.bus.emit(server.teamId, { type: 'server.updated', id: server.id, status });
  }

  // -------------------------------------------------------------------------------------------- k3s on a machine

  /**
   * Install k3s on the machine of a k3s row. The row says `connecting` / `k3s_installing` while it runs and `error`
   * with the reason when it fails; after a success the caller verifies, which is what makes it `ready`.
   */
  async install(server: ServerRecord): Promise<{ ok: boolean; output: string }> {
    if (server.kubeInstall !== 'k3s') throw new AppError('bad_request', 'Only a cluster the platform installs itself has a machine to install k3s on', { params: { reason: 'kubernetes' } });
    this.status(server, 'connecting', 'Installing k3s', 'k3s_installing');
    const failed = (reason: string, output: string): { ok: boolean; output: string } => {
      this.status(server, 'error', output, reason);
      return { ok: false, output };
    };
    try {
      return await this.onMachine(server, async (session) => {
        const refused = refusal(await this.probe(session));
        if (refused !== null) return failed(refused.reason, refused.text);
        const script = installScript({ INSTALL_K3S_VERSION: this.config.k3sVersion }, k3sConfig(server.host ?? '')) + WAIT_READY;
        const result = await session.exec(AS_ROOT, { stdin: script, timeoutMs: INSTALL_TIMEOUT_MS });
        const output = tail(result);
        return result.code === 0 ? { ok: true, output } : failed('k3s_install_failed', output === '' ? TEXT.k3s_install_failed! : output);
      });
    } catch (error) {
      const known = this.plain(error);
      return failed(reasonOf(known), errorMessage(known));
    }
  }

  /** A throwaway session to the machine of a k3s row, its host key recorded on first contact. */
  private async onMachine<T>(server: ServerRecord, run: (session: SshSession) => Promise<T>): Promise<T> {
    const session = this.connections.sessionFor(server);
    try {
      if (server.hostKey === null) {
        const learned = await session.learnHostKey();
        this.stores.servers.setHostKey(server.id, learned.hostKey, learned.fingerprint);
      }
      return await run(session);
    } finally {
      await session.closeMaster();
      session.dispose();
    }
  }

  private async probe(session: SshSession): Promise<Machine> {
    const result = await session.exec('sh -s', { stdin: PROBE });
    if (result.code !== 0 || !result.stdout.includes('uid=')) throw unreachable(result);
    return readMachine(result.stdout);
  }

  /** The output of a script that ran as root and was written to end well. */
  private async asRoot(session: SshSession, script: string, timeoutMs = 60_000): Promise<string> {
    const result = await session.exec(AS_ROOT, { stdin: script, timeoutMs });
    if (result.code !== 0) throw /^sudo:/m.test(result.stderr) ? fail('sudo_required') : unreachable(result);
    return result.stdout;
  }

  /** Whether the credentials in a kubeconfig of k3s end soon enough to renew them now. */
  private expiring(kubeconfig: string): boolean {
    try {
      const { expiresAt } = parseKubeconfig(kubeconfig, { allowLocal: true });
      return expiresAt !== null && Date.parse(expiresAt) - Date.now() < RENEW_MS;
    } catch (error) {
      if (reasonOf(error) === 'kubeconfig_expiring') return true;
      throw error;
    }
  }

  /** A k3s row: the kubeconfig as the machine has it now, stored sealed. Answers when its credentials end. */
  private readKubeconfig(server: ServerRecord): Promise<string | null> {
    return this.onMachine(server, async (session) => {
      const read = async (): Promise<string> => {
        const text = await this.asRoot(session, READ_KUBECONFIG);
        if (text.includes(MISSING)) throw fail('k3s_missing');
        return text;
      };
      let kubeconfig = await read();
      if (this.expiring(kubeconfig)) {
        // k3s renews its certificates when it starts and writes the file again; the pods keep running meanwhile.
        await this.asRoot(session, RESTART, 5 * 60_000).catch((error: unknown) => this.logger.warn('k3s could not be restarted to renew its certificates', { serverId: server.id, error: errorMessage(error) }));
        kubeconfig = await read();
      }
      const { expiresAt } = parseKubeconfig(kubeconfig, { allowLocal: true });
      this.stores.servers.setKubeconfig(server.id, this.secrets.seal(kubeconfig, 'kube'));
      return expiresAt;
    });
  }

  // -------------------------------------------------------------------------------------------- verify

  /**
   * Take a cluster as far as `ready`: its credentials, who owns it, what it allows, its nodes, the proxy and the
   * address domains point at. The caller sets `ready` when this returns and `error` with the reason when it throws.
   */
  async verify(server: ServerRecord): Promise<void> {
    try {
      const k3s = server.kubeInstall === 'k3s';
      const expiresAt = k3s ? await this.readKubeconfig(server) : server.kubeconfig === null ? null : parseKubeconfig(this.secrets.open(server.kubeconfig, 'kube'), { allowLocal: this.config.kubeAllowLocal }).expiresAt;
      await this.connections.invalidate(server.id);
      const client = await this.connections.kube(server.id);

      // Before anything is written: is this a Kubernetes API at all, and may the platform do what it has to?
      const version = await client.request<{ gitVersion?: unknown } | undefined>('GET', '/version');
      const gitVersion = version?.gitVersion;
      if (typeof gitVersion !== 'string' || !/^v\d+\.\d+/.test(gitVersion)) throw fail('kube_api', 'This address does not answer as a Kubernetes API');
      const review = await client.request<{ status?: { allowed?: boolean } } | undefined>('POST', kubePath('apis', 'authorization.k8s.io', 'v1', 'selfsubjectaccessreviews'), {
        body: { apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview', spec: { resourceAttributes: { verb: '*', resource: '*', group: '*' } } },
      });
      if (review?.status?.allowed !== true) throw fail('kube_forbidden');

      const ready = await this.until(this.waits.nodesMs, async () => {
        const nodes = await this.nodes(client);
        // One is enough to run on. A machine that is switched off must not take the cluster out: the dashboard names it, and it can be removed.
        return nodes.some((node) => node.ready) ? true : null;
      });
      if (ready === null) throw fail('kube_starting');
      // The proxy takes a volume when the cluster has a default class, and k3s adds its own a little after it reports ready.
      if (k3s) await this.until(this.waits.storageMs, () => this.defaultClass(client));

      await this.ensureProxy(server.id);
      // The host key and the kubeconfig were stored on the way.
      const row = this.stores.servers.get(server.id) ?? server;
      let state = await this.proxyServing(row);
      if (addressOf(state) === null) {
        const addressed = await this.until(this.waits.addressMs, async () => {
          const next = await this.proxy.state(row);
          return addressOf(next) === null ? null : next;
        });
        state = addressed ?? state;
      }
      await this.record(row, client, state, gitVersion, expiresAt);
    } catch (error) {
      throw this.plain(error);
    }
  }

  /** A failure in fixed words, with its reason: the API's own message is not passed on, and ssh's own error is not an `AppError`. */
  private plain(error: unknown): unknown {
    if (error instanceof KubeError) return fail(error.reason as Reason, undefined, error);
    if (error instanceof SshError) return new AppError('server_unreachable', error.message, { params: { reason: error.reason } });
    return error;
  }

  /** Asks again every `pollMs` until `read` gives something or the time is up; null when it never did. */
  private async until<T>(ms: number, read: () => Promise<T | null>): Promise<T | null> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await read();
      if (value !== null || Date.now() >= end) return value;
      await sleep(Math.min(this.waits.pollMs, Math.max(0, end - Date.now())));
    }
  }

  private async nodes(client: KubeClient): Promise<KubeNode[]> {
    const list = await client.request<{ items?: RawNode[] }>('GET', kubePath('api', 'v1', 'nodes'));
    return (list.items ?? []).map(readNode);
  }

  private async defaultClass(client: KubeClient): Promise<true | null> {
    const list = await client.request<{ items?: { metadata?: { annotations?: Record<string, string> } }[] }>('GET', kubePath('apis', 'storage.k8s.io', 'v1', 'storageclasses'));
    return (list.items ?? []).some(isDefaultClass) ? true : null;
  }

  /** `metrics.k8s.io/<version>` as the cluster serves it (k3s: `v1beta1`); null without a metrics API. */
  private async metricsApi(client: KubeClient): Promise<string | null> {
    try {
      const group = await client.get<{ preferredVersion?: { groupVersion?: string } }>(kubePath('apis', 'metrics.k8s.io'));
      return group?.preferredVersion?.groupVersion ?? null;
    } catch (error) {
      // Registered, but what serves it is not up yet: the next look finds it.
      if (error instanceof KubeError && error.reason === 'kube_api') return null;
      throw error;
    }
  }

  /** Waits for the proxy to serve. A claim nobody binds is given up for a volume that goes with the pod; a pod that cannot start ends the wait. */
  private async proxyServing(server: ServerRecord): Promise<ProxyState> {
    const started = Date.now();
    let told = false;
    let switched = false;
    for (;;) {
      const state = await this.proxy.state(server);
      if (state.available) return state;
      if (!told) this.status(server, 'connecting', 'Starting the proxy in the cluster', 'kube_starting');
      told = true;
      const waited = Date.now() - started;
      if (state.claim === 'pending' && !switched) {
        // A pod that waits for its volume has no problem of its own yet.
        if (waited >= this.waits.claimMs) {
          await this.proxy.withoutVolume(server);
          switched = true;
        }
      } else {
        const problem = state.pod === null ? null : podProblem(state.pod, Date.now());
        if (problem !== null) throw fail('kube_proxy', problem.text);
      }
      if (waited >= this.waits.proxyMs) throw fail('kube_proxy');
      await sleep(this.waits.pollMs);
    }
  }

  /** `namespace/name` of another load balancer that holds port 80 or 443, which is why the proxy's gets no address. */
  private async portsTaken(client: KubeClient): Promise<string | null> {
    const list = await client.request<{ items?: { metadata?: { name?: string; namespace?: string }; spec?: { type?: string; ports?: { port?: number }[] } }[] }>('GET', kubePath('api', 'v1', 'services'));
    const holder = (list.items ?? []).find(
      (service) =>
        service.spec?.type === 'LoadBalancer' &&
        !(service.metadata?.namespace === SYSTEM_NAMESPACE && service.metadata.name === PROXY_NAME) &&
        (service.spec.ports ?? []).some((entry) => entry.port === 80 || entry.port === 443),
    );
    return holder === undefined ? null : `${holder.metadata?.namespace ?? ''}/${holder.metadata?.name ?? ''}`;
  }

  /** Where domains point: the address set by hand, else the machine of a k3s row, else the load balancer's IPv4. */
  private async publicIp(server: ServerRecord, balancer: string | null): Promise<string | null> {
    if (server.kubeAddress !== null) return server.kubeAddress;
    if (server.kubeInstall === 'k3s' && server.host !== null) {
      if (isIP(server.host) !== 0) return server.host;
      // A name that does not resolve this once keeps the address it had.
      const found = await lookup(server.host, { family: 4 }).then(
        (answer) => answer.address,
        () => server.publicIp,
      );
      if (found !== null) return found;
    }
    return balancer !== null && isIP(balancer) === 4 ? balancer : null;
  }

  /** Reads what the row keeps about its cluster and stores what changed. Answers whether the public address did. */
  private async record(server: ServerRecord, client: KubeClient, state: ProxyState, version: string, expiresAt: string | null): Promise<boolean> {
    const address = addressOf(state);
    const holder = address === null ? await this.portsTaken(client) : null;
    const info: KubeInfo = {
      version,
      nodes: await this.nodes(client),
      address,
      issue: address !== null ? null : holder === null ? 'kube_no_address' : 'kube_ports_taken',
      issueDetail: holder,
      metrics: (await this.metricsApi(client)) !== null,
      storage: state.storage,
      expiresAt,
    };
    const publicIp = await this.publicIp(server, state.address.ip);
    const proxy = await this.proxy.describe(server);
    const { servers } = this.stores;
    if (!isDeepStrictEqual(info, server.kubeInfo)) servers.setKubeInfo(server.id, info);
    if (!isDeepStrictEqual(proxy, server.proxyInfo)) servers.setProxyInfo(server.id, proxy);
    if (publicIp !== server.publicIp) servers.setPublicIp(server.id, publicIp);
    return publicIp !== server.publicIp;
  }

  // -------------------------------------------------------------------------------------------- a ready cluster

  /**
   * The same readings for a cluster that is `ready`, storing only what changed. `addressChanged`: the generated
   * names of its applications follow. `expiring`: a k3s row is verified again, which renews its credentials.
   */
  async observe(server: ServerRecord): Promise<{ addressChanged: boolean; expiring: boolean }> {
    try {
      const client = await this.connections.kube(server.id);
      const expiresAt = server.kubeInfo?.expiresAt ?? null;
      // Asked every time: a cluster that was upgraded says so here, and a machine that joins gets the server's release.
      const version = (await client.request<{ gitVersion: string }>('GET', '/version')).gitVersion;
      const addressChanged = await this.record(server, client, await this.proxy.state(server), version, expiresAt);
      // Not waited for: a restart takes longer than a look at the cluster should.
      if (server.kubeInstall === 'k3s') void this.renewAgents(server, client);
      return { addressChanged, expiring: server.kubeInstall === 'k3s' && expiresAt !== null && Date.parse(expiresAt) - Date.now() < RENEW_MS };
    } catch (error) {
      throw this.plain(error);
    }
  }

  /**
   * Starts the k3s agent again on the machines that joined long enough ago for their certificates to be near their
   * end: the panel keeps no login for them, so a pod that the cluster itself runs on the machine does it. One
   * machine at a time, and never the server, whose k3s the panel restarts over SSH. Never rejects.
   */
  async renewAgents(server: ServerRecord, client: KubeClient): Promise<void> {
    if (this.renewing.has(server.id)) return;
    this.renewing.add(server.id);
    try {
      const list = await client.request<{ items?: RawNode[] }>('GET', kubePath('api', 'v1', 'nodes'));
      for (const raw of list.items ?? []) {
        const node = readNode(raw);
        const since = Date.parse(raw.metadata?.annotations?.[ANNOTATION_AGENT_STARTED] ?? raw.metadata?.creationTimestamp ?? '');
        const failed = this.renewFailed.get(`${server.id} ${node.name}`) ?? 0;
        if (node.controlPlane || !node.ready || Number.isNaN(since) || Date.now() - since < AGENT_RENEW_MS || Date.now() - failed < AGENT_RETRY_MS) continue;
        try {
          await this.restartAgent(client, node.name);
          await client.patch(kubePath('api', 'v1', 'nodes', node.name), { metadata: { annotations: { [ANNOTATION_AGENT_STARTED]: new Date().toISOString() } } });
          this.renewFailed.delete(`${server.id} ${node.name}`);
          this.logger.info('The k3s agent of a machine was started again, which renews its certificates', { serverId: server.id, node: node.name });
        } catch (error) {
          this.renewFailed.set(`${server.id} ${node.name}`, Date.now());
          this.logger.warn('The k3s agent of a machine could not be started again to renew its certificates', { serverId: server.id, node: node.name, error: errorMessage(error) });
        }
      }
    } catch (error) {
      this.logger.debug('The machines of the cluster could not be read', { serverId: server.id, error: errorMessage(error) });
    } finally {
      this.renewing.delete(server.id);
    }
  }

  private async restartAgent(client: KubeClient, node: string): Promise<void> {
    const name = `ploy-renew-${randomBytes(4).toString('hex')}`;
    const path = kubePath('api', 'v1', 'namespaces', SYSTEM_NAMESPACE, 'pods', name);
    await client.apply(path, {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name, namespace: SYSTEM_NAMESPACE, labels: { ...managedLabels(), [LABEL_ROLE]: 'agent-renew' } },
      spec: {
        nodeName: node,
        hostPID: true,
        restartPolicy: 'Never',
        terminationGracePeriodSeconds: 0,
        enableServiceLinks: false,
        automountServiceAccountToken: false,
        tolerations: [{ operator: 'Exists' }],
        containers: [
          {
            name: 'renew',
            image: this.config.proxyImage,
            imagePullPolicy: 'IfNotPresent',
            command: ['nsenter', '-t', '1', '-m', '-u', '-i', '-n', '--', 'sh', '-c', RESTART_AGENT],
            securityContext: { privileged: true },
          },
        ],
      },
    });
    try {
      const deadline = Date.now() + (this.waits.agentMs ?? AGENT_RESTART_MS);
      for (;;) {
        const phase = (await client.get<{ status?: { phase?: string } }>(path).catch(() => null))?.status?.phase;
        if (phase === 'Succeeded') return;
        if (phase === 'Failed') throw new Error('the restart ended with an error');
        if (Date.now() >= deadline) throw new Error('the restart did not end in time');
        await sleep(this.waits.pollMs);
      }
    } finally {
      await client.delete(path, { gracePeriodSeconds: 0 }).catch(() => undefined);
    }
  }

  /** Whether the API answers and the cluster is still this row's. Somebody else's mark is thrown, as `connections.kube` throws it. */
  async alive(server: ServerRecord): Promise<'yes' | 'no' | 'unauthorized'> {
    try {
      const client = await this.connections.kube(server.id);
      await client.request('GET', '/readyz', { timeoutMs: this.waits.readyMs });
      await checkOwner(client, server, ownerDeps(this.config, this.stores));
      return 'yes';
    } catch (error) {
      const reason = reasonOf(error);
      if (reason === 'kube_in_use' || reason === 'kube_other_panel') throw error;
      // Credentials that ended show in three ways: a refusal, a kubeconfig that is no longer opened, a certificate the handshake rejects.
      if (reason === 'kube_unauthorized' || reason === 'kube_forbidden' || reason.startsWith('kubeconfig_')) return 'unauthorized';
      const code = error instanceof KubeError ? (error.cause as NodeJS.ErrnoException | undefined)?.code : undefined;
      if (code !== undefined && /CERT|UNABLE_TO_VERIFY/.test(code)) return 'unauthorized';
      this.logger.debug('The cluster did not answer', { serverId: server.id, reason, error: errorMessage(this.plain(error)) });
      return 'no';
    }
  }

  /** CPU and memory of a cluster summed over its nodes, from the metrics API; no disk. Null without that API. */
  async hostReading(server: ServerRecord): Promise<HostReading | null> {
    if (server.kubeInfo?.metrics !== true) return null;
    const client = await this.connections.kube(server.id);
    const api = await this.metricsApi(client);
    if (api === null) return null;
    const list = await client.request<{ items?: { metadata?: { name?: string }; usage?: { cpu?: string; memory?: string } }[] }>('GET', kubePath('apis', ...api.split('/'), 'nodes'));
    let cores = 0;
    let busy = 0;
    let memTotal = 0;
    let memUsed = 0;
    for (const item of list.items ?? []) {
      // Only nodes that report: one that is down would count as idle capacity.
      const node = server.kubeInfo.nodes.find((entry) => entry.name === item.metadata?.name);
      if (node === undefined) continue;
      cores += node.cpus;
      memTotal += node.memoryBytes;
      busy += parseQuantity(item.usage?.cpu ?? '');
      memUsed += parseQuantity(item.usage?.memory ?? '');
    }
    if (cores === 0) return null;
    // The caller makes a percentage out of two readings of counters, as /proc/stat has them; the metrics API gives a
    // rate, so counters are kept here that grow by it.
    const now = Date.now();
    const last = this.cpu.get(server.id) ?? { at: now, idle: 0, total: 0 };
    const elapsed = now - last.at;
    const cpu = { at: now, idle: last.idle + elapsed * Math.max(0, cores - busy), total: last.total + elapsed * cores };
    this.cpu.set(server.id, cpu);
    return { cpu: { idle: cpu.idle, total: cpu.total }, memTotal, memAvailable: Math.max(0, memTotal - memUsed), load1: 0, diskTotal: 0, diskUsed: 0 };
  }

  // -------------------------------------------------------------------------------------------- nodes

  /** Join one more machine to a k3s cluster. The panel signs in once and keeps nothing of it. */
  async addNode(server: ServerRecord, input: AddKubeNodeInput): Promise<{ ok: boolean; reason: string | null; output: string }> {
    if (server.kubeInstall !== 'k3s' || server.host === null || server.kubeInfo === null) {
      throw new AppError('bad_request', 'Machines join only a cluster the platform installed itself', { params: { reason: 'kubernetes' } });
    }
    const refused = (reason: Reason, output = TEXT[reason] ?? ''): { ok: boolean; reason: string | null; output: string } => ({ ok: false, reason, output });
    const auth: SshAuth = input.auth.method === 'password' ? { kind: 'password', password: input.auth.password } : { kind: 'key', privateKey: await this.importKey(input.auth) };
    const session = new SshSession({ serverId: server.id, host: input.host, port: input.port ?? 22, username: input.username ?? 'root', auth, hostKey: null }, this.logger);
    try {
      await session.learnHostKey();
      const machine = await this.probe(session);
      if (machine.k3s) return refused('kube_node_exists');
      const unfit = refusal(machine);
      if (unfit !== null) return { ok: false, reason: unfit.reason, output: unfit.text };

      const token = (await this.onMachine(server, (main) => this.asRoot(main, READ_TOKEN))).trim();
      // It goes into a script between quotes.
      if (!/^[\x21-\x7e]+$/.test(token)) throw fail('k3s_missing', 'The cluster has no token for machines that join');
      const name = nodeName(machine.host);
      const env = {
        // The server's own release: an agent must not be newer than its server.
        INSTALL_K3S_VERSION: K3S_VERSION.test(server.kubeInfo.version) ? server.kubeInfo.version : this.config.k3sVersion,
        K3S_URL: `https://${isIP(server.host) === 6 ? `[${server.host}]` : server.host}:6443`,
        K3S_NODE_NAME: name,
        K3S_TOKEN: token,
      };
      // The agent's unit only counts as started once it has heard from the server, so behind a closed port the installer never ends.
      const reached = await session.exec('sh -s', { stdin: REACH.replace('URL', `${env.K3S_URL}/ping`), timeoutMs: 30_000 });
      if (reached.code !== 0) return refused('kube_node_network', `This machine cannot reach the server of the cluster at ${env.K3S_URL}. ${NODE_PORTS}`);
      const joined = await session.exec(AS_ROOT, { stdin: installScript(env, KUBELET_CONFIG.join('\n')), timeoutMs: INSTALL_TIMEOUT_MS });
      const output = tail(joined);
      if (joined.code !== 0) {
        // What a failed installer left would refuse the next try as a machine that has k3s already.
        await session.exec(AS_ROOT, { stdin: UNINSTALL_AGENT, timeoutMs: 5 * 60_000 }).catch(() => undefined);
        return refused('k3s_install_failed', output === '' ? TEXT.k3s_install_failed! : output);
      }

      const client = await this.connections.kube(server.id);
      const path = kubePath('api', 'v1', 'nodes', name);
      const node = await this.until(this.waits.nodesMs, async () => {
        const found = await client.get<RawNode>(path);
        return found !== null && readNode(found).ready && found.spec?.podCIDR !== undefined ? found : null;
      });
      if (node === null || !(await this.reaches(server, name, node.spec?.podCIDR ?? ''))) {
        // A node pods cannot be reached on would take its share of every application and answer for none.
        await session.exec(AS_ROOT, { stdin: UNINSTALL_AGENT, timeoutMs: 5 * 60_000 });
        await client.delete(path);
        return refused('kube_node_network', `${TEXT.kube_node_network!}\n${output}`);
      }
      await this.observe(this.stores.servers.get(server.id) ?? server).catch(() => undefined);
      return { ok: true, reason: null, output };
    } catch (error) {
      if (error instanceof SshError && (error.reason === 'ssh_auth' || error.reason === 'ssh_password_disabled')) {
        const path = input.auth.method === 'password' ? 'auth.password' : 'auth.privateKey';
        throw new AppError('validation_failed', error.message, { issues: [{ path, code: 'custom', message: error.message, params: { reason: error.reason } }] });
      }
      throw this.plain(error);
    } finally {
      await session.closeMaster();
      session.dispose();
    }
  }

  /** A pasted key as ssh can use it, or a 422 on the field that is wrong with it. */
  private async importKey(auth: { privateKey: string; passphrase?: string }): Promise<string> {
    try {
      return (await importPrivateKey(auth.privateKey, auth.passphrase)).privateKey;
    } catch (error) {
      if (!(error instanceof SshKeyError)) throw error;
      const path = error.reason === 'ssh_key_passphrase' ? 'auth.passphrase' : 'auth.privateKey';
      throw new AppError('validation_failed', error.message, { issues: [{ path, code: 'custom', message: error.message, params: { reason: error.reason } }] });
    }
  }

  /**
   * Proves the pod network to a new node from the proxy's pod, which runs on the server machine: Flannel gives
   * the node's own interface the first address of the node's pod range, so it answers before any pod runs there.
   */
  private async reaches(server: ServerRecord, node: string, podCidr: string): Promise<boolean> {
    const address = podCidr.split('/')[0] ?? '';
    const answer = await this.until(this.waits.pingMs, async (): Promise<'yes' | 'unknown' | null> => {
      const result = await this.proxy.run(server, ['ping', '-c', '2', '-W', '2', address], 15_000).catch(() => null);
      if (result?.exitCode === 0) return 'yes';
      // No ping to be had in the proxy's pod is not a network that fails.
      const cannot = result === null || result.exitCode === null || result.exitCode >= 126 || /permission denied|not permitted/i.test(result.stderr);
      return cannot ? 'unknown' : null;
    });
    if (answer === 'unknown') this.logger.warn('The pod network to a new node could not be checked', { serverId: server.id, node });
    return answer !== null;
  }

  /** Take a node that is gone out of the cluster: its pods, then the node. One that still answers is uninstalled on its machine first. */
  async removeNode(server: ServerRecord, name: string): Promise<void> {
    if (server.kubeInfo?.nodes.some((node) => node.name === name) !== true) throw new AppError('not_found', 'Node not found', { params: { resource: 'node' } });
    try {
      const client = await this.connections.kube(server.id);
      const path = kubePath('api', 'v1', 'nodes', name);
      const raw = await client.get<RawNode>(path);
      if (raw !== null) {
        const node = readNode(raw);
        if (node.ready || node.controlPlane) throw new AppError('conflict', TEXT.kube_node_running!, { params: { reason: 'kube_node_running' } });
        const pods = await client.request<{ items?: { metadata?: { name?: string; namespace?: string } }[] }>('GET', kubePath('api', 'v1', 'pods'), { query: { fieldSelector: `spec.nodeName=${name}` } });
        // At once: nothing on a dead node is left to confirm that a pod stopped.
        for (const pod of pods.items ?? []) await client.delete(kubePath('api', 'v1', 'namespaces', pod.metadata?.namespace ?? '', 'pods', pod.metadata?.name ?? ''), { gracePeriodSeconds: 0 });
        await client.delete(path);
      }
      this.stores.servers.setKubeInfo(server.id, { ...server.kubeInfo, nodes: server.kubeInfo.nodes.filter((node) => node.name !== name) });
    } catch (error) {
      throw this.plain(error);
    }
  }

  // -------------------------------------------------------------------------------------------- whose it is

  /** Make the cluster this row's, whoever's mark it carries: for a panel restored on a new machine. The caller verifies afterwards. */
  async takeOver(server: ServerRecord): Promise<void> {
    await this.connections.invalidate(server.id);
    try {
      const client = await this.connections.kube(server.id, false);
      await client.apply(kubePath('api', 'v1', 'namespaces', SYSTEM_NAMESPACE), {
        apiVersion: 'v1',
        kind: 'Namespace',
        metadata: { name: SYSTEM_NAMESPACE, labels: managedLabels(), annotations: { [ANNOTATION_INSTALLATION]: ownerDeps(this.config, this.stores).installation, [ANNOTATION_SERVER]: server.id } },
      });
    } catch (error) {
      // It was opened without the check, and whoever asks next relies on the check.
      await this.connections.invalidate(server.id);
      throw this.plain(error);
    }
  }

  /** Before the row goes: delete what the platform put into the cluster. False when it does not answer or is not this row's; k3s itself stays. */
  async cleanup(server: ServerRecord): Promise<boolean> {
    try {
      const client = await this.connections.kube(server.id);
      // Again, though opening checked: the client may have been open since before somebody else took the cluster.
      await checkOwner(client, server, ownerDeps(this.config, this.stores));
      const list = await client.request<{ items?: { metadata?: { name?: string } }[] }>('GET', kubePath('api', 'v1', 'namespaces'), { query: { labelSelector: `${LABEL_MANAGED}=true` } });
      for (const namespace of list.items ?? []) await client.delete(kubePath('api', 'v1', 'namespaces', namespace.metadata?.name ?? ''));
      return true;
    } catch (error) {
      this.logger.warn('The cluster was left as it is', { serverId: server.id, reason: reasonOf(error), error: errorMessage(this.plain(error)) });
      return false;
    }
  }
}
