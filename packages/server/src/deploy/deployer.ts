/**
 * The deployment pipeline and its queue.
 *
 *   QUEUED → FETCH → BUILD → START → HEALTH → SWITCH → DRAIN → SUCCEEDED
 *
 * Zero downtime is structural: new containers start beside the old ones,
 * must pass a real health check from the proxy's network position, and only
 * then does the proxy configuration switch — atomically — to them. Any
 * failure before the switch leaves the running version untouched; a failure
 * while switching restores the previous route. Old containers keep serving
 * in-flight requests for a drain period before they are stopped gracefully.
 *
 * The queue is the `deployments` table itself (`status = 'queued'`), so it
 * survives restarts. One deployment runs per application at a time; overall
 * concurrency follows the platform's build-concurrency setting. A newer
 * queued deployment supersedes older queued ones for the same application.
 *
 * On a Kubernetes cluster the stages are the same up to the image; the
 * rollout is then the cluster's own (`kube/workloads.ts`): it replaces the
 * pods while the old ones serve, and the previous version is put back when
 * the new one does not get ready.
 */
import { mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { DOCKER_HUB, imageRegistryHost, isTerminalDeployment, type DeploymentTrigger } from '@ploy/shared';
import { buildWorkDir, checkout, cloneUrl } from '../build/git.ts';
import { runBuild, settingsOf, type DeployPlan } from '../build/index.ts';
import { emit, type Context } from '../context.ts';
import type { DockerClient, ImageInspect } from '../docker/client.ts';
import { cliAuths, dockerConfigKey, registryAuthHeader } from '../docker/registry.ts';
import {
  appContainer,
  appPrefix,
  imageRepository,
  imageTag as makeImageTag,
  idPart,
  LABEL_APP,
  LABEL_DEPLOYMENT,
  LABEL_MANAGED,
  LABEL_PROJECT,
  LABEL_ROLE,
  LABEL_TEAM,
  projectNetwork,
} from '../docker/naming.ts';
import { kubeDisks, kubeName } from '../kube/names.ts';
import type { KubePull } from '../kube/workloads.ts';
import { AppError, errorMessage, reasonOf } from '../lib/errors.ts';
import { DEFAULT_APP_PORT } from '../proxy/manager.ts';
import type { ApplicationRecord, DeploymentRecord, ServerRecord, Stores, UploadInfo, VolumeRecord } from '../store/index.ts';
import { builderFor, clusterBuilder, deliverImage, moveImage } from './build-server.ts';
import { resolveAppEnv, withPlatformEnv } from './env.ts';
import { LogWriter, logPath, removeLog } from './logs.ts';
import { humanBytes, removeUploads, unpackUpload, uploadPath } from './uploads.ts';

/** Capabilities kept for application containers: Docker's default set minus NET_RAW, MKNOD, AUDIT_WRITE and SETFCAP. */
export const APP_CAPABILITIES = ['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'SETGID', 'SETUID', 'SETPCAP', 'NET_BIND_SERVICE', 'SYS_CHROOT'];

const HISTORY_LIMIT = 50;
export const WORKER_STABILITY_MS = 10_000;
export const PROBE_INTERVAL_MS = 2_000;
export const STOP_TIMEOUT_SEC = 30;
/** The longest a deployment waits for the databases the application is linked to. */
const SERVICE_WAIT_MS = 5 * 60_000;
/** How long `stop` and `destroy` wait for a cancelled deployment to leave its cluster as it was; the reconciler finishes what a slower one leaves. */
const CANCEL_WAIT_MS = 60_000;

export interface EnqueueInput {
  app: ApplicationRecord;
  trigger: DeploymentTrigger;
  createdBy: string | null;
  commitSha?: string | null;
  commitMessage?: string | null;
  commitAuthor?: string | null;
  /** Deploy an existing image instead of building (rollback, redeploy, restart). */
  imageTag?: string | null;
  sourceDeploymentId?: string | null;
  clearCache?: boolean;
  /** Upload sources: the archive to build (the application's current one when left out). */
  upload?: UploadInfo | null;
}

export interface ContainerSpecInput {
  app: ApplicationRecord;
  deploymentId: string;
  replica: number;
  image: string;
  env: Record<string, string>;
  port: number | null;
  volumes: VolumeRecord[];
  /** Overrides the image's command (only when the user set one and the image did not bake it in). */
  command: string | null;
  /** The image starts its own init as process 1 (see `bringsOwnInit`), so Docker's is left out. */
  ownInit?: boolean;
}

/**
 * s6-overlay images (every linuxserver.io image among them) start with `/init`, which refuses to run unless it is
 * process 1: under Docker's own init they exit at once with "can only run as pid 1". A start command replaces the
 * entrypoint, so then Docker's init is wanted again, unless the command itself ends by handing over to `/init`.
 */
export const bringsOwnInit = (image: ImageInspect | null, command: string | null): boolean =>
  command === null
    ? [image?.Config.Entrypoint?.[0], image?.Config.Cmd?.[0]].some((first) => /^\/+init$/.test(first ?? ''))
    : /(^|[\s;&|])exec \/init$/.test(command.trim());

/** The Engine API create body for one application replica. Pure, so it is unit-tested directly. */
export function appContainerSpec(input: ContainerSpecInput): Record<string, unknown> {
  const { app } = input;
  const network = projectNetwork(app.projectId);
  return {
    Image: input.image,
    Env: Object.entries(input.env).map(([key, value]) => `${key}=${value}`),
    Labels: {
      [LABEL_MANAGED]: 'true',
      [LABEL_ROLE]: 'app',
      [LABEL_APP]: app.id,
      [LABEL_DEPLOYMENT]: input.deploymentId,
      [LABEL_PROJECT]: app.projectId,
      [LABEL_TEAM]: app.teamId,
    },
    ...(input.command === null ? {} : { Cmd: ['sh', '-c', input.command], Entrypoint: [] }),
    ...(input.port === null ? {} : { ExposedPorts: { [`${input.port}/tcp`]: {} } }),
    StopTimeout: STOP_TIMEOUT_SEC,
    HostConfig: {
      RestartPolicy: { Name: 'unless-stopped' },
      Init: input.ownInit !== true,
      ...(app.memoryLimitMb === null ? {} : { Memory: app.memoryLimitMb * 1024 * 1024, MemorySwap: app.memoryLimitMb * 1024 * 1024 }),
      ...(app.cpuLimit === null ? {} : { NanoCpus: Math.round(app.cpuLimit * 1e9) }),
      PidsLimit: 4096,
      CapDrop: ['ALL'],
      CapAdd: APP_CAPABILITIES,
      SecurityOpt: ['no-new-privileges:true'],
      LogConfig: { Type: 'json-file', Config: { 'max-size': '20m', 'max-file': '5' } },
      Mounts: input.volumes.map((volume) => ({ Type: 'volume', Source: volume.dockerVolume, Target: volume.mountPath })),
      NetworkMode: network,
    },
    NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [app.slug] } } },
  };
}

/** The first port an image says it listens on. */
function exposedPort(image: ImageInspect | null): number | undefined {
  return Object.keys(image?.Config.ExposedPorts ?? {})
    .map((key) => Number(key.split('/')[0]))
    .find((port) => Number.isInteger(port) && port > 0);
}

