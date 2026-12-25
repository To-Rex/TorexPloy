import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { stringify } from 'yaml';
import { AppError } from '../lib/errors.ts';
import { parseKubeconfig, refuseLocalAddress } from './config.ts';

const STRICT = { allowLocal: false };
const DAY_MS = 24 * 3_600_000;
const b64 = (text: string): string => Buffer.from(text).toString('base64');

interface Pair {
  cert: string;
  key: string;
}

/** A self-signed certificate from the openssl binary, once per lifetime; null on a machine without it. */
const pairs = new Map<number, Pair | null>();
function pair(days: number): Pair | null {
  if (!pairs.has(days)) {
    const dir = mkdtempSync(join(tmpdir(), 'ploy-kubeconfig-'));
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', String(days), '-subj', '/CN=system:admin'], { stdio: 'ignore' });
      pairs.set(days, { cert: readFileSync(join(dir, 'cert.pem'), 'utf8'), key: readFileSync(join(dir, 'key.pem'), 'utf8') });
    } catch {
      pairs.set(days, null);
    }
    rmSync(dir, { recursive: true, force: true });
  }
  return pairs.get(days) ?? null;
}

/** The certificate, or the test is skipped where there is no openssl to make one. */
function need(t: TestContext, days: number): Pair | null {
  const made = pair(days);
  if (made === null) t.skip('no openssl binary to make a certificate with');
  return made;
}

function jwt(claims: Record<string, unknown>): string {
  return [b64(JSON.stringify({ alg: 'RS256' })), Buffer.from(JSON.stringify(claims)).toString('base64url'), 'signature'].join('.');
}

/** A kubeconfig with one cluster, one user and one context; `cluster` and `user` are merged over a token sign-in. */
function kubeconfig(cluster: Record<string, unknown> = {}, user: Record<string, unknown> = { token: 'dop_v1_0123456789abcdef' }, top: Record<string, unknown> = {}): string {
  return stringify({
    apiVersion: 'v1',
    kind: 'Config',
    clusters: [{ name: 'c', cluster: { server: 'https://cluster.example.com:6443', ...cluster } }],
    users: [{ name: 'u', user }],
    contexts: [{ name: 'ctx', context: { cluster: 'c', user: 'u' } }],
    'current-context': 'ctx',
    ...top,
  });
}

function refusal(text: string, options = STRICT): AppError {
  try {
    parseKubeconfig(text, options);
  } catch (error) {
    assert.ok(error instanceof AppError, 'a refusal is an AppError');
    assert.equal(error.code, 'validation_failed');
    return error;
  }
  return assert.fail('the kubeconfig was accepted');
}

const reason = (text: string, options = STRICT): string | number | undefined => refusal(text, options).params?.reason;

test('a kubeconfig with a token becomes how to reach the cluster', () => {
  const { access, expiresAt } = parseKubeconfig(kubeconfig(), STRICT);
  assert.deepEqual(access, { server: 'https://cluster.example.com:6443', token: 'dop_v1_0123456789abcdef' });
  assert.equal(expiresAt, null);
});

test('the kubeconfig the access script prints is accepted, certificate authority included', (t) => {
  const made = need(t, 30);
  if (made === null) return;
  // The lines `KUBE_ACCESS_SCRIPT` prints, in its order.
  const text = [
    'apiVersion: v1',
    'kind: Config',
    'clusters:',
    '- name: torexploy',
    '  cluster:',
    '    server: https://203.0.113.7:6443',
    `    certificate-authority-data: ${b64(made.cert)}`,
    'contexts:',
    '- name: torexploy',
    '  context:',
    '    cluster: torexploy',
    '    user: torexploy',
    'current-context: torexploy',
    'users:',
    '- name: torexploy',
    '  user:',
    `    token: ${jwt({ iss: 'kubernetes/serviceaccount', sub: 'system:serviceaccount:kube-system:torexploy' })}`,
  ].join('\n');
  const { access, expiresAt } = parseKubeconfig(text, STRICT);
  assert.equal(access.server, 'https://203.0.113.7:6443');
  assert.equal(access.ca, made.cert);
  assert.match(access.token ?? '', /^[\w-]+\.[\w-]+\.signature$/);
  // A ServiceAccount token from a Secret has no `exp`.
  assert.equal(expiresAt, null);
});

