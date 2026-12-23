/**
 * Sampling many servers: they are read side by side, each keeps its own
 * history, and a chart gets one point per bucket.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { eachLimit } from '../lib/pool.ts';
import { createContext } from '../main.ts';

const PROBE = [
  'cpu  1000 0 500 80000 100 0 50 0 0 0',
  'MemTotal: 8000000 kB\nMemAvailable: 5000000 kB',
  '0.50 0.40 0.30 1/200 1234',
  'Filesystem 1-blocks Used Available Capacity Mounted on\n/dev/sda1 100000000000 40000000000 60000000000 40% /',
].join('\n--ploy--\n');

/** A panel with `count` ready servers whose Docker and shell answer after `delayMs`; `dead` ones never answer a ping in time. */
async function fleet(count: number, delayMs: number, dead = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-fleet-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const team = ctx.stores.teams.create('Ops');
  const ids = Array.from({ length: count }, (_item, index) => {
    const server = ctx.stores.servers.createSsh({ teamId: team.id, name: `srv-${index}`, host: `10.0.0.${index + 1}`, port: 22, username: 'root', sealedPrivateKey: 'x', publicKey: 'x', hostKey: 'x' });
    ctx.stores.servers.setStatus(server.id, 'ready', null);
    return server.id;
  });
  const state = { tick: 1, busy: 0, peak: 0, answered: [] as number[] };
  const busy = async <T>(ms: number, value: T): Promise<T> => {
    state.busy += 1;
    state.peak = Math.max(state.peak, state.busy);
    await sleep(ms);
    state.busy -= 1;
    return value;
  };
  ctx.connections.docker = (async (serverId: string) => ({
    ping: () => (ids.indexOf(serverId) < dead ? busy(delayMs * 20, false) : busy(delayMs, true)).finally(() => state.answered.push(ids.indexOf(serverId))),
    listContainers: () => busy(delayMs, [{ Id: `${serverId}-web`, Labels: { 'ploy.managed': 'true', 'ploy.role': 'app', 'ploy.app': `app-${serverId}` } }]),
    containerStats: async () => ({
      read: '',
      cpu_stats: { cpu_usage: { total_usage: 1e9 * state.tick }, system_cpu_usage: 1e10 * state.tick, online_cpus: 4 },
      memory_stats: { usage: 2e8, limit: 1e9 },
    }),
  })) as unknown as typeof ctx.connections.docker;
  ctx.connections.shell = (async () => ({ code: 0, stdout: PROBE, stderr: '', timedOut: false })) as unknown as typeof ctx.connections.shell;
  ctx.connections.invalidate = async () => {};
  ctx.notifier.serverOffline = () => {};
  return { ctx, ids, state, close: () => (ctx.stores.db.close(), rmSync(dir, { recursive: true, force: true })) };
}

test('eachLimit tries every item, never more than the limit at once, and reports the first failure at the end', async () => {
  const done: number[] = [];
  let busy = 0;
  let peak = 0;
  const run = eachLimit([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
    busy += 1;
    peak = Math.max(peak, busy);
    await sleep(5);
    busy -= 1;
    if (item === 2) throw new Error('second');
    done.push(item);
  });
  await assert.rejects(run, /second/);
  assert.deepEqual(done.sort(), [1, 3, 4, 5, 6, 7]);
  assert.equal(peak, 3);
  await eachLimit([], 3, async () => assert.fail('nothing to run'));
});

test('servers are sampled side by side, and each keeps the history its CPU figures need', async () => {
  const { ctx, ids, state, close } = await fleet(12, 20);
  try {
    await ctx.metrics.collect();
    assert.ok(state.peak > 1, 'the servers were read one after another');
    assert.ok(state.peak <= 8, `${state.peak} servers were read at once`);
    state.tick = 2;
    await ctx.metrics.collect();
    // 1e9 of 1e10 CPU time on 4 CPUs between the two samples: 40 %. The first sample of a container has nothing to compare with.
    for (const id of ids) {
      const points = ctx.stores.metrics.appSeries(`app-${id}`, 0, 1);
      assert.deepEqual(points.map((point) => point.cpu), [0, 40], `application on ${id}`);
    }
    assert.equal(ctx.stores.metrics.latestHost(ids[11] as string)?.memTotal, 8_000_000 * 1024);
  } finally {
    close();
  }
});

test('a server that does not answer does not hold up the liveness check of the others', async () => {
  const { ctx, ids, state, close } = await fleet(12, 10, 2);
  try {
    await ctx.servers.refresh();
    // The two dead servers are first in the list and take twenty times longer to give up: checked one after
    // another, every healthy server would wait behind them. Side by side, the healthy ones are all done first.
    assert.deepEqual(state.answered.slice(10).sort(), [0, 1], `answered in the order ${state.answered.join(', ')}`);
    assert.ok(state.peak <= 8);
    assert.deepEqual(ids.map((id) => ctx.stores.servers.get(id)?.status), [...Array(2).fill('offline'), ...Array(10).fill('ready')]);
  } finally {
    close();
  }
});

test('a chart has one point per bucket, the average of its samples', async () => {
  const { ctx, close } = await fleet(0, 0);
  try {
    const start = 1_700_000_040_000; // on a minute boundary
    for (let index = 0; index < 8; index += 1) {
      const t = start + index * 15_000;
      ctx.stores.metrics.insertHost({ serverId: 'srv', t, cpu: index < 4 ? 10 : 30, memUsed: 1, memTotal: 2, diskUsed: 1, diskTotal: 2, load1: 1 });
      ctx.stores.metrics.insertApps([{ ownerId: 'app', t, cpu: index < 4 ? 20 : 60, mem: 1, memLimit: 2, rx: 0, tx: 0 }]);
    }
    assert.deepEqual(ctx.stores.metrics.hostSeries('srv', 0, 60_000).map((point) => [point.t, point.cpu]), [[start, 10], [start + 60_000, 30]]);
    assert.deepEqual(ctx.stores.metrics.appSeries('app', 0, 60_000).map((point) => [point.t, point.cpu]), [[start, 20], [start + 60_000, 60]]);
  } finally {
    close();
  }
});

test("pruning removes every owner's old samples and nothing newer", async () => {
  const { ctx, close } = await fleet(0, 0);
  try {
    const { metrics, db } = ctx.stores;
    assert.equal(metrics.prune(Date.now()), 0, 'nothing stored yet');
    for (const owner of ['a', 'b', 'c']) {
      for (const t of [1_000, 2_000, 3_000]) {
        metrics.insertHost({ serverId: `srv-${owner}`, t, cpu: 1, memUsed: 1, memTotal: 2, diskUsed: 1, diskTotal: 2, load1: 1 });
        metrics.insertApps([{ ownerId: `app-${owner}`, t, cpu: 1, mem: 1, memLimit: 2, rx: 0, tx: 0 }]);
      }
    }
    assert.equal(metrics.prune(2_500), 12);
    assert.deepEqual(db.all('SELECT server_id AS id, t FROM metrics_host ORDER BY id').map((row) => [row.id, row.t]), [['srv-a', 3_000], ['srv-b', 3_000], ['srv-c', 3_000]]);
    assert.deepEqual(db.all('SELECT owner_id AS id, t FROM metrics_app ORDER BY id').map((row) => [row.id, row.t]), [['app-a', 3_000], ['app-b', 3_000], ['app-c', 3_000]]);
    assert.equal(metrics.prune(2_500), 0);
  } finally {
    close();
  }
});
