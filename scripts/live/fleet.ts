/**
 * The panel with many real servers: Docker daemons of their own behind SSH, real applications on each, everything
 * deployed at once, a server that dies, a panel that restarts. scripts/load.ts measures the panel alone with
 * thousands of stand-ins; this one says whether the numbers hold when Docker, SSH and the proxies are real.
 *
 * Expects a freshly installed panel on this machine, a throwaway one:
 *   node scripts/live/fleet.ts            FLEET_SERVERS=20  FLEET_APPS=10
 */
import assert from 'node:assert/strict';
import { execFile, execFileSync, execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { ApplicationDto, DeploymentDto, ServerDto } from '../../packages/shared/src/index.ts';
import { api, CONTROL, docker, step, until } from './panel.ts';

const run = promisify(execFile);
const SERVERS = Number(process.env.FLEET_SERVERS ?? 20);
const APPS = Number(process.env.FLEET_APPS ?? 10);
const IMAGES = ['nginx:1.27-alpine', 'caddy:2.11-alpine'];

/** At most `limit` at a time. */
async function each<T, R>(items: T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let index = next++; index < items.length; index = next++) results[index] = await work(items[index]!, index);
  }));
  return results;
}

const percentile = (values: number[], share: number): number => Math.round([...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * share))] ?? 0);

/** What a person at the panel waits for, and what the panel costs, while `work` goes on. */
async function watched<T>(paths: string[], work: () => Promise<T>): Promise<{ value: T; text: string }> {
  const waits: number[] = [];
  const memory: number[] = [];
  const cpu: number[] = [];
  let done = false;
  const pages = (async () => {
    for (let index = 0; !done; index += 1) {
      const started = performance.now();
      await api('GET', paths[index % paths.length]!);
      waits.push(performance.now() - started);
      await sleep(250);
    }
  })();
  const cost = (async () => {
    while (!done) {
      const [used, share] = (await run('docker', ['stats', '--no-stream', '--format', '{{.MemUsage}}|{{.CPUPerc}}', CONTROL])).stdout.split('|');
      memory.push(parseFloat(used!) * (used!.split('/')[0]!.includes('GiB') ? 1024 : 1));
      cpu.push(parseFloat(share!));
    }
  })();
  const started = performance.now();
  const value = await work().finally(() => (done = true));
  await Promise.all([pages, cost]);
  const average = cpu.reduce((sum, item) => sum + item, 0) / Math.max(1, cpu.length);
  return { value, text: `${((performance.now() - started) / 1000).toFixed(0)} s; pages p50 ${percentile(waits, 0.5)} ms, p95 ${percentile(waits, 0.95)} ms, slowest ${percentile(waits, 1)} ms (${waits.length} opened); panel ${Math.round(Math.max(...memory))} MB, ${average.toFixed(0)}% of a processor` };
}

await step('the panel is set up', async () => {
  await until('the panel', 60, () => api('GET', '/api/health'));
  await api('POST', '/api/setup', { name: 'Fleet', email: 'fleet@example.com', password: randomBytes(18).toString('base64url'), teamName: 'Fleet' });
  await until('the local server', 180, async () => (await api<ServerDto[]>('GET', '/api/servers')).some((server) => server.status === 'ready'));
});
const project = await api<{ id: string }>('POST', '/api/projects', { name: 'Fleet' });
const overview = ['/api/servers', `/api/projects/${project.id}`];

await step(`${SERVERS} machines start, each with a Docker of its own`, async () => {
  docker('build', '-q', '-t', 'live-server', '-f', 'scripts/live/server.Dockerfile', 'scripts/live');
  // Handed over instead of pulled: twenty servers behind one address are more than a registry answers.
  for (const image of IMAGES) docker('pull', '-q', image);
  execFileSync('docker', ['save', '-o', '/tmp/fleet.tar', ...IMAGES]);
  await each(Array.from({ length: SERVERS }, (_item, index) => `fleet-${index + 1}`), 5, async (machine) => {
    await run('docker', ['run', '-d', '--privileged', '--name', machine, '--hostname', machine, '--network', 'ploy', '-v', '/tmp/fleet.tar:/fleet.tar:ro', 'live-server']);
    await until(`Docker in ${machine}`, 120, async () => (await run('docker', ['exec', machine, 'docker', 'version', '--format', '{{.Server.Version}}'])).stdout);
    await run('docker', ['exec', machine, 'docker', 'load', '-q', '-i', '/fleet.tar']);
  });
});