test('a kubeconfig with a client certificate, as k3s writes it, carries the certificate, its key and when it ends', (t) => {
  const made = need(t, 30);
  if (made === null) return;
  const text = kubeconfig({ 'certificate-authority-data': b64(made.cert) }, { 'client-certificate-data': b64(made.cert), 'client-key-data': b64(made.key) });
  const { access, expiresAt } = parseKubeconfig(text, STRICT);
  assert.deepEqual(access, { server: 'https://cluster.example.com:6443', ca: made.cert, clientCert: made.cert, clientKey: made.key });
  assert.ok(expiresAt !== null);
  const left = Date.parse(expiresAt) - Date.now();
  assert.ok(left > 29 * DAY_MS && left <= 30 * DAY_MS, `the certificate ends in 30 days, got ${left} ms`);
  assert.equal(expiresAt, new Date(expiresAt).toISOString());
});

test('the current context decides which cluster and user are read, and a single context needs no naming', () => {
  const two = {
    clusters: [
      { name: 'one', cluster: { server: 'https://one.example.com' } },
      { name: 'two', cluster: { server: 'https://two.example.com' } },
    ],
    users: [
      { name: 'ann', user: { token: 'token-of-ann' } },
      { name: 'bob', user: { token: 'token-of-bob' } },
    ],
    contexts: [
      { name: 'first', context: { cluster: 'one', user: 'ann' } },
      { name: 'second', context: { cluster: 'two', user: 'bob' } },
    ],
  };
  assert.deepEqual(parseKubeconfig(stringify({ ...two, 'current-context': 'second' }), STRICT).access, { server: 'https://two.example.com', token: 'token-of-bob' });
  // Two contexts and none chosen: the platform does not guess.
  assert.equal(reason(stringify(two)), 'kubeconfig_invalid');
  assert.equal(reason(stringify({ ...two, 'current-context': 'third' })), 'kubeconfig_invalid');

  assert.equal(parseKubeconfig(kubeconfig({}, undefined, { 'current-context': undefined }), STRICT).access.server, 'https://cluster.example.com:6443');
  assert.equal(parseKubeconfig(kubeconfig({}, undefined, { 'current-context': '' }), STRICT).access.server, 'https://cluster.example.com:6443');
});

test('a path in the address is kept, and the TLS settings of the cluster are passed on', () => {
  const { access } = parseKubeconfig(kubeconfig({ server: 'https://rancher.example.com/k8s/clusters/c-m-abc123/', 'tls-server-name': 'kubernetes.default', 'insecure-skip-tls-verify': true }), STRICT);
  assert.deepEqual(access, { server: 'https://rancher.example.com/k8s/clusters/c-m-abc123', token: 'dop_v1_0123456789abcdef', insecure: true, servername: 'kubernetes.default' });
  assert.equal(parseKubeconfig(kubeconfig({ 'insecure-skip-tls-verify': false }), STRICT).access.insecure, undefined);
});

test('a token that says when it ends is believed, and one that ends within a day is refused', () => {
  const later = Math.floor(Date.now() / 1000) + 90 * 24 * 3600;
  assert.equal(parseKubeconfig(kubeconfig({}, { token: jwt({ exp: later }) }), STRICT).expiresAt, new Date(later * 1000).toISOString());

  const soon = Math.floor(Date.now() / 1000) + 3600;
  const error = refusal(kubeconfig({}, { token: jwt({ exp: soon }) }));
  assert.equal(error.params?.reason, 'kubeconfig_expiring');
  assert.equal(reason(kubeconfig({}, { token: jwt({ exp: Math.floor(Date.now() / 1000) - 60 }) })), 'kubeconfig_expiring');
  // Not a JWT, or one whose middle is not JSON: nothing is known about its end.
  assert.equal(parseKubeconfig(kubeconfig({}, { token: 'a.b.c' }), STRICT).expiresAt, null);
});

test('a client certificate that ends within a day is refused, and of two credentials the earlier end counts', (t) => {
  const short = need(t, 1);
  const long = need(t, 30);
  if (short === null || long === null) return;
  assert.equal(reason(kubeconfig({}, { 'client-certificate-data': b64(short.cert), 'client-key-data': b64(short.key) })), 'kubeconfig_expiring');

  const tokenEnd = Math.floor(Date.now() / 1000) + 5 * 24 * 3600;
  const both = parseKubeconfig(kubeconfig({}, { 'client-certificate-data': b64(long.cert), 'client-key-data': b64(long.key), token: jwt({ exp: tokenEnd }) }), STRICT);
  assert.equal(both.expiresAt, new Date(tokenEnd * 1000).toISOString());
  assert.equal(both.access.clientCert, long.cert);
});

