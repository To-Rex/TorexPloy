/**
 * One live connection per server.
 *
 * Local server → the daemon socket. SSH server → a {@link DockerTunnel}.
 * Callers ask for `docker(serverId)` and never care which it is.
 *
 * A cluster has no Docker: callers ask for `kube(serverId)`. A pasted
 * kubeconfig is dialled as it is; k3s on a machine of the panel's is reached
 * through a {@link KubeTunnel}, so its API needs no open port.
 */
import { DockerClient } from '../docker/client.ts';
import { KubeClient, KubeError } from '../kube/client.ts';
import { parseKubeconfig, refuseLocalAddress } from '../kube/config.ts';
import { checkOwner, ownerDeps } from '../kube/owner.ts';
import type { AppConfig } from '../lib/config.ts';
import { AppError } from '../lib/errors.ts';
import type { Logger } from '../lib/logger.ts';
import type { ProcessResult } from '../lib/process.ts';
import type { Secrets } from '../lib/secrets.ts';
import type { ServerRecord } from '../store/servers.ts';
import type { Stores } from '../store/index.ts';
import { DockerTunnel, KubeTunnel, SshSession } from './ssh.ts';

interface Connection {
  server: ServerRecord;
  docker: DockerClient;
  session: SshSession | null;
  tunnel: DockerTunnel | null;
}

interface Cluster {
  client: KubeClient;
  /** A k3s row: the machine it is installed on. */
  session: SshSession | null;
  tunnel: KubeTunnel | null;
}

export class ConnectionManager {
  private readonly config: AppConfig;
  private readonly stores: Stores;
  private readonly secrets: Secrets;
  private readonly logger: Logger;
  private readonly connections = new Map<string, Promise<Connection>>();
  private readonly clusters = new Map<string, Promise<Cluster>>();

  constructor(config: AppConfig, stores: Stores, secrets: Secrets, logger: Logger) {
    this.config = config;
    this.stores = stores;
    this.secrets = secrets;
    this.logger = logger.child({ component: 'connections' });
  }

  private requireServer(serverId: string): ServerRecord {
    const server = this.stores.servers.get(serverId);
    if (server === undefined) throw new AppError('not_found', 'Server not found', { params: { resource: 'server' } });
    return server;
  }

  /** Build an SSH session for a server, or for the machine of a k3s cluster, decrypting its key. */
  sessionFor(server: ServerRecord): SshSession {
    if (server.kind === 'local' || server.host === null || server.sshPrivateKey === null) {
      throw new AppError('bad_request', 'Server is not reachable over SSH');
    }
    return new SshSession(
      {
        serverId: server.id,
        host: server.host,
        port: server.port ?? 22,
        username: server.username ?? 'root',
        auth: { kind: 'key', privateKey: this.secrets.open(server.sshPrivateKey, 'ssh') },
        hostKey: server.hostKey,
      },
      this.logger,
    );
  }

  private async open(serverId: string): Promise<Connection> {
    const server = this.requireServer(serverId);
    if (server.kind === 'kubernetes') throw new AppError('bad_request', 'A Kubernetes cluster has no Docker', { params: { reason: 'not_docker' } });
    if (server.kind === 'local') {
      return { server, docker: new DockerClient(this.config.dockerSocket), session: null, tunnel: null };
    }
    if (server.hostKey === null) {
      throw new AppError('server_unreachable', 'Server has not been verified yet', { params: { server: server.name } });
    }
    const session = this.sessionFor(server);
    const tunnel = new DockerTunnel(session);
    await tunnel.start();
    return { server, docker: new DockerClient(tunnel.socketPath), session, tunnel };
  }

  private connection(serverId: string): Promise<Connection> {
    let existing = this.connections.get(serverId);
    if (existing === undefined) {
      existing = this.open(serverId);
      this.connections.set(serverId, existing);
      // Only its own entry: by the time an open fails, a later one may have taken its place.
      existing.catch(() => this.connections.get(serverId) === existing && this.connections.delete(serverId));
    }
    return existing;
  }

  async docker(serverId: string): Promise<DockerClient> {
    return (await this.connection(serverId)).docker;
  }

  /**
   * The API of a Kubernetes cluster. Opening it checks who the cluster belongs to, and one that is somebody else's
   * is refused; `check: false` is for taking such a cluster over.
   */
  async kube(serverId: string, check = true): Promise<KubeClient> {
    return (await this.cluster(serverId, check)).client;
  }

