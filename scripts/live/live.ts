/**
 * The panel against real things: a real Docker daemon, SSH servers with daemons of their own, a WebSocket
 * terminal, an archive of hundreds of megabytes. The unit tests use stand-ins for all of these.
 *
 * Expects a freshly installed panel (`sudo sh deploy/install.sh`) on this machine, and creates what it needs:
 *   node scripts/live/live.ts            LIVE_SERVERS=3  LIVE_UPLOAD_MB=300
 * It sets up the administrator, so it is for a throwaway machine (CI), never for a panel in use.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { concatZip, createZip, type ApplicationDto, type BackupDto, type DbRunResultDto, type DeploymentDto, type HostMetricPoint, type ServerDto, type ServiceDto } from '../../packages/shared/src/index.ts';

const PANEL = process.env.LIVE_PANEL ?? 'http://127.0.0.1:3000';
const SERVERS = Number(process.env.LIVE_SERVERS ?? 3);
const UPLOAD_MB = Number(process.env.LIVE_UPLOAD_MB ?? 300);
const CONTROL = 'ploy-control';
const DATA = '/var/lib/torexploy';
const PASSWORD = randomBytes(18).toString('base64url');
let cookie = '';

const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function api<T>(method: string, path: string, body?: unknown, raw?: Uint8Array): Promise<T> {
  const response = await fetch(`${PANEL}${path}`, {
    method,
    headers: { 'x-ploy-request': '1', cookie, ...(raw === undefined ? (body === undefined ? {} : { 'content-type': 'application/json' }) : { 'content-type': 'application/zip' }) },
    ...(raw !== undefined ? { body: raw as BodyInit } : body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const set = response.headers.getSetCookie().map((entry) => entry.split(';')[0]!);
  if (set.length > 0) cookie = set.join('; ');
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 400)}`);
  return JSON.parse(text) as T;
}

async function until<T>(what: string, seconds: number, probe: () => Promise<T | undefined | false> | T | undefined | false): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined && value !== false) return value;
    } catch (error) {
      last = error;
    }
    await sleep(1_000);
  }
  throw new Error(`Timed out after ${seconds} s waiting for ${what}${last === undefined ? '' : `: ${String(last)}`}`);
}

async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const value = await run().catch((error: unknown) => {
    console.error(`FAIL ${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${name}`);
    throw error;
  });
  console.log(`ok   ${((performance.now() - started) / 1000).toFixed(1).padStart(6)} s  ${name}${typeof value === 'string' ? `: ${value}` : ''}`);
  return value;
}

async function deployed(app: ApplicationDto, deploymentId: string): Promise<DeploymentDto> {
  return until(`the deployment of ${app.name}`, 420, async () => {
    const deployment = await api<DeploymentDto>('GET', `/api/deployments/${deploymentId}`);
    if (deployment.status === 'failed' || deployment.status === 'cancelled') {
      console.error(`Deployment of ${app.name} ${deployment.status}: ${deployment.errorMessage}`);
      process.exit(1);
    }
    return deployment.status === 'succeeded' && deployment;
  });
}

/** An image starts deploying as it is created; an upload waits for its archive (`deploymentId` null). */
const create = (project: string, input: Record<string, unknown>) => api<{ application: ApplicationDto; deploymentId: string | null }>('POST', `/api/projects/${project}/applications`, { kind: 'web', ...input });

async function imageApp(project: string, server: ServerDto, name: string): Promise<ApplicationDto> {
  const { application: app, deploymentId } = await create(project, { name, serverId: server.id, source: { type: 'image', image: 'nginx:1.27-alpine' }, port: 80 });
  await api('POST', `/api/applications/${app.id}/domains`, { host: `${name}.live.example.com`, https: false });
  await deployed(app, deploymentId!);
  return app;
}

/** What a visitor gets from the proxy of a server; `machine` is the container that plays the server, or null for this host. */
const visit = (host: string, machine: string | null): string =>
  machine === null ? execFileSync('curl', ['-fsS', '--max-time', '10', '-H', `Host: ${host}`, 'http://127.0.0.1/'], { encoding: 'utf8' }) : docker('exec', machine, 'wget', '-qO-', '-T', '10', '--header', `Host: ${host}`, 'http://127.0.0.1/');