test('a kubeconfig that signs in through a program is refused as such', () => {
  assert.equal(reason(kubeconfig({}, { exec: { apiVersion: 'client.authentication.k8s.io/v1beta1', command: 'aws', args: ['eks', 'get-token'] } })), 'kubeconfig_exec');
  assert.equal(reason(kubeconfig({}, { 'auth-provider': { name: 'oidc', config: {} } })), 'kubeconfig_exec');
  // Even next to a token: kubectl would run the program.
  assert.equal(reason(kubeconfig({}, { token: 'abc', exec: { command: 'gke-gcloud-auth-plugin' } })), 'kubeconfig_exec');
});

test('a kubeconfig that points at files is refused, unless the data is inline as well', (t) => {
  assert.equal(reason(kubeconfig({ 'certificate-authority': '/etc/kubernetes/pki/ca.crt' })), 'kubeconfig_files');
  assert.equal(reason(kubeconfig({}, { 'client-certificate': '/home/me/.minikube/client.crt', 'client-key': '/home/me/.minikube/client.key' })), 'kubeconfig_files');
  assert.equal(reason(kubeconfig({}, { 'client-certificate-data': 'eA==', 'client-key': '/home/me/client.key' })), 'kubeconfig_files');
  assert.equal(reason(kubeconfig({}, { tokenFile: '/var/run/secrets/token' })), 'kubeconfig_files');
  assert.equal(reason(kubeconfig({}, { token: 'abc', tokenFile: '/var/run/secrets/token' })), 'kubeconfig_files');

  const made = need(t, 30);
  if (made === null) return;
  const inline = kubeconfig({ 'certificate-authority': '/gone/ca.crt', 'certificate-authority-data': b64(made.cert) });
  assert.equal(parseKubeconfig(inline, STRICT).access.ca, made.cert);
});

test('an address the platform must not dial is refused', () => {
  const refused = [
    'http://cluster.example.com:6443',
    'ftp://cluster.example.com',
    'https://admin:hunter2@cluster.example.com',
    'https://cluster.example.com/?token=abc',
    'https://cluster.example.com/#part',
    'https://127.0.0.1:6443',
    'https://127.8.9.10:6443',
    'https://localhost:6443',
    'https://LocalHost.:6443',
    'https://k3s.localhost:6443',
    'https://[::1]:6443',
    'https://0.0.0.0:6443',
    'https://169.254.169.254',
    'https://[fe80::1]:6443',
    // Other spellings of the same machine.
    'https://2130706433:6443',
    'https://0x7f.1:6443',
    'https://[::ffff:127.0.0.1]:6443',
    'not an address',
  ];
  for (const server of refused) assert.equal(reason(kubeconfig({ server })), 'kubeconfig_address', server);
  assert.equal(reason(kubeconfig({ 'proxy-url': 'socks5://10.0.0.1:1080' })), 'kubeconfig_address');
  // Private networks are where clusters live.
  for (const server of ['https://10.0.0.5:6443', 'https://192.168.1.20:6443', 'https://[fd12::5]:6443', 'https://k3s.internal:6443']) {
    assert.equal(parseKubeconfig(kubeconfig({ server }), STRICT).access.server, server);
  }
});

test('with local addresses allowed, this machine and plain http are accepted', () => {
  const local = { allowLocal: true };
  assert.equal(parseKubeconfig(kubeconfig({ server: 'http://127.0.0.1:38291' }), local).access.server, 'http://127.0.0.1:38291');
  assert.equal(parseKubeconfig(kubeconfig({ server: 'https://localhost:6443' }), local).access.server, 'https://localhost:6443');
  // What is wrong with an address for another reason stays wrong.
  assert.equal(reason(kubeconfig({ server: 'https://admin:hunter2@127.0.0.1:6443' }), local), 'kubeconfig_address');
  assert.equal(reason(kubeconfig({ server: 'http://127.0.0.1:6443', 'proxy-url': 'http://proxy:3128' }), local), 'kubeconfig_address');
});

