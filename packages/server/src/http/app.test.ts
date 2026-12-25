/**
 * Team-wide lists, container registries and pull request previews through
 * the real HTTP stack (auth, roles, validation, error mapping, signed
 * webhooks), with an Engine API double that answers `POST /auth` the way a
 * registry login does and lists and removes the containers it is given.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { HttpBindings } from '@hono/node-server';
import { createServer } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  API_TOKEN_PREFIX,
  concatZip,
  createZip,
  type ApiErrorBody,
  type ApplicationDto,
  type BootstrapDto,
  type BuildPlanDto,
  type CronJobDto,
  type DeploymentCleanupDto,
  type DeploymentDto,
  type GithubInstallationDto,
  type GithubStatusDto,
  type HealthDto,
  type OverviewDto,
  type Page,
  type PanelDomainStatusDto,
  type VariablesDto,
  type PlatformEvent,
  type PlatformSettingsDto,
  type PreviewDto,
  type PreviewSettingsDto,
  type ProjectDto,
  type DnsAccountDto,
  type RegistryDto,
  type ServerDto,
  type ServiceCatalogEntryDto,
  type ServiceDto,
  type TeamCronJobDto,
  type TeamDeploymentDto,
  type UpdateStatusDto,
} from '@ploy/shared';
import { logPath } from '../deploy/logs.ts';
import { uploadPath, uploadsDir } from '../deploy/uploads.ts';
import { imageRepository } from '../docker/naming.ts';
import { KubeError } from '../kube/client.ts';
import type { AppConfig } from '../lib/config.ts';
import { generateToken, hmac } from '../lib/crypto.ts';
import { runProcessOrThrow } from '../lib/process.ts';
import { createContext } from '../main.ts';
import { importPrivateKey } from '../servers/ssh.ts';
import type { ApplicationRecord } from '../store/index.ts';
import { UpdateChecker } from '../updates/checker.ts';
import { createHttpApp } from './app.ts';

/** What the request handlers read from the Node binding: the peer address. */
const BINDINGS = { incoming: { socket: { remoteAddress: '127.0.0.1' } } } as unknown as HttpBindings;

const WEBHOOK_SECRET = 'webhook-secret-for-the-tests';

/** An inspect answer with what the self-updater reads: state, image, environment and the primary network. */
function fakeInspect(name: string, options: { id?: string; running?: boolean; exitCode?: number; status?: string; image?: string; env?: string[]; networkMode?: string } = {}): Record<string, unknown> {
  const running = options.running ?? true;
  return {
    Id: options.id ?? `${name.replace(/[^a-z0-9]/g, '')}0000000000000000`.slice(0, 64),
    Name: `/${name}`,
    Created: '',
    RestartCount: 0,
    Image: 'sha256:' + '1'.repeat(64),
    State: { Status: options.status ?? (running ? 'running' : 'exited'), Running: running, Restarting: false, OOMKilled: false, ExitCode: options.exitCode ?? 0, Error: '', StartedAt: '', FinishedAt: '' },
    Config: { Image: options.image ?? 'torexploy:latest', Labels: {}, Env: options.env ?? [] },
    NetworkSettings: { Networks: { [options.networkMode ?? 'ploy']: { IPAddress: '10.0.0.5', Aliases: [name], NetworkID: 'n1' } } },
    HostConfig: { Memory: 0, NanoCpus: 0, NetworkMode: options.networkMode ?? 'ploy' },
  };
}

async function harness(options: { docker?: boolean; config?: Partial<AppConfig> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-http-'));
  const dockerSocket = join(dir, 'docker.sock');
  /** Logins the fake registry accepts (username → password). */
  const logins = new Map<string, string>([['robot', 'right-password']]);
  const authCalls: { username: string; password: string; serveraddress: string }[] = [];
  /** Containers the daemon lists (label filters honoured), and the ids removed through it. */
  const containers: { Id: string; Names: string[]; Image: string; Labels: Record<string, string>; State: string; Status: string; Created: number }[] = [];
  const removedContainers: string[] = [];
  /** Containers the daemon can inspect (by name), what it was asked to create, and the logs it serves (by id). */
  const inspects = new Map<string, Record<string, unknown>>();
  const created: { name: string; spec: Record<string, unknown> }[] = [];
  const logs = new Map<string, string>();
  const findInspect = (ref: string): Record<string, unknown> | undefined =>
    inspects.get(ref) ?? [...inspects.values()].find((item) => String(item.Id) === ref || String(item.Id).startsWith(ref));
  const daemon = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://docker');
      const path = url.pathname.replace(/^\/v1\.\d+/, '');
      res.setHeader('content-type', 'application/json');
      if (path === '/containers/json') {
        const labels = ((JSON.parse(url.searchParams.get('filters') ?? '{}') as { label?: string[] }).label ?? []).map((label) => label.split('='));
        return void res.end(JSON.stringify(containers.filter((container) => labels.every(([key, value]) => container.Labels[key!] === value))));
      }
      const container = /^\/containers\/([^/]+)$/.exec(path);
      if (container !== null && req.method === 'DELETE') {
        const ref = decodeURIComponent(container[1]!);
        const index = containers.findIndex((item) => item.Id === ref);
        if (index !== -1) removedContainers.push(...containers.splice(index, 1).map((item) => item.Id));
        for (const [name, item] of inspects) if (name === ref || item.Id === ref) inspects.delete(name);
        res.statusCode = 204;
        res.removeHeader('content-type');
        return void res.end();
      }
      const inspect = /^\/containers\/([^/]+)\/(json|start|logs)$/.exec(path);
      if (inspect !== null) {
        const found = findInspect(decodeURIComponent(inspect[1]!));
        if (found === undefined) {
          res.statusCode = 404;
          return void res.end(JSON.stringify({ message: 'No such container' }));
        }
        if (inspect[2] === 'json') return void res.end(JSON.stringify(found));
        if (inspect[2] === 'start') {
          found.State = { ...(found.State as Record<string, unknown>), Status: 'running', Running: true };
          res.statusCode = 204;
          res.removeHeader('content-type');
          return void res.end();
        }
        const text = Buffer.from(logs.get(String(found.Id)) ?? '', 'utf8');
        const header = Buffer.alloc(8);
        header[0] = 1;
        header.writeUInt32BE(text.length, 4);
        res.setHeader('content-type', 'application/octet-stream');
        return void res.end(Buffer.concat([header, text]));
      }
      if (path === '/containers/create' && req.method === 'POST') {
        const name = url.searchParams.get('name')!;
        const spec = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        created.push({ name, spec });
        const id = `c${String(created.length).padStart(11, '0')}${'0'.repeat(52)}`;
        inspects.set(name, fakeInspect(name, { id, running: false, status: 'created', image: String(spec.Image), env: (spec.Env as string[]) ?? [] }));
        containers.push({ Id: id, Names: [`/${name}`], Image: String(spec.Image), Labels: (spec.Labels as Record<string, string>) ?? {}, State: 'created', Status: '', Created: 0 });
        res.statusCode = 201;
        return void res.end(JSON.stringify({ Id: id }));
      }
      if (path === '/images/json') return void res.end('[]');
      if (path === '/version') return void res.end(JSON.stringify({ Version: '28.0.1', ApiVersion: '1.47', Os: 'linux', Arch: 'amd64' }));
      if (path === '/auth' && req.method === 'POST') {
        const credentials = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { username: string; password: string; serveraddress: string };
        authCalls.push(credentials);
        if (logins.get(credentials.username) === credentials.password) return void res.end(JSON.stringify({ Status: 'Login Succeeded' }));
        res.statusCode = 401;
        return void res.end(JSON.stringify({ message: `login attempt to https://${credentials.serveraddress}/v2/ failed with status: 401 Unauthorized` }));
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: `fake daemon: unhandled ${req.method} ${path}` }));
    });
  });
  if (options.docker !== false) await new Promise<void>((resolve) => daemon.listen(dockerSocket, resolve));

  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket, logLevel: 'error', ...options.config });
  const { stores } = ctx;
  const local = stores.servers.ensureLocal('local');

  const member = (teamId: string, email: string, role: 'viewer' | 'developer' | 'admin' | 'owner', isInstanceAdmin = false): string => {
    const user = stores.users.create({ email, name: email.split('@')[0]!, passwordHash: null, isInstanceAdmin });
    stores.teams.addMember(teamId, user.id, role);
    return stores.tokens.create({ userId: user.id, teamId, name: 'test', expiresAt: null, tokenPrefix: API_TOKEN_PREFIX }).token;
  };
  /** A GitHub-source application of `acme/shop` through installation 42. */
  const githubApp = (teamId: string, projectId: string, name: string, options: { branch?: string; kind?: 'web' | 'worker'; installationId?: number } = {}): ApplicationRecord =>
    stores.applications.create({
      projectId,
      teamId,
      serverId: local.id,
      name,
      slug: stores.projects.uniqueResourceSlug(projectId, name, 'app'),
      kind: options.kind ?? 'web',
      sourceType: 'github',
      githubInstallationId: options.installationId ?? 42,
      repository: 'acme/shop',
      gitUrl: null,
      branch: options.branch ?? 'main',
      image: null,
      sealedHookToken: ctx.secrets.seal(generateToken(), 'hook'),
    });
  const application = (teamId: string, projectId: string, name: string, kind: 'web' | 'worker', image: string): ApplicationRecord =>
    stores.applications.create({
      projectId,
      teamId,
      serverId: local.id,
      name,
      slug: stores.projects.uniqueResourceSlug(projectId, name, 'app'),
      kind,
      sourceType: 'image',
      githubInstallationId: null,
      repository: null,
      gitUrl: null,
      branch: null,
      image,
      sealedHookToken: ctx.secrets.seal(generateToken(), 'hook'),
    });

  const teamA = stores.teams.create('Acme');
  const teamB = stores.teams.create('Rival');
  const tokens = {
    owner: member(teamA.id, 'owner@acme.uz', 'owner'),
    developer: member(teamA.id, 'dev@acme.uz', 'developer'),
    viewer: member(teamA.id, 'viewer@acme.uz', 'viewer'),
    rival: member(teamB.id, 'owner@rival.uz', 'owner'),
    /** The instance administrator, who is also an owner of team A. */
    instanceAdmin: member(teamA.id, 'root@acme.uz', 'owner', true),
  };

  const app = createHttpApp(ctx);
  /** A JSON request, or a raw one when `body` is a Buffer (archive uploads); `headers` are added as given. */
  const call = async <T>(token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> => {
    const raw = body instanceof Buffer ? body : body === undefined ? undefined : JSON.stringify(body);
    const response = await app.request(
      path,
      {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined || body instanceof Buffer ? {} : { 'content-type': 'application/json' }), ...headers },
        ...(raw === undefined ? {} : { body: raw }),
      },
      BINDINGS,
    );
    return { status: response.status, body: (await response.json()) as T };
  };

  /** A request whose body is not JSON (event streams, downloads). */
  const raw = async (token: string, method: string, path: string): Promise<Response> => app.request(path, { method, headers: { authorization: `Bearer ${token}` } }, BINDINGS);

  /** Connect a GitHub App (installation 42 on team A) whose webhooks are signed with WEBHOOK_SECRET. */
  const connectGithub = (): void => {
    stores.settings.setRaw(
      'github.app',
      ctx.secrets.sealJson(
        {
          baseUrl: 'https://panel.example.uz',
          appId: 1,
          slug: 'torexploy-test',
          name: 'TorexPloy test',
          htmlUrl: 'https://github.com/apps/torexploy-test',
          owner: 'acme',
          clientId: 'Iv1.test',
          clientSecret: 'client-secret',
          webhookSecret: WEBHOOK_SECRET,
          privateKey: 'not a key: nothing in these tests may call GitHub',
        },
        'github',
      ),
    );
    stores.installations.upsert({ id: 42, teamId: teamA.id, accountLogin: 'acme', accountType: 'Organization', avatarUrl: null, repositorySelection: 'all' });
  };

  /** Deliver a webhook the way GitHub does: raw JSON signed with HMAC-SHA256. */
  const webhook = async (event: string, payload: unknown, signature?: string): Promise<{ status: number; body: { ok?: boolean; result?: string } & Partial<ApiErrorBody> }> => {
    const raw = JSON.stringify(payload);
    const response = await app.request(
      '/api/webhooks/github',
      { method: 'POST', headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-hub-signature-256': signature ?? `sha256=${hmac(WEBHOOK_SECRET, raw)}` }, body: raw },
      BINDINGS,
    );
    return { status: response.status, body: (await response.json()) as { ok?: boolean; result?: string } & Partial<ApiErrorBody> };
  };

  return {
    ctx,
    local,
    teamA,
    teamB,
    tokens,
    logins,
    authCalls,
    containers,
    removedContainers,
    inspects,
    created,
    logs,
    application,
    githubApp,
    call,
    raw,
    connectGithub,
    webhook,
    close: async () => {
      ctx.domains.stop();
      await ctx.deployer.shutdown();
      await ctx.connections.closeAll();
      stores.db.close();
      daemon.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('POST /api/projects/:id/services takes hand-chosen credentials, a public port and a memory limit, and refuses what the engine lacks', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const base = { serverId: h.local.id };
    const made = await h.call<ServiceDto>(h.tokens.developer, 'POST', `/api/projects/${shop.id}/services`, {
      ...base,
      type: 'mariadb',
      name: 'Orders',
      credentials: { username: 'orders_app', password: 'Secret-Pass.123', database: 'orders', rootPassword: 'Root-Pass.123' },
      publicPort: 3307,
      memoryLimitMb: 768,
    });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const record = stores.services.get(made.body.id)!;
    assert.deepEqual(record.credentials, { username: 'orders_app', password: 'Secret-Pass.123', database: 'orders', rootPassword: 'Root-Pass.123' });
    assert.deepEqual([record.publicPort, record.memoryLimitMb], [3307, 768]);

    // Anything left out is generated as before.
    const partial = await h.call<ServiceDto>(h.tokens.developer, 'POST', `/api/projects/${shop.id}/services`, { ...base, type: 'postgres', name: 'Catalog', credentials: { password: 'Only-Pass.123' } });
    assert.equal(partial.status, 201);
    const generated = stores.services.get(partial.body.id)!;
    assert.equal(generated.credentials.password, 'Only-Pass.123');
    assert.match(generated.credentials.username!, /^u[a-z0-9]+$/);
    assert.equal(generated.credentials.database, 'app');
    assert.equal(generated.publicPort, null);

    const refused = async (body: Record<string, unknown>) => (await h.call<ApiErrorBody>(h.tokens.developer, 'POST', `/api/projects/${shop.id}/services`, { ...base, ...body })).body.error;
    assert.equal((await refused({ type: 'redis', name: 'Cache', credentials: { username: 'nope', password: 'Cache-Pass.123' } })).issues?.[0]?.path, 'credentials.username', 'Redis has no user name');
    assert.equal((await refused({ type: 'postgres', name: 'Weak', credentials: { password: 'short' } })).code, 'validation_failed');
    assert.equal((await refused({ type: 'postgres', name: 'Spaces', credentials: { password: 'has space in it' } })).code, 'validation_failed');
    assert.equal((await refused({ type: 'postgres', name: 'Reserved', publicPort: 80 })).issues?.[0]?.path, 'publicPort');
    assert.equal((await refused({ type: 'postgres', name: 'Taken', publicPort: 3307 })).code, 'conflict');
    assert.equal(stores.services.listForProject(shop.id).length, 2, 'refused requests create nothing');
    // The catalog tells the dashboard which fields each engine has.
    const catalog = await h.call<ServiceCatalogEntryDto[]>(h.tokens.viewer, 'GET', '/api/catalog/services');
    assert.deepEqual(catalog.body.find((entry) => entry.type === 'mysql')?.credentialFields, ['username', 'password', 'database', 'rootPassword']);
    assert.deepEqual(catalog.body.find((entry) => entry.type === 'redis')?.credentialFields, ['password']);
    // Provisioning fails fast against the fake daemon; let it settle before the database closes.
    for (let i = 0; i < 300 && stores.db.all("SELECT 1 FROM services WHERE status = 'provisioning'").length > 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));

    // A live copy is for PostgreSQL, and needs a second server.
    const liveCopy = (id: string, on: boolean) => h.call<ServiceDto & ApiErrorBody>(h.tokens.developer, 'PATCH', `/api/services/${id}`, { liveCopy: on });
    assert.equal((await liveCopy(made.body.id, true)).status, 400);
    assert.equal((await liveCopy(partial.body.id, true)).status, 400);
    const spare = stores.servers.createSsh({ teamId: h.teamA.id, name: 'spare', host: '203.0.113.9', port: 22, username: 'root', sealedPrivateKey: 'x', publicKey: 'x', hostKey: null });
    stores.servers.update(h.local.id, { standbyServerId: spare.id });
    const kept = await liveCopy(partial.body.id, true);
    assert.deepEqual([kept.status, kept.body.liveCopy, kept.body.liveCopyState?.server?.name], [200, true, 'spare']);
    assert.equal((await liveCopy(partial.body.id, false)).body.liveCopyState?.status, 'off');
    assert.equal(made.body.liveCopyState, null);
  } finally {
    await h.close();
  }
});