/** Type into a real terminal and give back everything it printed. */
async function terminal(app: ApplicationDto, input: string[], done: RegExp): Promise<{ output: string; exit: number | null }> {
  const socket = new WebSocket(`${PANEL.replace('http', 'ws')}/api/applications/${app.id}/terminal?cols=100&rows=40&shell=sh`, { headers: { cookie, origin: PANEL } });
  let output = '';
  let ready = false;
  let exit: number | null | undefined;
  let failure = '';
  socket.on('error', (error: Error) => (failure = error.message));
  socket.on('message', (data: Buffer, binary: boolean) => {
    if (binary) output += data.toString('utf8');
    else {
      const message = JSON.parse(data.toString('utf8')) as { type: string; code?: number | string; message?: string };
      if (message.type === 'ready') ready = true;
      if (message.type === 'exit') exit = message.code as number;
      if (message.type === 'error') failure = `${message.code} ${message.message}`;
    }
  });
  try {
    await until('the terminal to open', 20, () => (failure ? Promise.reject(new Error(failure)) : ready));
    for (const line of input) socket.send(Buffer.from(line));
    await until(`${done} in the terminal`, 20, () => done.test(output));
    socket.send(JSON.stringify({ type: 'resize', cols: 132, rows: 50 }));
    await sleep(500);
    socket.send(Buffer.from('stty size\n'));
    await until('the new size in the terminal', 20, () => /50 132/.test(output));
    socket.send(Buffer.from('exit 7\n'));
    await until('the shell to end', 20, () => exit !== undefined);
  } catch (error) {
    throw new Error(`${String(error)}\nTerminal output so far: ${JSON.stringify(output.slice(-600))}`);
  } finally {
    socket.terminate();
  }
  return { output, exit: exit ?? null };
}

/** Of the panel itself: process 1 in the container is only the init that started it. */
const peakMemoryMb = (): number => Math.round(Number(/VmHWM:\s+(\d+) kB/.exec(docker('exec', CONTROL, 'sh', '-c', 'cat /proc/$(pgrep -o node)/status'))![1]) / 1024);

// ---------------------------------------------------------------------------

await step('the panel answers and is set up', async () => {
  await until('the panel', 60, () => api('GET', '/api/health'));
  await api('POST', '/api/setup', { name: 'Live', email: 'live@example.com', password: PASSWORD, teamName: 'Live' });
});
const local = await step('this machine becomes the first server', () => until('the local server', 180, async () => (await api<ServerDto[]>('GET', '/api/servers')).find((server) => server.status === 'ready' && server.proxy?.running === true)));
const project = await api<{ id: string }>('POST', '/api/projects', { name: 'Live' });

const web = await step('an image is deployed and answers through the proxy', async () => {
  const app = await imageApp(project.id, local, 'web');
  await until('the page', 30, () => /Welcome to nginx/.test(visit('web.live.example.com', null)));
  return app;
});

await step('a terminal opens over WebSocket, resizes and reports the exit code', async () => {
  const { exit } = await terminal(web, ['echo live-$((40 + 2))\n'], /live-42/);
  assert.equal(exit, 7);
});

/** A Node application from an uploaded archive, on `server`. */
async function nodeApp(name: string, server: ServerDto, buildType = 'torex'): Promise<ApplicationDto> {
  const { application: app } = await create(project.id, { name, serverId: server.id, source: { type: 'upload' }, port: 3000 });
  await api('PATCH', `/api/applications/${app.id}`, { buildType });
  await api('POST', `/api/applications/${app.id}/domains`, { host: `${name}.live.example.com`, https: false });
  const text = (value: string): Uint8Array => new TextEncoder().encode(value);
  const archive = concatZip(
    await createZip([
      { path: 'package.json', data: text(JSON.stringify({ name: 'live', version: '1.0.0', private: true, scripts: { start: 'node server.js' } })) },
      { path: 'package-lock.json', data: text(JSON.stringify({ name: 'live', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'live', version: '1.0.0' } } })) },
      { path: 'server.js', data: text(`require('http').createServer((_q, r) => r.end('built ' + process.version)).listen(process.env.PORT || 3000, '0.0.0.0');`) },
    ]),
  );
  const { deployment } = await api<{ deployment: DeploymentDto }>('POST', `/api/applications/${app.id}/upload?name=live.zip`, undefined, archive);
  await deployed(app, deployment.id);
  return app;
}

