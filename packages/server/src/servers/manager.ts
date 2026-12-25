/**
 * Server lifecycle: add, verify, bootstrap, monitor, remove.
 *
 * "Verify" is the one idempotent operation that takes a server from any state
 * to ready: it checks SSH (recording the host key on first contact), checks
 * Docker, creates the platform network and starts or repairs the proxy. It is
 * safe to run at any time — the dashboard's "Reconnect" button runs it.
 *
 * A Kubernetes cluster is a server too. What a cluster needs is `KubeClusters`'
 * to know; this class keeps the status of its row and decides when to call what.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { hostname } from 'node:os';
import type { AddKubeNodeInput, ServerAuthInput } from '@ploy/shared';
import { emit, type Context } from '../context.ts';
import { DockerUnavailableError } from '../docker/client.ts';
import { LABEL_MANAGED, PLATFORM_NETWORK } from '../docker/naming.ts';
import { canGenerateDomain, generateDomain } from '../domains/generate.ts';
import { parseKubeconfig } from '../kube/config.ts';
import { AppError, errorMessage, httpStatus, reasonOf } from '../lib/errors.ts';
import { newId } from '../lib/ids.ts';
import { eachLimit } from '../lib/pool.ts';
import { cpuBusyPercent, parseRemoteProbe, readLocalHost, REMOTE_PROBE, type CpuTimes, type HostReading } from '../metrics/host.ts';
import type { ServerRecord } from '../store/servers.ts';
import { describeSshFailure, generateKeyPair, importPrivateKey, SshError, SshKeyError, SshSession, sshFailureReason, type SshTarget } from './ssh.ts';

const REFRESH_CONCURRENCY = 8;
const PUBLIC_IP_ENDPOINTS = ['https://api.ipify.org', 'https://ifconfig.me/ip', 'https://icanhazip.com'];
/** Why a cluster row is in `error` when only a person can move it on: a kubeconfig to replace, k3s to install, a cluster to take over. */
const WAITS_FOR_PERSON = /^(kubeconfig_|k3s_|sudo_required$|kube_in_use$|kube_other_panel$)/;

type MachineInput = { name: string; host: string; port: number; username: string; auth: ServerAuthInput };

export class ServerManager {
  private readonly ctx: Context;
  private readonly verifying = new Map<string, Promise<ServerRecord>>();
  private readonly installing = new Map<string, Promise<{ ok: boolean; output: string }>>();
  private readonly lastCpu = new Map<string, CpuTimes>();

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  private setStatus(server: ServerRecord, status: ServerRecord['status'], message: string | null, reason: string | null = null): void {
    this.ctx.stores.servers.setStatus(server.id, status, message, reason);
    if (server.status !== status || server.statusMessage !== message) {
      emit(this.ctx, server.teamId, { type: 'server.updated', id: server.id, status });
    }
  }

  /**
   * Add an SSH server. With `key` auth the operator still has to authorize the
   * generated key by hand; a password or a pasted key leaves nothing to do, so
   * the server is verified right away (in the background: pulling the proxy can take a while).
   */
  async createSsh(teamId: string, input: MachineInput): Promise<ServerRecord> {
    const server = await this.createMachine(teamId, input, false);
    if (input.auth.method !== 'key') void this.verify(server.id).catch(() => undefined);
    return this.ctx.stores.servers.get(server.id)!;
  }

  /**
   * Add a cluster the panel installs itself: k3s on a machine reached exactly as an SSH server is. With a password
   * or a pasted key k3s is installed right away, in the background; with `key` the row waits like an SSH server.
   */
  async createK3s(teamId: string, input: MachineInput): Promise<ServerRecord> {
    const server = await this.createMachine(teamId, input, true);
    if (input.auth.method !== 'key') void this.installK3s(server.id).catch(() => undefined);
    return this.ctx.stores.servers.get(server.id)!;
  }

  /** Add a cluster somebody else runs, by its kubeconfig. It is verified right away, in the background. */
  createKube(teamId: string, input: { name: string; kubeconfig: string }): ServerRecord {
    this.checkKubeconfig(input.kubeconfig);
    const server = this.ctx.stores.servers.createKube({ teamId, name: input.name, sealedKubeconfig: this.ctx.secrets.seal(input.kubeconfig, 'kube') });
    void this.verify(server.id).catch(() => undefined);
    return this.ctx.stores.servers.get(server.id)!;
  }

