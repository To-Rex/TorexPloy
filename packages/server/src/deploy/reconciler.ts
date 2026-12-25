/**
 * Converges what runs on each server with what the database says should run.
 *
 * Runs at boot, every minute, and immediately when Docker reports a relevant
 * container event. It:
 * - restarts containers of the active deployment that someone stopped;
 * - redeploys the active image when its containers are gone (self-healing);
 * - marks applications `crashed` while their containers restart in a loop,
 *   and `running` again once they are stable;
 * - removes debris: containers of failed, cancelled or interrupted
 *   deployments, and of applications that no longer exist;
 * - recreates missing database service containers.
 *
 * A cluster replaces its pods itself and sends the panel no events. It is
 * looked at every 15 seconds, and only what it cannot know is settled: an
 * application that should not run, a rollout the panel never finished, a
 * crash loop, and what no row names any more.
 */
import { emit, type Context } from '../context.ts';
import type { ContainerSummary, DockerClient } from '../docker/client.ts';
import { CHECK_ROLE, LABEL_APP, LABEL_DEPLOYMENT, LABEL_MANAGED, LABEL_ROLE, LABEL_SERVICE, LIVE_COPY_ROLE } from '../docker/naming.ts';
import { errorMessage } from '../lib/errors.ts';
import { eachLimit } from '../lib/pool.ts';
import type { ApplicationRecord, ServerRecord } from '../store/index.ts';
import { kubePull } from './deployer.ts';

/** Servers reconciled at once: each one's containers are inspected one by one, and a slow server must not delay the rest. */
const SERVER_CONCURRENCY = 8;
const CLUSTER_WATCH_MS = 15_000;
/** How often the pull Secrets of a cluster are compared with the registry logins they were made from. */
const PULL_REFRESH_MS = 60_000;
/** After a self-healing restart failed the next one waits this long: the same image would fail the same way. */
const HEAL_BACKOFF_MS = 10 * 60_000;

export class Reconciler {
  private readonly ctx: Context;
  /** The restart count every container had at the last pass, per server. */
  private readonly restartCounts = new Map<string, Map<string, number>>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly watchers = new Map<string, AbortController>();
  private readonly pending = new Map<string, NodeJS.Timeout>();
  /** When the pull Secrets of each cluster were last compared. */
  private readonly pullsAt = new Map<string, number>();

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  async reconcileAll(): Promise<void> {
    const ready = this.ctx.stores.servers.listAll().filter((server) => server.status === 'ready');
    for (const id of this.restartCounts.keys()) if (!ready.some((server) => server.id === id)) this.restartCounts.delete(id);
    await eachLimit(ready, SERVER_CONCURRENCY, (server) =>
      this.reconcileServer(server.id).catch((error) =>
        this.ctx.logger.warn('Reconcile failed', { serverId: server.id, error: errorMessage(error) }),
      ),
    );
  }

  reconcileServer(serverId: string): Promise<void> {
    const existing = this.inFlight.get(serverId);
    if (existing !== undefined) return existing;
    const run = this.run(serverId).finally(() => this.inFlight.delete(serverId));
    this.inFlight.set(serverId, run);
    return run;
  }

  private setAppStatus(app: ApplicationRecord, status: ApplicationRecord['status']): void {
    if (app.status === status) return;
    this.ctx.stores.applications.setStatus(app.id, status);
    emit(this.ctx, app.teamId, { type: 'application.updated', id: app.id, projectId: app.projectId, status });
    if (status === 'crashed') this.ctx.notifier.appCrashed(app);
  }