await step('a Node application is built from an uploaded archive', async () => {
  await nodeApp('node', local);
  return until('the built application', 30, () => /^built v\d+/.exec(visit('node.live.example.com', null))?.[0]);
});

await step('the other builders make the same application run: Railpack, Nixpacks, Heroku and Paketo buildpacks', async () => {
  const builders = ['railpack', 'nixpacks', 'heroku', 'paketo'];
  await Promise.all(builders.map((type) => nodeApp(type, local, type)));
  const versions = [];
  for (const type of builders) versions.push(`${type} ${await until(`the ${type} application`, 30, () => /^built (v\d+)/.exec(visit(`${type}.live.example.com`, null))?.[1])}`);
  return versions.join(', ');
});

await step(`an archive of ${UPLOAD_MB} MB is received`, async () => {
  const { application: app } = await create(project.id, { name: 'large', serverId: local.id, source: { type: 'upload' }, port: 80 });
  const part = 25;
  const files = Array.from({ length: UPLOAD_MB / part }, (_item, index) => ({ path: `blob-${index}.bin`, data: new Uint8Array(randomBytes(part * 1024 * 1024)) }));
  const archive = concatZip(await createZip([{ path: 'index.html', data: new TextEncoder().encode('large') }, ...files], { compress: false }));
  const before = peakMemoryMb();
  const started = performance.now();
  const { application } = await api<{ application: ApplicationDto }>('POST', `/api/applications/${app.id}/upload?name=large.zip&deploy=0`, undefined, archive);
  const seconds = (performance.now() - started) / 1000;
  const after = peakMemoryMb();
  assert.equal(application.source.type === 'upload' && application.source.upload?.size, archive.length);
  assert.ok(before > 30, `${before} MB is not the panel's process`);
  // It is written to disk as it arrives: the process must not grow by the size of the archive.
  assert.ok(after - before < UPLOAD_MB * 0.6, `the panel's peak memory grew from ${before} to ${after} MB`);
  return `${(archive.length / 1e6 / seconds).toFixed(0)} MB/s, peak memory ${before} -> ${after} MB`;
});

const database = await step('a PostgreSQL backup brings the rows back', async () => {
  const service = await api<ServiceDto>('POST', `/api/projects/${project.id}/services`, { type: 'postgres', name: 'db', serverId: local.id });
  await until('PostgreSQL', 180, async () => (await api<ServiceDto>('GET', `/api/services/${service.id}`)).status === 'running');
  const tree = await until('its database', 60, async () => (await api<{ database: string }>('GET', `/api/services/${service.id}/credentials`)).database);
  const run = async (sql: string): Promise<DbRunResultDto> => {
    const result = await api<DbRunResultDto>('POST', `/api/services/${service.id}/db/run`, { database: tree, sql, session: randomBytes(8).toString('hex') });
    assert.equal(result.error, null, JSON.stringify(result.error));
    return result;
  };
  await until('a connection', 60, () => run('SELECT 1'));
  await run('CREATE TABLE live (id int); INSERT INTO live SELECT generate_series(1, 50000);');
  const backup = await api<BackupDto>('POST', `/api/services/${service.id}/backups`);
  await until('the backup', 120, async () => (await api<BackupDto[]>('GET', `/api/services/${service.id}/backups`)).find((entry) => entry.id === backup.id)?.status === 'succeeded');
  await run('DELETE FROM live');
  await api('POST', `/api/services/${service.id}/backups/${backup.id}/restore`);
  await until('the rows', 60, async () => String((await run('SELECT count(*) FROM live')).results[0]!.rows[0]![0]) === '50000');
  return service;
});

