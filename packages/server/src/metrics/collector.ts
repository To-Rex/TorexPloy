/**
 * Periodic resource sampling.
 *
 * Every 15 seconds, for each ready server: one host reading and one stats
 * sample per running platform container. Container samples are summed per
 * application (across replicas) or service. CPU and network rates are derived
 * from consecutive cumulative counters, which is why the Engine API's
 * `one-shot` mode (no built-in 1s wait) is enough. A cluster's applications
 * are sampled through its metrics API instead.
 */
import { METRIC_RANGE_WINDOWS } from '@ploy/shared';
import type { Context } from '../context.ts';
import { cpuPercent, memoryUsage, networkTotals, type StatsSample } from '../docker/client.ts';
import { LABEL_APP, LABEL_MANAGED, LABEL_ROLE, LABEL_SERVICE } from '../docker/naming.ts';
import { errorMessage } from '../lib/errors.ts';
import { eachLimit } from '../lib/pool.ts';
import { METRIC_ROLLUP_MS, type AppSample } from '../store/resources.ts';

interface Previous {
  sample: StatsSample;
  at: number;
  rx: number;
  tx: number;
}

const STATS_CONCURRENCY = 6;
/** The 6-hour chart is the longest one finer than the averages. */
export const RAW_MS = 7 * 3_600_000;
/** The averages end where a bucket of the 7-day chart does: one holding both kinds of row would lean towards the raw ones. */
const WIDEST_BUCKET_MS = METRIC_RANGE_WINDOWS['7d'].bucketSec * 1000;
/** How far the averages reach, so an hourly pass touches an hour and not the whole history. */
const ROLLED_KEY = 'metrics.rolled_until';
/** Servers sampled at once: one slow server must not make the others miss the 15-second sample. */
const SERVER_CONCURRENCY = 8;

export class MetricsCollector {
  private readonly ctx: Context;
  /** The last sample of every container, per server. */
  private readonly previous = new Map<string, Map<string, Previous>>();

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  async collect(): Promise<void> {
    const ready = this.ctx.stores.servers.listAll().filter((server) => server.status === 'ready');
    for (const id of this.previous.keys()) if (!ready.some((server) => server.id === id)) this.previous.delete(id);
    await eachLimit(ready, SERVER_CONCURRENCY, (server) =>
      this.collectServer(server.id).catch((error) =>
        this.ctx.logger.debug('Metrics collection failed', { serverId: server.id, error: errorMessage(error) }),
      ),
    );
  }

  private async collectServer(serverId: string): Promise<void> {
    const { stores } = this.ctx;
    const server = stores.servers.get(serverId);
    if (server === undefined) return;
    const now = Date.now();

    const host = await this.ctx.servers.hostReading(server).catch(() => null);
    if (host !== null) {
      stores.metrics.insertHost({
        serverId,
        t: now,
        cpu: Math.round(host.cpu * 10) / 10,
        memUsed: host.reading.memTotal - host.reading.memAvailable,
        memTotal: host.reading.memTotal,
        diskUsed: host.reading.diskUsed,
        diskTotal: host.reading.diskTotal,
        load1: host.reading.load1,
      });
    }

    if (server.kind === 'kubernetes') {
      // A cluster measures its pods itself: one answer, already summed per application.
      stores.metrics.insertApps(await this.ctx.kube.pods.sample(server));
      return;
    }

    const docker = await this.ctx.connections.docker(serverId);
    const containers = await docker.listContainers({ label: [`${LABEL_MANAGED}=true`], status: ['running'] }, false);
    const totals = new Map<string, AppSample>();
    const before = this.previous.get(serverId) ?? new Map<string, Previous>();
    // A running container whose sample fails this time keeps its last one; a container that is gone is forgotten.
    const after = new Map<string, Previous>();
    for (const container of containers) {
      const kept = before.get(container.Id);
      if (kept !== undefined) after.set(container.Id, kept);
    }

    const sampled = containers.filter((container) => container.Labels[LABEL_ROLE] === 'app' || container.Labels[LABEL_ROLE] === 'service');
    await eachLimit(sampled, STATS_CONCURRENCY, async (container) => {
      const owner = container.Labels[LABEL_ROLE] === 'app' ? container.Labels[LABEL_APP] : container.Labels[LABEL_SERVICE];
      if (owner === undefined) return;
      const sample = await docker.containerStats(container.Id).catch(() => null);
      if (sample === null || sample.cpu_stats === undefined) return;
      const net = networkTotals(sample);
      const previous = before.get(container.Id);
      after.set(container.Id, { sample, at: now, rx: net.rx, tx: net.tx });
      const seconds = previous === undefined ? 0 : (now - previous.at) / 1000;
      const total = totals.get(owner) ?? { ownerId: owner, t: now, cpu: 0, mem: 0, memLimit: 0, rx: 0, tx: 0 };
      total.cpu += previous === undefined ? 0 : cpuPercent(previous.sample, sample);
      total.mem += memoryUsage(sample);
      total.memLimit += sample.memory_stats.limit ?? 0;
      if (previous !== undefined && seconds > 0) {
        total.rx += Math.max(0, (net.rx - previous.rx) / seconds);
        total.tx += Math.max(0, (net.tx - previous.tx) / seconds);
      }
      totals.set(owner, total);
    });
    this.previous.set(serverId, after);

    stores.metrics.insertApps(
      [...totals.values()].map((sample) => ({ ...sample, cpu: Math.round(sample.cpu * 10) / 10, rx: Math.round(sample.rx), tx: Math.round(sample.tx) })),
    );
  }

  /** Every 15-second sample is kept as long as a chart shows them one by one; then averages, until the retention set by the administrator. */
  async prune(now = Date.now()): Promise<void> {
    const { settings, metrics } = this.ctx.stores;
    const align = (time: number, step: number): number => Math.floor(time / step) * step;
    const rawUntil = align(now - RAW_MS, WIDEST_BUCKET_MS);
    await metrics.compact(align(now - settings.platform().metricsRetentionDays * 24 * 3_600_000, METRIC_ROLLUP_MS), Number(settings.getRaw(ROLLED_KEY) ?? 0), rawUntil);
    settings.setRaw(ROLLED_KEY, String(rawUntil));
  }
}