test('anything else that cannot be used is invalid', (t) => {
  const invalid: [string, string][] = [
    ['not YAML', 'clusters: [\n  - {name: "unterminated'],
    ['a word', 'hello'],
    ['a list', '- a\n- b'],
    ['nothing', ''],
    ['no clusters', stringify({ users: [{ name: 'u', user: { token: 'abc' } }], contexts: [{ name: 'ctx', context: { cluster: 'c', user: 'u' } }] })],
    ['a context for a cluster that is not there', kubeconfig({}, undefined, { contexts: [{ name: 'ctx', context: { cluster: 'elsewhere', user: 'u' } }] })],
    ['a context without a user', kubeconfig({}, undefined, { contexts: [{ name: 'ctx', context: { cluster: 'c' } }] })],
    ['no address', kubeconfig({ server: undefined })],
    ['no credentials', kubeconfig({}, {})],
    ['a password', kubeconfig({}, { username: 'admin', password: 'hunter2' })],
    ['a key without its certificate', kubeconfig({}, { 'client-key-data': b64('-----BEGIN PRIVATE KEY-----\n') })],
    ['a certificate that is not one', kubeconfig({}, { 'client-certificate-data': b64('nope'), 'client-key-data': b64('nope') })],
    ['an authority that is not a certificate', kubeconfig({ 'certificate-authority-data': b64('nope') })],
    ['a token that would be two headers', kubeconfig({}, { token: 'abc\r\nX-Remote-User: admin' })],
    ['a token that is not text', kubeconfig({}, { token: 12345 })],
    ['a server name that is not text', kubeconfig({ 'tls-server-name': ['a'] })],
    ['more than 256 KiB', `${kubeconfig()}\n# ${'x'.repeat(256 * 1024)}`],
  ];
  for (const [what, text] of invalid) assert.equal(reason(text), 'kubeconfig_invalid', what);

  const made = need(t, 30);
  const other = need(t, 1);
  if (made === null || other === null) return;
  // A key that belongs to another certificate.
  assert.equal(reason(kubeconfig({}, { 'client-certificate-data': b64(made.cert), 'client-key-data': b64(other.key) })), 'kubeconfig_invalid');
});

test('a refusal never repeats what was in the kubeconfig', () => {
  const secret = 'sk-live-do-not-print-me';
  const texts = [
    `clusters:\n  - name: c\n    cluster: {server: "https://x", token: ${secret}\n  broken: [`,
    kubeconfig({ server: `https://user:${secret}@cluster.example.com` }),
    kubeconfig({}, { token: `${secret}\nsecond line` }),
    kubeconfig({}, { 'client-certificate-data': b64(secret), 'client-key-data': b64(secret) }),
    kubeconfig({}, { exec: { command: 'sh', args: ['-c', secret] } }),
  ];
  const seen = new Set<string>();
  for (const text of texts) {
    const error = refusal(text);
    assert.ok(!error.message.includes(secret), error.message);
    assert.equal(error.cause, undefined);
    assert.equal(JSON.stringify(error.params).includes(secret), false);
    seen.add(error.message);
  }
  // One fixed sentence per reason.
  assert.equal(refusal(kubeconfig({}, { exec: { command: 'a' } })).message, refusal(kubeconfig({}, { exec: { command: 'b' } })).message);
  assert.ok(seen.size >= 3);
});

test('a tag the parser does not know is read without a warning on the panel\'s own output', async () => {
  const warnings: string[] = [];
  const listen = (warning: Error): void => void warnings.push(warning.name);
  process.on('warning', listen);
  try {
    assert.equal(parseKubeconfig(kubeconfig().replace('token: ', 'token: !vault '), STRICT).access.token, 'dop_v1_0123456789abcdef');
    // A warning arrives on the next turn of the loop.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(warnings.filter((name) => name === 'YAMLWarning'), []);
  } finally {
    process.off('warning', listen);
  }
});

test('a name that resolves to this machine is refused before connecting, a private address is not', async () => {
  const to = (address: string) => async () => [{ address }];
  await assert.rejects(refuseLocalAddress('https://cluster.example.com:6443', to('127.0.0.1')), (error: unknown) => error instanceof AppError && error.params?.reason === 'kubeconfig_address');
  await assert.rejects(refuseLocalAddress('https://cluster.example.com', to('169.254.169.254')), AppError);
  await refuseLocalAddress('https://cluster.example.com', to('10.0.0.5'));
  // An address was judged when the kubeconfig was read; a name that resolves to nothing fails as unreachable later.
  await refuseLocalAddress('https://10.0.0.5:6443', to('127.0.0.1'));
  await refuseLocalAddress('https://cluster.example.com', async () => Promise.reject(new Error('ENOTFOUND')));
});
