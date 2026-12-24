/**
 * Second copies of databases that follow the original from another server.
 */
import type { Database } from '../db/database.ts';
import { nowIso } from '../lib/ids.ts';
import { str, strOrNull, type Row } from './util.ts';

export interface LiveCopyRecord {
  serviceId: string;
  serverId: string;
  volume: string;
  /** `copying` until it is whole; `promoted` once it stopped following because it is to take the original's place. */
  status: 'copying' | 'live' | 'promoted';
  /** When it last had everything the original had. */
  syncedAt: string | null;
  error: string | null;
}

const map = (row: Row): LiveCopyRecord => ({
  serviceId: str(row.service_id),
  serverId: str(row.server_id),
  volume: str(row.volume),
  status: str(row.status) as LiveCopyRecord['status'],
  syncedAt: strOrNull(row.synced_at),
  error: strOrNull(row.error),
});

export class LiveCopyStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  list(): LiveCopyRecord[] {
    return this.db.all('SELECT * FROM live_copies').map(map);
  }

  get(serviceId: string): LiveCopyRecord | undefined {
    const row = this.db.get('SELECT * FROM live_copies WHERE service_id = ?', serviceId);
    return row === undefined ? undefined : map(row);
  }

  /** A new copy is on its way. Why the one before did not arrive stays readable until this one has. */
  begin(serviceId: string, serverId: string, volume: string): void {
    this.db.run(
      `INSERT INTO live_copies (service_id, server_id, volume, status) VALUES (?, ?, ?, 'copying')
       ON CONFLICT (service_id) DO UPDATE SET server_id = excluded.server_id, volume = excluded.volume, status = 'copying', synced_at = NULL`,
      serviceId, serverId, volume,
    );
  }

  setStatus(serviceId: string, status: LiveCopyRecord['status']): void {
    this.db.run('UPDATE live_copies SET status = ? WHERE service_id = ?', status, serviceId);
  }

  setSynced(serviceId: string): void {
    this.db.run('UPDATE live_copies SET synced_at = ?, error = NULL WHERE service_id = ?', nowIso(), serviceId);
  }

  setError(serviceId: string, error: string): void {
    this.db.run('UPDATE live_copies SET error = ? WHERE service_id = ?', error, serviceId);
  }

  delete(serviceId: string): void {
    this.db.run('DELETE FROM live_copies WHERE service_id = ?', serviceId);
  }
}