await step('a scheduled backup is restored into a throwaway container as a check', async () => {
  await api('PATCH', `/api/services/${database.id}`, { backupSchedule: '* * * * *' });
  const checked = await until('a checked backup', 240, async () => {
    const backups = await api<BackupDto[]>('GET', `/api/services/${database.id}/backups`);
    const failed = backups.find((entry) => entry.errorMessage !== null);
    if (failed !== undefined) console.error(`A backup says: ${failed.errorMessage}`);
    return backups.find((entry) => entry.checkedAt !== null);
  });
  await api('PATCH', `/api/services/${database.id}`, { backupSchedule: null });
  assert.equal(docker('ps', '-aq', '--filter', 'label=ploy.role=check'), '', 'the container is gone');
  return `${((Date.parse(checked.checkedAt!) - Date.parse(checked.finishedAt!)) / 1000).toFixed(0)} s after the backup`;
});

const machines = await step(`${SERVERS} servers are added over SSH with a password`, async () => {
  docker('build', '-q', '-t', 'live-server', '-f', 'scripts/live/server.Dockerfile', 'scripts/live');
  return Promise.all(
    Array.from({ length: SERVERS }, async (_item, index) => {
      const machine = `live-server-${index + 1}`;
      docker('run', '-d', '--privileged', '--name', machine, '--hostname', machine, '--network', 'ploy', 'live-server');
      await until(`Docker in ${machine}`, 90, () => docker('exec', machine, 'docker', 'version', '--format', '{{.Server.Version}}'));
      const host = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', machine);
      const created = await api<ServerDto>('POST', '/api/servers', { name: machine, host, auth: { method: 'password', password: 'live-test-only' } });
      const server = await until(`${machine} to be ready`, 240, async () => {
        const current = await api<ServerDto>('GET', `/api/servers/${created.id}`);
        if (current.status === 'ready' && current.proxy?.running === true) return current;
        if (current.status !== 'ready' && current.status !== 'pending') await api('POST', `/api/servers/${created.id}/verify`);
        return undefined;
      });
      return { machine, server };
    }),
  );
});

const remote = await step('an application runs on every one of them and answers there', () =>
  Promise.all(
    machines.map(async ({ machine, server }, index) => {
      const app = await imageApp(project.id, server, `remote-${index + 1}`);
      await until(`the page on ${machine}`, 30, () => /Welcome to nginx/.test(visit(`remote-${index + 1}.live.example.com`, machine)));
      return app;
    }),
  ),
);

if (machines.length > 0) await step('a server has its application built on another one and receives only the image', async () => {
  const { machine, server } = machines[0]!;
  await api('PATCH', `/api/servers/${server.id}`, { buildServerId: local.id });
  const app = await nodeApp('moved', server);
  await until('the application', 30, () => /^built v\d+/.test(visit('moved.live.example.com', machine)));
  const images = (args: string[]): string[] => docker(...args, 'images', '--format', '{{.Repository}}').split('\n').filter((name) => name.includes(app.slug));
  assert.equal(images([]).length, 0, 'the image stayed on the build server');
  assert.equal(images(['exec', machine, 'docker']).length, 1);
  assert.equal(docker('exec', machine, 'docker', 'images', '--format', '{{.Repository}}').includes('node'), false, 'it was built on the server that runs it');
  await api('PATCH', `/api/servers/${server.id}`, { buildServerId: null });
});

if (remote.length > 0) await step('a terminal works through the SSH tunnel', async () => void assert.equal((await terminal(remote[0]!, ['echo far-$((20 + 3))\n'], /far-23/)).exit, 7));

const points = async (server: ServerDto): Promise<HostMetricPoint[]> => (await api<{ points: HostMetricPoint[] }>('GET', `/api/servers/${server.id}/metrics?range=1h`)).points;
await step('every server reports its own load, memory and disk', async () => {
  for (const server of [local, ...machines.map((entry) => entry.server)]) {
    await until(`metrics of ${server.name}`, 60, async () => {
      const last = (await points(server)).at(-1);
      return last !== undefined && last.memTotal > 1e8 && last.memUsed > 0 && last.diskTotal > 1e9 && last.diskUsed > 0;
    });
  }
});

await step('an application whose container is killed comes back', async () => {
  const name = docker('ps', '--filter', `label=ploy.app=${web.id}`, '--format', '{{.Names}}').split('\n')[0]!;
  docker('rm', '-f', name);
  await until('the page again', 180, () => /Welcome to nginx/.test(visit('web.live.example.com', null)));
});