test('the deploy hook URL uses the panel domain when there is one, else the address the request came in on', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const web = h.application(h.teamA.id, shop.id, 'Web', 'web', 'nginx:alpine');
    const token = h.ctx.secrets.open(web.deployHookToken!, 'hook');

    // No domain yet: the hook is still reachable where the dashboard is, so that address is shown (tests reach the app at localhost).
    const bare = await h.call<ApplicationDto>(h.tokens.developer, 'GET', `/api/applications/${web.id}`);
    assert.equal(bare.body.deployHookUrl, `http://localhost/api/hooks/deploy/${web.id}/${token}`);
    const listed = await h.call<ApplicationDto[]>(h.tokens.developer, 'GET', '/api/applications');
    assert.equal(listed.body.find((item) => item.id === web.id)?.deployHookUrl, `http://localhost/api/hooks/deploy/${web.id}/${token}`);
    // That URL works without any domain.
    const fired = await h.raw(h.tokens.viewer, 'POST', `/api/hooks/deploy/${web.id}/${token}`);
    assert.ok([200, 202].includes(fired.status), `hook answered ${fired.status}`);

    // With a panel domain the public address wins.
    stores.settings.updatePlatform({ platformDomain: 'deploy.example.uz' });
    const named = await h.call<ApplicationDto>(h.tokens.developer, 'GET', `/api/applications/${web.id}`);
    assert.equal(named.body.deployHookUrl, `https://deploy.example.uz/api/hooks/deploy/${web.id}/${token}`);
    for (let i = 0; i < 300 && stores.deployments.listOpen().length > 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    await h.close();
  }
});

test('variables keep the .env text they were saved as: comments and switched-off lines survive, and the text follows later changes', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const web = h.application(h.teamA.id, shop.id, 'Web', 'web', 'nginx:alpine');
    const url = `/api/applications/${web.id}/variables`;
    const empty = await h.call<VariablesDto>(h.tokens.developer, 'GET', url);
    assert.deepEqual([empty.body.variables, empty.body.text], [[], null]);

    const text = ['# Database', 'DATABASE_URL="postgres://db/app"  # primary', '', '# DEBUG=1', 'PORT=3000'].join('\n');
    const variables = [{ key: 'DATABASE_URL', value: 'postgres://db/app' }, { key: 'PORT', value: '3000' }];
    const saved = await h.call<VariablesDto>(h.tokens.developer, 'PUT', url, { variables, text });
    assert.equal(saved.status, 200);
    assert.deepEqual([saved.body.variables, saved.body.text], [variables, text]);
    assert.equal((await h.call<VariablesDto>(h.tokens.developer, 'GET', url)).body.text, text);
    assert.equal(stores.applications.get(web.id)!.configUpdatedAt !== web.configUpdatedAt, true, 'the variables changed: a deploy is due');

    // Only a comment changed: nothing that runs did, so no deploy is asked for, but the text is kept.
    const before = stores.applications.get(web.id)!.configUpdatedAt;
    const noted = await h.call<VariablesDto>(h.tokens.developer, 'PUT', url, { variables, text: `${text}\n# TODO: rotate` });
    assert.equal(noted.body.text, `${text}\n# TODO: rotate`);
    assert.equal(stores.applications.get(web.id)!.configUpdatedAt, before);

    // A client that sends no text (the API, a script) changes the variables; the text is brought up to date.
    const scripted = await h.call<VariablesDto>(h.tokens.developer, 'PUT', url, { variables: [{ key: 'DATABASE_URL', value: 'postgres://db/app' }, { key: 'PORT', value: '8080' }, { key: 'EXTRA', value: 'x y' }] });
    assert.equal(scripted.body.text, ['# Database', 'DATABASE_URL="postgres://db/app"  # primary', '', '# DEBUG=1', 'PORT=8080', '# TODO: rotate', "EXTRA='x y'"].join('\n'));

    // A text that says something else than the variables is dropped rather than trusted; null forgets it too.
    const lying = await h.call<VariablesDto>(h.tokens.developer, 'PUT', url, { variables, text: 'PORT=1' });
    assert.deepEqual([lying.status, lying.body.variables, lying.body.text], [200, variables, null]);
    await h.call(h.tokens.developer, 'PUT', url, { variables, text });
    assert.equal((await h.call<VariablesDto>(h.tokens.developer, 'PUT', url, { variables, text: null })).body.text, null);
    assert.equal((await h.call<ApiErrorBody>(h.tokens.developer, 'PUT', url, { variables, text: 'x'.repeat(400_001) })).status, 422);
    assert.equal((await h.call(h.tokens.viewer, 'PUT', url, { variables, text })).status, 403);

    // Project variables keep theirs the same way.
    const shared = await h.call<VariablesDto>(h.tokens.developer, 'PUT', `/api/projects/${shop.id}/variables`, { variables: [{ key: 'REGION', value: 'tas' }], text: '# everywhere\nREGION=tas' });
    assert.equal(shared.body.text, '# everywhere\nREGION=tas');
    assert.equal((await h.call<VariablesDto>(h.tokens.developer, 'GET', `/api/projects/${shop.id}/variables`)).body.text, '# everywhere\nREGION=tas');
  } finally {
    await h.close();
  }
});

test('deployment history: one finished deployment can be deleted, and a clean-up keeps the active and the newest', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const web = h.application(h.teamA.id, shop.id, 'Web', 'web', 'nginx:alpine');
    const deploy = (day: number, status: 'succeeded' | 'failed' | 'cancelled' | null, image: string | null = null): string => {
      const id = stores.deployments.create({ application: web, trigger: 'manual', createdBy: null }).id;
      stores.db.run('UPDATE deployments SET created_at = ? WHERE id = ?', `2026-03-0${day}T00:00:00.000Z`, id);
      if (image !== null) stores.deployments.setImage(id, image, 1000);
      if (status !== null) stores.deployments.finish(id, status);
      return id;
    };
    const repo = imageRepository(web);
    const first = deploy(1, 'succeeded', `${repo}:one`);
    const failed = deploy(2, 'failed');
    const active = deploy(3, 'succeeded', `${repo}:three`);
    const cancelled = deploy(4, 'cancelled');
    const newestFinished = deploy(5, 'succeeded', `${repo}:five`);
    const running = deploy(6, null);
    stores.applications.setActiveDeployment(web.id, active);
    mkdirSync(join(h.ctx.config.dataDir, 'logs', 'deployments'), { recursive: true });
    writeFileSync(logPath(h.ctx.config.dataDir, 'deployments', failed), '{"seq":1}\n');

    assert.equal((await h.call(h.tokens.viewer, 'DELETE', `/api/deployments/${failed}`)).status, 403);
    assert.equal((await h.call<ApiErrorBody>(h.tokens.developer, 'DELETE', `/api/deployments/${active}`)).body.error.code, 'conflict');
    assert.equal((await h.call<ApiErrorBody>(h.tokens.developer, 'DELETE', `/api/deployments/${running}`)).body.error.code, 'deployment_in_progress');

    const deleted = await h.call<{ deleted: boolean }>(h.tokens.developer, 'DELETE', `/api/deployments/${failed}`);
    assert.equal(deleted.status, 200);
    assert.equal(stores.deployments.get(failed), undefined);
    assert.equal(existsSync(logPath(h.ctx.config.dataDir, 'deployments', failed)), false, 'the log goes with the deployment');
    assert.equal((await h.call(h.tokens.developer, 'DELETE', `/api/deployments/${failed}`)).status, 404);

    // The plan spares the active deployment, the newest (here the one still queued) and anything else in flight.
    const plan = await h.call<DeploymentCleanupDto>(h.tokens.viewer, 'GET', `/api/applications/${web.id}/deployments/cleanup`);
    assert.deepEqual(plan.body, { removable: 3, keptActive: 3, keptNewest: 6 });
    assert.equal((await h.call(h.tokens.viewer, 'POST', `/api/applications/${web.id}/deployments/cleanup`)).status, 403);
    const cleaned = await h.call<{ removed: number; imagesRemoved: number }>(h.tokens.developer, 'POST', `/api/applications/${web.id}/deployments/cleanup`);
    assert.equal(cleaned.body.removed, 3);
    assert.deepEqual(stores.deployments.listFinished(web.id).map((deployment) => deployment.id), [active], 'only the active deployment remains among the finished ones');
    assert.equal(stores.deployments.get(running)?.status, 'queued');
    assert.deepEqual((await h.call<DeploymentCleanupDto>(h.tokens.viewer, 'GET', `/api/applications/${web.id}/deployments/cleanup`)).body.removable, 0);
    // Numbers stay stable after deletions.
    assert.deepEqual([stores.deployments.get(active)!.seq, stores.deployments.get(running)!.seq], [3, 6]);
    for (const id of [first, cancelled, newestFinished]) assert.equal(stores.deployments.get(id), undefined);
  } finally {
    await h.close();
  }
});