  /** A new kubeconfig in place of the one a cluster was added with; the cluster is verified with it, in the background. */
  async setKubeconfig(server: ServerRecord, kubeconfig: string): Promise<void> {
    if (server.kind !== 'kubernetes' || server.kubeInstall !== null) throw new AppError('bad_request', 'Only a cluster added by its kubeconfig has one to replace');
    this.checkKubeconfig(kubeconfig);
    await this.ctx.connections.invalidate(server.id);
    this.ctx.stores.servers.setKubeconfig(server.id, this.ctx.secrets.seal(kubeconfig, 'kube'));
    void this.verify(server.id).catch(() => undefined);
  }

  /** A kubeconfig the platform can use, or a 422 on its field with the reason. */
  private checkKubeconfig(kubeconfig: string): void {
    try {
      parseKubeconfig(kubeconfig, { allowLocal: this.ctx.config.kubeAllowLocal });
    } catch (error) {
      if (!(error instanceof AppError) || error.params === undefined) throw error;
      throw new AppError('validation_failed', error.message, { params: error.params, issues: [{ path: 'kubeconfig', code: 'custom', message: error.message, params: error.params }] });
    }
  }

  private async createMachine(teamId: string, input: MachineInput, k3s: boolean): Promise<ServerRecord> {
    // Kubernetes needs a machine of its own: not one another row has, and no other row gets the machine of a cluster.
    const free = (fingerprint: string | null): void => {
      const taken = this.ctx.stores.servers.listAll().some((row) => (k3s || row.kubeInstall === 'k3s') && (row.host === input.host || (fingerprint !== null && row.hostKeyFingerprint === fingerprint)));
      if (taken) throw new AppError('conflict', 'This machine already belongs to another server. Kubernetes needs a machine of its own', { params: { reason: 'k3s_machine_in_use' } });
    };
    free(null);
    const id = newId('srv');
    const keys = input.auth.method === 'privateKey' ? await this.importKey(input.auth) : await generateKeyPair(this.keyComment(input.name));
    const learned =
      input.auth.method === 'password'
        ? await this.installKeyWithPassword({ serverId: id, host: input.host, port: input.port, username: input.username, hostKey: null }, input.auth.password, keys.publicKey, free)
        : null;
    return this.ctx.stores.servers[k3s ? 'createK3s' : 'createSsh']({
      id,
      teamId,
      name: input.name,
      host: input.host,
      port: input.port,
      username: input.username,
      sealedPrivateKey: this.ctx.secrets.seal(keys.privateKey, 'ssh'),
      publicKey: keys.publicKey,
      hostKey: learned?.hostKey ?? null,
      hostKeyFingerprint: learned?.fingerprint ?? null,
    });
  }

  /**
   * Change how the panel signs in to a server. A password installs the server's
   * existing public key; a pasted key replaces the pair; `key` generates a fresh
   * pair the operator must authorize by hand again.
   */
  async setCredentials(serverId: string, auth: ServerAuthInput): Promise<ServerRecord> {
    const { stores, secrets, connections } = this.ctx;
    const server = stores.servers.get(serverId);
    // The machine of a k3s cluster is signed in to like an SSH server.
    if (server === undefined || server.kind === 'local' || server.host === null) throw new AppError('bad_request', 'Only SSH servers have credentials');
    await connections.invalidate(server.id);
    if (auth.method === 'password') {
      let publicKey = server.sshPublicKey;
      if (publicKey === null) {
        const keys = await generateKeyPair(this.keyComment(server.name));
        stores.servers.setSshKey(server.id, secrets.seal(keys.privateKey, 'ssh'), keys.publicKey);
        publicKey = keys.publicKey;
      }
      const target = { serverId: server.id, host: server.host, port: server.port ?? 22, username: server.username ?? 'root', hostKey: server.hostKey };
      const learned = await this.installKeyWithPassword(target, auth.password, publicKey);
      if (learned !== null) stores.servers.setHostKey(server.id, learned.hostKey, learned.fingerprint);
    } else {
      const keys = auth.method === 'privateKey' ? await this.importKey(auth) : await generateKeyPair(this.keyComment(server.name));
      stores.servers.setSshKey(server.id, secrets.seal(keys.privateKey, 'ssh'), keys.publicKey);
    }
    if (auth.method === 'key') this.setStatus(server, 'pending', null);
    else void this.verify(server.id).catch(() => undefined);
    return stores.servers.get(server.id)!;
  }

