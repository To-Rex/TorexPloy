/** Warnings before a server runs out: when one is sent, when it is not, and that the forecast is not fooled by one big build. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext } from '../main.ts';
import { daysUntilFull } from './alerts.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GB = 1024 ** 3;

test('the disk forecast follows steady growth and ignores a step, a saw and a short history', () => {
  const series = (value: (hour: number) => number, hours = 168) => Array.from({ length: hours }, (_item, hour) => ({ t: hour * HOUR, value: value(hour) }));
  assert.ok(Math.abs(daysUntilFull(series((hour) => 40 + hour / 24), 100)! - 53) < 0.1);
  assert.equal(Math.round(daysUntilFull(series((hour) => 60 + (hour * 5) / 24 + (hour % 2)), 100)!), 1);
  assert.equal(daysUntilFull(series(() => 80), 100), null, 'flat');
  assert.equal(daysUntilFull(series((hour) => 80 - hour / 24), 100), null, 'shrinking');
  assert.equal(daysUntilFull(series((hour) => (hour < 100 ? 40 : 80)), 100), null, 'one large build');
  assert.ok((daysUntilFull(series((hour) => 60 + (hour % 24)), 100) ?? 1e9) > 30, 'filled and cleaned every day');
  assert.equal(daysUntilFull(series((hour) => 40 + hour, 20), 100), null, 'less than a day');
  assert.equal(daysUntilFull([], 100), null);
});

test('a server that runs out is reported once, again a day later, and anew after it recovered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-alerts-'));
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const { stores } = ctx;
  const team = stores.teams.create('Ops');
  const server = stores.servers.createSsh({ teamId: team.id, name: 'srv', host: '10.0.0.1', port: 22, username: 'root', sealedPrivateKey: 'x', publicKey: 'x', hostKey: 'x' });
  stores.servers.setStatus(server.id, 'ready', null);
  const sent: string[] = [];
  ctx.notifier.serverResources = (_server, kind, values) => void sent.push(`${kind} ${values.percent} ${values.days ?? ''}`.trim());
  const take = (): string[] => sent.splice(0);

  let now = 1_700_000_000_000;
  /** Fifteen minutes of samples up to `now`. */
  const minutes = (reading: { cpu?: number; memory?: number; disk?: number }, count = 15): void => {
    for (let index = count; index > 0; index -= 1) {
      stores.metrics.insertHost({ serverId: server.id, t: now - index * 60_000 + 1, cpu: reading.cpu ?? 5, memUsed: (reading.memory ?? 40) * GB, memTotal: 100 * GB, diskUsed: (reading.disk ?? 50) * GB, diskTotal: 100 * GB, load1: 1 });
    }
  };
  const check = (): string[] => (ctx.alerts.check(now), take());

  assert.deepEqual(check(), [], 'no samples yet');
  minutes({});
  assert.deepEqual(check(), []);
  now += HOUR;
  minutes({ disk: 93.5, memory: 97, cpu: 99.5 });
  assert.deepEqual(check(), ['disk_full 93', 'memory 97', 'cpu 99']);
  assert.deepEqual(check(), [], 'said once');
  now += HOUR;
  minutes({ disk: 88, memory: 97, cpu: 20 });
  assert.deepEqual(check(), [], 'hovering just under the limit is the same matter');
  now += HOUR;
  minutes({ disk: 92, memory: 97, cpu: 99 });
  assert.deepEqual(check(), ['cpu 99'], 'the processor had recovered in between');
  now += DAY;
  minutes({ disk: 92, memory: 50 });
  assert.deepEqual(check(), ['disk_full 92'], 'a reminder a day');
  now += HOUR;
  minutes({ memory: 97 }, 6);
  assert.deepEqual(check(), [], 'six minutes are not fifteen');
  now += HOUR;
  stores.servers.setStatus(server.id, 'offline', null);
  minutes({ disk: 99 });
  assert.deepEqual(check(), [], 'an offline server has its own message');
  stores.servers.setStatus(server.id, 'ready', null);

  // A disk that fills by five percent a day, from now on.
  stores.db.run('DELETE FROM metrics_host');
  stores.settings.setRaw('metrics.alerts_sent', null);
  for (let hour = 0; hour < 72; hour += 1) stores.metrics.insertHost({ serverId: server.id, t: now - 72 * HOUR + hour * HOUR, cpu: 5, memUsed: GB, memTotal: 100 * GB, diskUsed: (60 + (hour * 5) / 24) * GB, diskTotal: 100 * GB, load1: 1 });
  minutes({ disk: 75 });
  assert.deepEqual(check(), ['disk_filling 75 5']);
  stores.servers.delete(server.id);
  ctx.alerts.check(now);
  assert.equal(stores.settings.getRaw('metrics.alerts_sent'), '{}', 'a deleted server leaves nothing behind');
  stores.db.close();
});