  private async run(serverId: string): Promise<void> {
    const { stores, deployer } = this.ctx;
    const server = stores.servers.get(serverId);
    if (server === undefined || server.status !== 'ready') return;
    if (server.kind === 'kubernetes') return this.runCluster(server);
    const docker = await this.ctx.connections.docker(serverId);
    const containers = await docker.listContainers({ label: [`${LABEL_MANAGED}=true`] });
    const byName = new Map(containers.map((container) => [container.Names[0]?.replace(/^\//, '') ?? '', container]));
    const restartCounts = this.restartCounts.get(serverId) ?? new Map<string, number>();
    this.restartCounts.set(serverId, restartCounts);

    // ------------------------------------------------------- applications
    const apps = stores.applications.listForServer(serverId);
    const appIds = new Set(apps.map((app) => app.id));
    for (const app of apps) {
      if (deployer.isRunning(app.id)) continue;
      const open = stores.deployments.listOpen().some((deployment) => deployment.applicationId === app.id);
      const active = app.activeDeploymentId === null ? undefined : stores.deployments.get(app.activeDeploymentId);

      if (app.kind === 'compose') {
        // Compose owns its containers (restart policies come from the file); the reconciler only reports their state.
        if (active === undefined || app.status === 'stopped' || open) continue;
        const stack = containers.filter((container) => container.Labels[LABEL_APP] === app.id && container.Labels[LABEL_ROLE] === 'compose');
        if (stack.length === 0) {
          this.setAppStatus(app, 'failed');
          continue;
        }
        let crashing = false;
        for (const container of stack) {
          const inspect = await docker.inspectContainer(container.Id);
          if (inspect === null) continue;
          const previous = restartCounts.get(container.Id);
          restartCounts.set(container.Id, inspect.RestartCount);
          const failedExit = !inspect.State.Running && inspect.State.ExitCode !== 0;
          if (inspect.State.Restarting || (previous !== undefined && inspect.RestartCount > previous) || failedExit) crashing = true;
        }
        this.setAppStatus(app, crashing ? 'crashed' : 'running');
        continue;
      }

      const keep = new Set(active?.containers ?? []);

      // Debris from deployments that are not active.
      for (const container of containers) {
        if (container.Labels[LABEL_APP] !== app.id || container.Labels[LABEL_ROLE] !== 'app') continue;
        const name = container.Names[0]?.replace(/^\//, '') ?? '';
        if (!keep.has(name) && !open) {
          await docker.removeContainer(container.Id, { force: true }).catch(() => undefined);
        }
      }

      if (active === undefined || app.status === 'stopped' || open) continue;
      const present = active.containers.map((name) => byName.get(name));
      if (present.some((container) => container === undefined)) {
        if (active.imageTag !== null && !active.imageRemoved) {
          this.ctx.logger.info('Self-healing: active containers missing, redeploying', { applicationId: app.id });
          deployer.enqueue({ app, trigger: 'restart', createdBy: null, imageTag: active.imageTag, sourceDeploymentId: active.id });
        } else {
          this.setAppStatus(app, 'failed');
        }
        continue;
      }

      let crashing = false;
      for (const container of present as ContainerSummary[]) {
        if (container.State === 'exited' || container.State === 'created') {
          // Stopped outside the platform (e.g. `docker stop`); the restart policy will not revive it.
          await docker.startContainer(container.Id).catch(() => undefined);
        }
        const inspect = await docker.inspectContainer(container.Id);
        if (inspect === null) continue;
        const previous = restartCounts.get(container.Id);
        restartCounts.set(container.Id, inspect.RestartCount);
        if (inspect.State.Restarting || (previous !== undefined && inspect.RestartCount > previous) || !inspect.State.Running) crashing = true;
      }
      this.setAppStatus(app, crashing ? 'crashed' : 'running');
    }

    // ------------------------------------------------------------ services
    const services = stores.services.listForServer(serverId);
    // A service that is being moved here has its container before it belongs here.
    const arriving = stores.servers.moves().filter((move) => move.toServerId === serverId).flatMap((move) => move.services);
    const serviceIds = new Set([...services.map((service) => service.id), ...arriving]);
    for (const service of services) {
      if (service.status === 'provisioning' || service.status === 'restarting' || this.ctx.services.isHeld(service)) continue;
      const container = byName.get(service.containerName);
      if (service.status === 'stopped') continue;
      if (container === undefined) {
        void this.ctx.services.provision(service.id);
        continue;
      }
      if (container.State === 'paused') await this.ctx.services.thaw(service, docker);
      if (container.State === 'exited' || container.State === 'created') await docker.startContainer(container.Id).catch(() => undefined);
      const inspect = await docker.inspectContainer(container.Id);
      const health = inspect?.State.Health?.Status;
      const status = health === 'unhealthy' || inspect?.State.Restarting ? 'failed' : health === 'starting' ? service.status : 'running';
      if (status !== service.status) {
        stores.services.setStatus(service.id, status, status === 'failed' ? 'The service is unhealthy or restarting' : null, status === 'failed' ? 'unhealthy' : null);
        emit(this.ctx, service.teamId, { type: 'service.updated', id: service.id, projectId: service.projectId, status });
      }
    }

    // --------------------------------------------- orphans of deleted resources
    for (const container of containers) {
      const role = container.Labels[LABEL_ROLE];
      const orphanApp = (role === 'app' || role === 'compose') && !appIds.has(container.Labels[LABEL_APP] ?? '');
      const orphanService = role === 'service' && !serviceIds.has(container.Labels[LABEL_SERVICE] ?? '');
      const finishedCron = role === 'cron' && container.State === 'exited' && Date.now() / 1000 - container.Created > 3_600;
      if (orphanApp || orphanService || finishedCron) await docker.removeContainer(container.Id, { force: true }).catch(() => undefined);
      if (role === CHECK_ROLE && Date.now() / 1000 - container.Created > 12 * 3_600) await docker.removeContainer(container.Id, { force: true, volumes: true }).catch(() => undefined);
      if (role === LIVE_COPY_ROLE) await this.ctx.liveCopies.sweep(serverId, docker, container).catch((error: unknown) => this.ctx.logger.debug('A live copy nobody asks for is still on a server', { serverId, error: errorMessage(error) }));
    }
    for (const id of restartCounts.keys()) if (!containers.some((container) => container.Id === id)) restartCounts.delete(id);

    await this.ctx.proxy.requestSync(serverId).catch((error) => this.ctx.logger.warn('Proxy sync failed', { serverId, error: errorMessage(error) }));
  }

  private async runCluster(server: ServerRecord): Promise<void> {
    const { stores, deployer, kube } = this.ctx;
    const serverId = server.id;
    const pulls = Date.now() - (this.pullsAt.get(serverId) ?? 0) >= PULL_REFRESH_MS;
    if (pulls) this.pullsAt.set(serverId, Date.now());
    const busy = (applicationId: string): boolean => deployer.isRunning(applicationId) || stores.deployments.listOpen().some((deployment) => deployment.applicationId === applicationId);

    for (const listed of stores.applications.listForServer(serverId)) {
      if (busy(listed.id)) {
        kube.pods.forget(listed.id);
        continue;
      }
      const state = await kube.pods.state(listed);
      // The answer took a moment: what the application is now decides, or a deployment that began meanwhile would be undone.
      const app = stores.applications.get(listed.id);
      if (app === undefined || app.serverId !== serverId || busy(app.id)) {
        kube.pods.forget(listed.id);
        continue;
      }
      const active = app.activeDeploymentId === null ? undefined : stores.deployments.get(app.activeDeploymentId);

      // Pods that start later (a new node, the autoscaler) pull with the Secret: a registry password that changed has to reach it.
      if (pulls && state.exists && active !== undefined && active.imageTag !== null) await kube.workloads.refreshPull(app, kubePull(stores, app.teamId, active.imageTag));

      if (app.status === 'stopped') {
        if (state.replicas > 0) await kube.workloads.scale(app, 0);
        continue;
      }
      if (active === undefined) {
        // Debris of a deployment that never became active.
        if (state.exists) await kube.workloads.remove(app);
        continue;
      }
      // Gone, or left in the middle of a rollout the panel did not see the end of: the active image is deployed again.
      if (!state.exists || state.deployment !== active.id) {
        const newest = stores.deployments.latestForApplication(app.id);
        const failedJustNow = newest !== undefined && newest.status === 'failed' && newest.trigger === 'restart' && newest.createdBy === null && Date.now() - Date.parse(newest.createdAt) < HEAL_BACKOFF_MS;
        if (active.imageTag === null || active.imageRemoved || failedJustNow) {
          this.setAppStatus(app, 'failed');
        } else {
          this.ctx.logger.info('Self-healing: the Deployment is missing or not the active one, redeploying', { applicationId: app.id });
          deployer.enqueue({ app, trigger: 'restart', createdBy: null, imageTag: active.imageTag, sourceDeploymentId: active.id });
        }
        continue;
      }
      if (state.replicas === 0) {
        // Scaled to nothing outside the platform (`kubectl scale`); the cluster calls a Deployment without pods available.
        await kube.workloads.scale(app, app.replicas);
        continue;
      }
      const down = state.unavailableSince !== null && Date.now() - Date.parse(state.unavailableSince) > (app.healthCheckTimeoutSec + 30) * 1000;
      this.setAppStatus(app, state.crashing || down ? 'crashed' : 'running');
    }

    // ------------------------------------------------ what no row names any more
    const found = await kube.workloads.found(server);
    for (const { appId, namespace } of found.apps) {
      // Deleted, or moved to another server.
      if (stores.applications.get(appId)?.serverId !== serverId) await kube.workloads.removeFound(server, namespace, appId);
    }
    for (const { projectId, namespace } of found.projects) {
      if (stores.projects.get(projectId) === undefined) await kube.workloads.removeNamespace(server, namespace);
    }

    await this.ctx.proxy.requestSync(serverId).catch((error) => this.ctx.logger.warn('Proxy sync failed', { serverId, error: errorMessage(error) }));
  }

  // --------------------------------------------------------------- events

  /** Follow Docker events for platform containers and reconcile promptly on crashes and restarts. A cluster is looked at on a timer instead. */
  watch(serverId: string): void {
    if (this.watchers.has(serverId)) return;
    const controller = new AbortController();
    this.watchers.set(serverId, controller);
    void (this.ctx.stores.servers.get(serverId)?.kind === 'kubernetes' ? this.poll(serverId, controller.signal) : this.follow(serverId, controller.signal));
  }

  unwatch(serverId: string): void {
    this.watchers.get(serverId)?.abort();
    this.watchers.delete(serverId);
  }

  stopAll(): void {
    for (const controller of this.watchers.values()) controller.abort();
    this.watchers.clear();
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }

  /** Ends by itself once the row is gone. */
  private async poll(serverId: string, signal: AbortSignal): Promise<void> {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, CLUSTER_WATCH_MS).unref());
      if (signal.aborted || this.ctx.stores.servers.get(serverId)?.kind !== 'kubernetes') return;
      // What a pass could not do is said by the pass every minute, not four times as often.
      await this.reconcileServer(serverId).catch(() => undefined);
    }
  }

  private async follow(serverId: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const server = this.ctx.stores.servers.get(serverId);
        if (server === undefined) return;
        if (server.status !== 'ready') {
          await new Promise((resolve) => setTimeout(resolve, 15_000));
          continue;
        }
        const docker: DockerClient = await this.ctx.connections.docker(serverId);
        const events = await docker.events({ type: ['container'], label: [`${LABEL_MANAGED}=true`], event: ['die', 'start', 'oom', 'health_status', 'destroy'] }, signal);
        for await (const event of events) {
          if (event.Actor.Attributes[LABEL_DEPLOYMENT] === undefined && event.Actor.Attributes[LABEL_SERVICE] === undefined) continue;
          this.schedule(serverId);
        }
      } catch {
        if (signal.aborted) return;
      }
      // Stream ended (daemon restart, network blip): reconnect after a pause.
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }

  /** Debounce bursts of events (a crash loop emits die/start pairs rapidly). */
  private schedule(serverId: string): void {
    if (this.pending.has(serverId)) return;
    this.pending.set(
      serverId,
      setTimeout(() => {
        this.pending.delete(serverId);
        void this.reconcileServer(serverId).catch(() => undefined);
      }, 3_000),
    );
  }
}
