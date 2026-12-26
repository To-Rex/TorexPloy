/**
 * End-to-end pipeline tests against an in-process Engine API double.
 *
 * The double implements the subset of the Docker Engine API the pipeline
 * uses (images, containers, networks, volumes, exec, archive, logs) with real
 * state, so these tests exercise the actual HTTP client, proxy sync and
 * deployment state machine — only the daemon is simulated.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { concatZip, createZip } from '@ploy/shared';
import { uploadPath } from './uploads.ts';
import { AppError } from '../lib/errors.ts';
import { readTar } from '../lib/tar.ts';
import { createContext } from '../main.ts';
import type { Context } from '../context.ts';
import { DockerClient, type ImageInspect } from '../docker/client.ts';
import { bringsOwnInit } from './deployer.ts';
import { generateToken } from '../lib/crypto.ts';

interface FakeContainer {
  Id: string;
  Name: string;
  Image: string;
  Running: boolean;
  RestartCount: number;
  Labels: Record<string, string>;
  Networks: Record<string, { Aliases: string[] }>;
  spec: Record<string, unknown>;
}

class FakeDocker {
  readonly images = new Set<string>(['caddy:2.11-alpine']);
  readonly containers = new Map<string, FakeContainer>();
  readonly networks = new Set<string>();
  readonly proxyConfigs: string[] = [];
  /** Containers whose port never answers (health checks fail). */
  readonly unhealthy = new Set<string>();
  /** Every container of these deployments never answers. */
  readonly unhealthyDeployments = new Set<string>();
  /** Image pulls with the `X-Registry-Auth` header each one carried. */
  readonly pulls: { image: string; auth: string | null }[] = [];
  /** Images whose entrypoint is not the default: name → entrypoint. */
  readonly entrypoints = new Map<string, string[]>();
  /** Images that run as a user of their own: name → user. */
  readonly users = new Map<string, string>();
  /** What every one-off container that hands a disk to the image's user was created with. */
  readonly adoptions: Record<string, unknown>[] = [];

  private isDown(host: string): boolean {
    const container = this.find(host);
    return container === undefined || !container.Running || this.unhealthy.has(host) || this.unhealthyDeployments.has(container.Labels['ploy.deployment'] ?? '');
  }
  private readonly execs = new Map<string, { container: string; cmd: string[] }>();
  private seq = 0;
  server!: Server;

  private find(ref: string): FakeContainer | undefined {
    const name = decodeURIComponent(ref);
    return this.containers.get(name) ?? [...this.containers.values()].find((container) => container.Id === name || container.Id.startsWith(name));
  }

  private frame(stream: 1 | 2, text: string): Buffer {
    const body = Buffer.from(text);
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(body.length, 4);
    return Buffer.concat([header, body]);
  }

  handle(method: string, rawUrl: string, body: Buffer, headers: IncomingHttpHeaders = {}): { status: number; json?: unknown; raw?: Buffer } {
    const url = new URL(rawUrl, 'http://docker');
    const path = url.pathname.replace(/^\/v1\.\d+/, '');
    const parsed = body.length > 0 && !path.endsWith('/archive') && path !== '/images/load' ? (JSON.parse(body.toString('utf8')) as Record<string, unknown>) : {};
    const filters = JSON.parse(url.searchParams.get('filters') ?? '{}') as Record<string, string[]>;

    if (path === '/version') return { status: 200, json: { Version: '28.0.1', ApiVersion: '1.47', Os: 'linux', Arch: 'amd64' } };
    if (path === '/info') return { status: 200, json: { NCPU: 4, MemTotal: 8e9, OperatingSystem: 'Ubuntu 24.04', Architecture: 'x86_64', ServerVersion: '28.0.1' } };
    if (path === '/_ping') return { status: 200, raw: Buffer.from('OK') };

    if (path === '/networks' && method === 'GET') {
      return { status: 200, json: [...this.networks].filter((name) => (filters.name ?? [name]).includes(name)).map((name) => ({ Id: name, Name: name })) };
    }
    if (path === '/networks/create') {
      this.networks.add(String(parsed.Name));
      return { status: 201, json: { Id: parsed.Name } };
    }
    const connect = /^\/networks\/([^/]+)\/connect$/.exec(path);
    if (connect !== null) {
      const container = this.find(String(parsed.Container));
      if (container === undefined) return { status: 404, json: { message: 'No such container' } };
      container.Networks[decodeURIComponent(connect[1]!)] = { Aliases: [] };
      return { status: 200 };
    }
    if (path === '/volumes/create') return { status: 201, json: { Name: parsed.Name } };

    if (path === '/images/create') {
      this.images.add(`${url.searchParams.get('fromImage')}:${url.searchParams.get('tag')}`);
      const auth = headers['x-registry-auth'];
      this.pulls.push({ image: `${url.searchParams.get('fromImage')}:${url.searchParams.get('tag')}`, auth: typeof auth === 'string' ? auth : null });
      return { status: 200, raw: Buffer.from(`${JSON.stringify({ status: 'Pull complete' })}\n`) };
    }
    if (path === '/images/load') {
      this.images.add(body.toString('utf8'));
      return { status: 200, raw: Buffer.from(`${JSON.stringify({ stream: `Loaded image: ${body.toString('utf8')}` })}\n`) };
    }
    const saved = /^\/images\/(.+)\/get$/.exec(path);
    // The "tar" of an image is its name.
    if (saved !== null) return this.images.has(decodeURIComponent(saved[1]!)) ? { status: 200, raw: Buffer.from(decodeURIComponent(saved[1]!)) } : { status: 404, json: { message: 'No such image' } };
    const image = /^\/images\/(.+)\/(json|tag)$/.exec(path);
    if (image !== null) {
      const name = decodeURIComponent(image[1]!);
      if (!this.images.has(name)) return { status: 404, json: { message: `No such image: ${name}` } };
      if (image[2] === 'tag') {
        const tagged = `${url.searchParams.get('repo')}:${url.searchParams.get('tag')}`;
        this.images.add(tagged);
        if (this.entrypoints.has(name)) this.entrypoints.set(tagged, this.entrypoints.get(name)!);
        if (this.users.has(name)) this.users.set(tagged, this.users.get(name)!);
        return { status: 201 };
      }
      return { status: 200, json: { Id: `sha256:${name}`, RepoTags: [name], Size: 1, Created: '', Config: { ExposedPorts: { '80/tcp': {} }, Entrypoint: this.entrypoints.get(name) ?? null, User: this.users.get(name) ?? '' } } };
    }
    const removeImage = /^\/images\/(.+)$/.exec(path);
    if (removeImage !== null && method === 'DELETE') {
      return this.images.delete(decodeURIComponent(removeImage[1]!)) ? { status: 200, json: [] } : { status: 404, json: { message: 'No such image' } };
    }
    if (path === '/images/json') return { status: 200, json: [] };

    if (path === '/containers/create') {
      const name = url.searchParams.get('name')!;
      if (this.containers.has(name)) return { status: 409, json: { message: `Conflict. The container name "/${name}" is already in use` } };
      const networking = (parsed.NetworkingConfig as { EndpointsConfig?: Record<string, { Aliases?: string[] }> } | undefined)?.EndpointsConfig ?? {};
      this.seq += 1;
      if (name.startsWith('ploy-own-')) this.adoptions.push(parsed);
      this.containers.set(name, {
        Id: `c${String(this.seq).padStart(11, '0')}`,
        Name: name,
        Image: String(parsed.Image),
        Running: false,
        RestartCount: 0,
        Labels: (parsed.Labels as Record<string, string>) ?? {},
        Networks: Object.fromEntries(Object.entries(networking).map(([key, value]) => [key, { Aliases: value.Aliases ?? [] }])),
        spec: parsed,
      });
      return { status: 201, json: { Id: this.containers.get(name)!.Id } };
    }
    if (path === '/containers/json') {
      const label = filters.label?.[0];
      const list = [...this.containers.values()].filter((container) => {
        if (label === undefined) return true;
        const [key, value] = label.split('=');
        return container.Labels[key!] === value;
      });
      return {
        status: 200,
        json: list.map((container) => ({ Id: container.Id, Names: [`/${container.Name}`], Image: container.Image, ImageID: '', Labels: container.Labels, State: container.Running ? 'running' : 'exited', Status: '', Created: 0 })),
      };
    }
    const containerAction = /^\/containers\/([^/]+)(?:\/(start|stop|restart|json|exec|archive|logs|stats|wait))?$/.exec(path);
    if (containerAction !== null) {
      const container = this.find(containerAction[1]!);
      const action = containerAction[2];
      if (container === undefined) return { status: 404, json: { message: 'No such container' } };
      switch (action) {
        case 'start':
          if (container.Running) return { status: 304 };
          container.Running = true;
          return { status: 204 };
        case 'stop':
          container.Running = false;
          return { status: 204 };
        case 'json':
          return {
            status: 200,
            json: {
              Id: container.Id,
              Name: `/${container.Name}`,
              Created: '',
              RestartCount: container.RestartCount,
              Image: container.Image,
              State: { Status: container.Running ? 'running' : 'exited', Running: container.Running, Restarting: false, OOMKilled: false, ExitCode: 0, Error: '', StartedAt: '', FinishedAt: '' },
              Config: { Image: container.Image, Labels: container.Labels, Env: [] },
              NetworkSettings: { Networks: Object.fromEntries(Object.keys(container.Networks).map((key) => [key, { IPAddress: '10.0.0.2', Aliases: [], NetworkID: key }])) },
              HostConfig: { Memory: 0, NanoCpus: 0 },
            },
          };
        case 'exec': {
          const id = `exec${(this.seq += 1)}`;
          this.execs.set(id, { container: container.Name, cmd: parsed.Cmd as string[] });
          return { status: 201, json: { Id: id } };
        }
        case 'archive':
          if (container.Name === 'ploy-proxy') this.proxyConfigs.push(readTar(body)[0]!.content.toString('utf8'));
          return { status: 200 };
        case 'wait':
          return { status: 200, json: { StatusCode: 0 } };
        case 'logs':
          return { status: 200, raw: this.frame(1, `${new Date().toISOString()} listening\n`) };
        case undefined:
          if (method === 'DELETE') {
            this.containers.delete(container.Name);
            return { status: 204 };
          }
      }
    }
    const exec = /^\/exec\/([^/]+)\/(start|json)$/.exec(path);
    if (exec !== null) {
      const record = this.execs.get(exec[1]!)!;
      const [binary, ...args] = record.cmd;
      if (exec[2] === 'json') {
        const target = args.find((arg) => arg.startsWith('http://'));
        const host = target === undefined ? '' : new URL(target).hostname;
        const failing = binary === 'wget' && this.isDown(host);
        return { status: 200, json: { ExitCode: failing ? 1 : 0, Running: false } };
      }
      if (binary === 'wget') {
        const host = new URL(args.find((arg) => arg.startsWith('http://'))!).hostname;
        const up = !this.isDown(host);
        return { status: 200, raw: up ? this.frame(2, '  HTTP/1.1 200 OK\n') : this.frame(2, `wget: can't connect to remote host (10.0.0.9): Connection refused\n`) };
      }
      if (binary === 'caddy' && args[0] === 'version') return { status: 200, raw: this.frame(1, 'v2.11.7 h1:abc\n') };
      return { status: 200, raw: Buffer.alloc(0) };
    }
    return { status: 404, json: { message: `fake daemon: unhandled ${method} ${path}` } };
  }

  async listen(socket: string): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const result = this.handle(req.method ?? 'GET', req.url ?? '/', Buffer.concat(chunks), req.headers);
        res.statusCode = result.status;
        if (result.json !== undefined) {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(result.json));
        } else {
          res.end(result.raw ?? undefined);
        }
      });
    });
    await new Promise<void>((resolve) => this.server.listen(socket, resolve));
  }

  running(prefix: string): string[] {
    return [...this.containers.values()].filter((container) => container.Running && container.Name.startsWith(prefix)).map((container) => container.Name);
  }
}

