/**
 * Applications and everything attached to them.
 */
import { Readable } from 'node:stream';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  createApplicationSchema,
  composeServiceSchema,
  createCronJobSchema,
  createDomainSchema,
  createLinkSchema,
  createVolumeSchema,
  deployRequestSchema,
  LIMITS,
  METRIC_RANGE_WINDOWS,
  paginationSchema,
  portSchema,
  putVariablesSchema,
  updateApplicationSchema,
  updateCronJobSchema,
  updateDomainSchema,
  uploadQuerySchema,
  type ContainerDto,
  type SourceInput,
  type ValidationIssue,
  type VariablesDto,
} from '@ploy/shared';
import { previewBuildPlan } from '../../build/plan.ts';
import { requireBuilder } from '../../build/tools.ts';
import { emit, type Context } from '../../context.ts';
import { publicHost, resolveAppEnv } from '../../deploy/env.ts';
import { pruneUploads, receiveUpload, uploadName } from '../../deploy/uploads.ts';
import { generateDomain } from '../../domains/generate.ts';
import { logPath, readLog, removeLog } from '../../deploy/logs.ts';
import { appVolume } from '../../docker/naming.ts';
import { DISK_GB, diskClaim } from '../../kube/names.ts';
import { isCluster, refusal } from '../../kube/pods.ts';
import { generateToken } from '../../lib/crypto.ts';
import { CronError, nextRunFor } from '../../lib/cron.ts';
import { AppError, isAppError, notFound } from '../../lib/errors.ts';
import { generateKeyPair } from '../../servers/ssh.ts';
import type { ApplicationPatch, ApplicationRecord } from '../../store/index.ts';
import { audit, body, logWindow, query, requestOrigin, requireTeam, type Ctx, type Env } from '../core.ts';
import { applicationDto, cronJobDto, cronRunDto, deploymentDto, domainDto, linkDto, serverDto, teamCronJobDto, volumeDto } from '../dto.ts';
import { loadProject } from './projects.ts';
import { rangeQuery } from './servers.ts';

type Role = 'viewer' | 'developer' | 'admin';

/** A cluster replaces pods by itself, so the ones whose log is followed are listed again this often. */
const POD_LIST_MS = 10_000;

export function loadApp(ctx: Context, c: Ctx, role: Role, id: string = c.req.param('id')!): ApplicationRecord {
  const auth = requireTeam(c, role);
  const app = ctx.stores.applications.getForTeam(auth.teamId, id);
  if (app === undefined) throw notFound('Application');
  return app;
}

/** Validate a schedule and compute its next run on the instance time zone. */
function cronSchedule(ctx: Context, expression: string): string {
  try {
    return nextRunFor(expression, new Date(), ctx.stores.settings.timezone()).toISOString();
  } catch (error) {
    throw new AppError('validation_failed', 'Invalid schedule', {
      issues: [{ path: 'schedule', code: 'invalid_format', message: error instanceof CronError ? error.message : 'Invalid schedule', params: { format: 'cron' } }],
    });
  }
}

