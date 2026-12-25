import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCaddyConfig, type ProxyRoute } from './caddy.ts';

/** A real Caddy binary, when available (`PLOY_TEST_CADDY` or PATH). */
function caddyBinary(): string | null {
  const candidates = [process.env.PLOY_TEST_CADDY, 'caddy'].filter((value): value is string => value !== undefined);
  for (const candidate of candidates) {
    if (spawnSync(candidate, ['version']).status === 0) return candidate;
  }
  return null;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createNetServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address !== null ? address.port : 0));
    });
  });
}

function upstream(name: string): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/plain');
      res.end(`${name} ${req.headers['x-forwarded-host'] ?? ''} ${req.url}`);
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, port: typeof address === 'object' && address !== null ? address.port : 0 });
    });
  });
}

/** `fetch` refuses to override Host, so virtual-host routing needs node:http. */
function get(port: number, host: string, path = '/some/path?q=1'): Promise<{ status: number; body: string; location: string | null }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers: { host }, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, location: res.headers.location ?? null }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('generated config is deterministic and routes HTTPS hosts through explicit redirects', () => {
  const routes = [
    { host: 'b.example.com', https: true, upstreams: ['ploy-b-1:3000'], label: 'B' },
    { host: 'a.example.com', https: false, upstreams: [], label: 'A' },
  ];
  const first = buildCaddyConfig({ acmeEmail: 'ops@example.com', routes });
  const second = buildCaddyConfig({ acmeEmail: 'ops@example.com', routes: [...routes].reverse() });
  assert.equal(JSON.stringify(first), JSON.stringify(second));

  const servers = (first.apps as { http: { servers: Record<string, { routes: { match?: { host: string[] }[]; handle: { handler: string; status_code?: number }[] }[] }> } }).http.servers;
  assert.deepEqual(servers.http!.routes[0]!.match, [{ host: ['b.example.com'] }]);
  assert.equal(servers.http!.routes[0]!.handle[0]!.status_code, 308);
  assert.equal(servers.http!.routes[1]!.handle[0]!.status_code, 503, 'an app without upstreams gets the unavailable page');
  assert.ok(servers.https, 'https server exists when a host wants TLS');
  // Let's Encrypt first, ZeroSSL when it cannot issue: the pair Caddy uses by default.
  assert.deepEqual((first.apps as { tls: unknown }).tls, {
    automation: {
      policies: [
        {
          subjects: ['b.example.com'],
          issuers: [
            { module: 'acme', email: 'ops@example.com' },
            { module: 'acme', ca: 'https://acme.zerossl.com/v2/DV90', email: 'ops@example.com' },
          ],
        },
      ],
    },
  });
});

test('names under a wildcard DNS service ask ZeroSSL first; without an email the issuers are left to Caddy', () => {
  type Tls = { automation: { policies: { subjects: string[]; issuers: { module: string; ca?: string; email: string }[] }[] } };
  const routes = [
    { host: 'deploy.example.uz', https: true, upstreams: ['ploy-control:3000'], label: 'TorexPloy' },
    { host: '203-0-113-7.sslip.io', https: true, upstreams: ['ploy-control:3000'], label: 'TorexPloy' },
    { host: 'shop-ab12cd.203-0-113-7.SSLIP.io', https: true, upstreams: ['shop:3000'], label: 'Shop' },
    { host: 'api.203-0-113-7.nip.io', https: true, upstreams: ['api:8080'], label: 'API' },
    // Plain HTTP: no certificate, so not in any policy.
    { host: 'blog-ef34gh.203-0-113-7.sslip.io', https: false, upstreams: ['blog:2368'], label: 'Blog' },
    // The suffix must be a suffix: these are ordinary domains.
    { host: 'sslip.io.example.uz', https: true, upstreams: ['x:1'], label: 'X' },
    { host: 'notsslip.io', https: true, upstreams: ['y:1'], label: 'Y' },
  ];
  const tls = (buildCaddyConfig({ acmeEmail: 'ops@example.uz', routes }).apps as { tls: Tls }).tls;
  const letsEncrypt = { module: 'acme', email: 'ops@example.uz' };
  const zeroSsl = { module: 'acme', ca: 'https://acme.zerossl.com/v2/DV90', email: 'ops@example.uz' };
  assert.deepEqual(tls.automation.policies, [
    { subjects: ['deploy.example.uz', 'notsslip.io', 'sslip.io.example.uz'], issuers: [letsEncrypt, zeroSsl] },
    // All of sslip.io shares one Let's Encrypt quota, so the authority without that limit goes first.
    { subjects: ['203-0-113-7.sslip.io', 'api.203-0-113-7.nip.io', 'shop-ab12cd.203-0-113-7.SSLIP.io'], issuers: [zeroSsl, letsEncrypt] },
  ]);
  // Every HTTPS host is in exactly one policy.
  const subjects = tls.automation.policies.flatMap((policy) => policy.subjects);
  assert.equal(new Set(subjects).size, subjects.length);
  assert.equal(subjects.length, routes.filter((route) => route.https).length);

  // Only wildcard names: one policy. No HTTPS at all, or no email: no TLS app, as before.
  const only = (buildCaddyConfig({ acmeEmail: 'ops@example.uz', routes: [routes[1]!] }).apps as { tls: Tls }).tls;
  assert.deepEqual(only.automation.policies, [{ subjects: ['203-0-113-7.sslip.io'], issuers: [zeroSsl, letsEncrypt] }]);
  assert.equal((buildCaddyConfig({ acmeEmail: null, routes }).apps as { tls?: unknown }).tls, undefined);
  assert.equal((buildCaddyConfig({ acmeEmail: 'ops@example.uz', routes: [routes[4]!] }).apps as { tls?: unknown }).tls, undefined);
});