async function setup(): Promise<{ ctx: Context; docker: FakeDocker; dir: string; cleanup: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-e2e-'));
  const docker = new FakeDocker();
  await docker.listen(join(dir, 'docker.sock'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket: join(dir, 'docker.sock'), drainMs: 0, logLevel: 'error' });
  const user = ctx.stores.users.create({ email: 'ops@example.uz', name: 'Ops', passwordHash: null, isInstanceAdmin: true });
  const team = ctx.stores.teams.create('Ops');
  ctx.stores.teams.addMember(team.id, user.id, 'owner');
  const local = ctx.stores.servers.ensureLocal('local');
  ctx.stores.servers.setPublicIp(local.id, '203.0.113.7');
  const verified = await ctx.servers.verify(local.id);
  assert.equal(verified.status, 'ready', verified.statusMessage ?? '');
  return {
    ctx,
    docker,
    dir,
    cleanup: async () => {
      await ctx.deployer.shutdown();
      await ctx.connections.closeAll();
      ctx.stores.db.close();
      docker.server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function settle(ctx: Context, deploymentId: string, timeoutMs = 30_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = ctx.stores.deployments.get(deploymentId)!.status;
    if (['succeeded', 'failed', 'cancelled'].includes(status) && !ctx.deployer.isRunning(ctx.stores.deployments.get(deploymentId)!.applicationId)) return status;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('deployment did not settle');
}

function createApp(ctx: Context, image = 'nginx:alpine') {
  const team = ctx.stores.db.get('SELECT id FROM teams')!;
  const project = ctx.stores.projects.create(String(team.id), 'Shop', null);
  const local = ctx.stores.servers.getLocal()!;
  const app = ctx.stores.applications.create({
    projectId: project.id,
    teamId: project.teamId,
    serverId: local.id,
    name: 'Web',
    slug: 'web',
    kind: 'web',
    sourceType: 'image',
    githubInstallationId: null,
    repository: null,
    gitUrl: null,
    branch: null,
    image,
    sealedHookToken: ctx.secrets.seal(generateToken(), 'hook'),
  });
  ctx.stores.domains.create({ applicationId: app.id, teamId: app.teamId, host: 'shop.example.uz', https: true, port: null, isGenerated: false });
  return { app, project };
}

test('server verification bootstraps the platform network and the proxy', async () => {
  const { docker, cleanup } = await setup();
  try {
    assert.ok(docker.networks.has('ploy'));
    const proxy = docker.containers.get('ploy-proxy');
    assert.ok(proxy?.Running);
    assert.deepEqual(proxy.spec.Cmd, ['caddy', 'run', '--config', '/etc/caddy/ploy.json', '--resume']);
    assert.ok(docker.proxyConfigs.length >= 1, 'initial config is written before Caddy starts');
  } finally {
    await cleanup();
  }
});

test('a deployment pulls, starts, health-checks, switches traffic and drains the previous version', async () => {
  const { ctx, docker, cleanup } = await setup();
  try {
    const { app, project } = createApp(ctx);
    ctx.stores.env.replace({ applicationId: app.id }, [{ key: 'SECRET_TOKEN', value: 'super-secret-value-123' }]);

    const first = ctx.deployer.enqueue({ app, trigger: 'manual', createdBy: null });
    assert.equal(await settle(ctx, first.id), 'succeeded', ctx.stores.deployments.get(first.id)!.errorMessage ?? '');
    const deployed = ctx.stores.deployments.get(first.id)!;
    assert.equal(deployed.port, 80, 'port comes from the image EXPOSE when not configured');
    assert.equal(ctx.stores.applications.get(app.id)!.activeDeploymentId, first.id);
    assert.equal(ctx.stores.applications.get(app.id)!.status, 'running');

    const container = docker.containers.get(deployed.containers[0]!)!;
    assert.ok(container.Running);
    assert.ok(container.Networks[`ploy-net-${project.id.slice(4)}`], 'joined the project network');
    assert.deepEqual(container.Networks[`ploy-net-${project.id.slice(4)}`]!.Aliases, ['web']);
    const env = (container.spec.Env as string[]).join('\n');
    assert.match(env, /SECRET_TOKEN=super-secret-value-123/);
    assert.match(env, /PORT=80/);
    assert.ok(env.split('\n').includes(`TZ=${ctx.stores.settings.timezone()}`), 'the instance time zone reaches the container');
    const host = container.spec.HostConfig as Record<string, unknown>;
    assert.deepEqual(host.CapDrop, ['ALL']);
    assert.deepEqual(host.SecurityOpt, ['no-new-privileges:true']);
    assert.equal(host.Init, true, 'an ordinary image runs under an init that reaps its children');

    const config = JSON.parse(docker.proxyConfigs.at(-1)!) as { apps: { http: { servers: { https: { routes: { match?: { host: string[] }[]; handle: { handler: string; upstreams?: { dial: string }[] }[] }[] } } } } };
    const route = config.apps.http.servers.https.routes.find((candidate) => candidate.match?.[0]?.host.includes('shop.example.uz'))!;
    assert.deepEqual(route.handle.at(-1)!.upstreams, [{ dial: `${deployed.containers[0]}:80` }]);

    // The deployment log masks secrets.
    const log = await import('node:fs/promises').then((fs) => fs.readFile(join(ctx.config.dataDir, 'logs', 'deployments', `${first.id}.log`), 'utf8'));
    assert.ok(!log.includes('super-secret-value-123'));

    // Second deployment: new containers take over, the old ones are removed. The app's own TZ beats the instance zone.
    ctx.stores.applications.update(app.id, { replicas: 2 });
    ctx.stores.env.replace({ applicationId: app.id }, [{ key: 'SECRET_TOKEN', value: 'super-secret-value-123' }, { key: 'TZ', value: 'Europe/Berlin' }]);
    const second = ctx.deployer.enqueue({ app: ctx.stores.applications.get(app.id)!, trigger: 'manual', createdBy: null });
    assert.equal(await settle(ctx, second.id), 'succeeded');
    const next = ctx.stores.deployments.get(second.id)!;
    assert.equal(next.containers.length, 2);
    assert.ok((docker.containers.get(next.containers[0]!)!.spec.Env as string[]).includes('TZ=Europe/Berlin'));
    assert.equal(docker.containers.has(deployed.containers[0]!), false, 'previous containers drained');
    assert.deepEqual(docker.running('ploy-web-').sort(), [...next.containers].sort());
    const balanced = JSON.parse(docker.proxyConfigs.at(-1)!) as typeof config;
    const upstreams = balanced.apps.http.servers.https.routes.find((candidate) => candidate.match?.[0]?.host.includes('shop.example.uz'))!.handle.at(-1)!.upstreams!;
    assert.equal(upstreams.length, 2, 'proxy balances across both replicas');
  } finally {
    await cleanup();
  }
});

test('a failing health check never touches the running version', async () => {
  const { ctx, docker, cleanup } = await setup();
  try {
    const { app } = createApp(ctx);
    const good = ctx.deployer.enqueue({ app, trigger: 'manual', createdBy: null });
    assert.equal(await settle(ctx, good.id), 'succeeded');
    const goodContainers = ctx.stores.deployments.get(good.id)!.containers;
    const configsBefore = docker.proxyConfigs.length;

    ctx.stores.applications.update(app.id, { healthCheckTimeoutSec: 5 });
    const bad = ctx.deployer.enqueue({ app: ctx.stores.applications.get(app.id)!, trigger: 'manual', createdBy: null });
    // Every container of the new deployment is unreachable.
    docker.unhealthyDeployments.add(bad.id);
    assert.equal(await settle(ctx, bad.id), 'failed');
    assert.match(ctx.stores.deployments.get(bad.id)!.errorMessage ?? '', /Health check timed out/);
    assert.equal(ctx.stores.applications.get(app.id)!.activeDeploymentId, good.id, 'still serving the good version');
    assert.equal(ctx.stores.applications.get(app.id)!.status, 'running');
    assert.deepEqual(docker.running('ploy-web-'), goodContainers, 'failed containers removed, good ones untouched');
    const lastConfig = docker.proxyConfigs.at(-1)!;
    assert.equal(docker.proxyConfigs.length, configsBefore, 'proxy config was never switched');
    assert.match(lastConfig, new RegExp(goodContainers[0]!));
  } finally {
    await cleanup();
  }
});

test('an image that starts its own init (s6-overlay) is not put under another one', async () => {
  const { ctx, docker, cleanup } = await setup();
  try {
    docker.entrypoints.set('lscr.io/linuxserver/bookstack:latest', ['/init']);
    const { app } = createApp(ctx, 'lscr.io/linuxserver/bookstack:latest');
    const init = async () => {
      const deployment = ctx.deployer.enqueue({ app: ctx.stores.applications.get(app.id)!, trigger: 'manual', createdBy: null });
      assert.equal(await settle(ctx, deployment.id), 'succeeded', ctx.stores.deployments.get(deployment.id)!.errorMessage ?? '');
      return (docker.containers.get(ctx.stores.deployments.get(deployment.id)!.containers[0]!)!.spec.HostConfig as Record<string, unknown>).Init;
    };
    assert.equal(await init(), false, '/init must be process 1');
    // A start command replaces the entrypoint, so the image's init does not run and Docker's is wanted again.
    ctx.stores.applications.update(app.id, { startCommand: 'php -S 0.0.0.0:80' });
    assert.equal(await init(), true);
    // The same init, started by an entrypoint script that hands over to the image's command (serversideup images).
    assert.equal(bringsOwnInit({ Config: { Entrypoint: ['docker-php-serversideup-entrypoint'], Cmd: ['/init'] } } as ImageInspect, null), true);
    // Written with two slashes by some images (LANraragi).
    assert.equal(bringsOwnInit({ Config: { Entrypoint: ['//init'] } } as ImageInspect, null), true);
    assert.equal(bringsOwnInit({ Config: { Entrypoint: ['/usr/bin/initdb'] } } as ImageInspect, null), false);
    // A start command that prepares something and then hands over to the image's init (Home Assistant's template).
    assert.equal(bringsOwnInit({ Config: { Entrypoint: ['/init'] } } as ImageInspect, '[ -f /config/x ] || touch /config/x; exec /init'), true);
    assert.equal(bringsOwnInit({ Config: { Entrypoint: ['/init'] } } as ImageInspect, 'exec /initialise'), false);
  } finally {
    await cleanup();
  }
});

test('a new disk is handed to the user the image runs as; an image that runs as root needs nothing', async () => {
  const { ctx, docker, cleanup } = await setup();
  try {
    docker.users.set('vikunja/vikunja:latest', '1000');
    const { app } = createApp(ctx, 'vikunja/vikunja:latest');
    const volume = ctx.stores.volumes.create(app.id, 'files', '/app/vikunja/files', 'ploy-vol-files-test');
    const deploy = async (id: string) => {
      const deployment = ctx.deployer.enqueue({ app: ctx.stores.applications.get(id)!, trigger: 'manual', createdBy: null });
      assert.equal(await settle(ctx, deployment.id), 'succeeded', ctx.stores.deployments.get(deployment.id)!.errorMessage ?? '');
    };
    await deploy(app.id);
    assert.equal(docker.adoptions.length, 1);
    const [adoption] = docker.adoptions as [{ Image: string; User: string; Env: string[]; Cmd: string[]; HostConfig: { Mounts: { Source: string; Target: string }[]; CapAdd: string[] } }];
    assert.equal(adoption.Image, ctx.config.proxyImage, 'a numbered user needs no shell in the application image');
    assert.equal(adoption.User, '0');
    assert.deepEqual(adoption.Env, ['OWNER=1000']);
    assert.equal(adoption.Cmd.at(-1), '/ploy-own/0');
    assert.deepEqual(adoption.HostConfig.Mounts, [{ Type: 'volume', Source: volume.dockerVolume, Target: '/ploy-own/0' }]);
    assert.deepEqual(adoption.HostConfig.CapAdd, ['CHOWN']);
    assert.equal([...docker.containers.keys()].some((name) => name.startsWith('ploy-own-')), false, 'the one-off container is removed');

    // A named user is known only to the application's own image.
    docker.users.set('grafana/grafana:latest', 'grafana');
    ctx.stores.applications.update(app.id, { image: 'grafana/grafana:latest' });
    await deploy(app.id);
    assert.equal(docker.adoptions.length, 2);
    assert.deepEqual((docker.adoptions[1] as { Env: string[] }).Env, ['OWNER=grafana']);
    assert.notEqual((docker.adoptions[1] as { Image: string }).Image, ctx.config.proxyImage);

    // nginx:alpine runs as root.
    ctx.stores.applications.update(app.id, { image: 'nginx:alpine' });
    await deploy(app.id);
    assert.equal(docker.adoptions.length, 2);
  } finally {
    await cleanup();
  }
});

test('a deployment waits for a linked database that is still starting', async () => {
  const { ctx, cleanup } = await setup();
  try {
    const { app, project } = createApp(ctx);
    const service = ctx.stores.services.create({
      id: 'svc_startingdb',
      projectId: project.id,
      teamId: project.teamId,
      serverId: app.serverId,
      name: 'Web-db',
      slug: 'web-db',
      type: 'postgres',
      version: '17',
      credentials: { username: 'app', password: 'secret', database: 'app' },
      internalPort: 5432,
      containerName: 'ploy-db-web-db-test',
      volumeName: 'ploy-db-web-db-test',
      memoryLimitMb: null,
    });
    ctx.stores.links.create(app.id, service.id, 'DB_');
    assert.equal(ctx.stores.services.get(service.id)!.status, 'provisioning');

    const deployment = ctx.deployer.enqueue({ app, trigger: 'manual', createdBy: null });
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(ctx.stores.deployments.get(deployment.id)!.status, 'deploying');
    assert.deepEqual(ctx.stores.deployments.get(deployment.id)!.containers, [], 'nothing starts before the database is ready');

    ctx.stores.services.setStatus(service.id, 'running');
    assert.equal(await settle(ctx, deployment.id), 'succeeded', ctx.stores.deployments.get(deployment.id)!.errorMessage ?? '');
  } finally {
    await cleanup();
  }
});

test('rollback redeploys a previous image without building, and recovery closes interrupted work', async () => {
  const { ctx, docker, cleanup } = await setup();
  try {
    const { app } = createApp(ctx);
    const v1 = ctx.deployer.enqueue({ app, trigger: 'manual', createdBy: null });
    assert.equal(await settle(ctx, v1.id), 'succeeded');
    const v2 = ctx.deployer.enqueue({ app: ctx.stores.applications.get(app.id)!, trigger: 'manual', createdBy: null });
    assert.equal(await settle(ctx, v2.id), 'succeeded');

    const rollback = ctx.deployer.redeploy(ctx.stores.applications.get(app.id)!, ctx.stores.deployments.get(v1.id)!, null);
    assert.equal(rollback.trigger, 'rollback');
    assert.equal(await settle(ctx, rollback.id), 'succeeded');
    assert.equal(ctx.stores.deployments.get(rollback.id)!.imageTag, ctx.stores.deployments.get(v1.id)!.imageTag);
    assert.equal(ctx.stores.applications.get(app.id)!.activeDeploymentId, rollback.id);

    // A newer queued deployment supersedes an older queued one.
    ctx.stores.servers.setStatus(ctx.stores.servers.getLocal()!.id, 'offline', 'test');
    const queuedA = ctx.deployer.enqueue({ app: ctx.stores.applications.get(app.id)!, trigger: 'manual', createdBy: null });
    await settle(ctx, queuedA.id);
    ctx.stores.servers.setStatus(ctx.stores.servers.getLocal()!.id, 'ready', null);

    // Simulate a crash mid-deployment, then boot recovery.
    const interrupted = ctx.stores.deployments.create({ application: ctx.stores.applications.get(app.id)!, trigger: 'manual', createdBy: null });
    ctx.stores.deployments.markStarted(interrupted.id);
    ctx.deployer.recover();
    assert.equal(ctx.stores.deployments.get(interrupted.id)!.status, 'failed');
    assert.match(ctx.stores.deployments.get(interrupted.id)!.errorMessage!, /Interrupted/);
    assert.equal(ctx.stores.applications.get(app.id)!.status, 'running');
    assert.ok(docker.running('ploy-web-').length >= 1);
  } finally {
    await cleanup();
  }
});

test('stop shows the unavailable page and start brings the same containers back', async () => {
  const { ctx, docker, cleanup } = await setup();
  try {
    const { app } = createApp(ctx);
    const deployment = ctx.deployer.enqueue({ app, trigger: 'manual', createdBy: null });
    assert.equal(await settle(ctx, deployment.id), 'succeeded');
    await ctx.deployer.stop(ctx.stores.applications.get(app.id)!);
    assert.equal(ctx.stores.applications.get(app.id)!.status, 'stopped');
    assert.deepEqual(docker.running('ploy-web-'), []);
    assert.match(docker.proxyConfigs.at(-1)!, /Web is not running/);

    await ctx.deployer.start(ctx.stores.applications.get(app.id)!, null);
    assert.equal(ctx.stores.applications.get(app.id)!.status, 'running');
    assert.equal(docker.running('ploy-web-').length, 1);
  } finally {
    await cleanup();
  }
});

test('a private image pulls with the team registry login; other images pull anonymously', async () => {
  const { ctx, docker, cleanup } = await setup();
  try {
    const { app } = createApp(ctx, 'ghcr.io/acme/web:1.0');
    ctx.stores.registries.create(app.teamId, { name: 'GitHub', serverAddress: 'ghcr.io', username: 'robot', password: 'ghp_registry_secret_1' });
    // Another team's login for the same host must never be used.
    const rival = ctx.stores.teams.create('Rival');
    ctx.stores.registries.create(rival.id, { name: 'Rival', serverAddress: 'ghcr.io', username: 'rival', password: 'rival_registry_secret' });

    const first = ctx.deployer.enqueue({ app, trigger: 'manual', createdBy: null });
    assert.equal(await settle(ctx, first.id), 'succeeded', ctx.stores.deployments.get(first.id)!.errorMessage ?? '');
    const pull = docker.pulls.find((candidate) => candidate.image === 'ghcr.io/acme/web:1.0')!;
    assert.ok(pull.auth !== null, 'the pull carried credentials');
    assert.deepEqual(JSON.parse(Buffer.from(pull.auth, 'base64url').toString('utf8')), { username: 'robot', password: 'ghp_registry_secret_1', serveraddress: 'ghcr.io' });
    const log = await import('node:fs/promises').then((fs) => fs.readFile(join(ctx.config.dataDir, 'logs', 'deployments', `${first.id}.log`), 'utf8'));
    assert.match(log, /signed in to ghcr\.io as robot/);
    assert.ok(!log.includes('ghp_registry_secret_1'));

    ctx.stores.applications.update(app.id, { image: 'nginx:alpine' });
    const second = ctx.deployer.enqueue({ app: ctx.stores.applications.get(app.id)!, trigger: 'manual', createdBy: null });
    assert.equal(await settle(ctx, second.id), 'succeeded');
    assert.deepEqual(docker.pulls.at(-1), { image: 'nginx:alpine', auth: null }, 'no stored login for Docker Hub: anonymous pull');
  } finally {
    await cleanup();
  }
});

test('an upload application needs an archive, pins it at enqueue time, and reports a missing file plainly', async () => {
  const { ctx, cleanup } = await setup();
  try {
    const { app } = createApp(ctx);
    ctx.stores.applications.update(app.id, { sourceType: 'upload', image: null });
    const bare = ctx.stores.applications.get(app.id)!;
    assert.throws(
      () => ctx.deployer.enqueue({ app: bare, trigger: 'manual', createdBy: null }),
      (error: unknown) => error instanceof AppError && error.code === 'nothing_to_deploy' && error.params?.reason === 'no_upload',
    );

    // The record names an archive that is not on disk (a restored data directory, say): FETCH fails with its own reason.
    ctx.stores.applications.setUpload(app.id, { id: 'upl_missing', name: 'site.zip', size: 10, files: 1, bytes: 5, uploadedAt: new Date().toISOString() });
    const gone = ctx.deployer.enqueue({ app: ctx.stores.applications.get(app.id)!, trigger: 'manual', createdBy: null });
    assert.equal(gone.upload?.id, 'upl_missing', 'the archive is pinned on the deployment');
    assert.equal(await settle(ctx, gone.id), 'failed');
    assert.equal(ctx.stores.deployments.get(gone.id)!.errorCode, 'upload_missing');

    // A real archive is unpacked before the build (which the fake daemon cannot run; the failure is the build's, not FETCH's).
    const archive = uploadPath(ctx.config.dataDir, app.id, 'upl_real');
    mkdirSync(dirname(archive), { recursive: true });
    writeFileSync(archive, concatZip(await createZip([{ path: 'site/index.html', data: new TextEncoder().encode('<h1>hi</h1>') }])));
    ctx.stores.applications.setUpload(app.id, { id: 'upl_real', name: 'site.zip', size: 10, files: 1, bytes: 11, uploadedAt: new Date().toISOString() });
    const real = ctx.deployer.enqueue({ app: ctx.stores.applications.get(app.id)!, trigger: 'upload', createdBy: null });
    assert.equal(await settle(ctx, real.id, 120_000), 'failed');
    assert.notEqual(ctx.stores.deployments.get(real.id)!.errorCode, 'upload_missing');
    const log = readFileSync(join(ctx.config.dataDir, 'logs', 'deployments', `${real.id}.log`), 'utf8');
    assert.match(log, /Unpacking site\.zip \(1 files/);
    assert.match(log, /holds a single folder/);
    assert.match(log, /1 files \(11 B\)/);
    assert.match(log, /Static site · Caddy/, 'the stack was planned from the unpacked files');

    // A second upload replaces the first: the next deployment unpacks the new archive, not the one it was created with.
    const second = uploadPath(ctx.config.dataDir, app.id, 'upl_v2');
    writeFileSync(second, concatZip(await createZip([
      { path: 'index.html', data: new TextEncoder().encode('<h1>version two</h1>') },
      { path: 'assets/style.css', data: new TextEncoder().encode('h1{color:red}') },
      { path: 'about.html', data: new TextEncoder().encode('<p>about</p>') },
    ])));
    const v2 = { id: 'upl_v2', name: 'v2.zip', size: 10, files: 3, bytes: 20 + 13 + 12, uploadedAt: new Date().toISOString() };
    ctx.stores.applications.setUpload(app.id, v2);
    const next = ctx.deployer.enqueue({ app: ctx.stores.applications.get(app.id)!, trigger: 'upload', createdBy: null, upload: v2 });
    assert.equal(next.upload?.id, 'upl_v2');
    assert.equal(await settle(ctx, next.id, 120_000), 'failed');
    const nextLog = readFileSync(join(ctx.config.dataDir, 'logs', 'deployments', `${next.id}.log`), 'utf8');
    assert.match(nextLog, /Unpacking v2\.zip \(3 files/);
    assert.match(nextLog, /3 files \(45 B\)/, 'the new archive was unpacked into a fresh work directory');
    assert.doesNotMatch(nextLog, /holds a single folder|site\.zip/, 'nothing of the first archive is in play');
    // The web form always sends the archive it just stored; a plain "Deploy" after an upload takes the application's current one too.
    const manual = ctx.deployer.enqueue({ app: ctx.stores.applications.get(app.id)!, trigger: 'manual', createdBy: null });
    assert.equal(manual.upload?.id, 'upl_v2');
    ctx.deployer.cancel(manual.id);
  } finally {
    await cleanup();
  }
});

test('an application is built on the build server of its own server, and only the finished image comes over', async () => {
  const { ctx, docker, dir, cleanup } = await setup();
  const path = process.env.PATH;
  const strong = new FakeDocker();
  await strong.listen(join(dir, 'strong.sock'));
  try {
    const { app } = createApp(ctx);
    const archive = uploadPath(ctx.config.dataDir, app.id, 'upl_1');
    mkdirSync(dirname(archive), { recursive: true });
    writeFileSync(archive, concatZip(await createZip([{ path: 'index.html', data: new TextEncoder().encode('hi') }])));
    ctx.stores.applications.update(app.id, { sourceType: 'upload', image: null });
    ctx.stores.applications.setUpload(app.id, { id: 'upl_1', name: 'site.zip', size: 10, files: 1, bytes: 2, uploadedAt: new Date().toISOString() });

    // The `docker` command line: "builds" by creating the image in whichever daemon DOCKER_HOST names.
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'docker'), `#!/bin/sh
tag=''; while [ $# -gt 0 ]; do case "$1" in --tag|-t) tag="$2";; --tag=*) tag="\${1#--tag=}";; esac; shift; done
[ -z "$tag" ] || curl -sf --unix-socket "\${DOCKER_HOST#unix://}" -X POST "http://docker/images/create?fromImage=\${tag%:*}&tag=\${tag##*:}" >/dev/null
`);
    chmodSync(join(bin, 'docker'), 0o755);
    process.env.PATH = `${bin}:${path}`;

    const builder = ctx.stores.servers.createSsh({ teamId: app.teamId, name: 'strong', host: '192.0.2.1', port: 22, username: 'root', sealedPrivateKey: 'x', publicKey: 'x', hostKey: 'x' });
    ctx.stores.servers.setStatus(builder.id, 'ready', null);
    const info = { version: '28', apiVersion: '1.47', os: 'linux', arch: 'x86_64', cpus: 8, memoryBytes: 1 };
    ctx.stores.servers.setDockerInfo(builder.id, info);
    const real = ctx.connections.docker.bind(ctx.connections);
    ctx.connections.docker = async (id) => (id === builder.id ? new DockerClient(join(dir, 'strong.sock')) : real(id));
    ctx.stores.servers.update(app.serverId, { buildServerId: builder.id });
    const deploy = async () => {
      const { id } = ctx.deployer.enqueue({ app: ctx.stores.applications.get(app.id)!, trigger: 'manual', createdBy: null });
      const status = await settle(ctx, id);
      return { status, deployment: ctx.stores.deployments.get(id)!, log: readFileSync(join(ctx.config.dataDir, 'logs', 'deployments', `${id}.log`), 'utf8') };
    };

    const good = await deploy();
    assert.equal(good.status, 'succeeded', good.log);
    assert.match(good.log, /Building on strong[\s\S]*Moved \d+ B/);
    assert.ok(docker.images.has(good.deployment.imageTag!), 'the image is where it runs');
    assert.ok(!strong.images.has(good.deployment.imageTag!), 'and no longer where it was built');
    assert.equal(strong.containers.size, 0);

    // Another type of processor, and a build server that is away, are said plainly; the running version stays.
    ctx.stores.servers.setDockerInfo(builder.id, { ...info, arch: 'aarch64' });
    assert.match((await deploy()).deployment.errorMessage ?? '', /strong is aarch64 and local is x86_64/);
    ctx.stores.servers.setDockerInfo(builder.id, info);
    ctx.stores.servers.setStatus(builder.id, 'offline', 'gone');
    assert.match((await deploy()).deployment.errorMessage ?? '', /build server strong is not ready/);
    assert.equal(ctx.stores.applications.get(app.id)!.activeDeploymentId, good.deployment.id);

    // The shared host may point at one team's server: another team's code is not sent there.
    ctx.stores.servers.setStatus(builder.id, 'ready', null);
    ctx.stores.db.run('UPDATE servers SET team_id = ? WHERE id = ?', ctx.stores.teams.create('Others').id, builder.id);
    const own = await deploy();
    assert.equal(own.status, 'succeeded', own.log);
    assert.doesNotMatch(own.log, /Building on/);
    ctx.stores.servers.delete(builder.id);
    assert.equal(ctx.stores.servers.get(app.serverId)!.buildServerId, null);
  } finally {
    process.env.PATH = path;
    strong.server.close();
    await cleanup();
  }
});