if (machines.length > 1) {
  await step('a server that stops answering goes offline, the others are not held up, and it returns', async () => {
    const [dead, ...alive] = machines;
    docker('pause', dead!.machine);
    const paused = Date.now();
    await until('it to be offline', 150, async () => (await api<ServerDto>('GET', `/api/servers/${dead!.server.id}`)).status === 'offline');
    const offline = Math.round((Date.now() - paused) / 1000);
    for (const { server } of alive) {
      const current = await api<ServerDto>('GET', `/api/servers/${server.id}`);
      assert.equal(current.status, 'ready', `${server.name} is ${current.status}`);
      const last = (await points(server)).at(-1);
      assert.ok(last !== undefined && Date.now() - last.t < 90_000, `${server.name} has no fresh metrics`);
    }
    docker('unpause', dead!.machine);
    await until('it to return', 150, async () => (await api<ServerDto>('GET', `/api/servers/${dead!.server.id}`)).status === 'ready');
    return `offline after ${offline} s`;
  });
}

await step('the panel restarts: pages keep answering, the session and every server are back', async () => {
  docker('restart', CONTROL);
  assert.match(visit('web.live.example.com', null), /Welcome to nginx/);
  await until('the panel', 90, () => api('GET', '/api/health'));
  await until('every server', 120, async () => (await api<ServerDto[]>('GET', '/api/servers')).every((server) => server.status === 'ready'));
  for (const [index, { machine }] of machines.entries()) assert.match(visit(`remote-${index + 1}.live.example.com`, machine), /Welcome to nginx/);
});

await step('the machine of the panel is lost: a new panel takes over from the backup and its key', async () => {
  const cli = (...args: string[]): string => docker('exec', CONTROL, 'node', 'packages/server/src/cli.ts', ...args);
  const sudo = (...args: string[]): string => execFileSync('sudo', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  const started = (machine: string, app: ApplicationDto): string => docker('exec', machine, 'sh', '-c', `docker inspect -f '{{.Id}} {{.State.StartedAt}}' $(docker ps -q --filter label=ploy.app=${app.id})`);
  const before = machines.map(({ machine }, index) => started(machine, remote[index]!));
  const file = cli('panel-backup').split('\n').at(-1)!;
  sudo('cp', file, '/root/old.backup');
  sudo('cp', `${DATA}/secret.key`, '/root/old.key');
  // Everything of the panel on this machine goes: its containers and its whole data directory.
  docker('rm', '-f', ...docker('ps', '-aq', '--filter', 'label=ploy.managed=true').split('\n'), CONTROL);
  sudo('rm', '-rf', DATA);
  sudo('sh', 'deploy/install.sh');
  await until('the new panel', 90, () => api('GET', '/api/health'));
  await assert.rejects(api('GET', '/api/servers'), /401/, 'the new panel knows nobody');
  sudo('cp', '/root/old.backup', '/root/old.key', DATA);
  cli('restore', `${DATA}/old.backup`, `${DATA}/old.key`);
  docker('restart', CONTROL);
  cookie = '';
  await until('the restored panel', 90, () => api('GET', '/api/health'));
  await api('POST', '/api/auth/login', { email: 'live@example.com', password: PASSWORD });
  await until('every server', 180, async () => {
    const all = await api<ServerDto[]>('GET', '/api/servers');
    return all.length === machines.length + 1 && all.every((server) => server.status === 'ready');
  });
  assert.deepEqual(machines.map(({ machine }, index) => started(machine, remote[index]!)), before, 'applications on other servers were touched');
  if (remote.length > 0) await api('POST', `/api/applications/${remote[0]!.id}/restart`);
  // What ran on the lost machine is deployed again from what the panel remembers.
  await deployed(web, (await api<DeploymentDto>('POST', `/api/applications/${web.id}/deploy`, {})).id);
  await until('the page on the new machine', 60, () => /Welcome to nginx/.test(visit('web.live.example.com', null)));
});

await step('nothing was logged as an error', async () => {
  const lines = docker('logs', CONTROL).split('\n').filter((line) => /"level":"error"|\bERROR\b|\bunhandled/i.test(line));
  assert.deepEqual(lines, []);
});
console.log('The live test passed.');