  private cluster(serverId: string, check = true): Promise<Cluster> {
    let existing = this.clusters.get(serverId);
    if (existing === undefined) {
      existing = this.openKube(serverId, check);
      this.clusters.set(serverId, existing);
      existing.catch(() => this.clusters.get(serverId) === existing && this.clusters.delete(serverId));
    }
    return existing;
  }

  private async openKube(serverId: string, check: boolean): Promise<Cluster> {
    const server = this.requireServer(serverId);
    if (server.kind !== 'kubernetes') throw new AppError('bad_request', 'Server is not a Kubernetes cluster', { params: { reason: 'kubernetes' } });
    const k3s = server.kubeInstall === 'k3s';
    if (server.kubeconfig === null || (k3s && server.hostKey === null)) {
      throw new AppError('server_unreachable', 'Server has not been verified yet', { params: { server: server.name } });
    }
    // The kubeconfig k3s writes names the machine itself, which is where the tunnel ends.
    const { access } = parseKubeconfig(this.secrets.open(server.kubeconfig, 'kube'), { allowLocal: k3s || this.config.kubeAllowLocal });
    if (!k3s && !this.config.kubeAllowLocal) await refuseLocalAddress(access.server);
    const session = k3s ? this.sessionFor(server) : null;
    const tunnel = session === null ? null : new KubeTunnel(session);
    let client: KubeClient | null = null;
    try {
      await tunnel?.start();
      client = new KubeClient(tunnel === null ? access : { ...access, server: `https://127.0.0.1:${tunnel.port}` });
      if (check) await checkOwner(client, server, ownerDeps(this.config, this.stores));
      return { client, session, tunnel };
    } catch (error) {
      // Silence may be ssh's doing: it then knows better why than a request that got no answer.
      const reason = error instanceof KubeError && error.reason === 'kube_unreachable' ? await tunnel?.reason() : null;
      await this.closeCluster({ client, session, tunnel });
      if (reason === null || reason === undefined) throw error;
      throw new AppError('server_unreachable', tunnel?.error ?? 'The machine of the cluster could not be reached over SSH', { params: { reason } });
    }
  }

  private async closeCluster(cluster: { client: KubeClient | null; session: SshSession | null; tunnel: KubeTunnel | null }): Promise<void> {
    cluster.client?.close();
    await cluster.tunnel?.stop();
    await cluster.session?.closeMaster();
    cluster.session?.dispose();
  }

  /** The session to a server's machine: null for the local server; a cluster added by its kubeconfig has none. */
  private async session(serverId: string): Promise<SshSession | null> {
    const server = this.requireServer(serverId);
    if (server.kind !== 'kubernetes') return (await this.connection(serverId)).session;
    if (server.kubeInstall !== 'k3s') throw new AppError('bad_request', 'A cluster added by its kubeconfig has no machine to run commands on', { params: { reason: 'kubernetes' } });
    return (await this.cluster(serverId)).session;
  }

  /** Run a shell command on an SSH server's host. Returns null for the local server. */
  async shell(serverId: string, command: string, timeoutMs = 60_000): Promise<ProcessResult | null> {
    const session = await this.session(serverId);
    return session === null ? null : session.exec(command, { timeoutMs });
  }

  /** Like `shell`, feeding `stdin` to the command (text; binary payloads go base64-encoded). */
  async shellWithInput(serverId: string, command: string, stdin: string, timeoutMs = 60_000): Promise<ProcessResult | null> {
    const session = await this.session(serverId);
    return session === null ? null : session.exec(command, { timeoutMs, stdin });
  }

  /** Drop a cached connection (server edited, deleted or re-verified). */
  async invalidate(serverId: string): Promise<void> {
    const cluster = this.clusters.get(serverId);
    this.clusters.delete(serverId);
    const pending = this.connections.get(serverId);
    this.connections.delete(serverId);
    // One that never opened has taken itself down already.
    await cluster?.then((opened) => this.closeCluster(opened)).catch(() => undefined);
    if (pending === undefined) return;
    try {
      const connection = await pending;
      connection.docker.close();
      await connection.tunnel?.stop();
      await connection.session?.closeMaster();
      connection.session?.dispose();
    } catch {
      // The connection never opened; nothing to tear down.
    }
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.connections.keys(), ...this.clusters.keys()].map((serverId) => this.invalidate(serverId)));
  }
}