  private keyComment(name: string): string {
    return `torexploy-${name.replace(/\s+/g, '-').toLowerCase()}`;
  }

  /** A pasted key, or a 422 on the field that is wrong with it. */
  private async importKey(auth: { privateKey: string; passphrase?: string }): Promise<{ privateKey: string; publicKey: string }> {
    try {
      return await importPrivateKey(auth.privateKey, auth.passphrase);
    } catch (error) {
      if (!(error instanceof SshKeyError)) throw error;
      const path = error.reason === 'ssh_key_passphrase' ? 'auth.passphrase' : 'auth.privateKey';
      throw new AppError('validation_failed', error.message, { issues: [{ path, code: 'custom', message: error.message, params: { reason: error.reason } }] });
    }
  }

  /**
   * One password session: record the host key when it is not known yet, then put
   * `publicKey` into authorized_keys. A rejected password is a validation error on
   * the password field; anything else (unreachable, host key changed) is a server error.
   * `seen` may refuse the machine by its host key, before anything is written there.
   */
  private async installKeyWithPassword(target: Omit<SshTarget, 'auth'>, password: string, publicKey: string, seen?: (fingerprint: string) => void): Promise<{ hostKey: string; fingerprint: string } | null> {
    const session = new SshSession({ ...target, auth: { kind: 'password', password } }, this.ctx.logger);
    try {
      const learned = target.hostKey === null ? await session.learnHostKey() : null;
      if (learned !== null) seen?.(learned.fingerprint);
      await session.installAuthorizedKey(publicKey);
      return learned;
    } catch (error) {
      if (error instanceof SshError && (error.reason === 'ssh_auth' || error.reason === 'ssh_password_disabled')) {
        throw new AppError('validation_failed', error.message, { issues: [{ path: 'auth.password', code: 'custom', message: error.message, params: { reason: error.reason } }] });
      }
      if (error instanceof SshError) throw new AppError('server_unreachable', error.message, { params: { reason: error.reason } });
      throw error;
    } finally {
      await session.closeMaster();
      session.dispose();
    }
  }

  /** Bring a server to `ready`. Concurrent calls for one server share a single run. */
  verify(serverId: string): Promise<ServerRecord> {
    const existing = this.verifying.get(serverId);
    if (existing !== undefined) return existing;
    // k3s is being installed there, which ends with a verification of its own.
    const installing = this.installing.get(serverId);
    if (installing !== undefined) return installing.then(() => this.ctx.stores.servers.get(serverId)!);
    const run = this.runVerify(serverId).finally(() => this.verifying.delete(serverId));
    this.verifying.set(serverId, run);
    return run;
  }