test('real Caddy accepts the generated config and routes, balances and hot-reloads traffic', async (t) => {
  const binary = caddyBinary();
  if (binary === null) {
    t.skip('caddy binary not available (set PLOY_TEST_CADDY)');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'ploy-caddy-'));
  const one = await upstream('one');
  const two = await upstream('two');
  const [httpPort, httpsPort, adminPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const configPath = join(dir, 'caddy.json');

  const write = (upstreams: string[]): void => {
    const config = buildCaddyConfig({
      acmeEmail: null,
      httpPort,
      httpsPort,
      routes: [
        { host: 'app.test', https: false, upstreams, label: 'App' },
        { host: 'down.test', https: false, upstreams: [], label: 'Down' },
      ],
    });
    (config.admin as { listen: string }).listen = `localhost:${adminPort}`;
    (config.admin as { config: { persist: boolean } }).config.persist = false;
    writeFileSync(configPath, JSON.stringify(config));
  };

  // The full HTTPS config must also pass Caddy's own validation (no ACME traffic is made by validate).
  const httpsConfig = buildCaddyConfig({
    acmeEmail: 'ops@example.com',
    routes: [
      { host: 'secure.example.com', https: true, upstreams: ['ploy-x-1:8080'], label: 'X' },
      // Both issuer orders (own domain, wildcard DNS name) go through validation.
      { host: '203-0-113-7.sslip.io', https: true, upstreams: ['ploy-control:3000'], label: 'TorexPloy' },
    ],
  });
  writeFileSync(join(dir, 'https.json'), JSON.stringify(httpsConfig));
  const validation = spawnSync(binary, ['validate', '--config', join(dir, 'https.json')], { encoding: 'utf8' });
  assert.equal(validation.status, 0, validation.stderr);

  write([`127.0.0.1:${one.port}`, `127.0.0.1:${two.port}`]);
  const caddy = spawn(binary, ['run', '--config', configPath], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir } });
  let stderr = '';
  caddy.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  try {
    let ready = false;
    for (let attempt = 0; attempt < 50 && !ready; attempt += 1) {
      try {
        await get(httpPort, 'app.test');
        ready = true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(ready, `caddy did not start: ${stderr}`);

    const bodies = new Set<string>();
    for (let i = 0; i < 6; i += 1) {
      const response = await get(httpPort, 'app.test');
      assert.equal(response.status, 200);
      bodies.add(response.body.split(' ')[0]!);
    }
    assert.deepEqual([...bodies].sort(), ['one', 'two'], 'round robin reaches both replicas');

    const down = await get(httpPort, 'down.test');
    assert.equal(down.status, 503);
    assert.match(down.body, /Down is not running/);

    const unknown = await get(httpPort, 'nobody.test');
    assert.equal(unknown.status, 404);

    // Zero-downtime switch: reload with only the second replica, as the deploy pipeline does.
    write([`127.0.0.1:${two.port}`]);
    const reload = spawnSync(binary, ['reload', '--config', configPath, '--address', `localhost:${adminPort}`, '--force'], { encoding: 'utf8' });
    assert.equal(reload.status, 0, reload.stderr);
    for (let i = 0; i < 4; i += 1) {
      assert.match((await get(httpPort, 'app.test')).body, /^two /);
    }

    // An invalid config is rejected by reload and the running config keeps serving.
    writeFileSync(configPath, '{"apps":{"http":{"servers":{"x":{"listen":["not-an-address"]}}}}}');
    const bad = spawnSync(binary, ['reload', '--config', configPath, '--address', `localhost:${adminPort}`, '--force'], { encoding: 'utf8' });
    assert.notEqual(bad.status, 0);
    assert.match((await get(httpPort, 'app.test')).body, /^two /);
  } finally {
    caddy.kill('SIGTERM');
    one.server.close();
    two.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('path prefixes are ordered most-specific first, and redirect routes keep path and query', () => {
  const config = buildCaddyConfig({
    acmeEmail: 'ops@example.com',
    routes: [
      { host: 'shop.example.uz', https: true, upstreams: ['web:3000'], label: 'Web' },
      { host: 'shop.example.uz', path: '/api', stripPath: true, https: true, upstreams: ['api:8080'], label: 'API' },
      { host: 'www.shop.example.uz', https: true, upstreams: [], label: 'Web', redirectTo: 'https://shop.example.uz' },
    ],
  });
  const https = (config.apps as { http: { servers: { https: { routes: { match?: Record<string, string[]>[]; handle: Record<string, unknown>[] }[] } } } }).http.servers.https;
  assert.deepEqual(https.routes[0]!.match, [{ host: ['shop.example.uz'], path: ['/api', '/api/*'] }], '/api is matched before the catch-all /');
  assert.deepEqual(https.routes[0]!.handle[1], { handler: 'rewrite', strip_path_prefix: '/api' });
  assert.deepEqual(https.routes[1]!.match, [{ host: ['shop.example.uz'] }]);
  assert.deepEqual(https.routes[2]!.handle[1], { handler: 'static_response', status_code: 308, headers: { Location: ['https://shop.example.uz{http.request.uri}'] } });
  const subjects = (config.apps as { tls: { automation: { policies: { subjects: string[] }[] } } }).tls.automation.policies[0]!.subjects;
  assert.deepEqual(subjects, ['shop.example.uz', 'www.shop.example.uz'], 'one certificate per host, however many paths');
});

test('real Caddy routes path prefixes, strips them, and redirects with path and query intact', async (t) => {
  const binary = caddyBinary();
  if (binary === null) {
    t.skip('caddy binary not available (set PLOY_TEST_CADDY)');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'ploy-caddy-paths-'));
  const web = await upstream('web');
  const api = await upstream('api');
  const docs = await upstream('docs');
  const [httpPort, httpsPort, adminPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const config = buildCaddyConfig({
    acmeEmail: null,
    httpPort,
    httpsPort,
    routes: [
      { host: 'shop.test', https: false, upstreams: [`127.0.0.1:${web.port}`], label: 'Web' },
      { host: 'shop.test', path: '/api', stripPath: true, https: false, upstreams: [`127.0.0.1:${api.port}`], label: 'API' },
      { host: 'shop.test', path: '/docs', https: false, upstreams: [`127.0.0.1:${docs.port}`], label: 'Docs' },
      { host: 'www.shop.test', https: false, upstreams: [], label: 'Web', redirectTo: 'http://shop.test' },
    ],
  });
  (config.admin as { listen: string }).listen = `localhost:${adminPort}`;
  (config.admin as { config: { persist: boolean } }).config.persist = false;
  const configPath = join(dir, 'caddy.json');
  writeFileSync(configPath, JSON.stringify(config));
  const caddy = spawn(binary, ['run', '--config', configPath], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir } });
  let stderr = '';
  caddy.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 50 && !ready; attempt += 1) {
      try {
        await get(httpPort, 'shop.test', '/');
        ready = true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    assert.ok(ready, `caddy did not start: ${stderr}`);

    assert.match((await get(httpPort, 'shop.test', '/')).body, /^web shop\.test \/$/);
    assert.match((await get(httpPort, 'shop.test', '/api/users?page=2')).body, /^api shop\.test \/users\?page=2$/, 'the /api prefix is stripped');
    assert.match((await get(httpPort, 'shop.test', '/api')).body, /^api /, 'the bare prefix matches too');
    assert.match((await get(httpPort, 'shop.test', '/apiary')).body, /^web /, '/apiary is not under /api');
    assert.match((await get(httpPort, 'shop.test', '/docs/intro')).body, /^docs shop\.test \/docs\/intro$/, 'without strip the prefix is kept');

    const redirect = await get(httpPort, 'www.shop.test', '/cart?item=7');
    assert.equal(redirect.status, 308);
    assert.equal(redirect.location, 'http://shop.test/cart?item=7');
  } finally {
    caddy.kill('SIGTERM');
    web.server.close();
    api.server.close();
    docs.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Every kind of route the generator knows: replicas, a stripped path, a redirect, a streamed upstream, no upstream, a wildcard DNS name. */
const EVERY_ROUTE: ProxyRoute[] = [
  { host: 'shop.example.uz', https: true, upstreams: ['ploy-shop-1:3000', 'ploy-shop-2:3000'], label: 'Shop' },
  { host: 'shop.example.uz', path: '/api', stripPath: true, https: true, upstreams: ['ploy-api-1:8080'], label: 'API' },
  { host: 'www.example.uz', https: true, upstreams: [], label: 'Shop', redirectTo: 'https://shop.example.uz' },
  { host: 'files.example.uz', https: false, upstreams: ['ploy-db-files:8333'], label: 'Files', stream: true },
  { host: 'idle-ab12cd.203-0-113-7.sslip.io', https: false, upstreams: [], label: 'Idle <b>' },
  { host: 'api.203-0-113-7.sslip.io', https: true, upstreams: ['api:8080'], label: 'API' },
];

test('a caller that sets neither flag gets the config it got before the flags existed, byte for byte', () => {
  const render = (flags: { http3?: boolean; passiveHealth?: boolean }): string => JSON.stringify(buildCaddyConfig({ acmeEmail: 'ops@example.uz', routes: EVERY_ROUTE, ...flags }), null, 2);
  // The hash of what the generator made of these routes in release 0.20.0, the last one without the flags.
  assert.equal(createHash('sha256').update(render({})).digest('hex'), '3e97694a13f0c7bf3901b7908642772327610d64190886299fefdfabe04855bd');
  assert.equal(render({}).length, 15340);
  assert.equal(render({ http3: true, passiveHealth: true }), render({}));
});

test('a cluster config has no HTTP/3 and no passive health checks, keeps the retries, and differs in nothing else', () => {
  const input = { acmeEmail: 'ops@example.uz', routes: EVERY_ROUTE };
  const today = buildCaddyConfig(input);
  const cluster = buildCaddyConfig({ ...input, http3: false, passiveHealth: false });
  const text = JSON.stringify(cluster);
  assert.equal(text.includes('health_checks'), false);
  assert.equal(text.includes('h3'), false);
  assert.equal(text.split('"retries":2').length - 1, 4, 'every proxied route still retries');

  // Taking exactly those two things out of today's config gives the cluster's.
  const without = (drop: { http3: boolean; passiveHealth: boolean }): unknown =>
    JSON.parse(JSON.stringify(today), (key, value: unknown) => (drop.passiveHealth && key === 'health_checks' ? undefined : drop.http3 && key === 'protocols' ? ['h1', 'h2'] : value));
  assert.deepEqual(cluster, without({ http3: true, passiveHealth: true }));
  // Each flag does its own thing only.
  assert.deepEqual(buildCaddyConfig({ ...input, http3: false }), without({ http3: true, passiveHealth: false }));
  assert.deepEqual(buildCaddyConfig({ ...input, passiveHealth: false }), without({ http3: false, passiveHealth: true }));
});

test('real Caddy accepts a cluster config', (t) => {
  const binary = caddyBinary();
  if (binary === null) {
    t.skip('caddy binary not available (set PLOY_TEST_CADDY)');
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'ploy-caddy-'));
  try {
    writeFileSync(join(dir, 'cluster.json'), JSON.stringify(buildCaddyConfig({ acmeEmail: 'ops@example.uz', routes: EVERY_ROUTE, http3: false, passiveHealth: false })));
    const validation = spawnSync(binary, ['validate', '--config', join(dir, 'cluster.json')], { encoding: 'utf8', env: { ...process.env, HOME: dir, XDG_DATA_HOME: dir, XDG_CONFIG_HOME: dir } });
    assert.equal(validation.status, 0, validation.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