export function registerApplicationRoutes(app: Hono<Env>, ctx: Context): void {
  const { stores } = ctx;

  const changed = (application: ApplicationRecord): void => {
    const current = stores.applications.get(application.id) ?? application;
    emit(ctx, current.teamId, { type: 'application.updated', id: current.id, projectId: current.projectId, status: current.status });
  };

  /** Check a source belongs to things this team may use, and normalize it into columns. */
  const sourceColumns = (
    teamId: string,
    source: SourceInput,
  ): Pick<ApplicationRecord, 'sourceType' | 'githubInstallationId' | 'gitProviderId' | 'repository' | 'gitUrl' | 'branch' | 'image'> => {
    const none = { githubInstallationId: null, gitProviderId: null, repository: null, gitUrl: null, branch: null, image: null };
    if (source.type === 'github') {
      const installation = stores.installations.get(source.installationId);
      if (installation === undefined || installation.teamId !== teamId) {
        throw new AppError('validation_failed', 'Unknown GitHub installation', { issues: [{ path: 'source.installationId', code: 'custom', message: 'Connect this GitHub account first' }] });
      }
      return { ...none, sourceType: 'github', githubInstallationId: source.installationId, repository: source.repository, branch: source.branch };
    }
    if (source.type === 'gitlab' || source.type === 'bitbucket') {
      const provider = stores.gitProviders.getForTeam(teamId, source.providerId);
      if (provider === undefined || provider.kind !== source.type) {
        throw new AppError('validation_failed', 'Unknown connection', { issues: [{ path: 'source.providerId', code: 'custom', message: 'Connect this account first' }] });
      }
      return { ...none, sourceType: source.type, gitProviderId: provider.id, repository: source.repository, branch: source.branch };
    }
    if (source.type === 'git') return { ...none, sourceType: 'git', gitUrl: source.url, branch: source.branch };
    // The archive of an upload source arrives through its own endpoint; a previous one, if any, stays on the record.
    if (source.type === 'upload') return { ...none, sourceType: 'upload' };
    return { ...none, sourceType: 'image', image: source.image };
  };

  /** A GitLab or Bitbucket repository needs its webhook: set up in the background, the result shown with the application. */
  const ensureWebhook = (application: ApplicationRecord): void => {
    if (application.sourceType !== 'gitlab' && application.sourceType !== 'bitbucket') return;
    void ctx.gitProviders.ensureWebhook(application).then(() => changed(application));
  };

  // ------------------------------------------------------------------ CRUD

  app.get('/api/applications', (c) => {
    const auth = requireTeam(c);
    return c.json(stores.applications.listForTeam(auth.teamId).map((application) => applicationDto(ctx, application, requestOrigin(c))));
  });

  app.post('/api/projects/:id/applications', async (c) => {
    const project = loadProject(ctx, c, 'developer');
    const auth = requireTeam(c, 'developer');
    const input = await body(c, createApplicationSchema);
    const server = stores.servers.getForTeam(auth.teamId, input.serverId);
    if (server === undefined) throw new AppError('validation_failed', 'Unknown server', { issues: [{ path: 'serverId', code: 'custom', message: 'Unknown server' }] });
    if (server.kind === 'kubernetes') {
      // What a cluster cannot run is said here, before there is a row whose first deployment would fail.
      if (server.status !== 'ready') throw refusal('serverId', 'The cluster is not ready', server.statusReason ?? 'server_not_ready');
      const builds = input.source.type === 'image' ? 'ok' : serverDto(ctx, server).kubernetes?.builds;
      if (builds === 'registry_missing') throw refusal('serverId', 'Connect a registry to the cluster first: an image built from source reaches it through one', 'kube_registry_missing');
      if (builds === 'arch_mismatch') throw refusal('serverId', 'No node of the cluster has the architecture images are built for', 'kube_arch_mismatch');
    }

    const source = sourceColumns(auth.teamId, input.source);
    if (input.build?.buildType !== undefined) requireBuilder(input.build.buildType);
    const hookToken = generateToken(24);
    const application = stores.applications.create({
      projectId: project.id,
      teamId: project.teamId,
      serverId: server.id,
      name: input.name,
      slug: stores.projects.uniqueResourceSlug(project.id, input.name, 'app'),
      kind: input.kind,
      ...source,
      ...(input.build ?? {}),
      port: input.port ?? null,
      sealedHookToken: ctx.secrets.seal(hookToken, 'hook'),
    });
    if (source.sourceType === 'git' && source.gitUrl?.startsWith('git@')) {
      const keys = await generateKeyPair(`torexploy-${application.slug}`);
      stores.applications.setDeployKey(application.id, ctx.secrets.seal(keys.privateKey, 'ssh'), keys.publicKey);
    }
    if (application.kind === 'web') generateDomain(ctx, application, project);
    ensureWebhook(application);
    stores.projects.touch(project.id);
    audit(ctx, c, 'application.created', { type: 'application', id: application.id, name: application.name }, { source: source.sourceType });
    changed(application);

    // Deploy right away unless the source is a private git repo whose deploy key the user still has to install,
    // or an upload whose archive the dashboard sends next (that upload starts the first deployment).
    const needsKey = source.sourceType === 'git' && source.gitUrl?.startsWith('git@') === true;
    const deployment = needsKey || source.sourceType === 'upload' ? null : ctx.deployer.enqueue({ app: stores.applications.get(application.id)!, trigger: 'manual', createdBy: auth.user.id });
    return c.json({ application: applicationDto(ctx, stores.applications.get(application.id)!, requestOrigin(c)), deploymentId: deployment?.id ?? null }, 201);
  });

  app.get('/api/applications/:id', (c) => c.json(applicationDto(ctx, loadApp(ctx, c, 'viewer'), requestOrigin(c))));

  app.patch('/api/applications/:id', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    const auth = requireTeam(c, 'developer');
    const input = await body(c, updateApplicationSchema);
    const { source, previewEnv, ...rest } = input;
    const patch: ApplicationPatch = { ...rest };
    // A compose stack is a file plus a repository or stored text; it is never an image or an uploaded archive.
    if (source !== undefined && application.kind === 'compose' && (source.type === 'image' || source.type === 'upload')) {
      throw new AppError('validation_failed', 'A compose stack cannot use this source', { issues: [{ path: 'source.type', code: 'custom', message: 'Compose stacks come from a repository or a stored file', params: { reason: 'compose_source' } }] });
    }
    if (source !== undefined) Object.assign(patch, sourceColumns(auth.teamId, source));
    // A builder whose CLI is not on this control plane cannot be chosen; the dashboard lists the ones that can.
    if (patch.buildType !== undefined) requireBuilder(patch.buildType);
    // Previews deploy pull/merge requests of a web application from GitHub, GitLab or Bitbucket; a preview has none of its own.
    const previewable =
      application.parentApplicationId === null && (patch.kind ?? application.kind) === 'web' && ['github', 'gitlab', 'bitbucket'].includes(patch.sourceType ?? application.sourceType);
    if (patch.previewsEnabled === true && !previewable) {
      const reason = application.parentApplicationId !== null ? 'preview' : (patch.kind ?? application.kind) !== 'web' ? 'not_web' : 'not_github';
      throw new AppError('validation_failed', 'Previews need a web application from GitHub, GitLab or Bitbucket', {
        issues: [{ path: 'previewsEnabled', code: 'custom', message: 'Only web applications from GitHub, GitLab or Bitbucket can have previews', params: { reason } }],
      });
    }
    // Switching to another source or kind turns previews off rather than failing the edit.
    if (!previewable && application.previewsEnabled && patch.previewsEnabled === undefined) patch.previewsEnabled = false;
    const server = stores.servers.get(application.serverId);
    // Scaling by load is a cluster's: it needs the metrics API there, and room above the replicas that always run.
    const autoscaleMax = patch.autoscaleMax === undefined ? application.autoscaleMax : patch.autoscaleMax;
    if (autoscaleMax !== null && (patch.autoscaleMax !== undefined || patch.replicas !== undefined)) {
      if (server?.kind !== 'kubernetes') throw refusal('autoscaleMax', 'Only an application on a Kubernetes cluster scales by itself', 'not_kubernetes');
      if (patch.autoscaleMax !== undefined && server.kubeInfo?.metrics !== true) throw refusal('autoscaleMax', 'The cluster has no metrics API to scale by', 'kube_metrics_missing');
      const replicas = patch.replicas ?? application.replicas;
      if (autoscaleMax <= replicas) {
        const issue: ValidationIssue =
          patch.autoscaleMax !== undefined
            ? { path: 'autoscaleMax', code: 'too_small', message: 'The most replicas must be above the replicas that always run', params: { origin: 'number', minimum: replicas + 1 } }
            : { path: 'replicas', code: 'too_big', message: 'The replicas must stay below the most the load may bring up', params: { origin: 'number', maximum: autoscaleMax - 1 } };
        throw new AppError('validation_failed', issue.message, { issues: [issue] });
      }
    }
    if (patch.replicas !== undefined && patch.replicas > 1 && stores.volumes.listForApplication(application.id).length > 0 && application.strategy === 'recreate') {
      // Allowed, but the UI warns; nothing to enforce here.
    }
    const updated = stores.applications.update(application.id, patch);
    if (previewEnv !== undefined) stores.applications.setPreviewEnv(application.id, previewEnv.trim().length === 0 ? null : ctx.secrets.seal(previewEnv, 'env'));
    if (source?.type === 'git' && source.url.startsWith('git@') && updated.deployKey === null) {
      const keys = await generateKeyPair(`torexploy-${updated.slug}`);
      stores.applications.setDeployKey(updated.id, ctx.secrets.seal(keys.privateKey, 'ssh'), keys.publicKey);
    }
    // A new repository (or connection) needs its webhook.
    if (source !== undefined && (updated.gitProviderId !== application.gitProviderId || updated.repository !== application.repository)) ensureWebhook(updated);
    // Routing-relevant changes (port, kind) apply to the live proxy only on the next deployment; names apply now.
    audit(ctx, c, 'application.updated', { type: 'application', id: application.id, name: updated.name }, { fields: Object.keys(input) });
    changed(updated);
    return c.json(applicationDto(ctx, stores.applications.get(application.id)!, requestOrigin(c)));
  });

  /** Set the repository's webhook up again (after fixing the token's permissions or the panel's address). */
  app.post('/api/applications/:id/webhook', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    if (application.sourceType !== 'gitlab' && application.sourceType !== 'bitbucket') throw new AppError('bad_request', 'Only GitLab and Bitbucket sources have a webhook to set up here');
    await ctx.gitProviders.ensureWebhook(application);
    changed(application);
    return c.json(ctx.gitProviders.hookStatus(stores.applications.get(application.id)!));
  });

  app.delete('/api/applications/:id', async (c) => {
    const application = loadApp(ctx, c, 'admin');
    const removeData = c.req.query('removeData') === 'true';
    // Its pull request previews go first, containers and all.
    await ctx.deployer.remove(application, removeData);
    audit(ctx, c, 'application.deleted', { type: 'application', id: application.id, name: application.name }, { removeData });
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------ lifecycle

  app.post('/api/applications/:id/deploy', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    const auth = requireTeam(c, 'developer');
    const input = await body(c, deployRequestSchema);
    const deployment = ctx.deployer.enqueue({ app: application, trigger: 'manual', createdBy: auth.user.id, clearCache: input.clearCache ?? false });
    audit(ctx, c, 'application.deploy', { type: 'application', id: application.id, name: application.name }, { deploymentId: deployment.id });
    return c.json(deploymentDto(deployment, application), 202);
  });

  /**
   * A new source archive for an upload application: the raw zip as the body
   * (`Content-Length` required, `?name=` for the file or folder name). It
   * replaces the current archive and, unless `?deploy=0`, starts a deployment.
   */
  app.post('/api/applications/:id/upload', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    const auth = requireTeam(c, 'developer');
    if (application.sourceType !== 'upload') {
      throw new AppError('conflict', 'This application is not built from uploads; switch its source to "Upload" first', { params: { reason: 'not_upload_source' } });
    }
    const options = query(c, uploadQuerySchema);
    const length = c.req.header('content-length');
    if (length === undefined || !/^\d+$/.test(length)) throw new AppError('bad_request', 'Content-Length is required', { params: { reason: 'length_required' } });
    const raw = c.req.raw.body;
    const upload = await receiveUpload(ctx.config.dataDir, application.id, raw === null ? null : Readable.fromWeb(raw as unknown as WebReadableStream), Number(length), uploadName(options.name));
    stores.applications.setUpload(application.id, upload);
    // Deployments still queued or running keep the archive they were pinned to; everything else is replaced.
    const pinned = stores.deployments.listOpen().filter((open) => open.applicationId === application.id).map((open) => open.upload?.id);
    await pruneUploads(ctx.config.dataDir, application.id, [upload.id, ...pinned]);
    const current = stores.applications.get(application.id)!;
    const deployment = options.deploy === '0' ? null : ctx.deployer.enqueue({ app: current, trigger: 'upload', createdBy: auth.user.id, clearCache: options.clearCache === '1', upload });
    audit(ctx, c, 'application.upload', { type: 'application', id: application.id, name: application.name }, { name: upload.name, size: upload.size, files: upload.files, deploymentId: deployment?.id ?? null });
    changed(current);
    return c.json({ application: applicationDto(ctx, stores.applications.get(application.id)!, requestOrigin(c)), deployment: deployment === null ? null : deploymentDto(deployment, current) }, 202);
  });

  app.post('/api/applications/:id/restart', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    const auth = requireTeam(c, 'developer');
    if (application.kind === 'compose') {
      // A stack restarts in place: every container, no rebuild (deploy for that).
      await ctx.compose.restart(application);
      audit(ctx, c, 'application.restart', { type: 'application', id: application.id, name: application.name });
      return c.json(applicationDto(ctx, stores.applications.get(application.id)!, requestOrigin(c)), 202);
    }
    const deployment = ctx.deployer.restart(application, auth.user.id);
    audit(ctx, c, 'application.restart', { type: 'application', id: application.id, name: application.name });
    return c.json(deploymentDto(deployment, application), 202);
  });

  app.post('/api/applications/:id/stop', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    await ctx.deployer.stop(application);
    audit(ctx, c, 'application.stop', { type: 'application', id: application.id, name: application.name });
    return c.json(applicationDto(ctx, stores.applications.get(application.id)!, requestOrigin(c)));
  });

  app.post('/api/applications/:id/start', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    const auth = requireTeam(c, 'developer');
    const deployment = await ctx.deployer.start(application, auth.user.id);
    audit(ctx, c, 'application.start', { type: 'application', id: application.id, name: application.name });
    return c.json({ application: applicationDto(ctx, stores.applications.get(application.id)!, requestOrigin(c)), deploymentId: deployment?.id ?? null });
  });

  app.get('/api/applications/:id/containers', async (c) => {
    const application = loadApp(ctx, c, 'viewer');
    if (application.kind === 'compose') {
      const stack = await ctx.compose.containers(application);
      return c.json(
        stack.map((container, replica): ContainerDto => ({
          replica,
          name: container.name,
          node: null,
          service: container.service,
          state: container.state,
          health: container.health,
          startedAt: container.startedAt,
          restartCount: container.restartCount,
          exitCode: container.exitCode,
          oomKilled: false,
        })),
      );
    }
    if (isCluster(stores, application.serverId)) {
      // The dashboard asks every few seconds: a cluster that does not answer has nothing to show, which is no failure of the panel's.
      return c.json(
        await ctx.kube.pods.containers(application).catch((error: unknown) => {
          if (isAppError(error) && error.code === 'server_unreachable') return [];
          throw error;
        }),
      );
    }
    const active = application.activeDeploymentId === null ? undefined : stores.deployments.get(application.activeDeploymentId);
    const names = active?.containers ?? [];
    if (names.length === 0) return c.json([]);
    const docker = await ctx.connections.docker(application.serverId);
    const containers: ContainerDto[] = await Promise.all(
      names.map(async (name, replica) => {
        const inspect = await docker.inspectContainer(name);
        if (inspect === null) return { replica, name, node: null, service: null, state: 'missing', health: null, startedAt: null, restartCount: 0, exitCode: null, oomKilled: false };
        const running = inspect.State.Running;
        return {
          replica,
          name,
          node: null,
          service: null,
          state: inspect.State.Status,
          health: inspect.State.Health?.Status ?? null,
          startedAt: running && !inspect.State.StartedAt.startsWith('0001') ? inspect.State.StartedAt : null,
          restartCount: inspect.RestartCount,
          exitCode: running ? null : inspect.State.ExitCode,
          oomKilled: inspect.State.OOMKilled,
        };
      }),
    );
    return c.json(containers);
  });

  app.post('/api/applications/:id/hook/rotate', (c) => {
    const application = loadApp(ctx, c, 'admin');
    stores.applications.setHookToken(application.id, ctx.secrets.seal(generateToken(24), 'hook'));
    audit(ctx, c, 'application.hook_rotated', { type: 'application', id: application.id, name: application.name });
    return c.json(applicationDto(ctx, stores.applications.get(application.id)!, requestOrigin(c)));
  });

  app.get('/api/applications/:id/deploy-key', (c) => {
    const application = loadApp(ctx, c, 'developer');
    return c.json({ publicKey: application.deployPublicKey });
  });

  /** What a build of the branch head would do (stack, Dockerfile, warnings), without building. */
  app.post('/api/applications/:id/build-plan', async (c) => c.json(await previewBuildPlan(ctx, loadApp(ctx, c, 'developer'))));

  // ------------------------------------------------------------- variables

  app.get('/api/applications/:id/variables', (c) => {
    const application = loadApp(ctx, c, 'developer');
    const resolved = resolveAppEnv(stores, application);
    const variables: VariablesDto = {
      variables: stores.env.list({ applicationId: application.id }),
      inherited: resolved.inherited,
      text: stores.env.text({ applicationId: application.id }),
      updatedAt: stores.env.updatedAt({ applicationId: application.id }),
    };
    return c.json(variables);
  });

  app.put('/api/applications/:id/variables', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    const input = await body(c, putVariablesSchema);
    if (stores.env.replace({ applicationId: application.id }, input.variables)) {
      stores.applications.markConfigChanged(application.id);
      audit(ctx, c, 'application.variables_updated', { type: 'application', id: application.id, name: application.name }, { keys: input.variables.map((variable) => variable.key) });
      changed(application);
    }
    // How they were written (comments, switched-off lines) is kept beside them; it changes nothing that runs.
    if (input.text !== undefined) stores.env.setText({ applicationId: application.id }, input.text);
    const resolved = resolveAppEnv(stores, stores.applications.get(application.id)!);
    const saved: VariablesDto = {
      variables: stores.env.list({ applicationId: application.id }),
      inherited: resolved.inherited,
      text: stores.env.text({ applicationId: application.id }),
      updatedAt: stores.env.updatedAt({ applicationId: application.id }),
    };
    return c.json(saved);
  });

  // ----------------------------------------------------------- deployments

  app.get('/api/applications/:id/deployments', (c) => {
    const application = loadApp(ctx, c, 'viewer');
    const { cursor, limit } = query(c, paginationSchema);
    const page = stores.deployments.pageForApplication(application.id, cursor, limit);
    return c.json({ items: page.items.map((deployment) => deploymentDto(deployment, application)), nextCursor: page.nextCursor });
  });

  // --------------------------------------------------------------- domains

  app.get('/api/applications/:id/domains', (c) => {
    const application = loadApp(ctx, c, 'viewer');
    return c.json(stores.domains.listForApplication(application.id).map((domain) => domainDto(ctx, domain)));
  });

  app.post('/api/applications/:id/domains', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    const input = await body(c, createDomainSchema);
    if (stores.domains.listForApplication(application.id).length >= LIMITS.domainsPerApp) throw new AppError('conflict', 'Too many domains for one application');
    // A host belongs to one team: another team may not hang a path off someone else's domain.
    const sameHost = stores.domains.findByHost(input.host);
    if (stores.domains.findRoute(input.host, input.path) !== undefined || (sameHost !== undefined && sameHost.teamId !== application.teamId) || stores.settings.platform().platformDomain === input.host) {
      throw new AppError('domain_taken', 'This domain is already in use', { params: { host: input.host } });
    }
    if (input.serviceName != null && application.kind !== 'compose') throw new AppError('validation_failed', 'Only compose apps route to a service', { issues: [{ path: 'serviceName', code: 'custom', message: 'Compose only' }] });
    const domain = stores.domains.create({
      applicationId: application.id,
      teamId: application.teamId,
      host: input.host,
      https: input.https,
      port: input.port ?? null,
      isGenerated: false,
      path: input.path,
      stripPath: input.stripPath,
      serviceName: input.serviceName ?? null,
      redirectTo: input.redirectTo ?? null,
    });
    await ctx.proxy.requestSync(application.serverId).catch(() => undefined);
    ctx.domains.followUp(domain.id);
    void ctx.domains.check(domain.id);
    audit(ctx, c, 'domain.added', { type: 'domain', id: domain.id, name: domain.host });
    emit(ctx, application.teamId, { type: 'domain.updated', id: domain.id, applicationId: application.id, serviceId: null });
    return c.json(domainDto(ctx, domain), 201);
  });

  app.post('/api/applications/:id/domains/generate', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    const project = stores.projects.get(application.projectId)!;
    // Compose: the address is for one service (and port) of the stack.
    const target = await body(c, z.object({ serviceName: composeServiceSchema.optional(), port: portSchema.nullable().optional() }));
    const before = stores.domains.listForApplication(application.id).length;
    const created = generateDomain(ctx, application, project);
    const after = stores.domains.listForApplication(application.id);
    if (after.length === before || created === null) throw new AppError('conflict', 'Set an apps domain in platform settings to generate domains', { params: { reason: 'no_apps_domain' } });
    if (target.serviceName !== undefined || target.port != null) stores.domains.update(created.id, { serviceName: target.serviceName ?? null, port: target.port ?? null });
    await ctx.proxy.requestSync(application.serverId).catch(() => undefined);
    return c.json(stores.domains.listForApplication(application.id).map((domain) => domainDto(ctx, domain)), 201);
  });

  /** A domain of an application or of a service (file store), with the server it is served from. */
  const loadDomain = (c: Ctx, role: Role) => {
    const auth = requireTeam(c, role);
    const domain = stores.domains.getForTeam(auth.teamId, c.req.param('domainId')!);
    if (domain === undefined) throw notFound('Domain');
    const owner = domain.applicationId !== null ? stores.applications.get(domain.applicationId) : stores.services.get(domain.serviceId!);
    if (owner === undefined) throw notFound('Domain');
    return { domain, serverId: owner.serverId, teamId: owner.teamId };
  };

  app.patch('/api/domains/:domainId', async (c) => {
    const { domain, serverId } = loadDomain(c, 'developer');
    const input = await body(c, updateDomainSchema);
    stores.domains.update(domain.id, input);
    await ctx.proxy.requestSync(serverId).catch(() => undefined);
    ctx.domains.followUp(domain.id);
    audit(ctx, c, 'domain.updated', { type: 'domain', id: domain.id, name: domain.host }, input);
    return c.json(domainDto(ctx, stores.domains.get(domain.id)!));
  });

  app.post('/api/domains/:domainId/verify', async (c) => {
    const { domain } = loadDomain(c, 'viewer');
    const checked = await ctx.domains.check(domain.id);
    return c.json(domainDto(ctx, checked ?? domain));
  });

  app.delete('/api/domains/:domainId', async (c) => {
    const { domain, serverId, teamId } = loadDomain(c, 'developer');
    stores.domains.delete(domain.id);
    await ctx.proxy.requestSync(serverId).catch(() => undefined);
    audit(ctx, c, 'domain.removed', { type: 'domain', id: domain.id, name: domain.host });
    emit(ctx, teamId, { type: 'domain.updated', id: domain.id, applicationId: domain.applicationId, serviceId: domain.serviceId });
    return c.json({ ok: true });
  });

  // --------------------------------------------------------------- volumes

  app.get('/api/applications/:id/volumes', (c) => {
    const application = loadApp(ctx, c, 'viewer');
    const latest = stores.volumeBackups.latestForApplication(application.id);
    return c.json(stores.volumes.listForApplication(application.id).map((volume) => volumeDto(ctx, volume, latest.get(volume.id) ?? null)));
  });

  app.post('/api/applications/:id/volumes', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    const input = await body(c, createVolumeSchema);
    const existing = stores.volumes.listForApplication(application.id);
    if (existing.some((volume) => volume.name === input.name || volume.mountPath === input.mountPath)) {
      throw new AppError('conflict', 'A volume with this name or mount path already exists');
    }
    // On a cluster the volume is a disk of a size; a Docker volume has none.
    const volume = stores.volumes.create(application.id, input.name, input.mountPath, appVolume(application, input.name), isCluster(stores, application.serverId) ? (input.sizeGb ?? DISK_GB) : null);
    stores.applications.markConfigChanged(application.id);
    audit(ctx, c, 'volume.created', { type: 'volume', id: volume.id, name: volume.name }, { mountPath: volume.mountPath });
    changed(application);
    return c.json(volumeDto(ctx, volume, null), 201);
  });

  app.delete('/api/applications/:id/volumes/:volumeId', async (c) => {
    const application = loadApp(ctx, c, 'admin');
    const volume = stores.volumes.get(c.req.param('volumeId'));
    if (volume === undefined || volume.applicationId !== application.id) throw notFound('Volume');
    if (stores.volumeBackups.isRunning(volume.id) || ctx.volumeBackups.isRestoring(volume.id)) {
      throw new AppError('conflict', 'A backup or restore of this volume is running', { params: { reason: 'backup_running' } });
    }
    stores.volumes.delete(volume.id);
    stores.applications.markConfigChanged(application.id);
    ctx.maintenance.forgetBackupSchedule(volume.id);
    // Its backups on the server go with it, unless the data stays: then they are still worth having.
    if (c.req.query('removeData') === 'true') await ctx.volumeBackups.forgetVolume(volume.id);
    if (c.req.query('removeData') === 'true') {
      // Removal succeeds only once no container uses the volume (after the next deployment); a cluster waits for that by itself.
      if (isCluster(stores, application.serverId)) await ctx.kube.workloads.removeDisk(application, diskClaim(volume)).catch(() => undefined);
      else {
        const docker = await ctx.connections.docker(application.serverId).catch(() => null);
        await docker?.removeVolume(volume.dockerVolume).catch(() => undefined);
      }
    }
    audit(ctx, c, 'volume.deleted', { type: 'volume', id: volume.id, name: volume.name });
    changed(application);
    return c.json({ ok: true });
  });

  // ----------------------------------------------------------------- links

  app.get('/api/applications/:id/links', (c) => {
    const application = loadApp(ctx, c, 'viewer');
    return c.json(stores.links.listForApplication(application.id).map((link) => linkDto(ctx, link)).filter((link) => link !== null));
  });

  app.post('/api/applications/:id/links', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    const input = await body(c, createLinkSchema);
    const service = stores.services.get(input.serviceId);
    if (service === undefined || service.projectId !== application.projectId) {
      throw new AppError('validation_failed', 'Only services in the same project can be linked', { issues: [{ path: 'serviceId', code: 'custom', message: 'Same project only' }] });
    }
    if (service.serverId !== application.serverId) {
      // No service runs on a cluster: an application there goes to the public port of the service's server.
      if (!isCluster(stores, application.serverId)) throw new AppError('validation_failed', 'The service runs on a different server', { issues: [{ path: 'serviceId', code: 'custom', message: 'Different server' }] });
      if (service.publicPort === null || publicHost(stores, service.serverId) === null) throw refusal('serviceId', 'A cluster reaches a service on a Docker server over its public port, and this one has none', 'service_private');
    }
    if (stores.links.find(application.id, service.id) !== undefined) throw new AppError('conflict', 'Already linked');
    const link = stores.links.create(application.id, service.id, input.prefix);
    stores.applications.markConfigChanged(application.id);
    audit(ctx, c, 'link.created', { type: 'application', id: application.id, name: application.name }, { service: service.name, prefix: input.prefix });
    changed(application);
    emit(ctx, application.teamId, { type: 'service.updated', id: service.id, projectId: service.projectId, status: service.status });
    return c.json(linkDto(ctx, link), 201);
  });

  app.delete('/api/applications/:id/links/:linkId', (c) => {
    const application = loadApp(ctx, c, 'developer');
    const link = stores.links.get(c.req.param('linkId'));
    if (link === undefined || link.applicationId !== application.id) throw notFound('Link');
    stores.links.delete(link.id);
    stores.applications.markConfigChanged(application.id);
    audit(ctx, c, 'link.deleted', { type: 'application', id: application.id, name: application.name });
    changed(application);
    return c.json({ ok: true });
  });

  // ------------------------------------------------------------------ cron

  /** Every scheduled job of the team, by project, application and name. */
  app.get('/api/cron', (c) => {
    const auth = requireTeam(c);
    return c.json(stores.cron.listForTeam(auth.teamId).map((job) => teamCronJobDto(ctx, job)));
  });

  app.get('/api/applications/:id/cron', (c) => {
    const application = loadApp(ctx, c, 'viewer');
    return c.json(stores.cron.listForApplication(application.id).map((job) => cronJobDto(ctx, job)));
  });

  app.post('/api/applications/:id/cron', async (c) => {
    const application = loadApp(ctx, c, 'developer');
    const input = await body(c, createCronJobSchema);
    const nextRunAt = cronSchedule(ctx, input.schedule);
    const job = stores.cron.create({
      applicationId: application.id,
      name: input.name,
      schedule: input.schedule,
      command: input.command,
      enabled: input.enabled,
      timeoutSec: input.timeoutSec,
      nextRunAt: input.enabled ? nextRunAt : null,
    });
    audit(ctx, c, 'cron.created', { type: 'cron', id: job.id, name: job.name }, { schedule: job.schedule });
    return c.json(cronJobDto(ctx, job), 201);
  });

  const loadCron = (c: Ctx, role: Role) => {
    const application = loadApp(ctx, c, role);
    const job = stores.cron.get(c.req.param('cronId')!);
    if (job === undefined || job.applicationId !== application.id) throw notFound('Cron job');
    return { application, job };
  };

  app.patch('/api/applications/:id/cron/:cronId', async (c) => {
    const { job } = loadCron(c, 'developer');
    const input = await body(c, updateCronJobSchema);
    const schedule = input.schedule ?? job.schedule;
    const enabled = input.enabled ?? job.enabled;
    const nextRunAt = enabled ? cronSchedule(ctx, schedule) : null;
    const updated = stores.cron.update(job.id, { ...input, nextRunAt });
    audit(ctx, c, 'cron.updated', { type: 'cron', id: job.id, name: updated.name });
    return c.json(cronJobDto(ctx, updated));
  });

  app.delete('/api/applications/:id/cron/:cronId', async (c) => {
    const { job } = loadCron(c, 'developer');
    ctx.cron.cancel(job.id);
    const runs = stores.cron.listRuns(job.id, 1_000);
    stores.cron.delete(job.id);
    for (const run of runs) await removeLog(logPath(ctx.config.dataDir, 'cron', run.id));
    audit(ctx, c, 'cron.deleted', { type: 'cron', id: job.id, name: job.name });
    return c.json({ ok: true });
  });

  app.post('/api/applications/:id/cron/:cronId/run', (c) => {
    const { job } = loadCron(c, 'developer');
    const run = ctx.cron.start(job, 'manual');
    audit(ctx, c, 'cron.run', { type: 'cron', id: job.id, name: job.name });
    return c.json(cronRunDto(run), 202);
  });

  app.post('/api/applications/:id/cron/:cronId/cancel', (c) => {
    const { job } = loadCron(c, 'developer');
    return c.json({ cancelled: ctx.cron.cancel(job.id) });
  });

  app.get('/api/applications/:id/cron/:cronId/runs', (c) => {
    const { job } = loadCron(c, 'viewer');
    return c.json(stores.cron.listRuns(job.id, 50).map(cronRunDto));
  });

  app.get('/api/applications/:id/cron/:cronId/runs/:runId/log', async (c) => {
    const { job } = loadCron(c, 'viewer');
    const run = stores.cron.getRun(c.req.param('runId'));
    if (run === undefined || run.cronJobId !== job.id) throw notFound('Run');
    return streamLog(c, ctx, logPath(ctx.config.dataDir, 'cron', run.id), run.id, () => stores.cron.getRun(run.id)?.status !== 'running', () => stores.cron.getRun(run.id)?.status ?? 'failed');
  });

  // --------------------------------------------------------------- metrics

  app.get('/api/applications/:id/metrics', (c) => {
    const application = loadApp(ctx, c, 'viewer');
    const { range } = query(c, rangeQuery);
    const window = METRIC_RANGE_WINDOWS[range];
    return c.json({ range, points: stores.metrics.appSeries(application.id, Date.now() - window.windowSec * 1000, window.bucketSec * 1000) });
  });

  // ---------------------------------------------------------- runtime logs

  app.get('/api/applications/:id/logs', async (c) => {
    const application = loadApp(ctx, c, 'viewer');
    const { tail, since } = logWindow(c.req.query('tail'), c.req.query('since'));
    const active = application.activeDeploymentId === null ? undefined : stores.deployments.get(application.activeDeploymentId);
    // Compose: every container of the stack, labelled with its service (optionally just one service).
    const wanted = c.req.query('service');
    const stack = application.kind === 'compose' ? (await ctx.compose.containers(application)).filter((container) => wanted === undefined || container.service === wanted) : null;
    // On a cluster the live pods stand where the containers do; one that does not answer shows none until the next listing.
    const cluster = isCluster(stores, application.serverId);
    const listPods = (): Promise<string[]> => ctx.kube.pods.list(application).then((pods) => pods.map((pod) => pod.name), () => []);
    const containers = cluster ? await listPods() : stack === null ? (active?.containers ?? []) : stack.map((container) => container.name);
    const sources = stack === null ? null : stack.map((container) => container.service);
    const docker = cluster ? null : await ctx.connections.docker(application.serverId);
    return streamSSE(c, async (stream) => {
      const controller = new AbortController();
      const { signal } = controller;
      stream.onAbort(() => controller.abort());
      await stream.writeSSE({ event: 'meta', data: JSON.stringify({ deploymentId: active?.id ?? null, replicas: containers.length, sources }) });
      let seq = 0;
      /** A piece of output as `line` events. Answers the time its last line began with. */
      const emit = async (chunk: { stream: 'stdout' | 'stderr'; text: string }, replica: number): Promise<string | undefined> => {
        let stamp: string | undefined;
        for (const raw of chunk.text.split('\n')) {
          if (raw.length === 0) continue;
          const space = raw.indexOf(' ');
          const t = Date.parse(raw.slice(0, space));
          if (!Number.isNaN(t)) stamp = raw.slice(0, space);
          seq += 1;
          await stream.writeSSE({
            event: 'line',
            data: JSON.stringify({ seq, t: Number.isNaN(t) ? Date.now() : t, stream: chunk.stream, text: Number.isNaN(t) ? raw : raw.slice(space + 1), replica, ...(sources === null ? {} : { source: sources[replica] }) }),
          });
        }
        return stamp;
      };
      const keepAlive = setInterval(() => void stream.writeSSE({ event: 'ping', data: '' }).catch(() => controller.abort()), 25_000);
      if (docker !== null) {
        const follows = containers.map(async (name, replica) => {
          try {
            const output = await docker.containerLogs(name, { follow: true, tail, timestamps: true, ...(since === undefined ? {} : { since }), signal });
            for await (const chunk of output as AsyncIterable<{ stream: 'stdout' | 'stderr'; text: string }>) await emit(chunk, replica);
          } catch {
            // Container gone or client disconnected.
          }
        });
        await Promise.race([Promise.all(follows), new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))]);
      } else {
        /** Every pod seen: its place among the live ones, whether its log is being read, and the time its last line began with. */
        const pods = new Map<string, { replica: number; open: boolean; last: string | undefined }>();
        let names = containers;
        while (!signal.aborted) {
          for (const [name, pod] of pods) if (!pod.open && !names.includes(name)) pods.delete(name);
          // As with containers: an application that is stopped (or gone) and whose last pod has said everything has no more log.
          const status = stores.applications.get(application.id)?.status;
          if (names.length === 0 && pods.size === 0 && (status === undefined || status === 'stopped' || status === 'idle')) break;
          names.forEach((name, replica) => {
            const pod = pods.get(name) ?? { replica, open: false, last: undefined };
            pod.replica = replica;
            pods.set(name, pod);
            if (pod.open) return;
            pod.open = true;
            void (async () => {
              try {
                // A stream that ended while its pod lives (a broken connection, a container that started again) goes on after its last line.
                const window = pod.last !== undefined ? { sinceTime: pod.last } : since === undefined ? {} : { since };
                for await (const chunk of ctx.kube.pods.logs(application, name, { follow: true, tail, ...window, signal })) pod.last = (await emit(chunk, pod.replica)) ?? pod.last;
              } catch {
                // The cluster stopped answering or the client disconnected.
              }
              pod.open = false;
            })();
          });
          await sleep(POD_LIST_MS, undefined, { signal }).catch(() => undefined);
          if (!signal.aborted) names = await listPods();
        }
      }
      clearInterval(keepAlive);
      await stream.writeSSE({ event: 'end', data: '{}' }).catch(() => undefined);
    });
  });
}

