/**
 * Cloudflare's DNS, as far as a host that moves to another server needs it.
 * https://developers.cloudflare.com/api/ (the token needs Zone: Read and DNS: Edit)
 */
import { isIP } from 'node:net';
import { errorMessage } from '../lib/errors.ts';
import { eachLimit } from '../lib/pool.ts';
import { checkDns } from './checker.ts';

type Resolves = (name: string) => Promise<string[]>;

const API = 'https://api.cloudflare.com/client/v4';

interface Zone {
  id: string;
  name: string;
}

interface DnsRecord {
  id: string;
  type: string;
  content: string;
  proxied?: boolean;
  ttl?: number;
}

/**
 * What became of the record of a host: it points to the new server now (`moved`), it did already (`same`), it does
 * but an IPv6 record beside it is still there (`partly`), or it never pointed to the old server (`elsewhere`).
 */
export type Pointed = 'moved' | 'same' | 'partly' | 'elsewhere';

export class CloudflareError extends Error {
  readonly status: number | null;

  constructor(status: number | null, message: string) {
    super(message);
    this.status = status;
  }
}

export class Cloudflare {
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  /** Where a name outside of this account leads to. */
  private readonly resolves: Resolves;
  private zones: Promise<Zone[]> | null = null;

  constructor(token: string, options: { fetch?: typeof fetch; resolves?: Resolves } = {}) {
    this.token = token;
    this.fetchImpl = options.fetch ?? fetch;
    this.resolves = options.resolves ?? (async (name) => (await checkDns(name, null)).records);
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<{ result: T; pages: number }> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${API}${path}`, {
        method,
        redirect: 'error',
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json', 'User-Agent': 'TorexPloy' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      throw new CloudflareError(null, `Cloudflare could not be reached: ${errorMessage(error)}`);
    }
    const data = (await response.json().catch(() => null)) as { success?: boolean; errors?: { message?: string }[]; result?: T; result_info?: { total_pages?: number } } | null;
    if (!response.ok || data?.success !== true) {
      const detail = (data?.errors ?? []).flatMap((entry) => entry.message ?? []).join('; ');
      throw new CloudflareError(response.status, `Cloudflare answered ${response.status}${detail === '' ? '' : `: ${detail}`}`);
    }
    return { result: data.result as T, pages: data.result_info?.total_pages ?? 1 };
  }

  /** The zones that Cloudflare answers for: one that is still `pending` has its real records elsewhere. */
  private async listZones(): Promise<Zone[]> {
    const zones: Zone[] = [];
    for (let page = 1, pages = 1; page <= pages; page += 1) {
      const answer = await this.call<Zone[]>('GET', `/zones?status=active&per_page=50&page=${page}`);
      zones.push(...answer.result);
      pages = answer.pages;
    }
    return zones;
  }

  private async zoneOf(host: string): Promise<Zone | undefined> {
    this.zones ??= this.listZones();
    return (await this.zones).filter(({ name }) => host === name || host.endsWith(`.${name}`)).sort((a, b) => b.name.length - a.name.length)[0];
  }

  /** The zones whose records the token may change. Asked with a record that says nothing: it is refused either way, but only for want of a permission with 401 or 403. */
  async writableZones(): Promise<string[]> {
    const writable: string[] = [];
    await eachLimit(await this.listZones(), 5, async (zone) => {
      const status = await this.call('POST', `/zones/${zone.id}/dns_records`, {}).then(() => 200, (error: unknown) => (error instanceof CloudflareError ? error.status : null));
      if (status === null || status === 429 || status >= 500) throw new CloudflareError(status, 'Cloudflare could not say which domains the token may change');
      if (status !== 401 && status !== 403) writable.push(zone.name);
    });
    return writable.sort();
  }

  private async records(zone: Zone, name: string): Promise<DnsRecord[]> {
    const { result } = await this.call<DnsRecord[]>('GET', `/zones/${zone.id}/dns_records?per_page=100&name=${encodeURIComponent(name)}`);
    return result.filter((record) => ['A', 'AAAA', 'CNAME'].includes(record.type));
  }

  private async leadsTo(record: DnsRecord): Promise<string[]> {
    if (record.type !== 'CNAME') return [record.content];
    // Asked of Cloudflare first: a resolver may still remember what was there before.
    const zone = await this.zoneOf(record.content);
    const known = zone === undefined ? [] : (await this.records(zone, record.content)).filter(({ type }) => type !== 'CNAME');
    return known.length > 0 ? known.map(({ content }) => content) : this.resolves(record.content);
  }

  /**
   * Make `host` lead to the address `to`, provided it leads to `from` now. Anything else is somebody's decision and
   * stays. `moving` are the hosts that go the same way: a name that leans on one of them follows it by itself.
   */
  async point(host: string, from: string, to: string, moving: ReadonlySet<string> = new Set()): Promise<Pointed> {
    const zone = await this.zoneOf(host);
    if (zone === undefined) return 'elsewhere';
    const type = isIP(to) === 6 ? 'AAAA' : 'A';
    const own = await this.records(zone, host);
    const settled = own.some((record) => record.content === to);
    const stale = own.find((record) => record.content === from);
    if (stale !== undefined) {
      if (settled) await this.call('DELETE', `/zones/${zone.id}/dns_records/${stale.id}`);
      else await this.call('PATCH', `/zones/${zone.id}/dns_records/${stale.id}`, { type, content: to });
      return type === 'A' && own.some((record) => record.type === 'AAAA' && record !== stale) ? 'partly' : 'moved';
    }
    if (settled) return 'same';

    let source = own.find((record) => record.type === 'CNAME');
    const deletes = source === undefined ? [] : [{ id: source.id }];
    if (own.length === 0) {
      for (let parent = host.slice(host.indexOf('.') + 1); source === undefined && (parent === zone.name || parent.endsWith(`.${zone.name}`)); parent = parent.slice(parent.indexOf('.') + 1)) {
        const wild = await this.records(zone, `*.${parent}`);
        source = wild.find((record) => record.content === from) ?? wild[0];
      }
    }
    if (source === undefined) return 'elsewhere';
    const addresses = await this.leadsTo(source);
    if (addresses.includes(to)) return 'same';
    if (!addresses.includes(from)) return 'elsewhere';
    if (source.type === 'CNAME' && moving.has(source.content) && source.content !== host) return this.point(source.content, from, to);
    // The name leans on another one, or on a wildcard, which others may lean on too: this host gets a record of its own
    // instead. One transaction, so that it is never without any.
    await this.call('POST', `/zones/${zone.id}/dns_records/batch`, { deletes, posts: [{ type, name: host, content: to, proxied: source.proxied ?? false, ttl: source.ttl ?? 1, comment: 'TorexPloy: the server before this one died' }] });
    return 'moved';
  }
}