  private async runVerify(serverId: string): Promise<ServerRecord> {
    const { stores, connections, proxy } = this.ctx;
    const server = stores.servers.get(serverId);
    if (server === undefined) throw new AppError('not_found', 'Server not found', { params: { resource: 'server' } });
    this.setStatus(server, 'connecting', null);

    try {
      if (server.kind === 'kubernetes') {
        await this.ctx.kube.clusters.verify(server);
        if (stores.servers.get(server.id)?.publicIp !== server.publicIp) this.renameGenerated(server.id);
        await this.nowReady(server.id);
        // A cluster sends the panel no events: its applications are looked at on a timer.
        this.ctx.reconciler.watch(server.id);
        return stores.servers.get(server.id)!;
      }
      if (server.kind === 'ssh') {
        const session = connections.sessionFor(server);
        try {
          if (server.hostKey === null) {
            const learned = await session.learnHostKey();
            stores.servers.setHostKey(server.id, learned.hostKey, learned.fingerprint);
          }
          const probe = await session.exec('command -v docker >/dev/null 2>&1 && docker info --format "{{.ServerVersion}}" 2>&1 || echo __NO_DOCKER__', { timeoutMs: 30_000 });
          if (probe.code !== 0) throw new AppError('server_unreachable', describeSshFailure(probe), { params: { reason: sshFailureReason(probe) } });
          if (probe.stdout.includes('__NO_DOCKER__')) {
            throw new AppError('docker_unavailable', 'Docker is not installed on this server. Use “Install Docker”, or install it manually.', { params: { reason: 'docker_missing' } });
          }
          if (/permission denied/i.test(probe.stdout)) {
            throw new AppError('docker_unavailable', `User ${server.username} cannot access Docker. Add it to the docker group or connect as root.`, { params: { reason: 'docker_permission' } });
          }
        } finally {
          await session.closeMaster();
          session.dispose();
        }
      }

      await connections.invalidate(server.id);
      const docker = await connections.docker(server.id);
      const version = await docker.negotiate();
      await this.ctx.panelStandby.fence(docker);
      const info = await docker.info();
      stores.servers.setDockerInfo(server.id, {
        version: version.Version,
        apiVersion: version.ApiVersion,
        os: info.OperatingSystem,
        arch: info.Architecture,
        cpus: info.NCPU,
        memoryBytes: info.MemTotal,
      });

      await docker.ensureNetwork(PLATFORM_NETWORK, { [LABEL_MANAGED]: 'true' });
      if (server.kind === 'local') await this.attachSelf();
      await proxy.ensureProxy(server.id);

      if (server.publicIp === null) stores.servers.setPublicIp(server.id, await this.detectPublicIp(server));
      await this.nowReady(server.id);
    } catch (error) {
      const message =
        error instanceof DockerUnavailableError
          ? server.kind === 'local'
            ? `Docker is not reachable at ${this.ctx.config.dockerSocket}. Mount the Docker socket into the control-plane container.`
            : error.message
          : errorMessage(error);
      const reason = error instanceof SshError ? error.reason : reasonOf(error);
      const row = stores.servers.get(server.id);
      // Deleted while it was being verified: there is nothing left to say it about.
      if (row === undefined) return server;
      this.setStatus(row, 'error', message, reason);
      this.ctx.logger.warn('Server verification failed', { serverId, error: message, reason });
    }
    return stores.servers.get(server.id) ?? server;
  }

  /** The server answers and has its proxy: it is `ready`, and what waited for it goes on. */
  private async nowReady(serverId: string): Promise<void> {
    const row = this.ctx.stores.servers.get(serverId);
    if (row === undefined) return;
    this.setStatus(row, 'ready', null);
    await this.ctx.proxy.requestSync(serverId).catch((error) => this.ctx.logger.warn('Initial proxy sync failed', { serverId, error: errorMessage(error) }));
    // Anything that was waiting on this server can run now.
    this.ctx.deployer.tick();
    void this.ctx.reconciler.reconcileServer(serverId).catch(() => undefined);
  }

  /**
   * When the control plane runs as a container, join the platform network so
   * the proxy can reach the dashboard by name. A no-op outside Docker.
   */
  private async attachSelf(): Promise<void> {
    const local = this.ctx.stores.servers.getLocal();
    if (local === undefined) return;
    const docker = await this.ctx.connections.docker(local.id);
    const self = await docker.inspectContainer(hostname());
    if (self === null) return;
    const alias = this.ctx.config.controlUpstream.split(':')[0]!;
    if (self.NetworkSettings.Networks[PLATFORM_NETWORK] === undefined) await docker.connectNetwork(PLATFORM_NETWORK, self.Id, [alias]);
  }

  private async detectPublicIp(server: ServerRecord): Promise<string | null> {
    if (server.kind === 'ssh' && server.host !== null) {
      if (isIP(server.host) !== 0) return server.host;
      try {
        return (await lookup(server.host, { family: 4 })).address;
      } catch {
        return null;
      }
    }
    for (const endpoint of PUBLIC_IP_ENDPOINTS) {
      try {
        const response = await fetch(endpoint, { signal: AbortSignal.timeout(4_000) });
        const text = (await response.text()).trim();
        if (response.ok && isIP(text) !== 0) return text;
      } catch {
        // try the next endpoint
      }
    }
    return null;
  }