test('GET /api/deployments pages the whole team newest first, filters by status, and stays inside the team', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const web = h.application(h.teamA.id, shop.id, 'Web', 'web', 'nginx:alpine');
    const jobs = h.application(h.teamA.id, shop.id, 'Jobs', 'worker', 'busybox');
    const rivalProject = stores.projects.create(h.teamB.id, 'Rival', null);
    const rivalApp = h.application(h.teamB.id, rivalProject.id, 'Rival', 'web', 'nginx:alpine');

    const deploy = (application: ApplicationRecord, day: number): string => {
      const id = stores.deployments.create({ application, trigger: 'manual', createdBy: null }).id;
      stores.db.run('UPDATE deployments SET created_at = ? WHERE id = ?', `2026-03-0${day}T00:00:00.000Z`, id);
      return id;
    };
    const oldest = deploy(web, 1);
    const failed = deploy(jobs, 2);
    const building = deploy(web, 3);
    const newest = deploy(jobs, 4);
    deploy(rivalApp, 5);
    stores.deployments.finish(oldest, 'succeeded');
    stores.deployments.finish(failed, 'failed', 'boom', 'crash');
    stores.deployments.markStarted(building);

    const all = await h.call<Page<TeamDeploymentDto>>(h.tokens.viewer, 'GET', '/api/deployments');
    assert.equal(all.status, 200);
    assert.deepEqual(all.body.items.map((item) => item.id), [newest, building, failed, oldest]);
    assert.equal(all.body.nextCursor, null);
    const first = all.body.items[0]!;
    assert.equal(first.applicationName, 'Jobs');
    assert.equal(first.applicationKind, 'worker');
    assert.equal(first.projectName, 'Shop');
    assert.equal(first.applicationId, jobs.id);

    const page1 = await h.call<Page<TeamDeploymentDto>>(h.tokens.viewer, 'GET', '/api/deployments?limit=3');
    assert.equal(page1.body.items.length, 3);
    assert.ok(page1.body.nextCursor !== null);
    const page2 = await h.call<Page<TeamDeploymentDto>>(h.tokens.viewer, 'GET', `/api/deployments?limit=3&cursor=${page1.body.nextCursor}`);
    assert.deepEqual(page2.body.items.map((item) => item.id), [oldest]);
    assert.equal(page2.body.nextCursor, null);

    const active = await h.call<Page<TeamDeploymentDto>>(h.tokens.viewer, 'GET', '/api/deployments?status=active');
    assert.deepEqual(active.body.items.map((item) => item.id), [newest, building]);
    const onlyFailed = await h.call<Page<TeamDeploymentDto>>(h.tokens.viewer, 'GET', '/api/deployments?status=failed');
    assert.deepEqual(onlyFailed.body.items.map((item) => item.id), [failed]);
    const invalid = await h.call<ApiErrorBody>(h.tokens.viewer, 'GET', '/api/deployments?status=running');
    assert.equal(invalid.status, 422);
    assert.equal(invalid.body.error.code, 'validation_failed');

    const rival = await h.call<Page<TeamDeploymentDto>>(h.tokens.rival, 'GET', '/api/deployments');
    assert.deepEqual(rival.body.items.map((item) => item.applicationName), ['Rival']);

    // The detail route still resolves next to the list, and carries the same shape.
    const detail = await h.call<TeamDeploymentDto>(h.tokens.viewer, 'GET', `/api/deployments/${failed}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.applicationKind, 'worker');
    assert.equal(detail.body.errorCode, 'crash');
    assert.equal((await h.call(h.tokens.rival, 'GET', `/api/deployments/${failed}`)).status, 404);

    const overview = await h.call<{ recentDeployments: TeamDeploymentDto[] }>(h.tokens.viewer, 'GET', '/api/overview');
    assert.deepEqual(overview.body.recentDeployments.map((item) => [item.applicationName, item.applicationKind, item.projectName])[0], ['Jobs', 'worker', 'Shop']);
  } finally {
    await h.close();
  }
});

test('GET /api/cron lists every scheduled job of the team with where it runs', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const billing = stores.projects.create(h.teamA.id, 'Billing', null);
    const web = h.application(h.teamA.id, shop.id, 'Web', 'web', 'nginx:alpine');
    const invoices = h.application(h.teamA.id, billing.id, 'Invoices', 'worker', 'busybox');
    const rivalProject = stores.projects.create(h.teamB.id, 'Rival', null);
    const rivalApp = h.application(h.teamB.id, rivalProject.id, 'Rival', 'web', 'nginx:alpine');
    const job = (application: ApplicationRecord, name: string, enabled = true) =>
      stores.cron.create({ applicationId: application.id, name, schedule: '*/5 * * * *', command: 'echo hi', enabled, timeoutSec: 60, nextRunAt: enabled ? '2026-03-01T00:05:00.000Z' : null });
    job(web, 'sitemap');
    job(web, 'cache warmup', false);
    job(invoices, 'send reminders');
    job(rivalApp, 'rival job');

    const list = await h.call<TeamCronJobDto[]>(h.tokens.viewer, 'GET', '/api/cron');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.map((item) => [item.projectName, item.applicationName, item.name]), [
      ['Billing', 'Invoices', 'send reminders'],
      ['Shop', 'Web', 'cache warmup'],
      ['Shop', 'Web', 'sitemap'],
    ]);
    const sitemap = list.body[2]!;
    assert.equal(sitemap.applicationId, web.id);
    assert.equal(sitemap.projectId, shop.id);
    assert.equal(sitemap.serverName, 'local');
    assert.equal(sitemap.nextRunAt, '2026-03-01T00:05:00.000Z');
    assert.equal(list.body[1]!.nextRunAt, null, 'a disabled job has no next run');
    assert.equal(sitemap.lastRun, null);

    const rival = await h.call<TeamCronJobDto[]>(h.tokens.rival, 'GET', '/api/cron');
    assert.deepEqual(rival.body.map((item) => item.name), ['rival job']);
  } finally {
    await h.close();
  }
});

test('registries: admins add verified credentials, never read them back, and other teams never see them', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const web = h.application(h.teamA.id, shop.id, 'Web', 'web', 'ghcr.io/acme/web:1.0');
    h.application(h.teamA.id, shop.id, 'Proxy', 'web', 'nginx:alpine');
    const input = { name: 'GitHub', serverAddress: 'https://GHCR.io/', username: 'robot', password: 'right-password' };

    assert.equal((await h.call(h.tokens.developer, 'POST', '/api/registries', input)).status, 403, 'developers cannot add credentials');

    const rejected = await h.call<ApiErrorBody>(h.tokens.owner, 'POST', '/api/registries', { ...input, password: 'wrong' });
    assert.equal(rejected.status, 422);
    assert.equal(rejected.body.error.code, 'registry_auth_failed');
    assert.match(rejected.body.error.message, /401 Unauthorized/);
    assert.equal(stores.registries.listForTeam(h.teamA.id).length, 0, 'nothing is saved when the login fails');

    const created = await h.call<RegistryDto>(h.tokens.owner, 'POST', '/api/registries', input);
    assert.equal(created.status, 201);
    assert.equal(created.body.serverAddress, 'ghcr.io', 'scheme, case and trailing slash are normalized');
    assert.equal(created.body.username, 'robot');
    assert.ok(!JSON.stringify(created.body).includes('right-password'), 'the password never comes back');
    assert.deepEqual(created.body.applications, [{ id: web.id, name: 'Web' }]);
    assert.deepEqual(h.authCalls.at(-1), { username: 'robot', password: 'right-password', serveraddress: 'ghcr.io' });

    const duplicate = await h.call<ApiErrorBody>(h.tokens.owner, 'POST', '/api/registries', { ...input, name: 'Again' });
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.body.error.code, 'registry_exists');

    const hub = await h.call<RegistryDto>(h.tokens.owner, 'POST', '/api/registries', { ...input, name: 'Hub', serverAddress: 'index.docker.io' });
    assert.equal(hub.body.serverAddress, 'docker.io');
    assert.equal(h.authCalls.at(-1)!.serveraddress, 'https://index.docker.io/v1/', 'Docker Hub logins use the v1 index URL');
    assert.deepEqual(hub.body.applications.map((item) => item.name), ['Proxy']);

    const listed = await h.call<RegistryDto[]>(h.tokens.developer, 'GET', '/api/registries');
    assert.deepEqual(listed.body.map((item) => item.serverAddress), ['ghcr.io', 'docker.io']);
    assert.deepEqual((await h.call<RegistryDto[]>(h.tokens.rival, 'GET', '/api/registries')).body, []);
    assert.equal((await h.call(h.tokens.viewer, 'GET', '/api/registries')).status, 403);

    const id = created.body.id;
    const calls = h.authCalls.length;
    const renamed = await h.call<RegistryDto>(h.tokens.owner, 'PATCH', `/api/registries/${id}`, { name: 'GitHub Packages' });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.name, 'GitHub Packages');
    assert.equal(h.authCalls.length, calls, 'a rename does not log in again');

    const badPassword = await h.call<ApiErrorBody>(h.tokens.owner, 'PATCH', `/api/registries/${id}`, { password: 'nope' });
    assert.equal(badPassword.body.error.code, 'registry_auth_failed');
    assert.equal(stores.registries.get(id)!.password, 'right-password', 'a rejected change keeps the working credentials');
    const moved = await h.call<ApiErrorBody>(h.tokens.owner, 'PATCH', `/api/registries/${id}`, { serverAddress: 'docker.io' });
    assert.equal(moved.body.error.code, 'registry_exists');

    h.logins.set('robot', 'rotated-password');
    const rotated = await h.call<RegistryDto>(h.tokens.owner, 'PATCH', `/api/registries/${id}`, { password: 'rotated-password' });
    assert.equal(rotated.status, 200);
    assert.equal(stores.registries.get(id)!.password, 'rotated-password');

    assert.deepEqual((await h.call(h.tokens.owner, 'POST', `/api/registries/${id}/test`)).body, { ok: true, error: null });
    h.logins.delete('robot');
    const revoked = await h.call<{ ok: boolean; error: string | null }>(h.tokens.owner, 'POST', `/api/registries/${id}/test`);
    assert.equal(revoked.body.ok, false);
    assert.match(revoked.body.error ?? '', /401 Unauthorized/);

    assert.equal((await h.call(h.tokens.rival, 'PATCH', `/api/registries/${id}`, { name: 'Mine now' })).status, 404);
    assert.equal((await h.call(h.tokens.rival, 'DELETE', `/api/registries/${id}`)).status, 404);
    assert.equal((await h.call(h.tokens.developer, 'DELETE', `/api/registries/${id}`)).status, 403);

    assert.deepEqual((await h.call(h.tokens.owner, 'DELETE', `/api/registries/${id}`)).body, { ok: true });
    assert.equal(stores.applications.get(web.id)!.image, 'ghcr.io/acme/web:1.0', 'applications keep their image reference');
    assert.deepEqual((await h.call<RegistryDto[]>(h.tokens.owner, 'GET', '/api/registries')).body.map((item) => item.name), ['Hub']);

    const audit = stores.db.all("SELECT action FROM audit_log WHERE action LIKE 'registry.%' ORDER BY created_at").map((row) => String(row.action));
    assert.deepEqual(audit, ['registry.created', 'registry.created', 'registry.updated', 'registry.updated', 'registry.deleted']);
    assert.ok(stores.db.all('SELECT metadata FROM audit_log').every((row) => !/right-password|rotated-password/.test(String(row.metadata))), 'no secret reaches the audit log');
  } finally {
    await h.close();
  }
});

test('DNS accounts: only admins see them, a token is tried before it is kept and never comes back', async () => {
  const h = await harness();
  try {
    let zones = ['acme.uz'];
    h.ctx.dns.client = (token) => ({
      writableZones: async () => {
        if (token.startsWith('wrong')) throw new Error('Cloudflare answered 403: Invalid access token');
        return zones;
      },
      point: async () => 'elsewhere',
    });
    const input = { name: 'Cloudflare', token: 'right-token-0123456789' };
    assert.equal((await h.call(h.tokens.developer, 'GET', '/api/dns-accounts')).status, 403);
    assert.equal((await h.call(h.tokens.developer, 'POST', '/api/dns-accounts', input)).status, 403);
    const rejected = await h.call<ApiErrorBody>(h.tokens.owner, 'POST', '/api/dns-accounts', { ...input, token: 'wrong-token-0123456789' });
    assert.deepEqual([rejected.status, rejected.body.error.code], [422, 'dns_token_rejected']);
    zones = [];
    assert.equal((await h.call<ApiErrorBody>(h.tokens.owner, 'POST', '/api/dns-accounts', input)).body.error.code, 'dns_no_zones');
    zones = ['acme.uz'];
    const created = await h.call<DnsAccountDto>(h.tokens.owner, 'POST', '/api/dns-accounts', input);
    assert.equal(created.status, 201);
    assert.deepEqual([created.body.zones, created.body.error], [['acme.uz'], null]);
    const listed = await h.call<DnsAccountDto[]>(h.tokens.owner, 'GET', '/api/dns-accounts');
    assert.equal(listed.body.length, 1);
    assert.ok(!JSON.stringify([created.body, listed.body]).includes('right-token'), 'the token never comes back');

    zones = [];
    assert.equal((await h.call<DnsAccountDto>(h.tokens.owner, 'POST', `/api/dns-accounts/${created.body.id}/test`)).body.error, 'no_zones');
    assert.deepEqual((await h.call<DnsAccountDto[]>(h.tokens.rival, 'GET', '/api/dns-accounts')).body, []);
    assert.equal((await h.call(h.tokens.rival, 'DELETE', `/api/dns-accounts/${created.body.id}`)).status, 404, 'not of another team');
    assert.equal((await h.call(h.tokens.owner, 'DELETE', `/api/dns-accounts/${created.body.id}`)).status, 200);
    assert.equal(h.ctx.stores.dnsAccounts.listAll().length, 0);
  } finally {
    await h.close();
  }
});

test('a cluster that turns the panel away is a server out of reach, never the panel\'s own 401', async () => {
  const h = await harness();
  try {
    // What the API client throws when a cluster answers 401, on its way out of a route.
    h.ctx.stores.servers.listForTeam = () => {
      throw new KubeError('server_unreachable', 'Unauthorized', 'kube_unauthorized', 401);
    };
    const refused = await h.call<ApiErrorBody>(h.tokens.owner, 'GET', '/api/servers');
    assert.equal(refused.status, 502);
    assert.equal(refused.body.error.code, 'server_unreachable');
    assert.deepEqual(refused.body.error.params, { reason: 'kube_unauthorized' });
  } finally {
    await h.close();
  }
});

test('registry credentials cannot be checked without Docker: docker_unavailable, nothing saved', async () => {
  const h = await harness({ docker: false });
  try {
    const response = await h.call<ApiErrorBody>(h.tokens.owner, 'POST', '/api/registries', { name: 'GitHub', serverAddress: 'ghcr.io', username: 'robot', password: 'right-password' });
    assert.equal(response.status, 503);
    assert.equal(response.body.error.code, 'docker_unavailable');
    assert.equal(h.ctx.stores.registries.listForTeam(h.teamA.id).length, 0);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// Pull request previews
// ---------------------------------------------------------------------------

/** A 40-character commit id derived from `n`. */
const sha = (n: number): string => String(n).padStart(40, 'c');

/** A `pull_request` delivery as GitHub sends it (the fields previews read). */
function pullRequestEvent(action: string, number: number, options: { head?: string; base?: string; title?: string; fork?: boolean; installation?: number } = {}) {
  return {
    action,
    number,
    installation: { id: options.installation ?? 42 },
    sender: { login: 'dilnoza' },
    repository: { full_name: 'acme/shop' },
    pull_request: {
      number,
      title: options.title ?? `Feature ${number}`,
      html_url: `https://github.com/acme/shop/pull/${number}`,
      user: { login: 'aziz' },
      head: { ref: `feature/${number}`, sha: options.head ?? sha(number), repo: { full_name: options.fork === true ? 'stranger/shop' : 'acme/shop' } },
      base: { ref: options.base ?? 'main', repo: { full_name: 'acme/shop' } },
    },
  };
}

/** Deployments stay queued in these tests: they check what is enqueued, not what a build does. */
async function previewHarness() {
  const h = await harness();
  await h.ctx.deployer.shutdown();
  h.connectGithub();
  h.ctx.stores.settings.updatePlatform({ appsDomain: 'apps.example.uz' });
  return h;
}