const machines = await step('all of them are added at once', async () => {
  const { value, text } = await watched(overview, () =>
    each(Array.from({ length: SERVERS }, (_item, index) => `fleet-${index + 1}`), SERVERS, async (machine) => {
      const host = docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', machine);
      const { id } = await api<ServerDto>('POST', '/api/servers', { name: machine, host, auth: { method: 'password', password: 'live-test-only' } });
      const server = await until(`${machine} to be ready`, 300, async () => {
        const current = await api<ServerDto>('GET', `/api/servers/${id}`);
        return current.status === 'ready' && current.proxy?.running === true && current;
      });
      return { machine, server };
    }),
  );
  console.log(`     ${text}`);
  return value;
});

await api('PATCH', '/api/settings', { buildConcurrency: 8 });
const settled = async (apps: { id: string; deployment: string }[]): Promise<void> => {
  await each(apps, 20, async ({ deployment }) => {
    await until(`deployment ${deployment}`, 1_500, async () => {
      const { status, errorMessage } = await api<DeploymentDto>('GET', `/api/deployments/${deployment}`);
      if (status === 'failed' || status === 'cancelled') {
        console.error(`FAIL a deployment ${status}: ${errorMessage}`);
        process.exit(1);
      }
      return status === 'succeeded';
    });
  });
};

const apps = await step(`${SERVERS * APPS} applications are deployed at once, ${APPS} on every server`, async () => {
  const { value, text } = await watched(overview, async () => {
    const wanted = machines.flatMap(({ machine, server }) => Array.from({ length: APPS }, (_item, index) => ({ machine, server, name: `${machine}-app-${index + 1}` })));
    const created = await each(wanted, 20, async ({ machine, server, name }) => {
      const { application, deploymentId } = await api<{ application: ApplicationDto; deploymentId: string }>('POST', `/api/projects/${project.id}/applications`, { kind: 'web', name, serverId: server.id, source: { type: 'image', image: IMAGES[0] }, port: 80 });
      await api('POST', `/api/applications/${application.id}/domains`, { host: `${name}.live.example.com`, https: false });
      return { id: application.id, machine, name, deployment: deploymentId };
    });
    await settled(created);
    return created;
  });
  console.log(`     ${text}`);
  return value;
});

const answering = async (list: typeof apps): Promise<void> => {
  await each(list, 10, ({ machine, name }) =>
    until(`the page of ${name}`, 90, async () => /Welcome to nginx/.test((await run('docker', ['exec', machine, 'wget', '-qO-', '-T', '10', '--header', `Host: ${name}.live.example.com`, 'http://127.0.0.1/'])).stdout)),
  );
};
await step('every one of them answers through the proxy of its server', () => answering(apps));

await step('a quiet minute with all of them running', async () => (await watched([...overview, `/api/servers/${machines[0]!.server.id}/metrics?range=1h`, `/api/applications/${apps[0]!.id}`], () => sleep(60_000))).text);

await step('all of them are deployed again at the same moment', async () => (await watched(overview, async () => {
  const again = await each(apps, 40, async ({ id }) => ({ id, deployment: (await api<DeploymentDto>('POST', `/api/applications/${id}/deploy`, {})).id }));
  await settled(again);
})).text);

await step('a server that dies does not hold up the others', async () => {
  const [dead, ...alive] = machines as [(typeof machines)[number], ...typeof machines];
  docker('pause', dead.machine);
  const { text } = await watched(overview, () => until('it to be offline', 150, async () => (await api<ServerDto>('GET', `/api/servers/${dead.server.id}`)).status === 'offline'));
  const states = await api<ServerDto[]>('GET', '/api/servers');
  assert.ok(alive.every(({ server }) => states.find((entry) => entry.id === server.id)?.status === 'ready'));
  docker('unpause', dead.machine);
  await until('it to return', 150, async () => (await api<ServerDto>('GET', `/api/servers/${dead.server.id}`)).status === 'ready');
  return text;
});

await step('the panel restarts and has all of them back, with nothing on them touched', async () => {
  const containers = (): string => execSync(machines.map(({ machine }) => `docker exec ${machine} docker ps -q --no-trunc | sort`).join('; '), { encoding: 'utf8', shell: '/bin/sh' });
  await sleep(15_000); // what the last deployments replaced is still leaving
  const before = containers();
  const started = Date.now();
  docker('restart', CONTROL);
  await until('the panel', 90, () => api('GET', '/api/health'));
  const up = Math.round((Date.now() - started) / 1000);
  await until('every server', 240, async () => (await api<ServerDto[]>('GET', '/api/servers')).every((server) => server.status === 'ready'));
  const all = Math.round((Date.now() - started) / 1000);
  await answering(apps.filter((_app, index) => index % APPS === 0));
  assert.equal(containers(), before);
  return `the panel after ${up} s, every server after ${all} s`;
});

await step('nothing was logged as an error', async () => {
  const lines = docker('logs', CONTROL).split('\n').filter((line) => /"level":"error"|\bERROR\b|\bunhandled/i.test(line));
  assert.deepEqual(lines, []);
});
console.log('The fleet test passed.');
