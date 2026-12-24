/** The records of a domain whose server died, beside a stand-in for Cloudflare that keeps zones and refuses what the real one refuses. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createContext } from '../main.ts';
import { Cloudflare } from './cloudflare.ts';

const DEAD = '203.0.113.1';
const NEW = '203.0.113.2';

interface Entry {
  id: string;
  type: string;
  name: string;
  content: string;
  proxied?: boolean;
  ttl?: number;
}

function provider(zones: Record<string, Omit<Entry, 'id'>[]>, options: { readOnly?: string[]; resolves?: Record<string, string[]> } = {}) {
  let next = 0;
  const kept = new Map(Object.entries(zones).map(([name, records]) => [name, records.map((record): Entry => ({ id: `r${(next += 1)}`, ...record }))]));
  const names = [...kept.keys()];
  const writes: string[] = [];
  const state = { down: false };
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    if (state.down) throw new Error('connect ETIMEDOUT');
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const answer = (status: number, result: unknown, message?: string): Response => Response.json({ success: status === 200, errors: message === undefined ? [] : [{ code: 1, message }], result, result_info: { total_pages: url.pathname.endsWith('/zones') ? names.length : 1 } }, { status });
    if (new Headers(init.headers).get('authorization') !== 'Bearer good') return answer(403, null, 'Invalid access token');
    const path = url.pathname.replace('/client/v4/zones', '').split('/').filter(Boolean);
    if (path.length === 0) {
      assert.equal(url.searchParams.get('status'), 'active');
      const name = names[Number(url.searchParams.get('page')) - 1]!; // one on a page
      return answer(200, [{ id: name, name }]);
    }
    const records = kept.get(path[0]!)!;
    if (method === 'GET') return answer(200, records.filter((record) => record.name === url.searchParams.get('name')));
    if (options.readOnly?.includes(path[0]!)) return answer(403, null, 'Authentication error');
    const body = JSON.parse(String(init.body ?? '{}')) as Partial<Entry> & { deletes?: { id: string }[]; posts?: Omit<Entry, 'id'>[] };
    const remove = (id: string) => records.splice(records.findIndex((record) => record.id === id), 1);
    if (method === 'POST' && path[2] === undefined) return answer(400, null, 'DNS name is invalid.');
    writes.push(`${method} ${path[2]}`);
    if (method === 'PATCH') Object.assign(records.find((record) => record.id === path[2])!, body);
    if (method === 'DELETE') remove(path[2]!);
    for (const { id } of body.deletes ?? []) remove(id);
    for (const post of body.posts ?? []) {
      assert.ok(!records.some((record) => record.name === post.name && (record.type === 'CNAME' || post.type === 'CNAME')), 'a CNAME cannot stand beside another record');
      records.push({ id: `r${(next += 1)}`, ...post });
    }
    return answer(200, null);
  }) as typeof fetch;
  const at = (name: string): string[] => [...kept.values()].flat().filter((record) => record.name === name).map(({ type, content, proxied, ttl }) => `${type} ${content}${proxied === true ? ' proxied' : ''} ${ttl ?? 1}`);
  return { state, writes, at, client: (token = 'good') => new Cloudflare(token, { fetch: fetchImpl, resolves: async (name) => options.resolves?.[name] ?? [] }) };
}

test('a record that leads to the dead server leads to the new one, and nothing else is touched', async () => {
  const cf = provider(
    {
      'example.uz': [
        { type: 'A', name: 'example.uz', content: DEAD, proxied: true, ttl: 1 },
        { type: 'CNAME', name: 'www.example.uz', content: 'example.uz' },
        { type: 'A', name: 'api.example.uz', content: DEAD, ttl: 300 },
        { type: 'A', name: 'both.example.uz', content: DEAD },
        { type: 'AAAA', name: 'both.example.uz', content: '2001:db8::1' },
        { type: 'A', name: 'pair.example.uz', content: DEAD },
        { type: 'A', name: 'pair.example.uz', content: NEW },
        { type: 'A', name: 'ssh.example.uz', content: DEAD },
        { type: 'CNAME', name: 'blog.example.uz', content: 'ssh.example.uz', ttl: 600 },
        { type: 'CNAME', name: 'shop.example.uz', content: 'lb.other.net' },
        { type: 'CNAME', name: 'cdn.example.uz', content: 'edge.cdn.net' },
        { type: 'A', name: 'elsewhere.example.uz', content: '198.51.100.9' },
        { type: 'A', name: '*.apps.example.uz', content: DEAD, ttl: 120 },
      ],
      'sub.example.uz': [{ type: 'A', name: 'a.sub.example.uz', content: DEAD }],
    },
    { resolves: { 'lb.other.net': [DEAD], 'edge.cdn.net': ['192.0.2.7'] } },
  );
  const moving = new Set(['example.uz', 'www.example.uz']);
  const point = (host: string) => cf.client().point(host, DEAD, NEW, moving);

  assert.equal(await point('www.example.uz'), 'moved');
  assert.deepEqual([cf.at('www.example.uz'), cf.at('example.uz')], [['CNAME example.uz 1'], [`A ${NEW} proxied 1`]], 'www still follows the domain, which was moved for both');
  assert.equal(await point('www.example.uz'), 'same');
  assert.equal(await point('example.uz'), 'same');
  assert.equal(await point('api.example.uz'), 'moved');
  assert.deepEqual(cf.at('api.example.uz'), [`A ${NEW} 300`]);
  assert.equal(await point('both.example.uz'), 'partly', 'the IPv6 record is for the owner to decide about');
  assert.equal(await point('pair.example.uz'), 'moved');
  assert.deepEqual(cf.at('pair.example.uz'), [`A ${NEW} 1`]);
  assert.equal(await point('blog.example.uz'), 'moved');
  assert.deepEqual([cf.at('blog.example.uz'), cf.at('ssh.example.uz')], [[`A ${NEW} 600`], [`A ${DEAD} 1`]], 'the name of the server itself stays');
  assert.equal(await point('shop.example.uz'), 'moved');
  assert.equal(await point('web.apps.example.uz'), 'moved');
  assert.deepEqual([cf.at('web.apps.example.uz'), cf.at('*.apps.example.uz')], [[`A ${NEW} 120`], [`A ${DEAD} 120`]], 'others lean on the wildcard');
  assert.equal(await point('a.sub.example.uz'), 'moved', 'in the closest zone');

  const before = cf.writes.length;
  for (const host of ['cdn.example.uz', 'elsewhere.example.uz', 'nothing.example.uz', 'example.com', 'notexample.uz']) assert.equal(await point(host), 'elsewhere', host);
  assert.equal(cf.writes.length, before);
});

test('a token counts for the domains it may write to, and is checked without writing', async () => {
  const cf = provider({ 'b.uz': [], 'a.uz': [], 'read.uz': [] }, { readOnly: ['read.uz'] });
  assert.deepEqual(await cf.client().writableZones(), ['a.uz', 'b.uz']);
  assert.deepEqual(cf.writes, []);
  await assert.rejects(cf.client('bad').writableZones(), /403: Invalid access token/);
  cf.state.down = true;
  await assert.rejects(cf.client().writableZones(), /could not be reached/);
});

test('domains that moved are switched with the accounts of their team, once Cloudflare answers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-dns-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const { stores, dns } = ctx;
  const cf = provider({ 'example.uz': [{ type: 'A', name: 'example.uz', content: DEAD }, { type: 'A', name: 'panel.example.uz', content: DEAD }, { type: 'A', name: 'other.example.uz', content: DEAD }] });
  dns.client = (token) => cf.client(token);
  const checked: string[] = [];
  ctx.domains.check = async (id) => (checked.push(stores.domains.get(id)!.host), undefined);
  ctx.domains.followUp = () => undefined;
  const server = stores.servers.ensureLocal('main');
  stores.servers.setPublicIp(server.id, NEW);
  const [ours, theirs] = [stores.teams.create('Ours'), stores.teams.create('Theirs')];
  const domain = (teamId: string, host: string) => {
    const project = stores.projects.create(teamId, host, null);
    const app = stores.applications.create({ projectId: project.id, teamId, serverId: server.id, name: 'web', slug: 'web', kind: 'web', sourceType: 'image', githubInstallationId: null, repository: null, gitUrl: null, branch: null, image: 'nginx:1.27', composeFile: null, sealedHookToken: ctx.secrets.seal('hook', 'hook') });
    return stores.domains.create({ applicationId: app.id, teamId, host, https: true, port: null, isGenerated: false }).id;
  };
  const mine = domain(ours.id, 'example.uz');
  const foreign = domain(theirs.id, 'other.example.uz');
  const account = stores.dnsAccounts.create(ours.id, { name: 'Cloudflare', token: 'good', zones: ['example.uz'] });
  assert.ok(!JSON.stringify(stores.db.all('SELECT * FROM dns_accounts')).includes('good'), 'sealed');

  await dns.tick();
  assert.deepEqual(cf.writes, [], 'nothing moved, nothing is touched');

  stores.domains.setMovedFrom(mine, DEAD);
  stores.domains.setMovedFrom(foreign, DEAD);
  cf.state.down = true;
  assert.equal((await dns.follow()).size, 0);
  assert.deepEqual([stores.domains.get(mine)!.movedFrom, stores.domains.get(foreign)!.movedFrom], [DEAD, null], 'kept for the next try, unless nobody can ever answer');
  cf.state.down = false;
  stores.domains.setMovedFrom(foreign, DEAD);
  assert.deepEqual([...(await dns.follow())], ['example.uz']);
  assert.deepEqual([cf.at('example.uz'), cf.at('other.example.uz')], [[`A ${NEW} 1`], [`A ${DEAD} 1`]], 'the token of one team never serves the domain of another');
  assert.equal(stores.domains.get(mine)!.movedFrom, null);
  assert.deepEqual(checked, ['example.uz']);
  assert.equal(stores.db.scalar("SELECT COUNT(*) FROM audit_log WHERE action = 'domain.dns_moved'"), 1);

  // The panel's own domain, after another machine took over.
  stores.settings.updatePlatform({ platformDomain: 'panel.example.uz' });
  dns.panelMoved(DEAD);
  assert.deepEqual([...(await dns.follow())], ['example.uz', 'panel.example.uz'], 'with those an earlier run has moved');
  assert.deepEqual(cf.at('panel.example.uz'), [`A ${NEW} 1`]);

  // The server the application is on is the one it was to leave: it is back, and so is everything else.
  stores.domains.setMovedFrom(mine, NEW);
  const before = cf.writes.length;
  assert.deepEqual([...(await dns.follow())], ['panel.example.uz']);
  assert.deepEqual([stores.domains.get(mine)!.movedFrom, cf.writes.length], [null, before]);

  dns.client = () => {
    throw new Error('a token that cannot be read');
  };
  stores.domains.setMovedFrom(mine, DEAD);
  assert.ok(!(await dns.follow()).has('example.uz'), 'the applications have moved, so nothing may fail because of this');
  dns.client = (token) => cf.client(token);

  cf.state.down = true;
  assert.match((await dns.check(account)).error ?? '', /could not be reached/);
  assert.deepEqual(stores.dnsAccounts.get(account.id)!.zones, ['example.uz'], 'what it opened is still known');
  cf.state.down = false;
  assert.equal((await dns.check(account)).error, null);
  stores.db.close();
});