test('pull request webhooks: opened creates and deploys a preview, synchronize refreshes and redeploys it, closed removes it', async () => {
  const h = await previewHarness();
  try {
    const { stores } = h.ctx;
    const events: PlatformEvent[] = [];
    h.ctx.bus.onTeamEvent(({ event }) => events.push(event));
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const web = h.githubApp(h.teamA.id, shop.id, 'Web');
    stores.applications.update(web.id, { port: 3000, healthCheckPath: '/health', cpuLimit: 0.5, memoryLimitMb: 256, replicas: 3, strategy: 'recreate', buildType: 'dockerfile', dockerfilePath: 'docker/Dockerfile' });
    stores.env.replace({ applicationId: web.id }, [{ key: 'DATABASE_URL', value: 'postgres://parent' }, { key: 'KEEP', value: '1' }]);
    const db = stores.services.create({
      id: 'svc_previewtest0001',
      projectId: shop.id,
      teamId: h.teamA.id,
      serverId: h.local.id,
      name: 'db',
      slug: 'db',
      type: 'postgres',
      version: '17',
      credentials: { username: 'app', password: 'db-password', database: 'app' },
      internalPort: 5432,
      containerName: 'ploy-db-previewtest',
      volumeName: 'ploy-data-previewtest',
      memoryLimitMb: null,
    });
    stores.links.create(web.id, db.id, 'MAIN_');

    const enabled = await h.call<ApplicationDto>(h.tokens.developer, 'PATCH', `/api/applications/${web.id}`, {
      previewsEnabled: true,
      previewLimit: 2,
      previewEnv: 'DATABASE_URL=postgres://preview\n# previews only\nEXTRA="two words"',
    });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.previewsEnabled, true);
    assert.equal(enabled.body.previewLimit, 2);
    assert.equal(enabled.body.parentApplicationId, null);
    assert.equal(enabled.body.pullRequest, null);
    assert.ok(!String(stores.db.scalar('SELECT preview_env_sealed FROM applications WHERE id = ?', web.id)).includes('postgres://preview'), 'preview variables are sealed at rest');
    const settings = await h.call<PreviewSettingsDto>(h.tokens.developer, 'GET', `/api/applications/${web.id}/preview-settings`);
    assert.deepEqual(settings.body, { enabled: true, limit: 2, env: 'DATABASE_URL=postgres://preview\n# previews only\nEXTRA="two words"', webhookReady: true });

    // Only GitHub can open previews: the signature is checked first.
    assert.equal((await h.webhook('pull_request', pullRequestEvent('opened', 7), 'sha256=0000')).status, 401);
    assert.equal(stores.applications.listPreviews(web.id).length, 0);

    const opened = await h.webhook('pull_request', pullRequestEvent('opened', 7));
    assert.equal(opened.status, 200);
    assert.equal(opened.body.result, 'queued 1 preview deployment(s)');
    const [preview] = stores.applications.listPreviews(web.id);
    assert.ok(preview);
    assert.equal(preview.name, 'Web-pr-7');
    assert.equal(preview.slug, 'web-pr-7');
    assert.deepEqual([preview.projectId, preview.serverId, preview.teamId], [shop.id, h.local.id, h.teamA.id]);
    assert.deepEqual([preview.sourceType, preview.githubInstallationId, preview.repository, preview.branch], ['github', 42, 'acme/shop', 'feature/7']);
    assert.deepEqual(
      [preview.buildType, preview.dockerfilePath, preview.port, preview.healthCheckPath, preview.cpuLimit, preview.memoryLimitMb, preview.replicas, preview.strategy, preview.autoDeploy],
      ['dockerfile', 'docker/Dockerfile', 3000, '/health', 0.5, 256, 1, 'rolling', false],
    );
    assert.deepEqual(stores.env.list({ applicationId: preview.id }), [
      { key: 'DATABASE_URL', value: 'postgres://preview' },
      { key: 'KEEP', value: '1' },
      { key: 'EXTRA', value: 'two words' },
    ]);
    assert.deepEqual(stores.links.listForApplication(preview.id).map((link) => [link.serviceId, link.prefix]), [[db.id, 'MAIN_']]);
    assert.deepEqual(stores.domains.listForApplication(preview.id).map((domain) => [domain.host, domain.isGenerated]), [['pr-7-web-shop.apps.example.uz', true]]);
    const [first] = stores.deployments.listOpen().filter((deployment) => deployment.applicationId === preview.id);
    assert.ok(first);
    assert.deepEqual([first.status, first.trigger, first.commitSha, first.commitMessage, first.commitAuthor, first.branch], ['queued', 'push', sha(7), 'Feature 7', 'dilnoza', 'feature/7']);
    assert.ok(events.some((event) => event.type === 'application.updated' && event.id === preview.id));
    assert.ok(events.some((event) => event.type === 'application.updated' && event.id === web.id), 'the parent refreshes its list of previews');
    assert.equal(stores.db.scalar("SELECT COUNT(*) FROM audit_log WHERE action = 'preview.created' AND target_id = ?", preview.id), 1);

    // The preview is an application: its own page, deployments and so on work by id.
    const detail = await h.call<ApplicationDto>(h.tokens.viewer, 'GET', `/api/applications/${preview.id}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.parentApplicationId, web.id);
    assert.deepEqual(detail.body.pullRequest, { number: 7, title: 'Feature 7', url: 'https://github.com/acme/shop/pull/7', author: 'aziz' });
    assert.equal(detail.body.url, 'https://pr-7-web-shop.apps.example.uz');
    assert.equal((await h.call<Page<DeploymentDto>>(h.tokens.viewer, 'GET', `/api/applications/${preview.id}/deployments`)).body.items.length, 1);

    const listed = await h.call<PreviewDto[]>(h.tokens.viewer, 'GET', `/api/applications/${web.id}/previews`);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.length, 1);
    const item = listed.body[0]!;
    assert.deepEqual(
      [item.id, item.number, item.title, item.url, item.author, item.branch, item.status, item.appUrl, item.latestDeployment?.id],
      [preview.id, 7, 'Feature 7', 'https://github.com/acme/shop/pull/7', 'aziz', 'feature/7', 'queued', 'https://pr-7-web-shop.apps.example.uz', first.id],
    );

    // New commits: the same preview, refreshed from the parent, deploys the new head.
    stores.env.replace({ applicationId: web.id }, [{ key: 'DATABASE_URL', value: 'postgres://parent' }, { key: 'KEEP', value: '2' }]);
    const synchronized = await h.webhook('pull_request', pullRequestEvent('synchronize', 7, { head: sha(70), title: 'Feature 7, reworked' }));
    assert.equal(synchronized.body.result, 'queued 1 preview deployment(s)');
    assert.equal(stores.applications.listPreviews(web.id).length, 1);
    const refreshed = stores.applications.get(preview.id)!;
    assert.equal(refreshed.previewHeadSha, sha(70));
    assert.equal(refreshed.previewPrTitle, 'Feature 7, reworked');
    assert.equal(stores.env.list({ applicationId: preview.id }).find((variable) => variable.key === 'KEEP')?.value, '2');
    assert.equal(stores.deployments.get(first.id)!.status, 'cancelled', 'the older queued deployment is superseded');
    const [second] = stores.deployments.listOpen().filter((deployment) => deployment.applicationId === preview.id);
    assert.deepEqual([second?.trigger, second?.commitSha], ['push', sha(70)]);
    assert.equal(stores.domains.listForApplication(preview.id).length, 1, 'the address is kept');

    // Redeploy from the dashboard: the current head, as the developer who asked.
    assert.equal((await h.call(h.tokens.viewer, 'POST', `/api/applications/${web.id}/previews/${preview.id}/redeploy`)).status, 403);
    const redeployed = await h.call<DeploymentDto>(h.tokens.developer, 'POST', `/api/applications/${web.id}/previews/${preview.id}/redeploy`);
    assert.equal(redeployed.status, 202);
    assert.deepEqual([redeployed.body.applicationId, redeployed.body.trigger, redeployed.body.commitSha, redeployed.body.branch], [preview.id, 'manual', sha(70), 'feature/7']);
    assert.equal(redeployed.body.createdBy?.name, 'dev');

    // After a successful deployment the address goes on the pull request, in one comment kept up to date.
    const comments: [number, string, number, number | null, string][] = [];
    h.ctx.github.upsertIssueComment = async (installationId, repository, issue, commentId, body) => {
      comments.push([installationId, repository, issue, commentId, body]);
      return 9001;
    };
    await h.ctx.previews.commentDeployed(preview.id, redeployed.body.id);
    await h.ctx.previews.commentDeployed(preview.id, redeployed.body.id);
    assert.deepEqual(comments.map(([installationId, repository, issue, commentId]) => [installationId, repository, issue, commentId]), [
      [42, 'acme/shop', 7, null],
      [42, 'acme/shop', 7, 9001],
    ]);
    assert.match(comments[0]![4], /https:\/\/pr-7-web-shop\.apps\.example\.uz/);
    assert.match(comments[0]![4], new RegExp(`\`${sha(70).slice(0, 7)}\``));
    assert.match(comments[0]![4], new RegExp(`https://panel\\.example\\.uz/deployments/${redeployed.body.id}`));
    h.ctx.github.upsertIssueComment = async () => {
      throw new Error('GitHub is down');
    };
    await h.ctx.previews.commentDeployed(preview.id, redeployed.body.id);

    // Closing the pull request removes the preview: containers first, then every row.
    h.containers.push(
      { Id: 'c-preview', Names: ['/ploy-web-pr-7-x'], Image: 'img', Labels: { 'ploy.managed': 'true', 'ploy.role': 'app', 'ploy.app': preview.id }, State: 'running', Status: 'Up', Created: 0 },
      { Id: 'c-parent', Names: ['/ploy-web-x'], Image: 'img', Labels: { 'ploy.managed': 'true', 'ploy.role': 'app', 'ploy.app': web.id }, State: 'running', Status: 'Up', Created: 0 },
    );
    const closed = await h.webhook('pull_request', pullRequestEvent('closed', 7));
    assert.equal(closed.body.result, 'removed 1 preview(s)');
    assert.equal(stores.applications.get(preview.id), undefined);
    assert.equal(stores.db.scalar('SELECT COUNT(*) FROM deployments WHERE application_id = ?', preview.id), 0);
    assert.equal(stores.db.scalar('SELECT COUNT(*) FROM domains WHERE application_id = ?', preview.id), 0);
    assert.deepEqual(h.removedContainers, ['c-preview']);
    assert.ok(stores.applications.get(web.id), 'the parent stays');
    assert.ok(events.some((event) => event.type === 'application.deleted' && event.id === preview.id));
    assert.equal(stores.db.scalar("SELECT COUNT(*) FROM audit_log WHERE action = 'preview.deleted' AND target_id = ?", preview.id), 1);
    assert.deepEqual((await h.call<PreviewDto[]>(h.tokens.viewer, 'GET', `/api/applications/${web.id}/previews`)).body, []);
    assert.equal((await h.webhook('pull_request', pullRequestEvent('closed', 7))).body.result, 'removed 0 preview(s)', 'a repeated delivery is harmless');
  } finally {
    await h.close();
  }
});

test('pull request webhooks ignore forks, applications without previews or on another branch, and respect the preview limit', async () => {
  const h = await previewHarness();
  try {
    const { stores } = h.ctx;
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const web = h.githubApp(h.teamA.id, shop.id, 'Web');
    stores.applications.update(web.id, { previewsEnabled: true, previewLimit: 1 });
    const docs = h.githubApp(h.teamA.id, shop.id, 'Docs');
    const staging = h.githubApp(h.teamA.id, shop.id, 'Staging', { branch: 'develop' });
    stores.applications.update(staging.id, { previewsEnabled: true });
    const rivalProject = stores.projects.create(h.teamB.id, 'Rival', null);
    const rival = h.githubApp(h.teamB.id, rivalProject.id, 'Rival', { installationId: 43 });
    stores.applications.update(rival.id, { previewsEnabled: true });
    const previews = () => stores.db.all('SELECT parent_application_id, preview_pr_number FROM applications WHERE parent_application_id IS NOT NULL ORDER BY preview_pr_number').map((row) => [row.parent_application_id, row.preview_pr_number]);

    // A fork's code must not run with the repository's secrets.
    const fork = await h.webhook('pull_request', pullRequestEvent('opened', 1, { fork: true }));
    assert.equal(fork.status, 200);
    assert.equal(fork.body.result, 'ignored: pull request from a fork');
    assert.deepEqual(previews(), []);

    assert.equal((await h.webhook('pull_request', pullRequestEvent('opened', 2))).body.result, 'queued 1 preview deployment(s)');
    assert.deepEqual(previews(), [[web.id, 2]], 'Docs has previews off, Staging previews another branch, the rival another installation');
    assert.equal(stores.applications.listPreviews(docs.id).length + stores.applications.listPreviews(rival.id).length, 0);

    // Over the limit: skipped (and logged) until a preview closes.
    const over = await h.webhook('pull_request', pullRequestEvent('opened', 3));
    assert.equal(over.body.result, 'queued 0 preview deployment(s), 1 over the preview limit');
    assert.equal((await h.webhook('pull_request', pullRequestEvent('synchronize', 3, { head: sha(33) }))).body.result, 'queued 0 preview deployment(s), 1 over the preview limit');
    assert.deepEqual(previews(), [[web.id, 2]]);
    await h.webhook('pull_request', pullRequestEvent('closed', 2));
    assert.equal((await h.webhook('pull_request', pullRequestEvent('synchronize', 3, { head: sha(33) }))).body.result, 'queued 1 preview deployment(s)');
    assert.deepEqual(previews(), [[web.id, 3]]);

    // Into another base branch: that branch's application previews it.
    assert.equal((await h.webhook('pull_request', pullRequestEvent('opened', 4, { base: 'develop' }))).body.result, 'queued 1 preview deployment(s)');
    assert.deepEqual(previews(), [[web.id, 3], [staging.id, 4]]);

    // Other actions and events do nothing; previews never deploy on pushes.
    assert.equal((await h.webhook('pull_request', pullRequestEvent('labeled', 3))).body.result, 'ignored');
    const push = await h.webhook('push', { ref: 'refs/heads/feature/3', installation: { id: 42 }, repository: { full_name: 'acme/shop' }, head_commit: { id: sha(34), message: 'more', author: { name: 'Aziz' } } });
    assert.equal(push.body.result, 'queued 0 deployment(s)');
    assert.equal((await h.webhook('pull_request', pullRequestEvent('opened', 5, { installation: 99 }))).body.result, 'ignored: unknown installation');
    assert.equal(previews().length, 2);

    // Turning previews off stops new ones; closing still cleans up.
    stores.applications.update(web.id, { previewsEnabled: false });
    assert.equal((await h.webhook('pull_request', pullRequestEvent('opened', 6))).body.result, 'queued 0 preview deployment(s)');
    assert.equal((await h.webhook('pull_request', pullRequestEvent('closed', 3))).body.result, 'removed 1 preview(s)');
    assert.deepEqual(previews(), [[staging.id, 4]]);
  } finally {
    await h.close();
  }
});

test('previews stay out of team and project lists, and deleting the parent destroys them first', async () => {
  const h = await previewHarness();
  try {
    const { stores } = h.ctx;
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const web = h.githubApp(h.teamA.id, shop.id, 'Web');
    stores.applications.update(web.id, { previewsEnabled: true });
    await h.webhook('pull_request', pullRequestEvent('opened', 11));
    await h.webhook('pull_request', pullRequestEvent('opened', 12));
    const previewIds = stores.applications.listPreviews(web.id).map((preview) => preview.id);
    assert.equal(previewIds.length, 2);
    assert.equal(stores.applications.get(previewIds[0]!)!.previewPrNumber, 12, 'newest first');

    const apps = await h.call<ApplicationDto[]>(h.tokens.viewer, 'GET', '/api/applications');
    assert.deepEqual(apps.body.map((app) => app.id), [web.id]);
    const project = await h.call<{ project: ProjectDto; applications: ApplicationDto[] }>(h.tokens.viewer, 'GET', `/api/projects/${shop.id}`);
    assert.deepEqual(project.body.applications.map((app) => app.id), [web.id]);
    assert.equal(project.body.project.applicationCount, 1);
    assert.equal(project.body.project.statusSummary.total, 1);
    assert.equal(project.body.project.statusSummary.building, 0, 'the queued previews are not counted');
    assert.equal((await h.call<ProjectDto[]>(h.tokens.viewer, 'GET', '/api/projects')).body[0]!.applicationCount, 1);
    const overview = await h.call<OverviewDto>(h.tokens.viewer, 'GET', '/api/overview');
    assert.equal(overview.body.applications.total, 1);
    assert.equal((await h.call<ServerDto[]>(h.tokens.viewer, 'GET', '/api/servers')).body.find((server) => server.id === h.local.id)!.applicationCount, 1);
    // …but each is still reachable by id.
    assert.equal((await h.call(h.tokens.viewer, 'GET', `/api/applications/${previewIds[1]}`)).status, 200);
    assert.equal((await h.call(h.tokens.rival, 'GET', `/api/applications/${previewIds[1]}`)).status, 404);

    h.containers.push(
      ...previewIds.map((id, index) => ({ Id: `c-preview-${index}`, Names: [`/p${index}`], Image: 'img', Labels: { 'ploy.managed': 'true', 'ploy.role': 'app', 'ploy.app': id }, State: 'running', Status: 'Up', Created: 0 })),
      { Id: 'c-web', Names: ['/web'], Image: 'img', Labels: { 'ploy.managed': 'true', 'ploy.role': 'app', 'ploy.app': web.id }, State: 'running', Status: 'Up', Created: 0 },
    );
    assert.deepEqual((await h.call(h.tokens.owner, 'DELETE', `/api/applications/${web.id}`)).body, { ok: true });
    assert.deepEqual(h.removedContainers, ['c-preview-0', 'c-preview-1', 'c-web'], 'the previews are destroyed before the parent');
    assert.equal(stores.db.scalar('SELECT COUNT(*) FROM applications'), 0);

    // Deleting a project takes its previews' containers with it as well.
    const blog = h.githubApp(h.teamA.id, shop.id, 'Blog');
    stores.applications.update(blog.id, { previewsEnabled: true });
    await h.webhook('pull_request', pullRequestEvent('opened', 13));
    const [blogPreview] = stores.applications.listPreviews(blog.id);
    h.containers.push({ Id: 'c-blog-preview', Names: ['/bp'], Image: 'img', Labels: { 'ploy.managed': 'true', 'ploy.role': 'app', 'ploy.app': blogPreview!.id }, State: 'running', Status: 'Up', Created: 0 });
    assert.deepEqual((await h.call(h.tokens.owner, 'DELETE', `/api/projects/${shop.id}`)).body, { ok: true });
    assert.ok(h.removedContainers.includes('c-blog-preview'));
    assert.equal(stores.db.scalar('SELECT COUNT(*) FROM applications'), 0);
  } finally {
    await h.close();
  }
});

