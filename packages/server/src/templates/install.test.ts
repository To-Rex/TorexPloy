import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createVolumeSchema, ENV_KEY_RE, TEMPLATE_CATEGORIES } from '@ploy/shared';
import { transformCompose } from '../compose/transform.ts';
import { resolveAppEnv } from '../deploy/env.ts';
import { AppError } from '../lib/errors.ts';
import { createContext } from '../main.ts';
import { catalogEntry, linkEnv } from '../services/catalog.ts';
import { findTemplate, TEMPLATES, templateBase64, templateHex, templateSecret, type TemplateContext } from './catalog.ts';
import { installTemplate } from './install.ts';

const REFERENCE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
/** What Compose interpolates in a file: `${NAME}` and `${NAME:-default}`, but not the escaped `${NAME}`. */
const INTERPOLATED = /(?<!\$)\$\{([A-Za-z_][A-Za-z0-9_]*)[^}]*\}/g;

const sample: TemplateContext = {
  url: 'https://app.example.uz',
  host: 'app.example.uz',
  https: true,
  email: 'owner@example.uz',
  timezone: 'Asia/Tashkent',
  secret: templateSecret,
  hex: templateHex,
  base64: templateBase64,
};

test('every template is well-formed and every ${reference} resolves', () => {
  const ids = new Set<string>();
  for (const template of TEMPLATES) {
    assert.ok(!ids.has(template.id), `duplicate id ${template.id}`);
    ids.add(template.id);
    assert.ok((TEMPLATE_CATEGORIES as readonly string[]).includes(template.category), template.id);
    assert.match(template.image, /:[A-Za-z0-9._-]+$/, `${template.id} pins a tag`);
    // Port 0: a stack without a web page, which gets no address.
    assert.ok((template.port >= 1 && template.port <= 65_535) || (template.port === 0 && template.compose !== undefined && !template.needsUrl), `${template.id}: port`);
    assert.ok(template.hostPorts === undefined || template.compose !== undefined, `${template.id}: only a stack publishes ports`);
    for (const volume of template.volumes) assert.ok(createVolumeSchema.safeParse(volume).success, `${template.id} volume ${volume.mountPath}`);
    assert.equal(new Set(template.services.map((service) => service.prefix)).size, template.services.length, `${template.id} prefixes are distinct`);

    const env = template.env(sample);
    // What the link layer provides: each service's connection variables under its prefix.
    const provided = new Set(Object.keys(env));
    for (const service of template.services) {
      const entry = catalogEntry(service.type);
      if (service.version !== undefined) assert.ok(entry.versions.includes(service.version), `${template.id}: ${service.type} ${service.version} is offered`);
      for (const key of Object.keys(linkEnv(entry, entry.credentials(), 'host', entry.port, service.prefix))) provided.add(key);
    }
    for (const [key, value] of Object.entries(env)) {
      assert.match(key, ENV_KEY_RE, `${template.id}: ${key}`);
      assert.ok(!value.includes('null') && !value.includes('undefined'), `${template.id}: ${key}=${value}`);
      for (const [, name] of value.matchAll(REFERENCE)) assert.ok(provided.has(name!), `${template.id}: ${key} references unknown ${name}`);
    }
    if (template.access.kind === 'login') {
      assert.ok(env[template.access.passwordKey] !== undefined, `${template.id}: password variable exists`);
      if (typeof template.access.user !== 'string') assert.ok(env[template.access.user.key] !== undefined);
    }
    if (template.access.kind === 'key' || template.access.kind === 'password') assert.ok(env[template.access.key] !== undefined, `${template.id}: ${template.access.key} exists`);
    if (template.access.kind === 'file') assert.ok(template.access.path.startsWith('/'), template.id);
    // Paths open in the browser; the shell expands `$VAR` in commands but `${REF}` is only resolved in variables.
    if ('path' in template.access && template.access.path !== undefined) assert.match(template.access.path, /^\//, `${template.id}: access path`);
    if (template.command !== undefined) assert.ok(!template.command.includes('${'), `${template.id}: command uses $VAR, not references`);
    if (template.compose !== undefined) {
      const { file, service } = template.compose;
      assert.deepEqual(template.volumes, [], `${template.id}: a stack names its volumes in its file`);
      assert.equal(template.command, undefined, `${template.id}: a stack's commands are in its file`);
      const stack = transformCompose({ source: file, projectNetwork: 'net', aliasPrefix: template.id, labels: {} });
      // The proxy is the only way in, and nothing of the host is mounted. A VPN server says so (`hostPorts`), and
      // then gets exactly the capability that manages a network and the ports it names, nothing else.
      const vpn = template.hostPorts !== undefined;
      assert.deepEqual(stack.hostAccess, vpn ? [`${service}: cap_add NET_ADMIN`] : [], `${template.id} reaches the host`);
      assert.equal(stack.relativeBinds, false, `${template.id} mounts a directory of the project`);
      assert.ok(stack.services.length > 1 || vpn, `${template.id}: one container is an ordinary template`);
      assert.equal(stack.services.find((entry) => entry.name === service)?.image, template.image, `${template.id}: the address leads to ${service}`);
      for (const entry of stack.services) {
        assert.deepEqual(entry.publishedPorts, (template.hostPorts ?? []).map((port) => Number(port.split('/')[0])), `${template.id}: ${entry.name} publishes a port`);
        for (const port of template.hostPorts ?? []) assert.match(file, new RegExp(`"${port.split('/')[0]}:\\d+/${port.split('/')[1]}"`), `${template.id}: ${port} is in the file`);
        assert.match(entry.image ?? '', /:[A-Za-z0-9._-]+$/, `${template.id}: ${entry.name} pins a tag`);
      }
      // Compose reads the app's variables (links included) and what the engine adds; the address only when there is one for sure.
      const known = new Set([...provided, 'PLOY_APP', ...(template.needsUrl ? ['PLOY_PUBLIC_URL'] : [])]);
      for (const [, name] of file.matchAll(INTERPOLATED)) assert.ok(known.has(name!), `${template.id}: the file reads unknown ${name}`);
      // And every variable the template generates is one the file reads.
      for (const key of Object.keys(env)) assert.ok(file.includes(`\${${key}}`), `${template.id}: nothing reads ${key}`);
    }
    assert.match(template.website, /^https:\/\//, template.id);
    assert.ok(template.memoryMb >= 32 && template.memoryMb <= 8192, template.id);
    // Templates that put the address into their variables must insist on one, or guard against its absence.
    if (!template.needsUrl) {
      const withoutUrl = template.env({ ...sample, url: null, host: null, https: false });
      for (const [key, value] of Object.entries(withoutUrl)) assert.ok(!value.includes('null'), `${template.id}: ${key} tolerates a missing address or sets needsUrl`);
    }
  }
  assert.ok(TEMPLATES.length >= 250, 'the gallery is well stocked');
  assert.ok(TEMPLATES.filter((template) => template.compose !== undefined).length >= 10, 'stacks are on offer');
  assert.ok(TEMPLATES.filter((template) => template.featured === true).length >= 8, 'some templates are featured');
});

test('generated secrets are alphanumeric and fresh', () => {
  const a = templateSecret(40);
  const b = templateSecret(40);
  assert.match(a, /^[A-Za-z0-9]{40}$/);
  assert.notEqual(a, b);
});

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-tpl-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  // No Docker socket: provisioning and the first deployment fail in the background, which is fine here.
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const { stores } = ctx;
  const user = stores.users.create({ email: 'owner@example.uz', name: 'Owner', passwordHash: null, isInstanceAdmin: true });
  const team = stores.teams.create('Ops');
  stores.teams.addMember(team.id, user.id, 'owner');
  const server = stores.servers.ensureLocal('local');
  const project = stores.projects.create(team.id, 'Automation', null);
  return {
    ctx,
    user,
    server,
    project,
    close: async () => {
      // Let background provisioning (which fails fast without Docker) finish before the database closes.
      for (let i = 0; i < 200 && stores.db.all("SELECT 1 FROM services WHERE status = 'provisioning'").length > 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      ctx.domains.stop();
      await ctx.deployer.shutdown();
      await ctx.connections.closeAll();
      stores.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('installing n8n creates a linked database, a volume, variables, an address and a deployment', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    stores.servers.setPublicIp(h.server.id, '203.0.113.7');
    const { application, services, deployment } = installTemplate(h.ctx, h.project, h.user, { templateId: 'n8n', serverId: h.server.id });

    assert.equal(application.templateId, 'n8n');
    assert.equal(application.sourceType, 'image');
    assert.equal(application.image, 'n8nio/n8n:stable');
    assert.equal(application.port, 5678);
    assert.equal(application.healthCheckPath, '/healthz');
    assert.equal(deployment.applicationId, application.id);

    assert.equal(services.length, 1);
    assert.equal(services[0]!.type, 'postgres');
    assert.equal(services[0]!.name, 'n8n-db');
    const links = stores.links.listForApplication(application.id);
    assert.deepEqual(links.map((link) => [link.serviceId, link.prefix]), [[services[0]!.id, 'DB_']]);
    assert.deepEqual(stores.volumes.listForApplication(application.id).map((volume) => volume.mountPath), ['/home/node/.n8n']);

    // No apps domain: the server's IP gives an sslip.io address over HTTP, and n8n is told so.
    const [domain] = stores.domains.listForApplication(application.id);
    assert.match(domain!.host, /^n8n-[a-z0-9]{6}\.203-0-113-7\.sslip\.io$/);
    const resolved = resolveAppEnv(stores, stores.applications.get(application.id)!).env;
    assert.equal(resolved.WEBHOOK_URL, `http://${domain!.host}/`);
    assert.equal(resolved.N8N_SECURE_COOKIE, 'false');
    // References resolve to the linked service at deploy time; credentials are never copied into the app.
    assert.equal(resolved.DB_POSTGRESDB_HOST, services[0]!.slug);
    assert.equal(resolved.DB_POSTGRESDB_PASSWORD, services[0]!.credentials.password);
    assert.equal(stores.env.list({ applicationId: application.id }).find((variable) => variable.key === 'DB_POSTGRESDB_PASSWORD')?.value, '${DB_PGPASSWORD}');
    assert.equal(resolved.N8N_ENCRYPTION_KEY!.length, 32);
    assert.equal(application.startCommand, null);

    // An image whose entrypoint needs arguments gets its start command; the shell expands `$VAR` at start.
    const metrics = installTemplate(h.ctx, h.project, h.user, { templateId: 'victoria-metrics', serverId: h.server.id });
    assert.equal(metrics.application.startCommand, '/victoria-metrics-prod -storageDataPath=/victoria-metrics-data -httpAuth.username=admin -httpAuth.password="$VM_PASSWORD"');
    const keys = templateHex(16);
    assert.match(keys, /^[0-9a-f]{32}$/);
    assert.match(templateBase64(32), /^[A-Za-z0-9+/]{43}=$/);
  } finally {
    await h.close();
  }
});

test('a stack is installed as a Compose application whose address leads to one of its services', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    stores.servers.setPublicIp(h.server.id, '203.0.113.7');
    const template = findTemplate('n8n-queue')!;
    const { application, services, deployment } = installTemplate(h.ctx, h.project, h.user, { templateId: 'n8n-queue', serverId: h.server.id, name: 'Flows' });

    assert.equal(application.kind, 'compose');
    assert.equal(application.sourceType, 'raw');
    assert.equal(application.composeFile, template.compose!.file);
    assert.equal(application.image, null);
    assert.equal(application.templateId, 'n8n-queue');
    assert.equal(deployment.applicationId, application.id);
    // The file names its own volumes; the databases are the platform's, linked as for any template.
    assert.deepEqual(stores.volumes.listForApplication(application.id), []);
    assert.deepEqual(services.map((service) => [service.name, service.type]), [['Flows-db', 'postgres'], ['Flows-redis', 'redis']]);
    assert.deepEqual(stores.links.listForApplication(application.id).map((link) => link.prefix).sort(), ['CACHE_', 'DB_']);

    const [domain] = stores.domains.listForApplication(application.id);
    assert.deepEqual([domain!.serviceName, domain!.port], ['n8n', 5678]);
    // What Compose interpolates into the file at deploy time.
    const resolved = resolveAppEnv(stores, stores.applications.get(application.id)!).env;
    assert.equal(resolved.DB_PGHOST, services[0]!.slug);
    assert.equal(resolved.CACHE_REDIS_PASSWORD, services[1]!.credentials.password);
    assert.equal(resolved.N8N_HOST, domain!.host);
    assert.equal(resolved.N8N_PROTOCOL, 'http');
  } finally {
    await h.close();
  }
});

test('a custom domain is used as given, over HTTPS', async () => {
  const h = await harness();
  try {
    const { application } = installTemplate(h.ctx, h.project, h.user, { templateId: 'ghost', serverId: h.server.id, name: 'Blog', domain: 'blog.example.uz' });
    const { stores } = h.ctx;
    assert.deepEqual(stores.domains.listForApplication(application.id).map((domain) => [domain.host, domain.https, domain.isGenerated]), [['blog.example.uz', true, false]]);
    const resolved = resolveAppEnv(stores, stores.applications.get(application.id)!).env;
    assert.equal(resolved.url, 'https://blog.example.uz');
    assert.equal(stores.services.listForProject(h.project.id).map((service) => service.name).join(), 'Blog-db');
  } finally {
    await h.close();
  }
});

test('a template that needs an address is refused up front when none can be made, leaving nothing behind', async () => {
  const h = await harness();
  try {
    assert.throws(
      () => installTemplate(h.ctx, h.project, h.user, { templateId: 'gitea', serverId: h.server.id }),
      (error: unknown) => error instanceof AppError && error.code === 'validation_failed' && error.issues?.[0]?.path === 'domain',
    );
    assert.equal(h.ctx.stores.applications.listForProject(h.project.id).length, 0);
    assert.equal(h.ctx.stores.services.listForProject(h.project.id).length, 0);

    // Templates that work without an address install fine on the same server.
    const { application } = installTemplate(h.ctx, h.project, h.user, { templateId: 'uptime-kuma', serverId: h.server.id });
    assert.equal(h.ctx.stores.domains.listForApplication(application.id).length, 0);
    assert.throws(() => installTemplate(h.ctx, h.project, h.user, { templateId: 'nope', serverId: h.server.id }), /Unknown template/);
  } finally {
    await h.close();
  }
});

test('a VPN server is installed by a team administrator only, who thereby grants it host access', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    stores.servers.setPublicIp(h.server.id, '203.0.113.7');
    assert.throws(
      () => installTemplate(h.ctx, h.project, h.user, { templateId: 'wg-easy', serverId: h.server.id }),
      (error: unknown) => error instanceof AppError && error.code === 'forbidden' && error.params?.reason === 'compose_host_access',
    );
    assert.equal(stores.applications.listForProject(h.project.id).length, 0);

    const { application } = installTemplate(h.ctx, h.project, h.user, { templateId: 'wg-easy', serverId: h.server.id }, true);
    assert.equal(application.hostAccess, true);
    const [domain] = stores.domains.listForApplication(application.id);
    assert.deepEqual([domain!.serviceName, domain!.port], ['wg-easy', 51821]);
    // The phones connect to the address of the application, which resolves to the server.
    assert.equal(resolveAppEnv(stores, application).env.INIT_HOST, domain!.host);

    // An ordinary stack asks for nothing of the host and is given nothing, whoever installs it.
    assert.equal(installTemplate(h.ctx, h.project, h.user, { templateId: 'karakeep', serverId: h.server.id }, true).application.hostAccess, false);
  } finally {
    await h.close();
  }
});

test('a stack without a web page gets no address, even when one is offered', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    stores.servers.setPublicIp(h.server.id, '203.0.113.7');
    const { application } = installTemplate(h.ctx, h.project, h.user, { templateId: 'wireguard', serverId: h.server.id, domain: 'vpn.example.uz' }, true);
    assert.equal(application.kind, 'compose');
    assert.equal(application.hostAccess, true);
    assert.deepEqual(stores.domains.listForApplication(application.id), []);
  } finally {
    await h.close();
  }
});
