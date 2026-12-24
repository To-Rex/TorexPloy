/** Access to the DNS providers of a team's domains. The token is sealed at rest. */
import type { Database } from '../db/database.ts';
import { newId, nowIso } from '../lib/ids.ts';
import type { Secrets } from '../lib/secrets.ts';
import { json, str, strOrNull, type Row } from './util.ts';

export interface DnsAccountRecord {
  id: string;
  teamId: string;
  name: string;
  token: string;
  /** Domains whose records the token may change, as of the last check. */
  zones: string[];
  /** Why the last check failed (`no_zones`, or the provider's words), or null. */
  error: string | null;
  checkedAt: string;
  createdAt: string;
}

export class DnsAccountStore {
  private readonly db: Database;
  private readonly secrets: Secrets;

  constructor(db: Database, secrets: Secrets) {
    this.db = db;
    this.secrets = secrets;
  }

  private map = (row: Row): DnsAccountRecord => ({
    id: str(row.id),
    teamId: str(row.team_id),
    name: str(row.name),
    token: this.secrets.open(str(row.token_sealed), 'dns'),
    zones: json<string[]>(row.zones, []),
    error: strOrNull(row.error),
    checkedAt: str(row.checked_at),
    createdAt: str(row.created_at),
  });

  create(teamId: string, input: { name: string; token: string; zones: string[] }): DnsAccountRecord {
    const id = newId('dns');
    const now = nowIso();
    this.db.run('INSERT INTO dns_accounts (id, team_id, name, token_sealed, zones, checked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, teamId, input.name, this.secrets.seal(input.token, 'dns'), JSON.stringify(input.zones), now, now);
    return this.get(id)!;
  }

  get(id: string): DnsAccountRecord | undefined {
    return this.db.all('SELECT * FROM dns_accounts WHERE id = ?', id).map(this.map)[0];
  }

  listForTeam(teamId: string): DnsAccountRecord[] {
    return this.db.all('SELECT * FROM dns_accounts WHERE team_id = ? ORDER BY created_at', teamId).map(this.map);
  }

  listAll(): DnsAccountRecord[] {
    return this.db.all('SELECT * FROM dns_accounts ORDER BY created_at').map(this.map);
  }

  setChecked(id: string, zones: string[], error: string | null): void {
    this.db.run('UPDATE dns_accounts SET zones = ?, error = ?, checked_at = ? WHERE id = ?', JSON.stringify(zones), error, nowIso(), id);
  }

  delete(id: string): void {
    this.db.run('DELETE FROM dns_accounts WHERE id = ?', id);
  }
}