test('preview settings: GitHub web applications only, bounded, valid .env text, and role-checked endpoints', async () => {
  const h = await previewHarness();
  try {
    const { stores } = h.ctx;
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const web = h.githubApp(h.teamA.id, shop.id, 'Web');
    const worker = h.githubApp(h.teamA.id, shop.id, 'Jobs', { kind: 'worker' });
    const image = h.application(h.teamA.id, shop.id, 'Proxy', 'web', 'nginx:alpine');
    const patch = (id: string, input: unknown) => h.call<ApiErrorBody>(h.tokens.developer, 'PATCH', `/api/applications/${id}`, input);
    const rejected = async (id: string, input: unknown, path: string) => {
      const response = await patch(id, input);
      assert.equal(response.status, 422, JSON.stringify(input));
      assert.equal(response.body.error.code, 'validation_failed');
      assert.deepEqual(response.body.error.issues?.map((issue) => issue.path), [path]);
    };

    await rejected(image.id, { previewsEnabled: true }, 'previewsEnabled');
    await rejected(worker.id, { previewsEnabled: true }, 'previewsEnabled');
    await rejected(web.id, { previewsEnabled: true, kind: 'worker' }, 'previewsEnabled');
    await rejected(web.id, { previewLimit: 0 }, 'previewLimit');
    await rejected(web.id, { previewLimit: 21 }, 'previewLimit');
    await rejected(web.id, { previewLimit: 2.5 }, 'previewLimit');
    await rejected(web.id, { previewEnv: 'GOOD=1\nnot a variable' }, 'previewEnv');
    await rejected(web.id, { previewEnv: '1BAD=x' }, 'previewEnv');
    await rejected(web.id, { previewEnv: `BIG=${'x'.repeat(32 * 1024)}` }, 'previewEnv');
    assert.equal(stores.applications.get(web.id)!.previewsEnabled, false);
    // An image app that becomes a GitHub app in the same edit may turn previews on.
    assert.equal((await patch(image.id, { source: { type: 'github', installationId: 42, repository: 'acme/shop', branch: 'main' }, previewsEnabled: true })).status, 200);

    assert.equal((await patch(web.id, { previewsEnabled: true, previewLimit: 20, previewEnv: '' })).status, 200);
    assert.deepEqual((await h.call<PreviewSettingsDto>(h.tokens.developer, 'GET', `/api/applications/${web.id}/preview-settings`)).body, { enabled: true, limit: 20, env: '', webhookReady: true });
    assert.equal((await h.call(h.tokens.viewer, 'GET', `/api/applications/${web.id}/preview-settings`)).status, 403, 'the variables are for developers');
    assert.equal((await h.call(h.tokens.rival, 'GET', `/api/applications/${web.id}/preview-settings`)).status, 404);
    assert.equal((await h.call(h.tokens.rival, 'GET', `/api/applications/${web.id}/previews`)).status, 404);

    await h.webhook('pull_request', pullRequestEvent('opened', 21));
    const [preview] = stores.applications.listPreviews(web.id);
    assert.ok(preview);
    // A preview cannot have previews of its own.
    await rejected(preview.id, { previewsEnabled: true }, 'previewsEnabled');
    assert.deepEqual((await h.call<PreviewDto[]>(h.tokens.viewer, 'GET', `/api/applications/${preview.id}/previews`)).body, []);

    // Previews are addressed under their own parent only.
    assert.equal((await h.call(h.tokens.developer, 'DELETE', `/api/applications/${worker.id}/previews/${preview.id}`)).status, 404);
    assert.equal((await h.call(h.tokens.developer, 'POST', `/api/applications/${web.id}/previews/${worker.id}/redeploy`)).status, 404);
    assert.equal((await h.call(h.tokens.rival, 'DELETE', `/api/applications/${web.id}/previews/${preview.id}`)).status, 404);
    assert.equal((await h.call(h.tokens.viewer, 'DELETE', `/api/applications/${web.id}/previews/${preview.id}`)).status, 403);
    assert.deepEqual((await h.call(h.tokens.developer, 'DELETE', `/api/applications/${web.id}/previews/${preview.id}`)).body, { ok: true });
    assert.equal(stores.applications.get(preview.id), undefined);
    assert.equal(stores.db.scalar("SELECT COUNT(*) FROM audit_log WHERE action = 'preview.deleted' AND target_id = ?", preview.id), 1);

    // Moving the app off GitHub turns previews off rather than failing the edit.
    const moved = await h.call<ApplicationDto>(h.tokens.developer, 'PATCH', `/api/applications/${web.id}`, { source: { type: 'image', image: 'nginx:alpine' } });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.previewsEnabled, false);
  } finally {
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// Build types and the build plan
// ---------------------------------------------------------------------------

/** Commit `files` on `main` of the repository at `dir` (created on the first call), usable as a `git` source. */
async function commitFiles(dir: string, files: Record<string, string>, message: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  const git = (...args: string[]) => runProcessOrThrow('git', ['-c', 'user.email=t@example.uz', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd: dir, timeoutMs: 30_000 });
  if (!existsSync(join(dir, '.git'))) await git('init', '--quiet');
  await git('add', '-A');
  await git('commit', '--quiet', '-m', message);
  return dir;
}

/** A fake `nixpacks` whose `plan` answers like the real one; nothing else is on PATH, so railpack and pack are "not installed". */
function fakeNixpacks(bin: string): void {
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, 'nixpacks'),
    `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] !== 'plan') process.exit(1);
process.stderr.write('warning: no lockfile found\\n');
process.stdout.write(JSON.stringify({ providers: ['node'], phases: { setup: { nixPkgs: ['nodejs_22'] }, install: { cmds: ['npm i'] } }, start: { cmd: process.env.NIXPACKS_START_CMD ?? 'node server.js' } }));
`,
  );
  chmodSync(join(bin, 'nixpacks'), 0o755);
}