/**
 * Replay a log file, then follow it live until `finished()` reports the
 * producer is done. Lines are de-duplicated by sequence number across the
 * replay/live boundary.
 */
export function streamLog(
  c: Ctx,
  ctx: Context,
  path: string,
  key: string,
  finished: () => boolean,
  finalStatus: () => string,
): Response {
  return streamSSE(c, async (stream) => {
    let lastSeq = Number(c.req.header('last-event-id') ?? 0) || 0;
    const queue: { seq: number; t: number; stream: string; text: string }[] = [];
    let ended = false;
    let wake: (() => void) | null = null;
    const unsubscribe = ctx.bus.onLog(key, (line) => {
      if (line === null) ended = true;
      else queue.push(line);
      wake?.();
    });
    stream.onAbort(() => {
      ended = true;
      wake?.();
    });
    try {
      const fromFile = await readLog(path, lastSeq);
      const seen = new Set(fromFile.map((line) => line.seq));
      const replay = [...fromFile, ...ctx.bus.recentLines(key).filter((line) => line.seq > lastSeq && !seen.has(line.seq))].sort((a, b) => a.seq - b.seq);
      for (const line of replay) {
        await stream.writeSSE({ event: 'line', id: String(line.seq), data: JSON.stringify(line) });
        lastSeq = line.seq;
      }
      if (finished()) ended = true;
      while (!ended || queue.length > 0) {
        const line = queue.shift();
        if (line === undefined) {
          await new Promise<void>((resolve) => {
            wake = resolve;
            setTimeout(resolve, 20_000);
          });
          wake = null;
          if (queue.length === 0 && !ended) {
            if (finished()) ended = true;
            else await stream.writeSSE({ event: 'ping', data: '' });
          }
          continue;
        }
        if (line.seq <= lastSeq) continue;
        lastSeq = line.seq;
        await stream.writeSSE({ event: 'line', id: String(line.seq), data: JSON.stringify(line) });
      }
      if (!stream.aborted) await stream.writeSSE({ event: 'end', data: JSON.stringify({ status: finalStatus() }) });
    } finally {
      unsubscribe();
    }
  });
}
