/**
 * Installing a template: the services, the app, its links, volumes,
 * variables and address, then the first deployment — as one operation that
 * leaves nothing half-made when validation fails.
 */
import type { InstallTemplateInput } from '@ploy/shared';
import type { Context } from '../context.ts';
import { transformCompose } from '../compose/transform.ts';
import { canGenerateDomain, generateDomain } from '../domains/generate.ts';
import { appVolume } from '../docker/naming.ts';
import { refusal } from '../kube/pods.ts';
import { generateToken } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import type { ApplicationRecord, DeploymentRecord, ProjectRecord, ServiceRecord, UserRecord } from '../store/index.ts';
import { findTemplate, templateBase64, templateHex, templateSecret, type TemplateDefinition } from './catalog.ts';

export interface InstalledTemplate {
  application: ApplicationRecord;
  services: ServiceRecord[];
  deployment: DeploymentRecord;
}

/** What a stack's file asks of the server beyond a container's usual lot (`wg-easy: cap_add NET_ADMIN`); nothing for almost every template. */
export function templateHostAccess(template: TemplateDefinition): string[] {
  return template.compose === undefined ? [] : transformCompose({ source: template.compose.file, projectNetwork: 'net', aliasPrefix: template.id, labels: {} }).hostAccess;
}

/** `admin`: the installing user is a team administrator, who alone may grant a Compose file host access. */
export function installTemplate(ctx: Context, project: ProjectRecord, user: UserRecord, input: InstallTemplateInput, admin = false): InstalledTemplate {
  const { stores } = ctx;
  const template = findTemplate(input.templateId);
  if (template === undefined) throw new AppError('not_found', 'Unknown template', { params: { resource: 'template' } });
  const hostAccess = templateHostAccess(template);
  // The same rule as for a Compose file of one's own: the deployment would be refused later, so refuse now.
  if (hostAccess.length > 0 && !admin) {
    throw new AppError('forbidden', `This template reaches the host (${hostAccess.join('; ')}). A team administrator must install it.`, { params: { reason: 'compose_host_access' } });
  }
  // A stack without a web page has nothing an address could lead to.
  const web = template.port !== 0;
  const server = stores.servers.getForTeam(project.teamId, input.serverId);
  if (server === undefined) throw new AppError('validation_failed', 'Unknown server', { issues: [{ path: 'serverId', code: 'custom', message: 'Unknown server' }] });
  if (server.kind === 'kubernetes') throw refusal('serverId', 'Templates run on Docker servers only');
  if (web && input.domain !== undefined && stores.domains.findByHost(input.domain) !== undefined) {
    throw new AppError('domain_taken', 'This domain is already in use', { params: { host: input.domain } });
  }
  if (template.needsUrl && input.domain === undefined && !canGenerateDomain(ctx, server.id)) {
    throw new AppError('validation_failed', 'This template needs a domain', {
      issues: [{ path: 'domain', code: 'custom', message: 'A domain is required', params: { reason: 'domain_required' } }],
    });
  }

  const name = (input.name ?? template.name).slice(0, 48);
  const stack = template.compose;
  return stores.db.transaction(() => {
    const source = { githubInstallationId: null, repository: null, gitUrl: null, branch: null, templateId: template.id, sealedHookToken: ctx.secrets.seal(generateToken(24), 'hook') };
    const created = stores.applications.create({
      projectId: project.id,
      teamId: project.teamId,
      serverId: server.id,
      name,
      slug: stores.projects.uniqueResourceSlug(project.id, name, stack === undefined ? 'app' : 'stack'),
      ...(stack === undefined ? { kind: 'web', sourceType: 'image', image: template.image, port: template.port } : { kind: 'compose', sourceType: 'raw', image: null, composeFile: stack.file }),
      ...source,
    });
    const application = stores.applications.update(
      created.id,
      // A stack recreates what changed, as every Compose application does; its services carry their own health checks.
      stack === undefined
        ? { healthCheckPath: template.healthCheckPath, healthCheckTimeoutSec: template.healthCheckTimeoutSec, startCommand: template.command ?? null }
        : { strategy: 'recreate', healthCheckTimeoutSec: template.healthCheckTimeoutSec },
    );

    if (hostAccess.length > 0) stores.applications.setHostAccess(application.id, true);

    const domain = !web
      ? null
      : input.domain === undefined
        ? generateDomain(ctx, application, project)
        : stores.domains.create({ applicationId: application.id, teamId: application.teamId, host: input.domain, https: true, port: null, isGenerated: false });
    if (input.domain !== undefined && domain !== null) ctx.domains.followUp(domain.id);
    // The address of a stack leads to one of its services.
    if (stack !== undefined && domain !== null) stores.domains.update(domain.id, { port: template.port, serviceName: stack.service });

    const services = template.services.map((spec) => {
      const service = ctx.services.create(project, { type: spec.type, version: spec.version, name: `${name}-${spec.key}`, serverId: server.id });
      stores.links.create(application.id, service.id, spec.prefix);
      return service;
    });
    for (const volume of template.volumes) stores.volumes.create(application.id, volume.name, volume.mountPath, appVolume(application, volume.name));

    const env = template.env({
      url: domain === null ? null : `${domain.https ? 'https' : 'http'}://${domain.host}`,
      host: domain?.host ?? null,
      https: domain?.https ?? false,
      email: user.email,
      timezone: stores.settings.timezone(),
      secret: templateSecret,
      hex: templateHex,
      base64: templateBase64,
    });
    stores.env.replace({ applicationId: application.id }, Object.entries(env).map(([key, value]) => ({ key, value })));
    stores.projects.touch(project.id);

    const deployment = ctx.deployer.enqueue({ app: stores.applications.get(application.id)!, trigger: 'manual', createdBy: user.id });
    return { application: stores.applications.get(application.id)!, services, deployment };
  });
}