test('POST /api/applications/:id/build-plan plans the branch head without building, for every builder on this control plane', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'ploy-plan-'));
  const bin = join(scratch, 'bin');
  fakeNixpacks(bin);
  const previousPath = process.env.PATH;
  process.env.PATH = [bin, previousPath].join(delimiter);
  const h = await harness();
  try {
    const { stores } = h.ctx;
    const repo = await commitFiles(
      join(scratch, 'repo'),
      { 'package.json': JSON.stringify({ name: 'shop', scripts: { start: 'node server.js' }, engines: { node: '22' } }), 'server.js': 'require("node:http").createServer().listen(3000)' },
      'Initial import',
    );
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const web = stores.applications.create({
      projectId: shop.id,
      teamId: h.teamA.id,
      serverId: h.local.id,
      name: 'Web',
      slug: 'web',
      kind: 'web',
      sourceType: 'git',
      githubInstallationId: null,
      repository: null,
      gitUrl: repo,
      branch: 'main',
      image: null,
      sealedHookToken: h.ctx.secrets.seal(generateToken(), 'hook'),
    });
    const image = h.application(h.teamA.id, shop.id, 'Proxy', 'web', 'nginx:alpine');
    const workDir = join(h.ctx.config.dataDir, 'builds', `plan-${web.id}`);

    // The dashboard learns which builders exist here: the fake nixpacks, not railpack or pack.
    const bootstrap = await h.call<BootstrapDto>(h.tokens.viewer, 'GET', '/api/bootstrap');
    assert.deepEqual(bootstrap.body.features.builders, ['torex', 'dockerfile', 'nixpacks', 'static']);

    // TorexBuilder: the generated Dockerfile, the stack and the commit it was planned from.
    const torex = await h.call<BuildPlanDto>(h.tokens.developer, 'POST', `/api/applications/${web.id}/build-plan`);
    assert.equal(torex.status, 200, JSON.stringify(torex.body));
    assert.equal(torex.body.builder, 'torex');
    assert.equal(torex.body.mode, 'generated');
    assert.equal(torex.body.stack, 'node');
    assert.match(torex.body.dockerfile ?? '', /^FROM /m);
    assert.match(torex.body.commit?.sha ?? '', /^[0-9a-f]{40}$/);
    assert.equal(torex.body.commit?.message, 'Initial import');
    assert.ok(Array.isArray(torex.body.warnings));
    assert.equal(existsSync(workDir), false, 'the checkout is removed');
    assert.equal(existsSync(`${workDir}.ploy`), false);

    // Repository Dockerfile: its text comes back, the plan follows the branch head, and a stage that does not exist is a warning.
    await commitFiles(repo, { Dockerfile: 'FROM node:22-alpine AS build\nWORKDIR /app\nCOPY . .\nFROM build AS runtime\nCMD ["node", "server.js"]\n' }, 'Add Dockerfile');
    assert.equal((await h.call(h.tokens.developer, 'PATCH', `/api/applications/${web.id}`, { buildType: 'dockerfile', buildStage: 'missing' })).status, 200);
    const dockerfile = await h.call<BuildPlanDto>(h.tokens.developer, 'POST', `/api/applications/${web.id}/build-plan`);
    assert.equal(dockerfile.status, 200);
    assert.equal(dockerfile.body.mode, 'dockerfile');
    assert.equal(dockerfile.body.stack, 'dockerfile');
    assert.match(dockerfile.body.dockerfile ?? '', /^FROM build AS runtime$/m);
    assert.equal(dockerfile.body.commit?.message, 'Add Dockerfile');
    assert.notEqual(dockerfile.body.commit?.sha, torex.body.commit?.sha);
    assert.deepEqual(dockerfile.body.warnings, ['Stage "missing" was not found in Dockerfile']);
    assert.equal((await h.call(h.tokens.developer, 'PATCH', `/api/applications/${web.id}`, { buildStage: 'runtime' })).status, 200);
    assert.deepEqual((await h.call<BuildPlanDto>(h.tokens.developer, 'POST', `/api/applications/${web.id}/build-plan`)).body.warnings, []);

    // Nixpacks: its own plan, with the start command the panel set reaching it through the environment.
    const switched = await h.call<ApplicationDto>(h.tokens.developer, 'PATCH', `/api/applications/${web.id}`, { buildType: 'nixpacks', startCommand: 'node server.js --port 3000' });
    assert.equal(switched.status, 200);
    assert.equal(switched.body.buildType, 'nixpacks');
    const nixpacks = await h.call<BuildPlanDto>(h.tokens.developer, 'POST', `/api/applications/${web.id}/build-plan`);
    assert.equal(nixpacks.status, 200, JSON.stringify(nixpacks.body));
    assert.deepEqual(nixpacks.body, { builder: 'nixpacks', mode: 'external', stack: 'nixpacks', label: 'Nixpacks · node · nodejs_22', dockerfile: null, commit: dockerfile.body.commit, warnings: ['warning: no lockfile found', 'The build stage only applies to Dockerfile builds'] });

    // Builders whose CLI is missing cannot be chosen, on create or on edit; the error names the field and the reason.
    for (const buildType of ['railpack', 'heroku', 'paketo']) {
      const rejected = await h.call<ApiErrorBody>(h.tokens.developer, 'PATCH', `/api/applications/${web.id}`, { buildType });
      assert.equal(rejected.status, 422, buildType);
      assert.equal(rejected.body.error.code, 'validation_failed');
      assert.deepEqual(rejected.body.error.issues?.map((issue) => [issue.path, issue.params?.reason]), [['buildType', 'builder_unavailable']]);
    }
    const created = await h.call<ApiErrorBody>(h.tokens.developer, 'POST', `/api/projects/${shop.id}/applications`, { name: 'Api', serverId: h.local.id, source: { type: 'git', url: 'https://git.example.uz/acme/api.git', branch: 'main' }, build: { buildType: 'railpack' } });
    assert.equal(created.status, 422, JSON.stringify(created.body));
    assert.deepEqual(created.body.error.issues?.map((issue) => [issue.path, issue.params?.reason]), [['buildType', 'builder_unavailable']]);
    assert.equal(stores.applications.listForProject(shop.id).length, 2, 'nothing was created');
    assert.equal(stores.applications.get(web.id)!.buildType, 'nixpacks');

    // The new settings round-trip through the DTO and are validated.
    const tuned = await h.call<ApplicationDto>(h.tokens.developer, 'PATCH', `/api/applications/${web.id}`, { buildType: 'torex', buildStage: null, buildpackBuilder: 'heroku/builder:22', systemPackages: 'ffmpeg, imagemagick' });
    assert.equal(tuned.status, 200);
    assert.deepEqual([tuned.body.buildType, tuned.body.buildStage, tuned.body.buildpackBuilder, tuned.body.systemPackages], ['torex', null, 'heroku/builder:22', 'ffmpeg, imagemagick']);
    assert.equal((await h.call<ApiErrorBody>(h.tokens.developer, 'PATCH', `/api/applications/${web.id}`, { systemPackages: 'Bad Package!' })).body.error.issues?.[0]?.path, 'systemPackages');
    assert.equal((await h.call<ApiErrorBody>(h.tokens.developer, 'PATCH', `/api/applications/${web.id}`, { buildStage: 'two words' })).body.error.issues?.[0]?.path, 'buildStage');
    assert.equal((await h.call<ApiErrorBody>(h.tokens.developer, 'PATCH', `/api/applications/${web.id}`, { buildpackBuilder: 'Not An Image' })).body.error.issues?.[0]?.path, 'buildpackBuilder');
    assert.equal((await h.call<ApiErrorBody>(h.tokens.developer, 'PATCH', `/api/applications/${web.id}`, { buildType: 'auto' })).status, 422, 'auto is gone');

    // Only applications built from a repository have a plan; only developers of the team may ask.
    const notBuilt = await h.call<ApiErrorBody>(h.tokens.developer, 'POST', `/api/applications/${image.id}/build-plan`);
    assert.equal(notBuilt.status, 422);
    assert.deepEqual(notBuilt.body.error.issues?.map((issue) => [issue.path, issue.params?.reason]), [['source', 'not_built']]);
    assert.equal((await h.call(h.tokens.viewer, 'POST', `/api/applications/${web.id}/build-plan`)).status, 403);
    assert.equal((await h.call(h.tokens.rival, 'POST', `/api/applications/${web.id}/build-plan`)).status, 404);

    // One plan per application at a time.
    const [first, second] = await Promise.all([
      h.call<BuildPlanDto | ApiErrorBody>(h.tokens.developer, 'POST', `/api/applications/${web.id}/build-plan`),
      h.call<BuildPlanDto | ApiErrorBody>(h.tokens.developer, 'POST', `/api/applications/${web.id}/build-plan`),
    ]);
    assert.deepEqual([first.status, second.status].sort(), [200, 409]);
    const conflict = (first.status === 409 ? first : second).body as ApiErrorBody;
    assert.equal(conflict.error.code, 'conflict');
    assert.equal(conflict.error.params?.reason, 'plan_in_progress');
    assert.equal((await h.call(h.tokens.developer, 'POST', `/api/applications/${web.id}/build-plan`)).status, 200, 'the lock is released afterwards');

    // A branch that does not exist is a git error, and still leaves nothing behind.
    stores.applications.update(web.id, { branch: 'nope' });
    const missing = await h.call<ApiErrorBody>(h.tokens.developer, 'POST', `/api/applications/${web.id}/build-plan`);
    assert.equal(missing.status, 502);
    assert.equal(missing.body.error.code, 'git_error');
    assert.equal(existsSync(workDir), false);
  } finally {
    process.env.PATH = previousPath;
    await h.close();
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('updates: administrators see the status, the instance administrator and the administrators of their team apply it, and viewers never learn of it', async () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const updates: AppConfig['updates'] = { enabled: true, repository: 'To-Rex/TorexPloy', branch: 'main', image: null, container: 'ploy-control', intervalMs: 3_600_000 };
  const h = await harness({ config: { commit: A, builtAt: '2026-10-01T00:00:00Z', updates } });
  try {
    const { stores } = h.ctx;
    /** GitHub with `head` at the top of main, two commits past A. */
    const github = (head: string): typeof fetch => async (input) => {
      const url = String(input);
      const commit = (sha: string, index: number) => ({ sha, html_url: `https://github.com/To-Rex/TorexPloy/commit/${sha}`, commit: { message: `Change ${index}`, author: { name: 'Dev', date: '2026-10-02T00:00:00Z' }, committer: null }, author: { login: 'torex' } });
      if (url.includes('/commits/')) return new Response(JSON.stringify(commit(head, 2)), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.includes('/compare/')) return new Response(JSON.stringify({ ahead_by: 2, total_commits: 2, commits: [commit('c'.repeat(40), 1), commit(head, 2)] }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response('{}', { status: 404 });
    };
    const auditActions = () => stores.db.all("SELECT action FROM audit_log WHERE action LIKE 'platform.update_%' ORDER BY created_at").map((row) => String(row.action));

    // On a developer's machine (not in Docker) nothing can be applied, whatever GitHub says.
    h.ctx.updates = new UpdateChecker(h.ctx, { fetch: github(B), self: { inDocker: false } });
    assert.equal((await h.call(h.tokens.viewer, 'GET', '/api/updates')).status, 403);
    assert.equal((await h.call(h.tokens.developer, 'GET', '/api/updates')).status, 403);
    const before = await h.call<UpdateStatusDto>(h.tokens.owner, 'GET', '/api/updates');
    assert.equal(before.status, 200);
    assert.deepEqual(before.body.current, { version: h.ctx.config.version, commit: A, builtAt: '2026-10-01T00:00:00Z' });
    assert.equal(before.body.available, false, 'nothing is known before the first check');
    assert.equal(before.body.checkedAt, null);
    assert.equal(before.body.mode, 'manual');
    assert.equal(before.body.state, 'idle');
    assert.equal(before.body.canApply, false);
    assert.deepEqual([before.body.repository, before.body.branch, before.body.image], ['To-Rex/TorexPloy', 'main', null]);

    const checked = await h.call<UpdateStatusDto>(h.tokens.owner, 'POST', '/api/updates/check');
    assert.equal(checked.status, 200);
    assert.equal(checked.body.available, true);
    assert.equal(checked.body.latest?.commit, B);
    assert.deepEqual(checked.body.commits.map((commit) => commit.sha), [B, 'c'.repeat(40)]);
    assert.equal(checked.body.checkError, null);
    assert.equal(checked.body.canApply, false, 'outside Docker there is nothing to apply it with, whoever asks');
    assert.deepEqual(auditActions(), ['platform.update_checked']);
    assert.equal((await h.call(h.tokens.viewer, 'POST', '/api/updates/check')).status, 403);

    // The dashboard flag: administrators only.
    assert.equal((await h.call<BootstrapDto>(h.tokens.owner, 'GET', '/api/bootstrap')).body.features.updateAvailable, true);
    assert.equal((await h.call<BootstrapDto>(h.tokens.instanceAdmin, 'GET', '/api/bootstrap')).body.features.updateAvailable, true);
    assert.equal((await h.call<BootstrapDto>(h.tokens.developer, 'GET', '/api/bootstrap')).body.features.updateAvailable, false);
    assert.equal((await h.call<BootstrapDto>(h.tokens.viewer, 'GET', '/api/bootstrap')).body.features.updateAvailable, false);
    const health = await h.call<HealthDto>(h.tokens.viewer, 'GET', '/api/health');
    assert.equal(health.body.commit, A, 'the dashboard watches /api/health for the new commit during an update');

    // Who may ask at all: the instance administrator and the administrators of their team (Acme). An owner of a
    // team of their own (Rival) may not, nor anyone below administrator.
    for (const token of [h.tokens.rival, h.tokens.developer, h.tokens.viewer]) assert.equal((await h.call(token, 'POST', '/api/updates/apply')).status, 403);
    assert.equal((await h.call<ApiErrorBody>(h.tokens.owner, 'POST', '/api/updates/apply')).body.error.code, 'update_unsupported', 'allowed to ask, and told why it cannot be done here');
    const manual = await h.call<ApiErrorBody>(h.tokens.instanceAdmin, 'POST', '/api/updates/apply');
    assert.equal(manual.status, 422);
    assert.equal(manual.body.error.code, 'update_unsupported');
    assert.equal(manual.body.error.params?.reason, 'not_in_docker');

    // In Docker, but the container cannot be found: still manual.
    h.ctx.updates = new UpdateChecker(h.ctx, { fetch: github(B), self: { inDocker: true, hostname: 'c0ffee000001', cacheMs: 0 } });
    await h.ctx.updates.check();
    const lost = await h.call<ApiErrorBody>(h.tokens.instanceAdmin, 'POST', '/api/updates/apply');
    assert.equal(lost.status, 422);
    assert.equal(lost.body.error.params?.reason, 'container_not_found');
    assert.equal((await h.call<UpdateStatusDto>(h.tokens.instanceAdmin, 'GET', '/api/updates')).body.mode, 'manual');

    // The control plane runs as ploy-control on the ploy network.
    h.inspects.set('ploy-control', fakeInspect('ploy-control', { id: 'c0ffee000001' + '0'.repeat(52), env: ['PLOY_PORT=3000'] }));
    const ready = await h.call<UpdateStatusDto>(h.tokens.instanceAdmin, 'GET', '/api/updates');
    assert.equal(ready.body.mode, 'source');
    assert.equal(ready.body.state, 'idle');
    assert.equal(ready.body.canApply, true);
    assert.equal((await h.call<UpdateStatusDto>(h.tokens.owner, 'GET', '/api/updates')).body.canApply, true, 'an owner of the instance administrator’s team');
    assert.equal((await h.call<UpdateStatusDto>(h.tokens.rival, 'GET', '/api/updates')).body.canApply, false, 'an owner of some other team sees it, and cannot apply it');

    // An updater already running: 409, the status says so and carries the last reported step.
    const live = fakeInspect('ploy-updater', { running: true });
    h.inspects.set('ploy-updater', live);
    h.logs.set(
      String(live.Id),
      [
        '2026-10-05T10:00:00.000Z 2026-10-05T10:00:00.000Z TorexPloy updater: source mode',
        '2026-10-05T10:00:01.000Z 2026-10-05T10:00:01.000Z ::progress {"stage":"fetch","percent":1,"message":"Cloning To-Rex/TorexPloy@main"}',
        '2026-10-05T10:00:20.000Z 2026-10-05T10:00:20.000Z   #7 [stage-1 3/9] RUN npm ci',
        '2026-10-05T10:00:20.000Z 2026-10-05T10:00:20.000Z ::progress {"stage":"build","percent":34,"message":"#7 [stage-1 3/9] RUN npm ci"}',
        '',
      ].join('\n'),
    );
    const busy = await h.call<UpdateStatusDto>(h.tokens.instanceAdmin, 'GET', '/api/updates');
    assert.equal(busy.body.state, 'updating');
    assert.equal(busy.body.canApply, false);
    assert.deepEqual(busy.body.progress, { stage: 'build', percent: 34, message: '#7 [stage-1 3/9] RUN npm ci' });
    // The live log: plain lines keep their text, markers become structured progress, and the stream says how it ended.
    assert.equal((await h.raw(h.tokens.viewer, 'GET', '/api/updates/log')).status, 403);
    const streamed = await h.raw(h.tokens.owner, 'GET', '/api/updates/log');
    assert.equal(streamed.status, 200);
    const events = (await streamed.text()).split('\n\n').filter((block) => block.includes('event: line')).map((block) => JSON.parse(block.split('\ndata: ')[1]!) as { seq: number; text: string; progress?: { stage: string; percent: number } });
    assert.equal(events.length, 4);
    assert.equal(events[0]!.text, 'TorexPloy updater: source mode', 'both timestamp prefixes are stripped');
    assert.equal(events[0]!.progress, undefined);
    assert.deepEqual(events[3]!.progress, { stage: 'build', percent: 34, message: '#7 [stage-1 3/9] RUN npm ci' });
    assert.equal(events[3]!.text, '▸ #7 [stage-1 3/9] RUN npm ci');
    assert.match(await (await h.raw(h.tokens.owner, 'GET', '/api/updates/log')).text(), /event: end\ndata: \{"status":"running"\}/);
    const conflict = await h.call<ApiErrorBody>(h.tokens.instanceAdmin, 'POST', '/api/updates/apply');
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, 'update_in_progress');

    // A failed earlier run: its last lines are shown, and applying again replaces it.
    const failed = fakeInspect('ploy-updater', { id: 'fa11ed000001' + '0'.repeat(52), running: false, exitCode: 1 });
    h.inspects.set('ploy-updater', failed);
    h.logs.set(String(failed.Id), Array.from({ length: 20 }, (_, index) => `${new Date().toISOString()} step ${index + 1}`).join('\n') + '\n');
    const broken = await h.call<UpdateStatusDto>(h.tokens.instanceAdmin, 'GET', '/api/updates');
    assert.equal(broken.body.state, 'failed');
    assert.equal(broken.body.error?.split('\n').length, 15);
    assert.match(broken.body.error ?? '', /step 20$/);
    assert.equal(broken.body.progress, null, 'an old updater without markers reports no step');
    assert.equal(broken.body.canApply, true);
    assert.match(await (await h.raw(h.tokens.instanceAdmin, 'GET', '/api/updates/log')).text(), /"status":"failed"/);

    const applied = await h.call<{ ok: boolean }>(h.tokens.instanceAdmin, 'POST', '/api/updates/apply');
    assert.equal(applied.status, 202, JSON.stringify(applied.body));
    assert.deepEqual(applied.body, { ok: true });
    assert.ok(h.removedContainers.includes(String(failed.Id)) || !h.inspects.has(String(failed.Id)), 'the failed updater was removed');
    assert.equal(h.created.length, 1);
    const { name, spec } = h.created[0]!;
    assert.equal(name, 'ploy-updater');
    assert.equal(spec.Image, 'torexploy:latest', 'the updater runs from the control plane image');
    assert.deepEqual(spec.Cmd, ['node', 'packages/server/src/updater.ts']);
    assert.deepEqual(spec.Env, [
      'PLOY_UPDATER_TARGET=ploy-control',
      'PLOY_UPDATER_MODE=source',
      'PLOY_UPDATER_REPO=To-Rex/TorexPloy',
      'PLOY_UPDATER_BRANCH=main',
      `PLOY_UPDATER_COMMIT=${B}`,
      'PLOY_UPDATER_IMAGE=',
      'PLOY_UPDATER_TAG=torexploy:latest',
      'DOCKER_HOST=unix:///var/run/docker.sock',
    ]);
    assert.deepEqual(spec.Labels, { 'ploy.managed': 'true', 'ploy.role': 'updater' });
    assert.deepEqual((spec.HostConfig as Record<string, unknown>).Binds, ['/var/run/docker.sock:/var/run/docker.sock']);
    assert.equal((spec.HostConfig as Record<string, unknown>).NetworkMode, 'ploy');
    assert.deepEqual(spec.NetworkingConfig, { EndpointsConfig: { ploy: {} } });
    assert.deepEqual(auditActions(), ['platform.update_checked', 'platform.update_started']);
    const running = await h.call<UpdateStatusDto>(h.tokens.instanceAdmin, 'GET', '/api/updates');
    assert.equal(running.body.state, 'updating', 'the updater that was just started is running');
    assert.equal((await h.call<ApiErrorBody>(h.tokens.instanceAdmin, 'POST', '/api/updates/apply')).status, 409);

    // Up to date: nothing to apply, and no updater log to stream.
    h.inspects.delete('ploy-updater');
    assert.equal((await h.raw(h.tokens.instanceAdmin, 'GET', '/api/updates/log')).status, 404);
    h.ctx.updates = new UpdateChecker(h.ctx, { fetch: github(A), self: { inDocker: true, hostname: 'c0ffee000001', cacheMs: 0 } });
    const current = await h.call<UpdateStatusDto>(h.tokens.instanceAdmin, 'POST', '/api/updates/check');
    assert.equal(current.body.available, false);
    assert.equal(current.body.canApply, false);
    assert.equal((await h.call<BootstrapDto>(h.tokens.owner, 'GET', '/api/bootstrap')).body.features.updateAvailable, false);
    const upToDate = await h.call<ApiErrorBody>(h.tokens.instanceAdmin, 'POST', '/api/updates/apply');
    assert.equal(upToDate.status, 400);
    assert.equal(upToDate.body.error.params?.reason, 'up_to_date');
  } finally {
    await h.close();
  }
});

test('updates: an administrator of the instance administrator’s team starts one; a role in any other team does not count', async () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const updates: AppConfig['updates'] = { enabled: true, repository: 'To-Rex/TorexPloy', branch: 'main', image: null, container: 'ploy-control', intervalMs: 3_600_000 };
  const h = await harness({ config: { commit: A, builtAt: '2026-10-01T00:00:00Z', updates } });
  try {
    const { stores } = h.ctx;
    const github: typeof fetch = async (input) => {
      const url = String(input);
      const commit = (sha: string) => ({ sha, html_url: `https://github.com/To-Rex/TorexPloy/commit/${sha}`, commit: { message: 'Change', author: { name: 'Dev', date: '2026-10-02T00:00:00Z' }, committer: null }, author: null });
      if (url.includes('/commits/')) return new Response(JSON.stringify(commit(B)), { status: 200, headers: { 'content-type': 'application/json' } });
      if (url.includes('/compare/')) return new Response(JSON.stringify({ ahead_by: 1, total_commits: 1, commits: [commit(B)] }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response('{}', { status: 404 });
    };
    h.ctx.updates = new UpdateChecker(h.ctx, { fetch: github, self: { inDocker: true, hostname: 'c0ffee000001', cacheMs: 0 } });
    h.inspects.set('ploy-control', fakeInspect('ploy-control', { id: 'c0ffee000001' + '0'.repeat(52), env: ['PLOY_PORT=3000'] }));
    await h.ctx.updates.check();

    /** A member with an API token, as the harness makes them. */
    const join = (teamId: string, email: string, role: 'viewer' | 'developer' | 'admin' | 'owner'): string => {
      const user = stores.users.getByEmail(email) ?? stores.users.create({ email, name: email.split('@')[0]!, passwordHash: null, isInstanceAdmin: false });
      stores.teams.addMember(teamId, user.id, role);
      return stores.tokens.create({ userId: user.id, teamId, name: 'test', expiresAt: null, tokenPrefix: API_TOKEN_PREFIX }).token;
    };
    const canApply = async (token: string) => (await h.call<UpdateStatusDto>(token, 'GET', '/api/updates')).body.canApply;
    const apply = (token: string) => h.call<{ ok: boolean } & ApiErrorBody>(token, 'POST', '/api/updates/apply');

    // Acme is the instance administrator's team: its admins and owners may update the panel, its developers may not.
    const admin = join(h.teamA.id, 'admin@acme.uz', 'admin');
    assert.deepEqual([await canApply(admin), await canApply(h.tokens.owner), await canApply(h.tokens.instanceAdmin)], [true, true, true]);
    assert.equal((await h.call(h.tokens.developer, 'GET', '/api/updates')).status, 403);
    assert.equal((await apply(h.tokens.developer)).status, 403);

    // Rival is somebody's own team. Being its owner means nothing here: anyone can make a team and own it.
    assert.equal(await canApply(h.tokens.rival), false);
    const refused = await apply(h.tokens.rival);
    assert.deepEqual([refused.status, refused.body.error.code], [403, 'forbidden']);
    // Not even with the instance administrator among its members, as long as they do not run it…
    const root = join(h.teamB.id, 'root@acme.uz', 'developer');
    assert.equal(await canApply(h.tokens.rival), false);
    assert.equal((await apply(h.tokens.rival)).status, 403);
    assert.equal(await canApply(root), true, 'the instance administrator can from any team: the right is theirs, not the team’s');
    // …and it does once they do.
    stores.teams.setRole(h.teamB.id, stores.users.getByEmail('root@acme.uz')!.id, 'admin');
    assert.equal(await canApply(h.tokens.rival), true);
    stores.teams.setRole(h.teamB.id, stores.users.getByEmail('root@acme.uz')!.id, 'developer');
    assert.equal(h.created.length, 0, 'nothing was started by any of the refusals');

    // The team administrator starts it: the same updater the instance administrator would start, and the log says whose right it was.
    const started = await apply(admin);
    assert.equal(started.status, 202, JSON.stringify(started.body));
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0]!.name, 'ploy-updater');
    assert.ok((h.created[0]!.spec.Env as string[]).includes(`PLOY_UPDATER_COMMIT=${B}`), 'the commit comes from the check, not from the request');
    const logged = stores.db.all("SELECT user_id, metadata FROM audit_log WHERE action = 'platform.update_started'");
    assert.equal(logged.length, 1);
    assert.equal(String(logged[0]!.user_id), stores.users.getByEmail('admin@acme.uz')!.id);
    assert.equal((JSON.parse(String(logged[0]!.metadata)) as { as: string }).as, 'team_admin');
    // One at a time, whoever asks next.
    assert.equal((await apply(h.tokens.owner)).status, 409);
    assert.equal((await apply(h.tokens.instanceAdmin)).status, 409);
    assert.equal(await canApply(admin), false, 'nothing to apply while one runs');

    // Demoted, the right goes with the role.
    h.inspects.delete('ploy-updater');
    stores.teams.setRole(h.teamA.id, stores.users.getByEmail('admin@acme.uz')!.id, 'developer');
    assert.equal((await h.call(admin, 'GET', '/api/updates')).status, 403);
    assert.equal((await apply(admin)).status, 403);
  } finally {
    await h.close();
  }
});