  /** Create the shared local server on first boot and verify it. */
  async bootstrapLocal(): Promise<void> {
    if (this.ctx.stores.servers.getLocal() === undefined) this.ctx.stores.servers.ensureLocal(process.env.PLOY_SERVER_NAME?.trim() || 'main');
    await this.verify(this.ctx.stores.servers.getLocal()!.id);
  }

  /** Install Docker on an SSH server with the official convenience script (root or passwordless sudo). */
  async installDocker(serverId: string): Promise<{ ok: boolean; output: string }> {
    const server = this.ctx.stores.servers.get(serverId);
    if (server === undefined || server.kind !== 'ssh') throw new AppError('bad_request', 'Only SSH servers can be provisioned');
    const session = this.ctx.connections.sessionFor(server);
    try {
      if (server.hostKey === null) {
        const learned = await session.learnHostKey();
        this.ctx.stores.servers.setHostKey(server.id, learned.hostKey, learned.fingerprint);
      }
      const script = 'set -e; SUDO=""; if [ "$(id -u)" != "0" ]; then SUDO="sudo -n"; fi; curl -fsSL https://get.docker.com | $SUDO sh; $SUDO systemctl enable --now docker >/dev/null 2>&1 || true; if [ -n "$SUDO" ]; then $SUDO usermod -aG docker "$(id -un)"; fi';
      const result = await session.exec(script, { timeoutMs: 15 * 60_000 });
      return { ok: result.code === 0, output: `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-40).join('\n') };
    } finally {
      await session.closeMaster();
      session.dispose();
    }
  }

  /**
   * Install k3s on the machine of a cluster row, then bring the cluster to `ready`: verifying never installs
   * anything. Concurrent calls for one machine share a single run.
   */
  installK3s(serverId: string): Promise<{ ok: boolean; output: string }> {
    const existing = this.installing.get(serverId);
    if (existing !== undefined) return existing;
    const run = this.runInstall(serverId).finally(() => this.installing.delete(serverId));
    this.installing.set(serverId, run);
    return run;
  }

  private async runInstall(serverId: string): Promise<{ ok: boolean; output: string }> {
    const server = this.ctx.stores.servers.get(serverId);
    if (server === undefined) throw new AppError('not_found', 'Server not found', { params: { resource: 'server' } });
    // A verification that runs reads the same machine: it ends first.
    await this.verifying.get(serverId)?.catch(() => undefined);
    const result = await this.ctx.kube.clusters.install(server);
    if (result.ok) await this.runVerify(serverId);
    return result;
  }

  /**
   * Make a cluster that carries another panel's mark this row's, and verify it: for a panel restored on a new
   * machine. A cluster that cannot be written to leaves the row in `error` with the reason, as a verification does.
   */
  async takeOver(server: ServerRecord): Promise<ServerRecord> {
    if (server.kind !== 'kubernetes') throw new AppError('bad_request', 'Only a Kubernetes cluster can be taken over');
    try {
      await this.ctx.kube.clusters.takeOver(server);
    } catch (error) {
      this.setStatus(server, 'error', errorMessage(error), reasonOf(error));
      return this.ctx.stores.servers.get(server.id)!;
    }
    return this.verify(server.id);
  }

  private requireK3s(server: ServerRecord, ready = true): void {
    if (server.kubeInstall !== 'k3s') throw new AppError('bad_request', 'Only a cluster the platform installed itself has nodes to add and remove', { params: { reason: 'kubernetes' } });
    if (ready && server.status !== 'ready') throw new AppError('bad_request', 'The cluster is not ready', { params: { reason: 'server_not_ready' } });
  }

  /**
   * Join one more machine to a k3s cluster. Every node pulls images by itself, so the cluster needs its registry
   * first. A machine or a cluster that does not answer is an answer with a reason, like any other refusal.
   */
  async addNode(server: ServerRecord, input: AddKubeNodeInput): Promise<{ ok: boolean; reason: string | null; output: string }> {
    this.requireK3s(server);
    if (server.registryId === null) throw new AppError('bad_request', 'Choose where the images of this cluster go first: a second node cannot get them any other way', { params: { reason: 'kube_registry_missing' } });
    try {
      return await this.ctx.kube.clusters.addNode(server, input);
    } catch (error) {
      if (!(error instanceof AppError) || httpStatus(error) < 500) throw error;
      return { ok: false, reason: reasonOf(error), output: error.message };
    }
  }

  async removeNode(server: ServerRecord, name: string): Promise<void> {
    // Also from a cluster that is not ready: a dead machine may be the very reason it is not.
    this.requireK3s(server, false);
    await this.ctx.kube.clusters.removeNode(server, name);
  }

  /** A cluster's public address set by hand; null goes back to what the cluster reports. What spells the address follows at once. */
  async setAddress(server: ServerRecord, address: string | null): Promise<void> {
    this.ctx.stores.servers.setKubeAddress(server.id, address);
    const row = this.ctx.stores.servers.get(server.id)!;
    // A cluster that is not ready takes it up when it is verified; one that does not answer, at the next look.
    if (row.status === 'ready') await this.observe(row).catch(() => undefined);
  }

  /** Reads a ready cluster again; generated names and the proxy follow a new address, credentials that end are renewed. */
  private async observe(server: ServerRecord): Promise<void> {
    const seen = await this.ctx.kube.clusters.observe(server);
    if (seen.addressChanged) {
      this.renameGenerated(server.id);
      void this.ctx.proxy.requestSync(server.id).catch((error: unknown) => this.ctx.logger.warn('Proxy sync failed', { serverId: server.id, error: errorMessage(error) }));
    }
    if (seen.expiring) void this.verify(server.id).catch(() => undefined);
  }

  /** A generated sslip name spells the address of its server: with a new address it is made again, as after a failover. */
  private renameGenerated(serverId: string): void {
    const { stores } = this.ctx;
    // Without an address to spell, the names stay as they are until there is one.
    if (!canGenerateDomain(this.ctx, serverId)) return;
    for (const app of stores.applications.listForServer(serverId)) {
      for (const domain of stores.domains.listForApplication(app.id)) {
        if (!domain.isGenerated || !domain.host.endsWith('.sslip.io')) continue;
        stores.domains.delete(domain.id);
        // The first part of such a name is `<label>-<id6>`: a preview keeps the label it was given.
        generateDomain(this.ctx, app, stores.projects.get(app.projectId)!, { label: domain.host.split('.')[0]!.slice(0, -7) });
      }
    }
  }

  /** A cluster row at boot or at a periodic look that only a person can move on: a key to authorize, or what `WAITS_FOR_PERSON` names. */
  waitsForPerson(server: ServerRecord): boolean {
    if (server.kubeInstall === 'k3s' && server.hostKey === null) return true;
    return server.status === 'error' && WAITS_FOR_PERSON.test(server.statusReason ?? '');
  }

  /** Periodic liveness: a ready server that stops answering goes offline, and comes back by itself. */
  async refresh(): Promise<void> {
    // Several at once: a server that does not answer costs its whole ping timeout, and the others must not wait for it.
    await eachLimit(this.ctx.stores.servers.listAll(), REFRESH_CONCURRENCY, async (server) => {
      if (server.status === 'pending' || server.status === 'connecting') return;
      if (server.status === 'error' && server.hostKey === null && server.kind === 'ssh') return;
      if (server.kind === 'kubernetes') return this.refreshCluster(server);
      let alive = false;
      try {
        const docker = await this.ctx.connections.docker(server.id);
        alive = await docker.ping();
        if (alive) await this.ctx.panelStandby.fence(docker).catch((error: unknown) => this.ctx.logger.warn('Could not look for another panel', { serverId: server.id, error: errorMessage(error) }));
      } catch {
        alive = false;
      }
      if (alive && server.status !== 'ready') this.recover(server);
      else if (!alive) await this.lost(server);
      else if (this.ctx.stores.servers.get(server.id)?.status === 'ready') this.ctx.stores.servers.setStatus(server.id, 'ready', null);
    });
  }

  /** A server that answers and is not `ready` is verified; one that was offline is announced as back. */
  private recover(server: ServerRecord): void {
    const wasOffline = server.status === 'offline';
    void this.verify(server.id)
      .then((verified) => {
        if (wasOffline && verified.status === 'ready') this.ctx.notifier.serverRecovered(verified);
      })
      .catch(() => undefined);
  }

  private async lost(server: ServerRecord): Promise<void> {
    if (this.verifying.has(server.id)) return; // it has just opened a connection of its own
    // Whatever its state: the next attempt starts over a new connection, so a broken one cannot keep a server away.
    await this.ctx.connections.invalidate(server.id);
    if (server.status !== 'ready') return;
    this.setStatus(server, 'offline', 'The server stopped responding', 'not_responding');
    this.ctx.notifier.serverOffline(server, null);
  }

  /** The same look at a cluster: its API in place of the Docker ping, and whose it is in place of the fence. */
  private async refreshCluster(server: ServerRecord): Promise<void> {
    const { stores, connections, logger } = this.ctx;
    if (this.waitsForPerson(server)) return;
    let alive: 'yes' | 'no' | 'unauthorized';
    try {
      alive = await this.ctx.kube.clusters.alive(server);
    } catch (error) {
      // It carries somebody else's mark now: nothing is written there until a person decides.
      await connections.invalidate(server.id);
      this.setStatus(server, 'error', errorMessage(error), reasonOf(error));
      return;
    }
    if (alive === 'no') return this.lost(server);
    if (alive === 'unauthorized' && server.kubeInstall === null) {
      if (this.verifying.has(server.id)) return;
      await connections.invalidate(server.id);
      // Not `offline`: the cluster is there, and only a new kubeconfig brings it back.
      this.setStatus(server, 'error', 'The cluster did not accept the credentials', 'kube_unauthorized');
      return;
    }
    // For a k3s row whose credentials ended too: verifying reads them from its machine again.
    if (alive === 'unauthorized' || server.status !== 'ready') return this.recover(server);
    // Read again: a verification that failed while the cluster was asked keeps its verdict.
    if (stores.servers.get(server.id)?.status !== 'ready') return;
    stores.servers.setStatus(server.id, 'ready', null);
    await this.observe(server).catch((error: unknown) => logger.debug('Could not look at the cluster', { serverId: server.id, error: errorMessage(error) }));
  }

  async hostReading(server: ServerRecord): Promise<{ cpu: number; reading: HostReading } | null> {
    let reading: HostReading | null;
    if (server.kind === 'local') {
      reading = await readLocalHost(this.ctx.config.hostProc, this.ctx.config.dataDir);
    } else if (server.kind === 'kubernetes' && server.kubeInstall === null) {
      // No machine to ask: what the nodes use, summed.
      reading = await this.ctx.kube.clusters.hostReading(server);
    } else {
      const result = await this.ctx.connections.shell(server.id, REMOTE_PROBE, 20_000);
      reading = result !== null && result.code === 0 ? parseRemoteProbe(result.stdout) : null;
    }
    if (reading === null) return null;
    const previous = this.lastCpu.get(server.id);
    if (reading.cpu !== null) this.lastCpu.set(server.id, reading.cpu);
    const cpu = previous !== undefined && reading.cpu !== null ? cpuBusyPercent(previous, reading.cpu) : 0;
    return { cpu, reading };
  }

  /** Answers whether what the platform put on the server is gone with it: false for a cluster that was left as it is. */
  async remove(server: ServerRecord): Promise<boolean> {
    const usage = this.ctx.stores.servers.usage(server.id);
    if (usage.applications > 0 || usage.services > 0) {
      throw new AppError('conflict', 'Move or delete the applications and databases on this server first', { params: { reason: 'in_use' } });
    }
    if (server.kind === 'local') throw new AppError('bad_request', 'The control-plane host cannot be removed');
    // With the server goes the way to clean up there; one that is dead must still be removable.
    await this.ctx.panelStandby.leave(server.id).catch((error: unknown) => this.ctx.logger.warn('The standby panel is still on the server', { serverId: server.id, error: errorMessage(error) }));
    await this.ctx.liveCopies.leave(server.id).catch((error: unknown) => this.ctx.logger.warn('Live copies are still on the server', { serverId: server.id, error: errorMessage(error) }));
    // Nothing is written to a cluster that is not `ready`: it may not be this row's.
    const cleaned = server.kind !== 'kubernetes' || (server.status === 'ready' && (await this.ctx.kube.clusters.cleanup(server)));
    await this.ctx.connections.invalidate(server.id);
    this.ctx.stores.servers.delete(server.id);
    return cleaned;
  }
}
