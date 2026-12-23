/**
 * The panel under many servers: its own refresh, metrics and reconcile loops over N servers with C applications each,
 * at five times their real pace, while people open pages over HTTP. Servers are stand-ins that answer after a
 * delay, some of them never, so this measures the panel and not Docker or SSH.
 *   node scripts/load.ts [servers=200] [apps per server=10] [seconds=60]
 */
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { getRequestListener } from '@hono/node-server';
import type { DockerClient } from '../packages/server/src/docker/client.ts';
import { createHttpApp } from '../packages/server/src/http/app.ts';
import { generateToken } from '../packages/server/src/lib/crypto.ts';
import { createContext } from '../packages/server/src/main.ts';

const [SERVERS = 200, APPS = 10, SECONDS = 60] = process.argv.slice(2).map(Number);
const PACE = 5;
const LATENCY_MS = 60;
/** One server in fifty does not answer. */
const DEAD = Math.floor(SERVERS / 50);
const PROBE = ['cpu  1000 0 500 80000 100 0 50 0 0 0', 'MemTotal: 8000000 kB\nMemFree: 2000000 kB\nMemAvailable: 5000000 kB', '0.50 0.40 0.30 1/200 1234', 'Filesystem 1-blocks Used Available Capacity Mounted on\n/dev/sda1 100000000000 40000000000 60000000000 40% /'].join('\n--ploy--\n');

const dir = mkdtempSync(join(tmpdir(), 'ploy-load-'));
process.env.PLOY_RUN_DIR = join(dir, 'run');
const databasePath = join(dir, 'data', 'load.db');
const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath, dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
const { stores } = ctx;
const team = stores.teams.create('Load');
const project = stores.projects.create(team.id, 'Shop', null);
const containers = new Map<string, { Id: string; Names: string[]; State: string; Created: number; Labels: Record<string, string> }[]>();
const dead = new Set<string>();
for (let index = 0; index < SERVERS; index += 1) {
  const server = stores.servers.createSsh({ teamId: team.id, name: `server-${index}`, host: `10.0.${index >> 8}.${index & 255}`, port: 22, username: 'root', sealedPrivateKey: 'x', publicKey: 'x', hostKey: 'x' });
  stores.servers.setStatus(server.id, 'ready', null);
  if (index < DEAD) dead.add(server.id);
  containers.set(server.id, Array.from({ length: APPS }, (_item, at) => {
    const name = `app-${index}-${at}`;
    const app = stores.applications.create({ projectId: project.id, teamId: team.id, serverId: server.id, name, slug: name, kind: 'web', sourceType: 'image', githubInstallationId: null, repository: null, gitUrl: null, branch: null, image: 'nginx:1.27', sealedHookToken: ctx.secrets.seal(generateToken(), 'hook') });
    const deployment = stores.deployments.create({ application: app, trigger: 'manual', createdBy: null, imageTag: 'nginx:1.27' });
    stores.deployments.setContainers(deployment.id, [name], 80);
    stores.deployments.finish(deployment.id, 'succeeded');
    stores.applications.setActiveDeployment(app.id, deployment.id);
    return { Id: name, Names: [`/${name}`], State: 'running', Created: 0, Labels: { 'ploy.managed': 'true', 'ploy.role': 'app', 'ploy.app': app.id, 'ploy.deployment': deployment.id } };
  }));
}

let tick = 0;
let calls = 0;
const answer = async <T>(value: T): Promise<T> => {
  calls += 1;
  await sleep(LATENCY_MS);
  return value;
};
ctx.connections.docker = async (serverId) =>
  ({
    ping: async () => (dead.has(serverId) ? (await sleep(5_000), false) : answer(true)),
    listContainers: () => answer(containers.get(serverId)!),
    inspectContainer: (name: string) => answer({ Id: name, Name: `/${name}`, RestartCount: 0, State: { Status: 'running', Running: true, Restarting: false, ExitCode: 0, OOMKilled: false } }),
    containerStats: () => answer({ read: '', cpu_stats: { cpu_usage: { total_usage: 1e9 * tick }, system_cpu_usage: 1e10 * tick, online_cpus: 4 }, memory_stats: { usage: 2e8, limit: 1e9 }, networks: { eth0: { rx_bytes: 1e6 * tick, tx_bytes: 1e6 * tick } } }),
    close: () => undefined,
  }) as unknown as DockerClient;