test('the instance time zone is a setting: validated, broadcast, in the bootstrap, and schedules follow it', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    // Instance settings are broadcast to every team; watch one of them.
    const events: PlatformEvent[] = [];
    h.ctx.bus.onTeamEvent(({ teamId, event }) => {
      if (teamId === h.teamA.id) events.push(event);
    });
    const broadcasts = (): number => events.filter((event) => event.type === 'settings.updated').length;

    const bootstrap = await h.call<BootstrapDto>(h.tokens.viewer, 'GET', '/api/bootstrap');
    assert.equal(bootstrap.body.timezone, stores.settings.timezone(), 'seeded from PLOY_TIMEZONE on the first start');
    assert.ok(Math.abs(Date.parse(bootstrap.body.serverTime) - Date.now()) < 5_000, 'serverTime is the server clock, ISO 8601');

    // A cron job's next run is a wall-clock time in the zone: noon in Tashkent is 07:00Z.
    stores.settings.updatePlatform({ timezone: 'Asia/Tashkent' });
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const web = h.application(h.teamA.id, shop.id, 'Web', 'web', 'nginx:alpine');
    const job = await h.call<CronJobDto>(h.tokens.developer, 'POST', `/api/applications/${web.id}/cron`, { name: 'Noon', schedule: '0 12 * * *', command: 'true' });
    assert.equal(job.status, 201, JSON.stringify(job.body));
    assert.match(job.body.nextRunAt!, /T07:00:00/);

    assert.equal((await h.call(h.tokens.owner, 'PATCH', '/api/settings', { timezone: 'Europe/Berlin' })).status, 403, 'instance administrators only');
    const invalid = await h.call<ApiErrorBody>(h.tokens.instanceAdmin, 'PATCH', '/api/settings', { timezone: 'Mars/Olympus' });
    assert.equal(invalid.status, 422);
    assert.equal(invalid.body.error.issues?.[0]?.path, 'timezone');
    assert.equal(broadcasts(), 0, 'nothing changed, nothing announced');

    const updated = await h.call<PlatformSettingsDto>(h.tokens.instanceAdmin, 'PATCH', '/api/settings', { timezone: 'Europe/Berlin' });
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.timezone, 'Europe/Berlin');
    assert.equal(stores.settings.timezone(), 'Europe/Berlin');
    assert.equal(broadcasts(), 1, 'every tab is told to refetch its bootstrap');
    assert.ok(events.some((event) => event.type === 'cron.updated' && event.id === job.body.id), 'the job list refreshes its next run');
    assert.equal((await h.call<BootstrapDto>(h.tokens.viewer, 'GET', '/api/bootstrap')).body.timezone, 'Europe/Berlin');
    assert.equal((await h.call<PlatformSettingsDto>(h.tokens.instanceAdmin, 'GET', '/api/settings')).body.timezone, 'Europe/Berlin');
    // The stored next run moved with the zone: noon in Berlin is 10:00Z in summer, 11:00Z in winter — never 07:00Z.
    assert.match(stores.cron.get(job.body.id)!.nextRunAt!, /T1[01]:00:00/);

    await h.call(h.tokens.instanceAdmin, 'PATCH', '/api/settings', { timezone: 'Europe/Berlin' });
    assert.equal(broadcasts(), 1, 'an unchanged PATCH is not broadcast');
  } finally {
    await h.close();
  }
});

test('the panel domain can be an sslip.io name: suggested from the public address, needs a certificate email, and is checked live', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    const admin = h.tokens.instanceAdmin;
    const SSLIP = '203-0-113-7.sslip.io';

    // No public address yet: nothing to suggest. A private one would give a name that only looks public.
    assert.equal((await h.call<PlatformSettingsDto>(admin, 'GET', '/api/settings')).body.suggestedDomain, null);
    stores.servers.setPublicIp(h.local.id, '192.168.1.20');
    assert.equal((await h.call<PlatformSettingsDto>(admin, 'GET', '/api/settings')).body.suggestedDomain, null);
    stores.servers.setPublicIp(h.local.id, '203.0.113.7');
    const fresh = await h.call<PlatformSettingsDto>(admin, 'GET', '/api/settings');
    assert.equal(fresh.body.suggestedDomain, SSLIP);
    assert.equal(fresh.body.domainPasskeys, 0);
    // On a workstation the public address is the router's: no suggestion.
    stores.servers.setDockerInfo(h.local.id, { version: '28', apiVersion: '1.47', os: 'Docker Desktop', arch: 'arm64', cpus: 8, memoryBytes: 8 * 1024 ** 3 });
    assert.equal((await h.call<PlatformSettingsDto>(admin, 'GET', '/api/settings')).body.suggestedDomain, null);
    stores.servers.setDockerInfo(h.local.id, { version: '28', apiVersion: '1.47', os: 'Ubuntu 24.04', arch: 'x86_64', cpus: 4, memoryBytes: 8 * 1024 ** 3 });

    // Before any domain: the status says so, without touching the network.
    const calls: { host: string; expected: string | null }[] = [];
    let answer: Awaited<ReturnType<typeof h.ctx.domains.checkHost>> = { dns: { status: 'ok', records: ['203.0.113.7'] }, tls: { status: 'pending', issuer: null, expiresAt: null, message: 'Waiting for the certificate authority' } };
    h.ctx.domains.checkHost = async (host, expected) => {
      calls.push({ host, expected });
      return answer;
    };
    const none = await h.call<PanelDomainStatusDto>(admin, 'GET', '/api/settings/domain');
    assert.deepEqual([none.body.host, none.body.dns, none.body.tls, none.body.wildcard], [null, null, null, false]);
    assert.equal(calls.length, 0);

    // A wildcard DNS name needs a certificate email (ZeroSSL issues only to an account with a contact): refused on the email field.
    const noEmail = await h.call<ApiErrorBody>(admin, 'PATCH', '/api/settings', { platformDomain: SSLIP });
    assert.equal(noEmail.status, 422);
    assert.deepEqual(noEmail.body.error.issues?.map((issue) => [issue.path, issue.params?.reason]), [['acmeEmail', 'acme_email_required']]);
    assert.equal(stores.settings.platform().platformDomain, null, 'nothing was saved');
    assert.equal((await h.call<ApiErrorBody>(admin, 'PATCH', '/api/settings', { appsDomain: 'apps.203-0-113-7.nip.io' })).status, 422, 'the apps domain follows the same rule');
    // An ordinary domain still needs no email, as before.
    assert.equal((await h.call<PlatformSettingsDto>(admin, 'PATCH', '/api/settings', { platformDomain: 'deploy.example.uz' })).status, 200);
    assert.equal((await h.call<PlatformSettingsDto>(admin, 'PATCH', '/api/settings', { platformDomain: null })).status, 200);

    // Domain and email together: saved, and the proxy serves the panel there over HTTPS with ZeroSSL asked first.
    const saved = await h.call<PlatformSettingsDto>(admin, 'PATCH', '/api/settings', { platformDomain: SSLIP, acmeEmail: 'ops@acme.uz' });
    assert.equal(saved.status, 200);
    assert.deepEqual([saved.body.platformDomain, saved.body.acmeEmail, saved.body.publicUrl], [SSLIP, 'ops@acme.uz', `https://${SSLIP}`]);
    const proxied = h.ctx.proxy.desiredRoutes(h.local.id).routes.find((route) => route.host === SSLIP);
    assert.deepEqual([proxied?.https, proxied?.upstreams], [true, [h.ctx.config.controlUpstream]]);
    // The email cannot be taken away while the name depends on it; unrelated settings still save.
    const dropped = await h.call<ApiErrorBody>(admin, 'PATCH', '/api/settings', { acmeEmail: null });
    assert.equal(dropped.status, 422);
    assert.equal(dropped.body.error.issues?.[0]?.params?.reason, 'acme_email_required');
    assert.equal((await h.call<PlatformSettingsDto>(admin, 'PATCH', '/api/settings', { imageRetention: 7 })).status, 200);

    // The status is what a visitor would find: asked for this host against this server's address.
    const waiting = await h.call<PanelDomainStatusDto>(admin, 'GET', '/api/settings/domain');
    assert.deepEqual(calls, [{ host: SSLIP, expected: '203.0.113.7' }]);
    assert.deepEqual([waiting.body.host, waiting.body.wildcard, waiting.body.proxyRunning], [SSLIP, true, false]);
    assert.deepEqual(waiting.body.dns, { status: 'ok', records: ['203.0.113.7'], expected: '203.0.113.7' });
    assert.equal(waiting.body.tls?.status, 'pending');
    answer = { dns: { status: 'ok', records: ['203.0.113.7'] }, tls: { status: 'active', issuer: 'ZeroSSL', expiresAt: '2027-02-18T00:00:00.000Z', message: null } };
    stores.servers.setProxyInfo(h.local.id, { running: true, version: '2.11.1', containerId: 'c1' });
    const live = await h.call<PanelDomainStatusDto>(admin, 'GET', '/api/settings/domain');
    assert.deepEqual([live.body.tls?.status, live.body.tls?.issuer, live.body.proxyRunning], ['active', 'ZeroSSL', true]);
    // A name that does not resolve has no certificate to look at.
    answer = { dns: { status: 'pending', records: [] }, tls: null };
    assert.deepEqual([(await h.call<PanelDomainStatusDto>(admin, 'GET', '/api/settings/domain')).body.tls], [null]);

    // Passkeys bound to the panel domain are counted, so a change of domain can say what it strands.
    const owner = stores.users.getByEmail('owner@acme.uz')!;
    for (const [credentialId, rpId] of [['one', SSLIP], ['two', SSLIP], ['three', 'other.example.uz']] as const) {
      stores.passkeys.create({ userId: owner.id, credentialId, publicKey: { algorithm: -7, jwk: {} }, signCount: 0, transports: [], aaguid: null, rpId, backupEligible: false, backedUp: false, name: credentialId });
    }
    assert.equal((await h.call<PlatformSettingsDto>(admin, 'GET', '/api/settings')).body.domainPasskeys, 2);

    // Only the instance administrator reads or changes any of this.
    assert.equal((await h.call(h.tokens.owner, 'GET', '/api/settings/domain')).status, 403);
    assert.equal((await h.call(h.tokens.owner, 'PATCH', '/api/settings', { platformDomain: null })).status, 403);
  } finally {
    await h.close();
  }
});

test('GitHub installations nobody claimed are kept as pending until a team admin attaches them', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    h.connectGithub();
    const installation = (id: number, login: string, action = 'created') => ({
      action,
      installation: { id, account: { login, type: 'Organization', avatar_url: null }, repository_selection: 'selected' },
    });

    // An organization owner approved an install request long after the panel's link expired: the webhook is the
    // first the panel hears of it. Nothing is attached to a team by itself.
    const created = await h.webhook('installation', installation(77, 'other-org'));
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.result, 'installation pending');
    assert.equal(stores.installations.get(77), undefined);
    assert.equal(stores.installations.getPending(77)?.accountLogin, 'other-org');

    // Only admins see pending installations; the app's visibility is unknown for one connected before it was recorded.
    assert.deepEqual((await h.call<GithubStatusDto>(h.tokens.developer, 'GET', '/api/github')).body.pending, []);
    const status = await h.call<GithubStatusDto>(h.tokens.owner, 'GET', '/api/github');
    assert.equal(status.status, 200);
    assert.deepEqual(
      status.body.pending.map((entry) => [entry.id, entry.accountLogin, entry.accountType]),
      [[77, 'other-org', 'Organization']],
    );
    assert.equal(status.body.app?.public, null);
    assert.equal(status.body.app?.settingsUrl, 'https://github.com/settings/apps/torexploy-test');

    // A known installation keeps updating from the payload; a repeated pending delivery is harmless.
    const repositories = await h.webhook('installation_repositories', { action: 'added', installation: { id: 42, account: { login: 'acme', type: 'Organization' }, repository_selection: 'selected' } });
    assert.equal(repositories.body.result, 'installation updated');
    assert.equal(stores.installations.get(42)?.repositorySelection, 'selected');
    assert.equal((await h.webhook('installation', installation(77, 'other-org'))).body.result, 'installation pending');

    // GitHub's own redirect without the panel's state (the link expired) lands in the same list.
    h.ctx.github.installation = async (id: number) => ({ id, accountLogin: 'late-org', accountType: 'Organization' as const, avatarUrl: null, repositorySelection: 'all' as const });
    const setup = await h.raw(h.tokens.owner, 'GET', '/api/github/setup?installation_id=66');
    assert.equal(setup.status, 302);
    assert.equal(setup.headers.get('location'), '/settings/git?github=pending');
    assert.equal(stores.installations.getPending(66)?.accountLogin, 'late-org');

    // Claiming takes an admin; afterwards the installation belongs to that team and leaves the pending list.
    assert.equal((await h.call(h.tokens.developer, 'POST', '/api/github/pending/77/claim')).status, 403);
    assert.equal((await h.call(h.tokens.owner, 'POST', '/api/github/pending/99/claim')).status, 404);
    const claimed = await h.call<GithubInstallationDto>(h.tokens.owner, 'POST', '/api/github/pending/77/claim');
    assert.equal(claimed.status, 200, JSON.stringify(claimed.body));
    assert.equal(claimed.body.accountLogin, 'other-org');
    assert.equal(stores.installations.get(77)?.teamId, h.teamA.id);
    assert.equal(stores.installations.getPending(77), undefined);
    const after = await h.call<GithubStatusDto>(h.tokens.owner, 'GET', '/api/github');
    assert.deepEqual(after.body.pending.map((entry) => entry.id), [66]);
    assert.ok(after.body.installations.some((entry) => entry.id === 77));
    assert.equal((await h.call(h.tokens.rival, 'POST', '/api/github/pending/77/claim')).status, 404, 'claimed once');
    assert.ok(stores.db.all("SELECT 1 FROM audit_log WHERE action = 'github.installed' AND target_id = '77'").length === 1);

    // Dismissing drops it from the panel only; uninstalling on GitHub removes it wherever it was.
    assert.equal((await h.call(h.tokens.developer, 'DELETE', '/api/github/pending/66')).status, 403);
    assert.equal((await h.call(h.tokens.owner, 'DELETE', '/api/github/pending/66')).status, 200);
    assert.equal((await h.call(h.tokens.owner, 'DELETE', '/api/github/pending/66')).status, 404);
    await h.webhook('installation', installation(88, 'gone'));
    assert.equal((await h.webhook('installation', installation(88, 'gone', 'deleted'))).body.result, 'installation removed');
    assert.equal((await h.webhook('installation', installation(77, 'other-org', 'deleted'))).body.result, 'installation removed');
    assert.equal(stores.installations.get(77), undefined);
    assert.deepEqual(stores.installations.listPending(), []);
  } finally {
    await h.close();
  }
});

