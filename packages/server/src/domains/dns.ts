/**
 * The DNS records of domains whose server died follow them to the new one, as far as the team has given access to the
 * provider that keeps them. The failover notes on a domain which address it has to leave (`moved_from`), in the same
 * transaction that moves its application; the note stays until the provider has answered, so a panel that restarts or a
 * provider that is out of reach only delays it. Outside of a failover nothing here touches a record.
 */
import type { Context } from '../context.ts';
import { errorMessage } from '../lib/errors.ts';
import { eachLimit } from '../lib/pool.ts';
import type { DnsAccountRecord } from '../store/index.ts';
import { Cloudflare, type Pointed } from './cloudflare.ts';

/** The address the panel's own domain has to leave, after another machine took the panel over. */
const PANEL_KEY = 'dns.panel';
const HOUR_MS = 3_600_000;

export class DnsSwitch {
  private readonly ctx: Context;
  private running = Promise.resolve();
  /** Hosts whose record leads to their new server, as of the last time each was looked at. */
  private readonly switched = new Set<string>();
  /** A field so that tests can answer in Cloudflare's place. */
  client = (token: string): Pick<Cloudflare, 'writableZones' | 'point'> => new Cloudflare(token);

  constructor(ctx: Context) {
    this.ctx = ctx;
  }

  /**
   * Point every domain that still has to leave an address to its new server. Gives back the hosts that are there, those
   * an earlier run has moved included: groups of applications move side by side, and one run may serve them all. It never
   * rejects: the applications have moved by then, whatever becomes of the records.
   */
  async follow(): Promise<ReadonlySet<string>> {
    this.running = this.running.then(() => this.run().catch((error: unknown) => this.ctx.logger.error('Could not go through the domains that moved', { error: errorMessage(error) })));
    await this.running;
    return this.switched;
  }

  private note(host: string, result: Pointed | null): void {
    if (result === 'moved' || result === 'same') this.switched.add(host);
    else this.switched.delete(host);
  }

  panelMoved(from: string | null): void {
    this.ctx.stores.settings.setRaw(PANEL_KEY, from);
  }

  private async run(): Promise<void> {
    const { stores, domains } = this.ctx;
    const clients = new Map<string, Pick<Cloudflare, 'point'>>();
    const moved = stores.domains.listMoved();
    const moving = new Set(moved.map(({ host }) => host));
    const hosts = Map.groupBy(moved, (domain) => `${domain.teamId} ${domain.host}`);
    await eachLimit([...hosts.values()], 4, async (rows) => {
      const { host, teamId, movedFrom, applicationId } = rows[0]!;
      const app = applicationId === null ? undefined : stores.applications.get(applicationId);
      const to = app === undefined ? null : (stores.servers.get(app.serverId)?.publicIp ?? null);
      const result = await this.point(clients, stores.dnsAccounts.listForTeam(teamId), host, movedFrom!, to, moving);
      this.note(host, result);
      if (result === null) return;
      for (const { id } of rows) stores.domains.setMovedFrom(id, null);
      if (result === 'elsewhere') return;
      if (result !== 'same') stores.audit.record({ teamId, userId: null, action: 'domain.dns_moved', targetType: 'domain', targetId: rows[0]!.id, targetName: host, metadata: { from: movedFrom!, to: to! } });
      for (const { id } of rows) void domains.check(id).then(() => domains.followUp(id));
    });

    const from = stores.settings.getRaw(PANEL_KEY);
    const host = stores.settings.platform().platformDomain;
    if (from !== null) {
      const result = host === null ? 'elsewhere' : await this.point(clients, stores.dnsAccounts.listAll(), host, from, stores.servers.getLocal()?.publicIp ?? null, moving);
      if (host !== null) this.note(host, result);
      if (result !== null) stores.settings.setRaw(PANEL_KEY, null);
    }
  }

  /** Null when the provider could not be asked: that is tried again. */
  private async point(clients: Map<string, Pick<Cloudflare, 'point'>>, accounts: DnsAccountRecord[], host: string, from: string, to: string | null, moving: ReadonlySet<string>): Promise<Pointed | null> {
    // Its application is back where it was, or gone, or on a server whose address nobody knows.
    if (to === null || to === from) return 'elsewhere';
    let unanswered = false;
    for (const account of accounts) {
      const client = clients.get(account.id) ?? this.client(account.token);
      clients.set(account.id, client);
      try {
        const result = await client.point(host, from, to, moving);
        if (result !== 'elsewhere') return result;
      } catch (error) {
        unanswered = true;
        this.ctx.logger.warn('The DNS record of a domain that moved could not be changed; trying again in five minutes', { host, error: errorMessage(error) });
      }
    }
    return unanswered ? null : 'elsewhere';
  }

  /** Whether an account still opens what it did, noted on it for the owner to see. */
  async check(account: DnsAccountRecord): Promise<DnsAccountRecord> {
    const { stores } = this.ctx;
    try {
      const zones = await this.client(account.token).writableZones();
      stores.dnsAccounts.setChecked(account.id, zones, zones.length === 0 ? 'no_zones' : null);
    } catch (error) {
      stores.dnsAccounts.setChecked(account.id, account.zones, errorMessage(error).slice(0, 400));
    }
    return stores.dnsAccounts.get(account.id) ?? account;
  }

  async tick(): Promise<void> {
    await this.follow();
    for (const account of this.ctx.stores.dnsAccounts.listAll()) {
      if (Date.now() - Date.parse(account.checkedAt) > (account.error === null ? 24 : 1) * HOUR_MS) await this.check(account);
    }
  }
}
