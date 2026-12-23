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
import { METRIC_RANGE_WINDOWS } from '@ploy/shared';
import { eachLimit } from '../lib/pool.ts';
import { createContext } from '../main.ts';
import { METRIC_ROLLUP_MS } from '../store/resources.ts';
import { RAW_MS } from './collector.ts';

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

test('old samples become averages, the oldest are dropped, and no chart changes', async () => {
  const { ctx, close } = await fleet(0, 0);
  try {
    const { metrics, db, settings } = ctx.stores;
    const day = 24 * 3_600_000;
    const now = 1_700_000_000_000;
    await ctx.metrics.prune(now); // nothing stored yet
    settings.setRaw('metrics.rolled_until', null);
    settings.updatePlatform({ metricsRetentionDays: 3 });
    // Four days of a sample a minute, at odd moments, for three owners.
    db.transaction(() => {
      for (const owner of ['a', 'b', 'c']) {
        for (let t = now - 4 * day + 137; t < now; t += 60_000) {
          const value = Math.round(50 + 40 * Math.sin(t / 5e6));
          metrics.insertHost({ serverId: `srv-${owner}`, t, cpu: value, memUsed: value * 1e6, memTotal: 1e9, diskUsed: value * 1e7, diskTotal: 1e10, load1: 1 });
          metrics.insertApps([{ ownerId: `app-${owner}`, t, cpu: value, mem: value * 1e6, memLimit: 1e9, rx: value, tx: value }]);
        }
      }
    });
    const charts = () =>
      Object.values(METRIC_RANGE_WINDOWS).map(({ windowSec, bucketSec }) => {
        const since = Math.max(now - windowSec * 1000, now - 2.9 * day);
        // The first bucket is cut by the edge of the window; the whole ones are what must stay.
        const whole = (point: { t: number }): boolean => point.t >= since;
        return { host: metrics.hostSeries('srv-b', since, bucketSec * 1000).filter(whole), app: metrics.appSeries('app-b', since, bucketSec * 1000).filter(whole) };
      });
    const before = charts();
    const count = () => Number(db.scalar('SELECT (SELECT COUNT(*) FROM metrics_host) + (SELECT COUNT(*) FROM metrics_app)'));
    const rows = count();
    await ctx.metrics.prune(now);
    const after = charts();
    for (const [index, chart] of before.entries()) {
      for (const kind of ['host', 'app'] as const) {
        assert.deepEqual(after[index]![kind].map((point) => point.t), chart[kind].map((point) => point.t));
        // An average of rounded averages may differ in the last digit shown.
        for (const [at, point] of chart[kind].entries()) assert.ok(Math.abs(point.cpu - after[index]![kind][at]!.cpu) <= 0.11, `${kind} ${point.t}: ${point.cpu} became ${after[index]![kind][at]!.cpu}`);
      }
    }
    const oldest = now - 3 * day;
    for (const [table, owner] of [['metrics_host', 'server_id'], ['metrics_app', 'owner_id']]) {
      assert.equal(Number(db.scalar(`SELECT COUNT(DISTINCT ${owner}) FROM ${table}`)), 3);
      assert.ok(Number(db.scalar(`SELECT MIN(t) FROM ${table}`)) >= oldest - METRIC_ROLLUP_MS);
      assert.equal(Number(db.scalar(`SELECT COUNT(*) FROM ${table} WHERE t < ? AND t % ${METRIC_ROLLUP_MS} <> 0`, now - 9 * 3_600_000)), 0);
    }
    assert.ok(count() < rows / 5, `${rows} rows became ${count()}`);
    // A second pass, also one that starts from the beginning again, finds nothing to do.
    const settled = db.all('SELECT * FROM metrics_app ORDER BY owner_id, t');
    await ctx.metrics.prune(now);
    settings.setRaw('metrics.rolled_until', null);
    await ctx.metrics.prune(now);
    assert.deepEqual(db.all('SELECT * FROM metrics_app ORDER BY owner_id, t'), settled);
  } finally {
    close();
  }
});

test('every chart that reaches past the raw samples has buckets the averages fit into', () => {
  for (const [range, { windowSec, bucketSec }] of Object.entries(METRIC_RANGE_WINDOWS)) {
    if (windowSec * 1000 > RAW_MS) assert.equal((bucketSec * 1000) % METRIC_ROLLUP_MS, 0, range);
  }
});