test('POST /api/servers signs in with a password or a pasted key, installs the panel key and checks the server by itself', async () => {
  const h = await harness();
  const bin = mkdtempSync(join(tmpdir(), 'ploy-fake-ssh-'));
  const state = join(bin, 'state');
  mkdirSync(join(state, 'home'), { recursive: true });
  const previousPath = process.env.PATH;
  try {
    const { stores } = h.ctx;
    // A host key for the pretend server, so the recorded known_hosts line fingerprints like a real one.
    await runProcessOrThrow('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(bin, 'hostkey')]);
    const hostPublicKey = readFileSync(join(bin, 'hostkey.pub'), 'utf8').trim();
    // A stand-in `ssh`: takes one password through askpass, records the host key on first contact, runs the command against a fake home.
    writeFileSync(
      join(bin, 'ssh'),
      [
        '#!/bin/sh',
        `state=${JSON.stringify(state)}`,
        'known=""; cmd=""; opts=""',
        'while [ $# -gt 0 ]; do',
        '  case "$1" in',
        '    -o) opts="$opts $2"; case "$2" in UserKnownHostsFile=*) known=$(printf "%s" "$2" | sed "s/^UserKnownHostsFile=//");; esac; shift 2;;',
        '    -O) exit 0;;',
        '    -F|-i|-p) shift 2;;',
        '    --) cmd="$2"; break;;',
        '    *) shift;;',
        '  esac',
        'done',
        'printf "%s\\n" "$opts" >> "$state/opts"',
        `if [ -n "$known" ] && [ ! -f "$known" ]; then printf "example.test %s\\n" ${JSON.stringify(hostPublicKey)} > "$known"; fi`,
        'if [ "$SSH_ASKPASS_REQUIRE" != "force" ]; then echo "root@example.test: Permission denied (publickey)." >&2; exit 255; fi',
        'pass=$("$SSH_ASKPASS" "Password:")',
        'if [ "$pass" != "correct horse" ]; then echo "root@example.test: Permission denied (publickey,password)." >&2; exit 255; fi',
        'if [ "$cmd" = "true" ]; then exit 0; fi',
        'HOME="$state/home" exec sh -c "$cmd"',
        '',
      ].join('\n'),
    );
    chmodSync(join(bin, 'ssh'), 0o755);
    process.env.PATH = [bin, previousPath].join(delimiter);
    // Verification needs Docker on the far side; stand in for it and record who was checked.
    const verified: string[] = [];
    h.ctx.servers.verify = async (id: string) => {
      verified.push(id);
      return stores.servers.get(id)!;
    };
    const fields = (body: ApiErrorBody) => body.error.issues?.map((issue) => [issue.path, issue.params?.reason]);
    const keyBody = (publicKey: string | null) => publicKey?.split(' ').slice(0, 2).join(' ');

    const base = { name: 'vps', host: 'example.test', username: 'root' };
    // A wrong password is a validation error on the password field, and nothing is created.
    const refused = await h.call<ApiErrorBody>(h.tokens.owner, 'POST', '/api/servers', { ...base, auth: { method: 'password', password: 'nope' } });
    assert.equal(refused.status, 422, JSON.stringify(refused.body));
    assert.deepEqual(fields(refused.body), [['auth.password', 'ssh_auth']]);
    assert.equal(stores.servers.listForTeam(h.teamA.id).filter((server) => server.kind === 'ssh').length, 0);
    assert.deepEqual(verified, []);

    // The right one installs the panel's generated key, records the host key and starts the check.
    const made = await h.call<ServerDto>(h.tokens.owner, 'POST', '/api/servers', { ...base, auth: { method: 'password', password: 'correct horse' } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.ok(made.body.publicKey?.startsWith('ssh-ed25519 '));
    assert.ok(made.body.hostKeyFingerprint?.startsWith('SHA256:'), made.body.hostKeyFingerprint ?? 'no fingerprint');
    assert.deepEqual(verified, [made.body.id]);
    assert.equal(readFileSync(join(state, 'home', '.ssh', 'authorized_keys'), 'utf8'), `${made.body.publicKey}\n`);
    assert.ok(stores.servers.get(made.body.id)!.hostKey?.includes(hostPublicKey.split(' ')[1]!));
    assert.ok(!JSON.stringify(stores.db.all('SELECT * FROM servers')).includes('correct horse'), 'the password is never stored');
    const opts = readFileSync(join(state, 'opts'), 'utf8');
    assert.ok(opts.includes('PubkeyAuthentication=no') && opts.includes('StrictHostKeyChecking=accept-new'));
    assert.ok(!existsSync(join(process.env.PLOY_RUN_DIR!, `ssh-${made.body.id.slice(-10)}`)), 'the password session is torn down');
    const auditRow = stores.db.get("SELECT metadata FROM audit_log WHERE action = 'server.created' AND target_id = ?", made.body.id);
    assert.equal((JSON.parse(String(auditRow!.metadata)) as { auth: string }).auth, 'password');

    // A pasted, passphrase-protected key is stored unlocked; the wrong passphrase or junk is refused on its own field.
    await runProcessOrThrow('ssh-keygen', ['-q', '-t', 'ed25519', '-N', 'pp', '-C', 'me@laptop', '-f', join(bin, 'own')]);
    const own = readFileSync(join(bin, 'own'), 'utf8');
    const ownPublic = keyBody(readFileSync(join(bin, 'own.pub'), 'utf8').trim());
    const wrongPass = await h.call<ApiErrorBody>(h.tokens.owner, 'POST', '/api/servers', { ...base, name: 'keyed', auth: { method: 'privateKey', privateKey: own, passphrase: 'wrong' } });
    assert.equal(wrongPass.status, 422, JSON.stringify(wrongPass.body));
    assert.deepEqual(fields(wrongPass.body), [['auth.passphrase', 'ssh_key_passphrase']]);
    const junk = await h.call<ApiErrorBody>(h.tokens.owner, 'POST', '/api/servers', { ...base, name: 'keyed', auth: { method: 'privateKey', privateKey: 'garbage' } });
    assert.equal(junk.status, 422);
    assert.deepEqual(fields(junk.body), [['auth.privateKey', 'ssh_key_invalid']]);
    const keyed = await h.call<ServerDto>(h.tokens.owner, 'POST', '/api/servers', { ...base, name: 'keyed', auth: { method: 'privateKey', privateKey: own, passphrase: 'pp' } });
    assert.equal(keyed.status, 201, JSON.stringify(keyed.body));
    assert.equal(keyBody(keyed.body.publicKey), ownPublic);
    assert.equal(keyed.body.hostKeyFingerprint, null, 'no session was opened: the key alone is verified in the background');
    const stored = h.ctx.secrets.open(stores.servers.get(keyed.body.id)!.sshPrivateKey!, 'ssh');
    assert.equal(keyBody((await importPrivateKey(stored, undefined)).publicKey), ownPublic, 'stored without its passphrase');
    assert.deepEqual(verified, [made.body.id, keyed.body.id]);

    // Without credentials the server waits for the operator to authorize the generated key by hand.
    const manual = await h.call<ServerDto>(h.tokens.owner, 'POST', '/api/servers', { ...base, name: 'manual' });
    assert.equal(manual.status, 201, JSON.stringify(manual.body));
    assert.equal(manual.body.status, 'pending');
    assert.ok(manual.body.publicKey !== null);
    assert.deepEqual(verified, [made.body.id, keyed.body.id]);

    // Credentials can be supplied later: a password puts the existing key on the server.
    const fixed = await h.call<ServerDto>(h.tokens.owner, 'PATCH', `/api/servers/${manual.body.id}`, { auth: { method: 'password', password: 'correct horse' } });
    assert.equal(fixed.status, 200, JSON.stringify(fixed.body));
    assert.equal(fixed.body.publicKey, manual.body.publicKey);
    assert.ok(fixed.body.hostKeyFingerprint?.startsWith('SHA256:'));
    assert.equal(readFileSync(join(state, 'home', '.ssh', 'authorized_keys'), 'utf8'), `${made.body.publicKey}\n${manual.body.publicKey}\n`);
    assert.deepEqual(verified, [made.body.id, keyed.body.id, manual.body.id]);
    const again = await h.call<ApiErrorBody>(h.tokens.owner, 'PATCH', `/api/servers/${manual.body.id}`, { auth: { method: 'password', password: 'nope' } });
    assert.equal(again.status, 422);
    assert.deepEqual(fields(again.body), [['auth.password', 'ssh_auth']]);
    assert.equal((await h.call(h.tokens.instanceAdmin, 'PATCH', `/api/servers/${h.local.id}`, { auth: { method: 'password', password: 'x' } })).status, 403, 'the local host has no credentials');
    assert.equal((await h.call(h.tokens.developer, 'POST', '/api/servers', { ...base, name: 'dev', auth: { method: 'password', password: 'correct horse' } })).status, 403);
  } finally {
    process.env.PATH = previousPath;
    rmSync(bin, { recursive: true, force: true });
    await h.close();
  }
});

// ---------------------------------------------------------------------------
// Upload sources
// ---------------------------------------------------------------------------

test('uploads: a zip becomes the source, deploys on arrival, feeds the build plan, is pruned, and is bounded and role-checked', async () => {
  const h = await harness();
  try {
    const { stores } = h.ctx;
    const dataDir = h.ctx.config.dataDir;
    const shop = stores.projects.create(h.teamA.id, 'Shop', null);
    const zip = async (files: Record<string, string>): Promise<Buffer> =>
      Buffer.from(concatZip(await createZip(Object.entries(files).map(([path, content]) => ({ path, data: new TextEncoder().encode(content) })))));
    type Uploaded = { application: ApplicationDto; deployment: DeploymentDto | null };
    const upload = (token: string, appId: string, body: Buffer, query = '', headers: Record<string, string> = {}) =>
      h.call<Uploaded & ApiErrorBody>(token, 'POST', `/api/applications/${appId}/upload${query}`, body, { 'content-type': 'application/zip', 'content-length': String(body.length), ...headers });
    const refused = async (token: string, appId: string, body: Buffer, query = '', headers: Record<string, string> = {}) => {
      const result = await upload(token, appId, body, query, headers);
      return { status: result.status, code: result.body.error?.code, reason: result.body.error?.params?.reason };
    };

    // Creating an upload application starts nothing: the archive comes next.
    const created = await h.call<{ application: ApplicationDto; deploymentId: string | null }>(h.tokens.developer, 'POST', `/api/projects/${shop.id}/applications`, { name: 'Landing', serverId: h.local.id, source: { type: 'upload' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.deploymentId, null);
    assert.deepEqual(created.body.application.source, { type: 'upload', upload: null });
    const id = created.body.application.id;
    const nothing = await h.call<ApiErrorBody>(h.tokens.developer, 'POST', `/api/applications/${id}/deploy`, {});
    assert.equal(nothing.status, 409);
    assert.equal(nothing.body.error.params?.reason, 'no_upload', 'nothing to build before the first upload');

    // A site in a wrapping folder, as "Compress" makes it: accepted, counted (system files aside), kept on disk.
    const site = await zip({ 'site/index.html': '<h1>Salom</h1>', 'site/css/app.css': 'h1{color:red}', 'site/.DS_Store': 'junk', '__MACOSX/site/._index.html': 'fork' });
    const first = await upload(h.tokens.developer, id, site, '?name=site.zip&deploy=0');
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.deployment, null);
    const source = first.body.application.source;
    assert.ok(source.type === 'upload' && source.upload !== null, JSON.stringify(source));
    assert.deepEqual([source.upload.name, source.upload.size, source.upload.files, source.upload.bytes], ['site.zip', site.length, 2, '<h1>Salom</h1>'.length + 'h1{color:red}'.length]);
    const record = stores.applications.get(id)!;
    assert.ok(record.upload !== null);
    assert.ok(existsSync(uploadPath(dataDir, id, record.upload.id)));
    assert.equal(stores.db.scalar("SELECT COUNT(*) FROM audit_log WHERE action = 'application.upload' AND target_id = ?", id), 1);

    // The build plan unpacks the archive the way a deployment would: a static site served by Caddy, no commit.
    const plan = await h.call<BuildPlanDto>(h.tokens.developer, 'POST', `/api/applications/${id}/build-plan`);
    assert.equal(plan.status, 200, JSON.stringify(plan.body));
    assert.equal(plan.body.stack, 'static');
    assert.equal(plan.body.commit, null);
    assert.match(plan.body.dockerfile ?? '', /caddy/i);
    assert.equal(existsSync(join(dataDir, 'builds', `plan-${id}`)), false, 'the unpacked copy is removed');

    // The next upload replaces the archive, starts a deployment pinned to it, and prunes the old file.
    const next = await zip({ 'index.html': '<h1>v2</h1>' });
    const second = await upload(h.tokens.developer, id, next, '?name=landing');
    assert.equal(second.status, 202, JSON.stringify(second.body));
    assert.ok(second.body.deployment !== null);
    assert.equal(second.body.deployment.trigger, 'upload');
    assert.equal(second.body.deployment.upload?.name, 'landing');
    const after = stores.applications.get(id)!;
    assert.notEqual(after.upload!.id, record.upload.id);
    assert.deepEqual(readdirSync(uploadsDir(dataDir, id)), [`${after.upload!.id}.zip`], 'only the current archive is kept');
    assert.equal(stores.deployments.get(second.body.deployment.id)!.upload?.id, after.upload!.id);
    assert.equal(second.body.application.latestDeployment?.upload?.name, 'landing');

    // Refused: other sources, viewers, other teams, a missing length, oversize, not a zip, hostile paths, nothing inside, a short body.
    const image = h.application(h.teamA.id, shop.id, 'Proxy', 'web', 'nginx:alpine');
    assert.deepEqual(await refused(h.tokens.developer, image.id, next), { status: 409, code: 'conflict', reason: 'not_upload_source' });
    assert.equal((await refused(h.tokens.viewer, id, next)).status, 403);
    assert.equal((await refused(h.tokens.rival, id, next)).status, 404);
    assert.deepEqual(await refused(h.tokens.developer, id, next, '', { 'content-length': 'abc' }), { status: 400, code: 'bad_request', reason: 'length_required' });
    assert.deepEqual(await refused(h.tokens.developer, id, next, '', { 'content-length': String(600 * 1024 * 1024) }), { status: 413, code: 'payload_too_large', reason: undefined });
    assert.deepEqual(await refused(h.tokens.developer, id, Buffer.from('PK, but just text')), { status: 400, code: 'bad_request', reason: 'zip_invalid' });
    assert.deepEqual(await refused(h.tokens.developer, id, await zip({ 'ok.txt': 'ok', '../escape.txt': 'no' })), { status: 400, code: 'bad_request', reason: 'zip_unsafe_path' });
    assert.deepEqual(await refused(h.tokens.developer, id, await zip({ 'only/.DS_Store': 'x' })), { status: 400, code: 'bad_request', reason: 'zip_empty' });
    assert.deepEqual(await refused(h.tokens.developer, id, next, '', { 'content-length': String(next.length + 10) }), { status: 400, code: 'bad_request', reason: 'upload_truncated' });
    assert.deepEqual(readdirSync(uploadsDir(dataDir, id)), [`${after.upload!.id}.zip`], 'a refused upload leaves nothing behind');
    assert.deepEqual(stores.applications.get(id)!.upload, after.upload, 'and does not touch the current archive');

    // Any application can move to uploads; a move away keeps the archive for a move back; deleting the app removes everything.
    const moved = await h.call<ApplicationDto>(h.tokens.developer, 'PATCH', `/api/applications/${image.id}`, { source: { type: 'upload' } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(moved.body.source, { type: 'upload', upload: null });
    assert.equal((await upload(h.tokens.developer, image.id, next, '?name=proxy.zip&deploy=0')).status, 202);
    assert.equal((await h.call<ApplicationDto>(h.tokens.developer, 'PATCH', `/api/applications/${image.id}`, { source: { type: 'image', image: 'nginx:alpine' } })).body.source.type, 'image');
    assert.equal(stores.applications.get(image.id)!.upload?.name, 'proxy.zip');
    assert.equal((await h.call(h.tokens.owner, 'DELETE', `/api/applications/${image.id}`)).status, 200);
    assert.equal(existsSync(uploadsDir(dataDir, image.id)), false);
  } finally {
    await h.close();
  }
});
