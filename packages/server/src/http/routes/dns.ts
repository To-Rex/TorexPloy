/**
 * DNS accounts (admin only: they hold a token that can change a domain). They are used for one thing: when a server
 * dies and its applications move to the standby server, the records of their domains follow.
 */
import type { Hono } from 'hono';
import { createDnsAccountSchema, type DnsAccountDto } from '@ploy/shared';
import type { Context } from '../../context.ts';
import { AppError, errorMessage, notFound } from '../../lib/errors.ts';
import type { DnsAccountRecord } from '../../store/index.ts';
import { audit, body, limit, RateLimiter, requireTeam, type Ctx, type Env } from '../core.ts';

const dto = ({ id, name, zones, error, checkedAt, createdAt }: DnsAccountRecord): DnsAccountDto => ({ id, name, zones, error, checkedAt, createdAt });

export function registerDnsRoutes(app: Hono<Env>, ctx: Context): void {
  const { stores } = ctx;
  const testLimiter = new RateLimiter(10, 10);

  const load = (c: Ctx): DnsAccountRecord => {
    const { teamId } = requireTeam(c, 'admin');
    const account = stores.dnsAccounts.get(c.req.param('id')!);
    if (account?.teamId !== teamId) throw notFound('DNS account');
    return account;
  };

  app.get('/api/dns-accounts', (c) => c.json(stores.dnsAccounts.listForTeam(requireTeam(c, 'admin').teamId).map(dto)));

  app.post('/api/dns-accounts', async (c) => {
    const { teamId } = requireTeam(c, 'admin');
    const input = await body(c, createDnsAccountSchema);
    limit(testLimiter, c, 'dns-test');
    // Nobody finds out that a token does not work on the day a server dies.
    const zones = await ctx.dns.client(input.token).writableZones().catch((error: unknown) => {
      const reason = errorMessage(error).slice(0, 400);
      throw new AppError('dns_token_rejected', reason, { params: { reason } });
    });
    if (zones.length === 0) throw new AppError('dns_no_zones', 'This token cannot change the DNS records of any active domain');
    const account = stores.dnsAccounts.create(teamId, { ...input, zones });
    audit(ctx, c, 'dns_account.created', { type: 'dns_account', id: account.id, name: account.name }, { zones });
    return c.json(dto(account), 201);
  });

  app.post('/api/dns-accounts/:id/test', async (c) => {
    const account = load(c);
    limit(testLimiter, c, 'dns-test');
    return c.json(dto(await ctx.dns.check(account)));
  });

  app.delete('/api/dns-accounts/:id', (c) => {
    const account = load(c);
    stores.dnsAccounts.delete(account.id);
    audit(ctx, c, 'dns_account.deleted', { type: 'dns_account', id: account.id, name: account.name });
    return c.json({ ok: true });
  });
}