ctx.connections.shell = () => answer({ code: 0, signal: null, stdout: PROBE, stderr: '', timedOut: false, aborted: false, durationMs: LATENCY_MS });
ctx.connections.invalidate = async () => undefined;
ctx.proxy.requestSync = async () => undefined;

const http = createServer(getRequestListener(createHttpApp(ctx).fetch));
await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
const headers: Record<string, string> = {};
const user = stores.users.create({ email: 'load@example.com', name: 'Load', passwordHash: null, isInstanceAdmin: true });
stores.teams.addMember(team.id, user.id, 'owner');
headers.authorization = `Bearer ${stores.tokens.create({ userId: user.id, teamId: team.id, name: 'load', expiresAt: null, tokenPrefix: 'ploy_' }).token}`;

/** Runs a loop as the scheduler does: never twice at once, `every` ms apart. */
const slowest = new Map<string, number>();
const loop = async (name: string, everyMs: number, run: () => Promise<unknown>): Promise<void> => {
  while (performance.now() < end) {
    const started = performance.now();
    await run();
    const took = performance.now() - started;
    slowest.set(name, Math.max(slowest.get(name) ?? 0, took));
    await sleep(Math.max(0, everyMs / PACE - took));
  }
};
const latencies = new Map<string, number[]>();
const visitor = async (paths: string[]): Promise<void> => {
  for (let index = 0; performance.now() < end; index += 1) {
    const path = paths[index % paths.length]!;
    const started = performance.now();
    const response = await fetch(`${origin}${path}`, { headers });
    await response.arrayBuffer();
    if (!response.ok) throw new Error(`${path} -> ${response.status}`);
    const page = path.replace(/(srv|app)_\w+/, ':id');
    latencies.set(page, [...(latencies.get(page) ?? []), performance.now() - started]);
    await sleep(100);
  }
};

const memory = (): number => Math.round(process.memoryUsage().rss / 1024 ** 2);
const server = [...containers.keys()].at(-1)!;
const app = containers.get(server)![0]!.Labels['ploy.app']!;
const lag = monitorEventLoopDelay({ resolution: 5 });
// Everything compiled and connected before the clock starts.
tick = 1;
await ctx.metrics.collect();
const before = memory();
lag.enable();
const end = performance.now() + SECONDS * 1000;
await Promise.all([
  loop('server checks (every 30 s)', 30_000, () => ctx.servers.refresh()),
  loop('metrics (every 15 s)', 15_000, () => ((tick += 1), ctx.metrics.collect())),
  loop('reconcile (every 60 s)', 60_000, () => ctx.reconciler.reconcileAll()),
  loop('alerts (every 5 min)', 300_000, () => ctx.alerts.check() as unknown as Promise<unknown>),
  ...Array.from({ length: 10 }, () => visitor(['/api/servers', '/api/projects', `/api/servers/${server}/metrics?range=1h`, `/api/applications/${app}`, `/api/applications/${app}/metrics?range=1h`])),
]);
lag.disable();

console.log(`${SERVERS} servers (${DEAD} not answering), ${SERVERS * APPS} applications, ${SECONDS} s at ${PACE}x pace, 10 people browsing`);
for (const [name, ms] of slowest) console.log(`  ${name.padEnd(28)} slowest pass ${(ms / 1000).toFixed(1)} s`);
for (const [page, all] of latencies) {
  all.sort((a, b) => a - b);
  console.log(`  ${page.padEnd(42)} ${String(all.length).padStart(5)} requests, median ${all[all.length >> 1]!.toFixed(0)} ms, 99% ${all[Math.floor(all.length * 0.99)]!.toFixed(0)} ms`);
}
console.log(`  event loop held up: 99% ${(lag.percentile(99) / 1e6).toFixed(0)} ms, longest ${(lag.max / 1e6).toFixed(0)} ms; ${calls} calls to servers; memory ${before} -> ${memory()} MB; database ${(statSync(databasePath).size / 1e6).toFixed(0)} MB`);
rmSync(dir, { recursive: true, force: true });
process.exit(0);