/** An image's repository as Docker lists it in `RepoDigests`: without tag or digest, and on Docker Hub without the host and `library/`. */
function repositoryOf(reference: string): string {
  const name = reference.replace(/@.*$/, '').replace(/:[^/]*$/, '');
  return imageRegistryHost(name) === DOCKER_HUB ? name.replace(/^[^/]*[.:][^/]*\//, '').replace(/^library\//, '') : name;
}

/** What a cluster signs in with to pull an image: the team's login for the registry the image is in, when it stored one. */
export function kubePull(stores: Stores, teamId: string, image: string): KubePull | null {
  const registry = stores.registries.forImage(teamId, image);
  return registry === undefined ? null : { serverAddress: dockerConfigKey(registry.serverAddress), username: registry.username, password: registry.password };
}

/** Nothing is written to a cluster whose row is not ready: it may not answer, or belong to another panel. */
function requireReady(server: ServerRecord): void {
  if (server.status !== 'ready') throw new AppError('server_unreachable', `Server ${server.name} is not ready${server.statusMessage ? `: ${server.statusMessage}` : ''}`);
}

class Cancelled extends Error {
  override name = 'Cancelled';
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Cancelled('Cancelled'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Cancelled('Cancelled'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Cancelled('Cancelled');
}

export class Deployer {
  private readonly ctx: Context;
  /** applicationId → running deployment. */
  private readonly running = new Map<string, { deploymentId: string; controller: AbortController }>();
  private stopped = false;

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  // ------------------------------------------------------------------ queue

  isRunning(applicationId: string): boolean {
    return this.running.has(applicationId);
  }

  enqueue(input: EnqueueInput): DeploymentRecord {
    const { stores } = this.ctx;
    const { app } = input;
    // Upload sources build the archive pinned here, so an archive uploaded while this waits in the queue never changes what it builds.
    const upload = input.upload ?? (app.sourceType === 'upload' && input.imageTag == null ? app.upload : null);
    if (app.sourceType === 'upload') {
      if (input.imageTag == null && upload === null) throw new AppError('nothing_to_deploy', 'Upload a folder or a zip archive first', { params: { reason: 'no_upload' } });
    } else if (app.sourceType !== 'image' && app.sourceType !== 'raw' && input.imageTag == null && cloneUrl(app).length === 0) {
      throw new AppError('nothing_to_deploy', 'Application has no source configured');
    }

    // Older queued deployments of this app are superseded: only the newest intent matters.
    for (const open of stores.deployments.listOpen()) {
      if (open.applicationId === app.id && open.status === 'queued') {
        stores.deployments.finish(open.id, 'cancelled', 'Superseded by a newer deployment', 'superseded');
        this.emitDeployment(open.id);
      }
    }

    const deployment = stores.deployments.create({
      application: app,
      trigger: input.trigger,
      createdBy: input.createdBy,
      commitSha: input.commitSha ?? null,
      commitMessage: input.commitMessage ?? null,
      commitAuthor: input.commitAuthor ?? null,
      imageTag: input.imageTag ?? null,
      sourceDeploymentId: input.sourceDeploymentId ?? null,
      options: input.clearCache === true ? { clearCache: true } : {},
      upload,
    });
    if (!this.running.has(app.id)) this.setAppStatus(app.id, 'queued');
    this.emitDeployment(deployment.id);
    queueMicrotask(() => this.tick());
    return deployment;
  }

  /** Cancel a queued or running deployment. */
  cancel(deploymentId: string): boolean {
    const { stores } = this.ctx;
    const deployment = stores.deployments.get(deploymentId);
    if (deployment === undefined || isTerminalDeployment(deployment.status)) return false;
    const running = this.running.get(deployment.applicationId);
    if (running?.deploymentId === deploymentId) {
      running.controller.abort();
      return true;
    }
    stores.deployments.finish(deploymentId, 'cancelled', 'Cancelled before it started', 'cancelled');
    this.restoreAppStatus(deployment.applicationId);
    this.emitDeployment(deploymentId);
    return true;
  }

  /** Start queued deployments while capacity allows. */
  tick(): void {
    if (this.stopped) return;
    const capacity = this.ctx.stores.settings.platform().buildConcurrency;
    for (const deployment of this.ctx.stores.deployments.listOpen()) {
      if (this.running.size >= capacity) break;
      if (deployment.status !== 'queued' || this.running.has(deployment.applicationId)) continue;
      const controller = new AbortController();
      this.running.set(deployment.applicationId, { deploymentId: deployment.id, controller });
      void this.execute(deployment, controller).catch((error) => {
        this.ctx.logger.error('Deployment crashed unexpectedly', { deploymentId: deployment.id, error });
      });
    }
  }

  /**
   * Called once at boot: anything that was mid-flight when the process died
   * is marked failed (its containers are cleaned up by the reconciler), and
   * the queue resumes.
   */
  recover(): void {
    const { stores } = this.ctx;
    for (const deployment of stores.deployments.listOpen()) {
      if (deployment.status === 'queued') continue;
      stores.deployments.finish(deployment.id, 'failed', 'Interrupted: the control plane restarted during this deployment', 'interrupted');
      this.restoreAppStatus(deployment.applicationId);
    }
    this.tick();
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    for (const { controller } of this.running.values()) controller.abort();
    const deadline = Date.now() + 15_000;
    while (this.running.size > 0 && Date.now() < deadline) await sleep(100);
  }

  // --------------------------------------------------------------- helpers

  private setAppStatus(applicationId: string, status: ApplicationRecord['status']): void {
    const app = this.ctx.stores.applications.get(applicationId);
    if (app === undefined || app.status === status) return;
    this.ctx.stores.applications.setStatus(applicationId, status);
    emit(this.ctx, app.teamId, { type: 'application.updated', id: app.id, projectId: app.projectId, status });
  }

  /** After a deployment ends without succeeding: reflect what is actually serving. */
  private restoreAppStatus(applicationId: string): void {
    const app = this.ctx.stores.applications.get(applicationId);
    if (app === undefined) return;
    if (app.status === 'stopped') return;
    this.setAppStatus(applicationId, app.activeDeploymentId !== null ? 'running' : 'failed');
  }

  private emitDeployment(deploymentId: string): void {
    const deployment = this.ctx.stores.deployments.get(deploymentId);
    if (deployment === undefined) return;
    emit(this.ctx, deployment.teamId, {
      type: 'deployment.updated',
      id: deployment.id,
      applicationId: deployment.applicationId,
      projectId: deployment.projectId,
      status: deployment.status,
    });
  }

  /** Mirror the outcome onto the commit on GitHub, GitLab or Bitbucket (check mark / cross next to the commit). */
  private reportCommitStatus(deploymentId: string): void {
    const deployment = this.ctx.stores.deployments.get(deploymentId);
    const app = deployment === undefined ? undefined : this.ctx.stores.applications.get(deployment.applicationId);
    if (deployment === undefined || app === undefined || deployment.commitSha === null) return;
    if (deployment.trigger !== 'push' && deployment.trigger !== 'manual') return;
    const state = deployment.status === 'succeeded' ? 'success' : deployment.status === 'cancelled' ? 'error' : 'failure';
    this.ctx.gitProviders.reportCommit(app, deployment.commitSha, state, deployment.id);
  }

  /** The cluster an application runs on; undefined on a Docker server. */
  private clusterOf(app: ApplicationRecord): ServerRecord | undefined {
    const server = this.ctx.stores.servers.get(app.serverId);
    return server?.kind === 'kubernetes' ? server : undefined;
  }

  /** A cancelled deployment still puts the previous version back on its cluster; what scales or removes next waits for that, or it would be undone. */
  private async cancelledEnded(applicationId: string): Promise<void> {
    const deadline = Date.now() + CANCEL_WAIT_MS;
    while (this.running.get(applicationId)?.controller.signal.aborted === true && Date.now() < deadline) await sleep(100);
  }

  private async containerTail(docker: DockerClient, name: string, lines = 40): Promise<string> {
    try {
      const stream = await docker.containerLogs(name, { follow: false, tail: lines });
      let text = '';
      for await (const chunk of stream as AsyncIterable<{ text: string }>) text += chunk.text;
      return text.trim();
    } catch {
      return '';
    }
  }

  private async removeContainers(docker: DockerClient, names: string[]): Promise<void> {
    await Promise.all(names.map((name) => docker.removeContainer(name, { force: true }).catch(() => undefined)));
  }

  private async stopAndRemove(docker: DockerClient, names: string[]): Promise<void> {
    await Promise.all(
      names.map(async (name) => {
        await docker.stopContainer(name, STOP_TIMEOUT_SEC).catch(() => undefined);
        await docker.removeContainer(name, { force: true }).catch(() => undefined);
      }),
    );
  }

  // -------------------------------------------------------------- pipeline

  private async execute(queued: DeploymentRecord, controller: AbortController): Promise<void> {
    const { stores, config, connections, proxy } = this.ctx;
    const signal = controller.signal;
    const log = await LogWriter.open(logPath(config.dataDir, 'deployments', queued.id), queued.id, this.ctx.bus);
    const workDir = buildWorkDir(config.dataDir, queued.id);
    const scratchDir = `${workDir}.ploy`;

    let app = stores.applications.get(queued.applicationId);
    let docker: DockerClient | null = null;
    let started: string[] = [];
    let switched = false;
    let stoppedPrevious = false;
    let builtImage: string | null = null;
    let failed: (() => void) | undefined;
    const previous = app?.activeDeploymentId == null ? undefined : stores.deployments.get(app.activeDeploymentId);

    try {
      if (app === undefined) throw new AppError('not_found', 'Application was deleted');
      stores.deployments.markStarted(queued.id);
      this.setAppStatus(app.id, 'building');
      this.emitDeployment(queued.id);

      const server = stores.servers.get(app.serverId);
      if (server === undefined || server.status !== 'ready') {
        throw new AppError('server_unreachable', `Server ${server?.name ?? app.serverId} is not ready${server?.statusMessage ? `: ${server.statusMessage}` : ''}`);
      }
      log.info(`Deployment ${queued.id} · ${queued.trigger} · ${app.name} on ${server.name}`);
      if (server.kind === 'kubernetes') {
        await this.deployToCluster(app, server, queued, previous, log, workDir, scratchDir, signal);
        return;
      }
      docker = await connections.docker(app.serverId);

      if (app.kind === 'compose') {
        const { containers } = await this.ctx.compose.deploy({ app, deployment: queued, docker, log, signal });
        throwIfAborted(signal);
        log.stage('switch', 'Routing traffic to the stack');
        stores.deployments.setContainers(queued.id, containers, null);
        stores.applications.setActiveDeployment(app.id, queued.id);
        try {
          await proxy.requestSync(app.serverId);
        } catch (error) {
          throw new AppError('proxy_error', `Could not update routing: ${errorMessage(error)}`);
        }
        stores.deployments.finish(queued.id, 'succeeded');
        this.setAppStatus(app.id, 'running');
        this.emitDeployment(queued.id);
        this.ctx.notifier.deploymentFinished(queued.id);
        log.info(`✓ Deployed in ${Math.round((Date.now() - Date.parse(stores.deployments.get(queued.id)!.startedAt!)) / 1000)}s`);
        return;
      }

      // ---------------------------------------------------------- image
      let image: string;
      let plan: DeployPlan | null = null;
      if (queued.imageTag !== null) {
        image = queued.imageTag;
        if ((await docker.inspectImage(image)) === null) {
          throw new AppError('nothing_to_deploy', `Image ${image} is no longer available on ${server.name}; deploy from source instead`);
        }
        log.stage('build', `Reusing image ${image} — no build needed`);
      } else if (app.sourceType === 'image') {
        await this.pullSource(app, docker, log, signal);
        image = makeImageTag(app, queued.id);
        // Pin the exact pulled image so a later rollback is not affected by the tag moving upstream.
        await docker.tagImage(app.image!, imageRepository(app), idPart(queued.id));
        stores.deployments.setImage(queued.id, image, null);
        builtImage = image;
      } else {
        ({ image, plan } = await this.buildFromSource(app, queued, docker, log, workDir, scratchDir, signal));
        builtImage = image;
      }
      throwIfAborted(signal);
      app = stores.applications.get(app.id)!;

      // -------------------------------------------------------- prepare
      stores.deployments.setStatus(queued.id, 'deploying');
      this.setAppStatus(app.id, 'deploying');
      this.emitDeployment(queued.id);

      const inspected = await docker.inspectImage(image);
      const { env, port, command } = this.runtime(app, queued, plan, exposedPort(inspected), log);
      const ownInit = bringsOwnInit(inspected, command);

      const network = projectNetwork(app.projectId);
      await docker.ensureNetwork(network, { [LABEL_MANAGED]: 'true', [LABEL_PROJECT]: app.projectId });
      // The proxy must sit on the project network before it can health-check or route.
      if ((await docker.inspectContainer('ploy-proxy')) === null) await proxy.ensureProxy(app.serverId);
      await docker.connectNetwork(network, 'ploy-proxy');
      const volumes = stores.volumes.listForApplication(app.id);
      for (const volume of volumes) await docker.ensureVolume(volume.dockerVolume, { [LABEL_MANAGED]: 'true', [LABEL_APP]: app.id });
      await this.adoptVolumes(docker, image, inspected, volumes, queued.id);
      if (volumes.length > 0 && app.replicas > 1) log.info('Note: replicas share the same volumes; make sure the app supports concurrent access');

      // Recreate strategy: the old version stops first (brief downtime, exclusive volume access).
      if (app.strategy === 'recreate' && previous !== undefined && previous.containers.length > 0) {
        log.info(`Stopping ${previous.containers.length} running container(s) first (recreate strategy)`);
        await Promise.all(previous.containers.map((name) => docker!.stopContainer(name, STOP_TIMEOUT_SEC)));
        stoppedPrevious = true;
      }

      await this.waitForServices(app, log, signal);

      // ---------------------------------------------------------- start
      log.stage('start', `Starting ${app.replicas} replica(s)${port === null ? '' : ` on port ${port}`}`);
      for (let replica = 0; replica < app.replicas; replica += 1) {
        throwIfAborted(signal);
        const name = appContainer(app, queued.id, replica);
        await docker.removeContainer(name, { force: true }); // leftover from an interrupted attempt
        await docker.createContainer(name, appContainerSpec({ app, deploymentId: queued.id, replica, image, env, port, volumes, command, ownInit }));
        started.push(name);
        await docker.startContainer(name);
      }
      stores.deployments.setContainers(queued.id, started, port);

      // --------------------------------------------------------- health
      await this.waitHealthy(app, docker, started, port, log, signal);
      throwIfAborted(signal);

      // --------------------------------------------------------- switch
      log.stage('switch', 'Switching traffic to the new deployment');
      stores.applications.setActiveDeployment(app.id, queued.id);
      switched = true;
      try {
        await proxy.requestSync(app.serverId);
      } catch (error) {
        throw new AppError('proxy_error', `Could not switch traffic: ${errorMessage(error)}`);
      }
      if (stores.domains.listForApplication(app.id).length > 0) log.info('✓ Traffic switched to the new deployment');
      stores.deployments.finish(queued.id, 'succeeded');
      this.setAppStatus(app.id, 'running');
      this.emitDeployment(queued.id);
      this.ctx.notifier.deploymentFinished(queued.id);
      // A preview announces its address on the pull request; that never affects the deployment.
      if (app.parentApplicationId !== null) void this.ctx.previews.commentDeployed(app.id, queued.id).catch(() => undefined);

      // ---------------------------------------------------------- drain
      if (previous !== undefined && previous.containers.length > 0) {
        log.stage('drain', 'Retiring the previous deployment');
        if (!stoppedPrevious && config.drainMs > 0) {
          log.info(`Draining the previous deployment for ${Math.round(config.drainMs / 1000)}s`);
          await sleep(config.drainMs);
        }
        await this.stopAndRemove(docker, previous.containers);
        log.info('Previous deployment stopped');
      }
      log.info(`✓ Deployed in ${Math.round((Date.now() - Date.parse(stores.deployments.get(queued.id)!.startedAt!)) / 1000)}s`);
      await this.afterSuccess(app, docker).catch((error) => log.error(`Cleanup warning: ${errorMessage(error)}`));
    } catch (error) {
      const cancelled = error instanceof Cancelled || signal.aborted;
      const message = cancelled ? 'Cancelled' : errorMessage(error);
      log.error(cancelled ? '✗ Deployment cancelled' : `✗ ${message}`);

      if (docker !== null && app !== undefined) {
        if (switched) {
          // The route may already point at the new containers; put the previous deployment back first.
          stores.applications.setActiveDeployment(app.id, previous?.id ?? null);
          await proxy.requestSync(app.serverId).catch(() => undefined);
        }
        await this.removeContainers(docker, started);
        if (stoppedPrevious && previous !== undefined) {
          log.info('Restarting the previous deployment');
          await Promise.all(previous.containers.map((name) => docker!.startContainer(name).catch(() => undefined)));
        }
        if (builtImage !== null) {
          await docker.removeImage(builtImage).catch(() => undefined);
          stores.deployments.markImageRemoved(queued.id);
        }
      }
      const current = stores.deployments.get(queued.id);
      if (current !== undefined && !isTerminalDeployment(current.status)) {
        stores.deployments.finish(queued.id, cancelled ? 'cancelled' : 'failed', message, cancelled ? 'cancelled' : reasonOf(error));
      }
      if (app !== undefined) this.restoreAppStatus(app.id);
      this.emitDeployment(queued.id);
      if (!cancelled) {
        // The message waits for the explanation, when one is made, so that both arrive as one.
        const settled = queued.id;
        failed = () => void this.ctx.ai.explainFailure(settled).then(() => this.ctx.notifier.deploymentFinished(settled));
      }
    } finally {
      this.reportCommitStatus(queued.id);
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
      await log.close();
      failed?.();
      this.running.delete(queued.applicationId);
      this.tick();
    }
  }

  /**
   * The pipeline on a cluster. The image comes from a Docker that pulls or builds for it (a reused one needs none),
   * and the rollout is the cluster's own: old pods serve until new ones are ready, and a failure or a cancel has
   * put the previous version back by the time `workloads.deploy` throws.
   */
  private async deployToCluster(
    queuedApp: ApplicationRecord,
    server: ServerRecord,
    queued: DeploymentRecord,
    previous: DeploymentRecord | undefined,
    log: LogWriter,
    workDir: string,
    scratchDir: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { stores, connections, proxy, kube } = this.ctx;
    if (queuedApp.kind === 'compose') throw new AppError('bad_request', 'A Compose stack runs on a Docker server, not on a Kubernetes cluster', { params: { reason: 'kubernetes' } });

    // ------------------------------------------------------------ image
    let image: string;
    let plan: DeployPlan | null = null;
    /** Set for an image the panel built: its pods go to nodes of that architecture. */
    let arch: string | null = null;
    let exposed: number | undefined;
    if (queued.imageTag !== null) {
      image = queued.imageTag;
      log.stage('build', `Reusing image ${image} — no build needed`);
      arch = await kube.workloads.archOf(queuedApp, image);
      // No Docker holds the image to ask: the port it ran on before stands in for the one it names.
      exposed = (queued.sourceDeploymentId === null ? undefined : stores.deployments.get(queued.sourceDeploymentId)?.port) ?? undefined;
    } else if (queuedApp.sourceType === 'image') {
      const builder = await connections.docker(clusterBuilder(this.ctx, server, queuedApp).id);
      // An image with no variant for the builder's processor may have one for the nodes: they pull it by its name, unpinned.
      await this.pullSource(queuedApp, builder, log, signal).catch((error: unknown) => {
        if (!/no matching manifest|no match for platform/i.test(errorMessage(error))) throw error;
        log.info(`${queuedApp.image} has no variant for the processor of the build server; the nodes of the cluster pull it by its name`);
      });
      const pulled = await builder.inspectImage(queuedApp.image!);
      // The digest pins the exact pulled image, so a later rollback is not affected by the tag moving upstream. The builder
      // may hold the same content from other repositories: only the entry of this one is the application's.
      image = pulled?.RepoDigests?.find((entry) => repositoryOf(entry) === repositoryOf(queuedApp.image!)) ?? queuedApp.image!;
      if (image !== queuedApp.image) log.info(`Pinned to ${image}`);
      exposed = exposedPort(pulled);
      stores.deployments.setImage(queued.id, image, null);
    } else {
      const result = await this.buildFromSource(queuedApp, queued, null, log, workDir, scratchDir, signal);
      ({ image, plan } = result);
      arch = result.built?.Architecture ?? null;
      exposed = exposedPort(result.built);
    }
    throwIfAborted(signal);
    const app = stores.applications.get(queuedApp.id)!;

    // ---------------------------------------------------------- rollout
    stores.deployments.setStatus(queued.id, 'deploying');
    this.setAppStatus(app.id, 'deploying');
    this.emitDeployment(queued.id);

    const { env, port, command } = this.runtime(app, queued, plan, exposed, log);
    const pull = kubePull(stores, app.teamId, image);
    if (pull !== null) log.mask([pull.password]);
    log.stage('start', `Starting ${app.replicas} replica(s)${port === null ? '' : ` on port ${port}`}`);
    let applied = false;
    // A pull that fails here does not mark the deployment the image came from as gone: a time-out, a rate limit and a node
    // without network fail the same way, and it must stay possible to restart or roll back to it.
    await kube.workloads.deploy({
      server,
      app,
      teamId: app.teamId,
      deploymentId: queued.id,
      image,
      port,
      env,
      command: command === null ? null : ['sh', '-c', command],
      arch,
      pull,
      disks: kubeDisks(stores, app),
      activeDeploymentId: previous?.id ?? null,
      activePort: previous?.port ?? null,
      activePull: previous?.imageTag == null ? null : kubePull(stores, app.teamId, previous.imageTag),
      log: (line) => {
        log.info(line);
        if (applied) return;
        // Its first line says what was applied; from there on the cluster is waited for.
        applied = true;
        const path = app.healthCheckPath;
        log.stage('health', port === null ? `Waiting ${WORKER_STABILITY_MS / 1000}s to confirm the worker stays up` : path === null ? `Waiting for the app to accept connections on port ${port}` : `Health check: GET ${path} on port ${port}`);
      },
      signal,
    });

    // ----------------------------------------------------------- switch
    // The new version serves from here on, so nothing below may fail the deployment: no abort check, and no error that leaves.
    stores.deployments.setContainers(queued.id, [kubeName(app)], port);
    log.stage('switch', 'Switching traffic to the new deployment');
    stores.applications.setActiveDeployment(app.id, queued.id);
    try {
      await proxy.requestSync(app.serverId);
      if (stores.domains.listForApplication(app.id).length > 0) log.info('✓ Traffic switched to the new deployment');
    } catch (error) {
      // The Service the routes lead to keeps its name, and the reconciler syncs again.
      log.error(`Routing warning: ${errorMessage(error)}`);
    }
    stores.deployments.finish(queued.id, 'succeeded');
    this.setAppStatus(app.id, 'running');
    this.emitDeployment(queued.id);
    this.ctx.notifier.deploymentFinished(queued.id);
    if (app.parentApplicationId !== null) void this.ctx.previews.commentDeployed(app.id, queued.id).catch(() => undefined);
    if (previous !== undefined) log.stage('drain', 'Nothing to retire: the cluster stopped the previous pods as the new ones became ready');
    log.info(`✓ Deployed in ${Math.round((Date.now() - Date.parse(stores.deployments.get(queued.id)!.startedAt!)) / 1000)}s`);
    try {
      // Each deployment has its environment in a Secret of its own; the one that runs and the one before it keep theirs.
      await kube.workloads.pruneSecrets(app, [queued.id, ...(previous === undefined ? [] : [previous.id])]);
      await this.pruneHistory(app);
    } catch (error) {
      log.error(`Cleanup warning: ${errorMessage(error)}`);
    }
  }

  /** FETCH for image sources. A private image pulls with the team's login for its registry, when one is stored. */
  private async pullSource(app: ApplicationRecord, docker: DockerClient, log: LogWriter, signal: AbortSignal): Promise<void> {
    const registry = this.ctx.stores.registries.forImage(app.teamId, app.image!);
    log.stage('fetch', `Pulling ${app.image}${registry === undefined ? '' : ` (signed in to ${registry.serverAddress} as ${registry.username})`}`);
    if (registry !== undefined) log.mask([registry.password]);
    try {
      await docker.pullImage(app.image!, (line) => log.write(line, 'stdout'), registry === undefined ? undefined : registryAuthHeader(registry), signal);
    } catch (error) {
      if (signal.aborted) throw error;
      throw new AppError('bad_request', `Could not pull ${app.image}: ${errorMessage(error)}`, { params: { reason: 'pull_failed' } });
    }
  }

  /** What a deployment runs with, wherever it runs: the environment, the port (`exposed` is the one the image names) and the command that overrides the image's. */
  private runtime(app: ApplicationRecord, queued: DeploymentRecord, plan: DeployPlan | null, exposed: number | undefined, log: LogWriter): { env: Record<string, string>; port: number | null; command: string | null } {
    const { stores } = this.ctx;
    const resolved = resolveAppEnv(stores, app);
    log.mask(resolved.secrets);
    const userPort = resolved.env.PORT === undefined ? null : Number(resolved.env.PORT);
    const port =
      app.kind === 'worker'
        ? null
        : (app.port ?? (userPort !== null && Number.isInteger(userPort) ? userPort : null) ?? plan?.defaultPort ?? exposed ?? DEFAULT_APP_PORT);
    const primaryDomain = stores.domains.listForApplication(app.id).find((domain) => !domain.isGenerated) ?? stores.domains.listForApplication(app.id)[0];
    const env = withPlatformEnv(resolved.env, {
      ...(port === null ? {} : { PORT: String(port) }),
      HOST: '0.0.0.0',
      // The instance time zone, unless the app sets its own TZ. Running containers keep theirs until the next deploy.
      TZ: stores.settings.timezone(),
      PLOY_APP: app.slug,
      PLOY_DEPLOYMENT_ID: queued.id,
      ...(primaryDomain === undefined ? {} : { PLOY_PUBLIC_URL: `${primaryDomain.https ? 'https' : 'http'}://${primaryDomain.host}` }),
      ...(stores.deployments.get(queued.id)?.commitSha ? { PLOY_GIT_COMMIT_SHA: stores.deployments.get(queued.id)!.commitSha! } : {}),
    });
    return { env, port, command: app.startCommand !== null && (plan === null || plan.mode === 'dockerfile') ? app.startCommand : null };
  }

  private async buildFromSource(
    app: ApplicationRecord,
    deployment: DeploymentRecord,
    /** The Docker of the application's server; null for a cluster, which has none and always gets a builder. */
    docker: DockerClient | null,
    log: LogWriter,
    workDir: string,
    scratchDir: string,
    signal: AbortSignal,
  ): Promise<{ image: string; plan: DeployPlan; built: ImageInspect | null }> {
    const { stores, config } = this.ctx;
    // An archive pinned on the deployment is what gets built, whatever the application's source: an upload
    // application's own archive, or a repository's sources as TorexAi edited them.
    if (app.sourceType === 'upload' || deployment.upload !== null) await this.unpackSource(app, deployment, log, workDir);
    else await this.fetchSource(app, deployment, log, workDir, signal);
    throwIfAborted(signal);

    const contextDir = app.rootDirectory.length > 0 ? join(workDir, app.rootDirectory) : workDir;
    const image = makeImageTag(app, deployment.id);
    const resolved = resolveAppEnv(stores, app);
    log.mask(resolved.secrets);
    // `FROM` and builder images may be private: the build signs in to the team's registries.
    const registries = stores.registries.listForTeam(app.teamId);
    log.mask(registries.map((registry) => registry.password));
    stores.deployments.setStatus(deployment.id, 'building');
    const builder = await builderFor(this.ctx, app, log);
    const { plan, durationMs } = await runBuild({
      settings: settingsOf(app),
      dockerHost: (builder ?? docker)!.dockerHost,
      contextDir,
      scratchDir,
      imageTag: image,
      applicationId: app.id,
      deploymentId: deployment.id,
      buildEnv: resolved.env,
      registryAuths: cliAuths(registries),
      noCache: deployment.options.clearCache === true,
      timeoutMs: config.buildTimeoutMs,
      signal,
      onPlan: (planned) => {
        log.stage('build', `Build plan: ${planned.label}`);
        if (planned.dockerfile !== null) {
          log.info('Generated Dockerfile:');
          for (const line of planned.dockerfile.split('\n')) log.write(`  ${line}`, 'stdout');
        }
        log.info(`Building ${image}${deployment.options.clearCache === true ? ' (without cache)' : ''}`);
      },
      onOutput: (line) => log.write(line, 'stdout'),
    });
    log.info(`✓ Built in ${(durationMs / 1000).toFixed(1)}s`);
    const cluster = this.clusterOf(app);
    if (cluster !== undefined && builder !== null) {
      // What the cluster has to know of the image is read before it leaves the builder.
      const built = await builder.inspectImage(image);
      const reference = await deliverImage(this.ctx, { image, from: builder, cluster, log, signal });
      stores.deployments.setImage(deployment.id, reference, durationMs);
      return { image: reference, plan, built };
    }
    if (builder !== null && docker !== null) await moveImage(this.ctx, { image, from: builder, to: docker, serverId: app.serverId, log, signal });
    stores.deployments.setImage(deployment.id, image, durationMs);
    return { image, plan, built: null };
  }

  /** FETCH for repository sources: a shallow checkout of the branch head or the pushed commit. */
  private async fetchSource(app: ApplicationRecord, deployment: DeploymentRecord, log: LogWriter, workDir: string, signal: AbortSignal): Promise<void> {
    const { stores, secrets } = this.ctx;
    const branch = app.branch ?? 'main';
    const access = await this.ctx.gitProviders.access(app);
    log.stage('fetch', `Cloning ${app.repository ?? access.url} (${branch}${deployment.commitSha ? ` @ ${deployment.commitSha.slice(0, 7)}` : ''})`);
    if (access.secrets.length > 0) log.mask(access.secrets);
    await mkdir(workDir, { recursive: true });
    const commit = await checkout({
      url: access.url,
      branch,
      commitSha: deployment.commitSha,
      workDir,
      httpAuth: access.httpAuth,
      deployKey: app.deployKey === null ? null : secrets.open(app.deployKey, 'ssh'),
      timeoutMs: 5 * 60_000,
      signal,
      onOutput: (line) => log.write(line, 'stdout'),
    });
    stores.deployments.setCommit(deployment.id, { ...commit, branch });
    this.emitDeployment(deployment.id);
    log.info(`Commit ${commit.sha.slice(0, 7)} — ${commit.message} (${commit.author})`);
    this.ctx.gitProviders.reportCommit(app, commit.sha, 'pending', deployment.id);
  }

  /** FETCH for upload sources: the archive pinned on the deployment (else the application's current one) is unpacked. */
  private async unpackSource(app: ApplicationRecord, deployment: DeploymentRecord, log: LogWriter, workDir: string): Promise<void> {
    const upload = deployment.upload ?? app.upload;
    if (upload === null) throw new AppError('nothing_to_deploy', 'Upload a folder or a zip archive first', { params: { reason: 'no_upload' } });
    const archive = uploadPath(this.ctx.config.dataDir, app.id, upload.id);
    log.stage('fetch', `Unpacking ${upload.name} (${upload.files} files, ${humanBytes(upload.size)} compressed)`);
    if ((await stat(archive).catch(() => null)) === null) {
      throw new AppError('nothing_to_deploy', `The uploaded archive ${upload.name} is no longer on the control plane; upload it again`, { params: { reason: 'upload_missing' } });
    }
    await rm(workDir, { recursive: true, force: true });
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const result = await unpackUpload(archive, workDir);
    if (result.unwrapped !== null) log.info(`The archive holds a single folder "${result.unwrapped}"; its contents are the project root`);
    log.info(`✓ ${result.files} files (${humanBytes(result.bytes)})${result.skipped > 0 ? `, ${result.skipped} skipped (symlinks and system files)` : ''}`);
  }

  /**
   * An image that runs as its own user cannot write to a new disk: Docker makes the disk root's, unless the image has a
   * directory at that path to copy the owner from. So a disk that is still empty and root's is handed to the image's
   * user. A numbered user needs no image of its own, so the proxy's image does it (the application's may have no shell);
   * a named one is known only to the application's image, whose own `chown` then does it, when it has one.
   */
  private async adoptVolumes(docker: DockerClient, image: string, inspected: ImageInspect | null, volumes: VolumeRecord[], deploymentId: string): Promise<void> {
    const user = inspected?.Config.User ?? '';
    if (volumes.length === 0 || user === '' || /^(0|root)(:|$)/.test(user)) return;
    const name = `ploy-own-${idPart(deploymentId, 12)}`;
    const helper = /^\d+(:\d+)?$/.test(user) ? this.ctx.config.proxyImage : image;
    // Mounted where no image has anything, so that nothing of the helper's is copied into the disk.
    const mounts = volumes.map((volume, index) => ({ Type: 'volume', Source: volume.dockerVolume, Target: `/ploy-own/${index}` }));
    try {
      await docker.removeContainer(name, { force: true });
      await docker.createContainer(name, {
        Image: helper,
        User: '0',
        Entrypoint: ['sh', '-c'],
        Cmd: ['for d; do [ "$(stat -c %u "$d")" = 0 ] && [ -z "$(ls -A "$d")" ] && chown "$OWNER" "$d"; done; true', 'sh', ...mounts.map((mount) => mount.Target)],
        Env: [`OWNER=${user}`],
        Labels: { [LABEL_MANAGED]: 'true' },
        HostConfig: { NetworkMode: 'none', CapDrop: ['ALL'], CapAdd: ['CHOWN'], Mounts: mounts },
      });
      await docker.startContainer(name);
      await docker.waitContainer(name, AbortSignal.timeout(60_000));
    } catch {
      // No shell in the image, or no `chown`: the application then reports itself what it cannot write.
    } finally {
      await docker.removeContainer(name, { force: true }).catch(() => undefined);
    }
  }

  /**
   * Databases the application is linked to may still be coming up (a template creates them in the same request), and an
   * application that gives up on its first refused connection would fail for nothing. Only a service on its way up is
   * waited for: one that is stopped or failed stays so, and the application says itself what it cannot reach.
   */
  private async waitForServices(app: ApplicationRecord, log: LogWriter, signal: AbortSignal): Promise<void> {
    const { stores } = this.ctx;
    const starting = () =>
      stores.links
        .listForApplication(app.id)
        .map((link) => stores.services.get(link.serviceId))
        .filter((service) => service?.status === 'provisioning' || service?.status === 'restarting');
    if (starting().length === 0) return;
    log.info(`Waiting for ${starting().map((service) => service!.name).join(', ')} to be ready`);
    // The service gives up on its own health check sooner than this; the limit only guards against a stuck record.
    const deadline = Date.now() + SERVICE_WAIT_MS;
    while (starting().length > 0 && Date.now() < deadline) await sleep(500, signal);
  }

  private async waitHealthy(
    app: ApplicationRecord,
    docker: DockerClient,
    containers: string[],
    port: number | null,
    log: LogWriter,
    signal: AbortSignal,
  ): Promise<void> {
    const crashCheck = async (name: string): Promise<void> => {
      const inspect = await docker.inspectContainer(name);
      if (inspect === null) throw new AppError('bad_request', `Container ${name} disappeared`);
      if (!inspect.State.Running || inspect.RestartCount > 0 || inspect.State.Restarting) {
        const tail = await this.containerTail(docker, name);
        if (tail.length > 0) {
          log.error('Application output:');
          for (const line of tail.split('\n')) log.write(`  ${line}`, 'stderr');
        }
        const reason = inspect.State.OOMKilled
          ? `ran out of memory${app.memoryLimitMb === null ? '' : ` (limit ${app.memoryLimitMb} MB)`}`
          : `exited with code ${inspect.State.ExitCode}`;
        throw new AppError('bad_request', `The application ${reason} during startup`, { params: { reason: inspect.State.OOMKilled ? 'oom' : 'crash' } });
      }
    };

    if (app.kind === 'worker' || port === null) {
      log.stage('health', `Waiting ${WORKER_STABILITY_MS / 1000}s to confirm the worker stays up`);
      await sleep(WORKER_STABILITY_MS, signal);
      for (const name of containers) await crashCheck(name);
      log.info('✓ Worker is running');
      return;
    }

    const path = app.healthCheckPath;
    log.stage('health', path === null ? `Waiting for the app to accept connections on port ${port}` : `Health check: GET ${path} on port ${port}`);
    const deadline = Date.now() + app.healthCheckTimeoutSec * 1000;
    const pending = new Set(containers);
    let attempt = 0;
    let lastDetail = '';
    while (pending.size > 0) {
      throwIfAborted(signal);
      for (const name of [...pending]) {
        await crashCheck(name);
        const result = await this.ctx.proxy.probe(app.serverId, `${name}:${port}`, path);
        if (result.healthy) {
          pending.delete(name);
          log.info(`✓ ${name} is healthy (${result.detail})`);
        } else {
          lastDetail = result.detail;
        }
      }
      if (pending.size === 0) break;
      if (Date.now() > deadline) {
        const name = [...pending][0]!;
        const tail = await this.containerTail(docker, name);
        if (tail.length > 0) {
          log.error('Application output:');
          for (const line of tail.split('\n')) log.write(`  ${line}`, 'stderr');
        }
        throw new AppError('bad_request', `Health check timed out after ${app.healthCheckTimeoutSec}s (${lastDetail}). Is the app listening on 0.0.0.0:${port}?`, {
          params: { reason: 'health_timeout' },
        });
      }
      if (attempt % 5 === 4) log.info(`  still waiting… (${lastDetail})`);
      attempt += 1;
      await sleep(PROBE_INTERVAL_MS, signal);
    }
  }

  /** Image retention and history pruning after a successful deployment. */
  private async afterSuccess(app: ApplicationRecord, docker: DockerClient): Promise<void> {
    const { stores } = this.ctx;
    const keep = stores.settings.platform().imageRetention;
    const current = stores.applications.get(app.id);
    let kept = 0;
    for (const deployment of stores.deployments.listWithImages(app.id)) {
      if (deployment.id === current?.activeDeploymentId || kept < keep) {
        kept += 1;
        continue;
      }
      if (deployment.imageTag !== null && deployment.imageTag.startsWith(`${imageRepository(app)}:`)) {
        await docker.removeImage(deployment.imageTag).catch(() => false);
      }
      stores.deployments.markImageRemoved(deployment.id);
    }
    await this.pruneHistory(app);
  }

  private async pruneHistory(app: ApplicationRecord): Promise<void> {
    const { stores, config } = this.ctx;
    const current = stores.applications.get(app.id);
    const pruned = stores.deployments.pruneHistory(app.id, HISTORY_LIMIT, current?.activeDeploymentId ? [current.activeDeploymentId] : []);
    for (const id of pruned) await removeLog(logPath(config.dataDir, 'deployments', id));
  }

  // ------------------------------------------------------- app operations

  /** Stop serving: containers are stopped (kept for a fast start) and the proxy shows the unavailable page. On a cluster the pods go, and the Deployment stays at zero. */
  async stop(app: ApplicationRecord): Promise<void> {
    const cluster = this.clusterOf(app);
    if (cluster !== undefined) await this.cancelledEnded(app.id);
    if (this.running.has(app.id)) throw new AppError('deployment_in_progress', 'A deployment is in progress');
    if (app.kind === 'compose') {
      this.setAppStatus(app.id, 'stopped');
      await this.ctx.proxy.requestSync(app.serverId).catch(() => undefined);
      await this.ctx.compose.stop(app);
      return;
    }
    if (cluster !== undefined) {
      requireReady(cluster);
      this.setAppStatus(app.id, 'stopped');
      await this.ctx.proxy.requestSync(app.serverId).catch(() => undefined);
      await this.ctx.kube.workloads.scale(app, 0);
      return;
    }
    const docker = await this.ctx.connections.docker(app.serverId);
    const active = app.activeDeploymentId === null ? undefined : this.ctx.stores.deployments.get(app.activeDeploymentId);
    this.setAppStatus(app.id, 'stopped');
    await this.ctx.proxy.requestSync(app.serverId).catch(() => undefined);
    if (active !== undefined) await Promise.all(active.containers.map((name) => docker.stopContainer(name, STOP_TIMEOUT_SEC)));
  }

  /** Start a stopped application from its active deployment, or redeploy it if its containers are gone. */
  async start(app: ApplicationRecord, userId: string | null): Promise<DeploymentRecord | null> {
    if (this.running.has(app.id)) throw new AppError('deployment_in_progress', 'A deployment is in progress');
    if (app.kind === 'compose') {
      if (!(await this.ctx.compose.start(app))) return this.enqueue({ app, trigger: 'manual', createdBy: userId });
      this.setAppStatus(app.id, 'running');
      await this.ctx.proxy.requestSync(app.serverId);
      return null;
    }
    const active = app.activeDeploymentId === null ? undefined : this.ctx.stores.deployments.get(app.activeDeploymentId);
    if (active === undefined || active.imageTag === null) {
      return this.enqueue({ app, trigger: 'manual', createdBy: userId });
    }
    const cluster = this.clusterOf(app);
    if (cluster !== undefined) {
      requireReady(cluster);
      // Scaled before it is called running: a cluster that does not answer leaves it stopped.
      if (!(await this.ctx.kube.workloads.scale(app, app.replicas))) return this.enqueue({ app, trigger: 'restart', createdBy: userId, imageTag: active.imageTag, sourceDeploymentId: active.id });
      this.setAppStatus(app.id, 'running');
      await this.ctx.proxy.requestSync(app.serverId);
      return null;
    }
    const docker = await this.ctx.connections.docker(app.serverId);
    const missing = (await Promise.all(active.containers.map((name) => docker.inspectContainer(name)))).some((inspect) => inspect === null);
    if (missing) return this.enqueue({ app, trigger: 'restart', createdBy: userId, imageTag: active.imageTag, sourceDeploymentId: active.id });
    await Promise.all(active.containers.map((name) => docker.startContainer(name)));
    this.setAppStatus(app.id, 'running');
    await this.ctx.proxy.requestSync(app.serverId);
    return null;
  }

  /** Zero-downtime restart: a fresh deployment of the active image. */
  restart(app: ApplicationRecord, userId: string | null): DeploymentRecord {
    const active = app.activeDeploymentId === null ? undefined : this.ctx.stores.deployments.get(app.activeDeploymentId);
    if (active === undefined || active.imageTag === null || active.imageRemoved) {
      throw new AppError('nothing_to_deploy', 'The application has no running deployment to restart');
    }
    return this.enqueue({ app, trigger: 'restart', createdBy: userId, imageTag: active.imageTag, sourceDeploymentId: active.id, upload: active.upload });
  }

  /** Redeploy (or roll back to) the image of a previous deployment. */
  redeploy(app: ApplicationRecord, source: DeploymentRecord, userId: string | null): DeploymentRecord {
    if (source.imageTag === null || source.imageRemoved || source.status !== 'succeeded') {
      throw new AppError('nothing_to_deploy', 'That deployment has no image to redeploy');
    }
    const trigger = source.id === app.activeDeploymentId ? 'redeploy' : 'rollback';
    return this.enqueue({
      app,
      trigger,
      createdBy: userId,
      imageTag: source.imageTag,
      sourceDeploymentId: source.id,
      commitSha: source.commitSha,
      commitMessage: source.commitMessage,
      commitAuthor: source.commitAuthor,
      upload: source.upload,
    });
  }

  /** What a history clean-up removes: every finished deployment except the active one and the newest. */
  cleanupPlan(app: ApplicationRecord): { removable: DeploymentRecord[]; active: DeploymentRecord | undefined; newest: DeploymentRecord | undefined } {
    const { stores } = this.ctx;
    const newest = stores.deployments.latestForApplication(app.id);
    const active = app.activeDeploymentId === null ? undefined : stores.deployments.get(app.activeDeploymentId);
    const keep = new Set([newest?.id, active?.id].filter((id): id is string => id !== undefined));
    return { removable: stores.deployments.listFinished(app.id).filter((deployment) => !keep.has(deployment.id)), active, newest };
  }

  /** Delete one finished deployment that is not serving: its containers, image, log and record. */
  async deleteDeployment(app: ApplicationRecord, deployment: DeploymentRecord): Promise<{ imageRemoved: boolean }> {
    if (!isTerminalDeployment(deployment.status)) throw new AppError('deployment_in_progress', 'A deployment that is still running cannot be deleted');
    if (app.activeDeploymentId === deployment.id) throw new AppError('conflict', 'The active deployment cannot be deleted');
    return this.removeDeployment(app, deployment, this.clusterOf(app) === undefined ? await this.ctx.connections.docker(app.serverId) : null);
  }

  /** Delete every deployment the clean-up plan lists; the active and the newest stay. */
  async cleanupHistory(app: ApplicationRecord): Promise<{ removed: number; imagesRemoved: number }> {
    const docker = this.clusterOf(app) === undefined ? await this.ctx.connections.docker(app.serverId) : null;
    let removed = 0;
    let imagesRemoved = 0;
    for (const deployment of this.cleanupPlan(app).removable) {
      const result = await this.removeDeployment(app, deployment, docker);
      removed += 1;
      if (result.imageRemoved) imagesRemoved += 1;
    }
    return { removed, imagesRemoved };
  }

  /** `docker` is null on a cluster, where a deployment leaves only its record and log: the pods are the application's, and registry tags stay. */
  private async removeDeployment(app: ApplicationRecord, deployment: DeploymentRecord, docker: DockerClient | null): Promise<{ imageRemoved: boolean }> {
    const { stores, config } = this.ctx;
    let imageRemoved = false;
    if (docker !== null) {
      // Containers of a deployment that is not active no longer serve; leftovers of a failed attempt go too.
      for (const name of deployment.containers) await docker.removeContainer(name, { force: true }).catch(() => undefined);
      // Only images this instance built are its to remove, and only when no other deployment (a rollback, say) still uses them.
      if (deployment.imageTag !== null && !deployment.imageRemoved && deployment.imageTag.startsWith(`${imageRepository(app)}:`) && !stores.deployments.imageInUse(app.id, deployment.imageTag, deployment.id)) {
        imageRemoved = await docker.removeImage(deployment.imageTag).catch(() => false);
      }
    }
    await removeLog(logPath(config.dataDir, 'deployments', deployment.id));
    stores.deployments.delete(deployment.id);
    emit(this.ctx, app.teamId, { type: 'deployment.deleted', id: deployment.id, applicationId: app.id, projectId: app.projectId });
    return { imageRemoved };
  }

  /** Remove every runtime trace of an application. Database rows are deleted by the caller. */
  async destroy(app: ApplicationRecord, removeVolumes: boolean): Promise<void> {
    const running = this.running.get(app.id);
    running?.controller.abort();
    for (const open of this.ctx.stores.deployments.listOpen()) {
      if (open.applicationId === app.id && open.status === 'queued') this.ctx.stores.deployments.finish(open.id, 'cancelled', 'Application deleted', 'cancelled');
    }
    if (app.kind === 'compose') {
      await this.ctx.compose.destroy(app, removeVolumes);
      return;
    }
    const cluster = this.clusterOf(app);
    if (cluster !== undefined) {
      try {
        await this.cancelledEnded(app.id);
        this.ctx.kube.pods.forget(app.id);
        requireReady(cluster);
        await this.ctx.kube.workloads.remove(app);
        if (removeVolumes) for (const disk of kubeDisks(this.ctx.stores, app)) await this.ctx.kube.workloads.removeDisk(app, disk.claim);
      } catch (error) {
        // What stays on a cluster that does not answer has no row any more: the reconciler removes it once the cluster is back.
        this.ctx.logger.warn('Could not clean up application workloads', { applicationId: app.id, error: errorMessage(error) });
      }
      return;
    }
    try {
      const docker = await this.ctx.connections.docker(app.serverId);
      const containers = await docker.listContainers({ label: [`${LABEL_APP}=${app.id}`] });
      await this.removeContainers(docker, containers.map((container) => container.Id));
      for (const image of await docker.listImages(`${LABEL_APP}=${app.id}`)) {
        for (const tag of image.RepoTags ?? []) await docker.removeImage(tag).catch(() => false);
      }
      for (const tag of this.ctx.stores.deployments.listWithImages(app.id).map((deployment) => deployment.imageTag)) {
        if (tag !== null && tag.startsWith(`${imageRepository(app)}:`)) await docker.removeImage(tag).catch(() => false);
      }
      if (removeVolumes) {
        for (const volume of this.ctx.stores.volumes.listForApplication(app.id)) await docker.removeVolume(volume.dockerVolume).catch(() => undefined);
      }
    } catch (error) {
      // The server may be gone; the database cleanup must still happen.
      this.ctx.logger.warn('Could not clean up application containers', { applicationId: app.id, error: errorMessage(error) });
    }
  }

  /**
   * Delete an application for good: its pull request previews first (each
   * through this same path — the database cascade alone would leave their
   * containers running), then its containers, images, rows, logs and metrics.
   */
  async remove(app: ApplicationRecord, removeVolumes: boolean): Promise<void> {
    const { stores, config } = this.ctx;
    for (const preview of stores.applications.listPreviews(app.id)) await this.remove(preview, true);
    await this.destroy(app, removeVolumes);
    const deploymentIds = stores.db.all('SELECT id FROM deployments WHERE application_id = ?', app.id).map((row) => String(row.id));
    const runIds = stores.db
      .all('SELECT r.id FROM cron_runs r JOIN cron_jobs j ON j.id = r.cron_job_id WHERE j.application_id = ?', app.id)
      .map((row) => String(row.id));
    const volumeIds = stores.volumes.listForApplication(app.id).map((volume) => volume.id);
    stores.applications.delete(app.id);
    stores.metrics.deleteOwner(app.id);
    for (const id of volumeIds) await this.ctx.volumeBackups.forgetVolume(id).catch(() => undefined);
    await removeUploads(config.dataDir, app.id).catch(() => undefined);
    for (const id of deploymentIds) await removeLog(logPath(config.dataDir, 'deployments', id));
    for (const id of runIds) await removeLog(logPath(config.dataDir, 'cron', id));
    await this.ctx.proxy.requestSync(app.serverId).catch(() => undefined);
    emit(this.ctx, app.teamId, { type: 'application.deleted', id: app.id, projectId: app.projectId });
  }

  /** Name prefix of every container of an application (used by the reconciler). */
  static prefix(app: ApplicationRecord): string {
    return appPrefix(app);
  }
}
