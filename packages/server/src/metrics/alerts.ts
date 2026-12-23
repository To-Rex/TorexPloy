/**
 * Warnings before a server runs out: a disk that is nearly full or will be within days at its present pace, memory
 * or processors busy for minutes on end. Read from the stored samples, sent through the notification channels.
 */
import type { NotificationEvent } from '@ploy/shared';
import type { Context } from '../context.ts';
import type { ServerRecord } from '../store/index.ts';
import { json } from '../store/util.ts';

export const SERVER_RESOURCES = 'server.resources' satisfies NotificationEvent;
export type ResourceAlert = 'disk_full' | 'disk_filling' | 'memory' | 'cpu';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const DISK_PERCENT = 90;
const BUSY_PERCENT = 95;
/** Below the threshold by this much, the matter is over and the next time is news again. */
const RELIEF = 5;
const BUSY_MINUTES = 15;
const HORIZON_DAYS = 7;
/** While it lasts, a reminder a day. */
const REPEAT_MS = DAY;
const SENT_KEY = 'metrics.alerts_sent';

interface Point {
  t: number;
  value: number;
}

/** Growth per millisecond: the slope of the least-squares line. */
function slope(points: readonly Point[]): number {
  const meanT = points.reduce((sum, point) => sum + point.t, 0) / points.length;
  const meanV = points.reduce((sum, point) => sum + point.value, 0) / points.length;
  let up = 0;
  let down = 0;
  for (const point of points) {
    up += (point.t - meanT) * (point.value - meanV);
    down += (point.t - meanT) ** 2;
  }
  return down === 0 ? 0 : up / down;
}

/**
 * Days until `total` is reached, or null when it is not growing or there is less than a day to judge by. The slower
 * of the two halves counts: one large build is a step in one half, a disk that really fills grows in both.
 */
export function daysUntilFull(points: readonly Point[], total: number): number | null {
  const last = points.at(-1);
  if (last === undefined || points.length < 12 || last.t - points[0]!.t < DAY) return null;
  const middle = points[0]!.t + (last.t - points[0]!.t) / 2;
  const halves = [points.filter((point) => point.t <= middle), points.filter((point) => point.t > middle)];
  if (halves.some((half) => half.length < 4)) return null;
  const pace = Math.min(...halves.map(slope));
  return pace <= 0 ? null : (total - last.value) / pace / DAY;
}

export class ResourceAlerts {
  private readonly ctx: Context;

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  check(now = Date.now()): void {
    const { settings, servers } = this.ctx.stores;
    const before = json<Record<string, number>>(settings.getRaw(SENT_KEY), {});
    // Only what is still going on is carried over, so a deleted server leaves nothing behind.
    const sent: Record<string, number> = {};
    for (const server of servers.listAll()) {
      const readings = server.status === 'ready' ? this.read(server, now) : [];
      for (const kind of ['disk_full', 'disk_filling', 'memory', 'cpu'] as const) {
        const key = `${server.id}:${kind}`;
        const last = before[key];
        const reading = readings.find((entry) => entry.kind === kind);
        // Offline, or too few samples: nothing is known, so nothing changes.
        if (reading === undefined) {
          if (last !== undefined) sent[key] = last;
        } else if (reading.state === 'over' && (last === undefined || now - last >= REPEAT_MS)) {
          this.ctx.notifier.serverResources(server, kind, reading.values);
          sent[key] = now;
        } else if (last !== undefined && reading.state !== 'fine') sent[key] = last;
      }
    }
    if (JSON.stringify(sent) !== JSON.stringify(before)) settings.setRaw(SENT_KEY, JSON.stringify(sent));
  }

  private read(server: ServerRecord, now: number): { kind: ResourceAlert; state: 'over' | 'near' | 'fine'; values: Record<string, string> }[] {
    const { metrics } = this.ctx.stores;
    const level = (value: number, limit: number): 'over' | 'near' | 'fine' => (value >= limit ? 'over' : value > limit - RELIEF ? 'near' : 'fine');
    const recent = metrics.hostSeries(server.id, now - BUSY_MINUTES * MINUTE, MINUTE);
    const last = recent.at(-1);
    if (last === undefined) return [];
    const readings: ReturnType<ResourceAlerts['read']> = [];
    if (last.diskTotal > 0) {
      const percent = (last.diskUsed / last.diskTotal) * 100;
      const values = { percent: String(Math.floor(percent)), free: ((last.diskTotal - last.diskUsed) / 1024 ** 3).toFixed(1) };
      readings.push({ kind: 'disk_full', state: level(percent, DISK_PERCENT), values });
      const history = metrics.hostSeries(server.id, now - 7 * DAY, 60 * MINUTE).map((point) => ({ t: point.t, value: point.diskUsed }));
      const days = percent >= DISK_PERCENT ? null : daysUntilFull(history, last.diskTotal);
      readings.push({ kind: 'disk_filling', state: days === null || days > HORIZON_DAYS + 3 ? 'fine' : days > HORIZON_DAYS ? 'near' : 'over', values: { ...values, days: String(Math.max(1, Math.round(days ?? 0))) } });
    }
    // A restarted panel or a server just back has a gap: "for 15 minutes" is said only when they were all seen.
    if (recent.length >= BUSY_MINUTES - 2) {
      const least = (pick: (point: (typeof recent)[number]) => number): number => Math.min(...recent.map(pick));
      const minutes = String(BUSY_MINUTES);
      const memory = least((point) => (point.memTotal > 0 ? (point.memUsed / point.memTotal) * 100 : 0));
      const cpu = least((point) => point.cpu);
      readings.push({ kind: 'memory', state: level(memory, BUSY_PERCENT), values: { percent: String(Math.floor(memory)), minutes } });
      readings.push({ kind: 'cpu', state: level(cpu, BUSY_PERCENT), values: { percent: String(Math.floor(cpu)), minutes } });
    }
    return readings;
  }
}
