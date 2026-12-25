/**
 * Several sessions to one server at a time: a check, a connection being dropped and the one that replaces it.
 * And clusters: one dialled by its kubeconfig, one reached through ssh on the machine k3s runs on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { createServer as createTlsServer } from 'node:tls';
import { startFakeCluster } from '../kube/fake.fixture.ts';
import { ANNOTATION_INSTALLATION, ANNOTATION_SERVER, SYSTEM_NAMESPACE } from '../kube/names.ts';
import { AppError } from '../lib/errors.ts';
import { createContext } from '../main.ts';

async function withServer() {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-cn-'));
  process.env.PLOY_RUN_DIR = join(dir, 'r');
  const ctx = await createContext({ dataDir: join(dir, 'data'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const team = ctx.stores.teams.create('Acme');
  // Port 9 on this machine: nothing answers there, and nothing has to.
  const server = ctx.stores.servers.createSsh({ teamId: team.id, name: 'far', host: '127.0.0.1', port: 9, username: 'root', sealedPrivateKey: ctx.secrets.seal('KEY', 'ssh'), publicKey: 'ssh-ed25519 AAAA', hostKey: '127.0.0.1 ssh-ed25519 AAAA', hostKeyFingerprint: 'SHA256:x' });
  return { ctx, server };
}

test('closing one session to a server leaves the others their key, their host key and their socket', async () => {
  const { ctx, server } = await withServer();
  const opened = ctx.connections.sessionFor(server);
  const check = ctx.connections.sessionFor(server);
  check.dispose();
  assert.equal(readFileSync(opened.keyPath, 'utf8'), 'KEY\n');
  assert.match(readFileSync(opened.knownHostsPath, 'utf8'), /ssh-ed25519/);
  opened.dispose();
  assert.ok(!existsSync(dirname(opened.keyPath)), 'the key does not stay on disk');

  // A connection opened while the previous one is still being taken down.
  await ctx.connections.docker(server.id);
  const [, docker] = await Promise.all([ctx.connections.invalidate(server.id), ctx.connections.docker(server.id)]);
  assert.ok(existsSync(docker.socketPath), 'the new tunnel still listens');
  await ctx.connections.closeAll();
  assert.ok(!existsSync(docker.socketPath));
  ctx.stores.db.close();
});

test('a server that stays offline is tried over a new connection every time', async () => {
  const { ctx, server } = await withServer();
  ctx.stores.servers.setStatus(server.id, 'offline', null);
  const before = await ctx.connections.docker(server.id);
  await ctx.servers.refresh();
  assert.equal(ctx.stores.servers.get(server.id)?.status, 'offline');
  assert.notEqual(await ctx.connections.docker(server.id), before);
  await ctx.connections.closeAll();
  ctx.stores.db.close();
});

const refused = (code: string, reason: string) => (error: unknown) => error instanceof AppError && error.code === code && error.params?.reason === reason;
const b64 = (text: string): string => Buffer.from(text).toString('base64');

function kubeconfig(server: string, cluster: string[] = [], user: string[] = ['    token: test-token']): string {
  return ['apiVersion: v1', 'kind: Config', 'clusters:', '- name: c', '  cluster:', `    server: ${server}`, ...cluster, 'contexts:', '- name: c', '  context: { cluster: c, user: u }', 'current-context: c', 'users:', '- name: u', '  user:', ...user, ''].join('\n');
}

test('a cluster added by its kubeconfig is dialled once, checked for its owner on opening and has neither Docker nor a shell', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-cn-'));
  process.env.PLOY_RUN_DIR = join(dir, 'r');
  const ctx = await createContext({ dataDir: join(dir, 'data'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error', kubeAllowLocal: true });
  const fake = await startFakeCluster({ tickMs: 0 });
  try {
    const { connections, stores, secrets } = ctx;
    const team = stores.teams.create('Acme');
    const server = stores.servers.createKube({ teamId: team.id, name: 'cluster', sealedKubeconfig: secrets.seal(kubeconfig(fake.url), 'kube') });
    const checks = (): number => fake.calls.filter((call) => call.path === `/api/v1/namespaces/${SYSTEM_NAMESPACE}`).length;

    const client = await connections.kube(server.id);
    assert.equal((await client.request<{ gitVersion: string }>('GET', '/version')).gitVersion, 'v1.37.4+k3s1');
    assert.equal(fake.calls.at(-1)?.headers.authorization, 'Bearer test-token');
    assert.equal(await connections.kube(server.id), client, 'kept');
    assert.equal(checks(), 1, 'the owner is looked up when the client is opened, not at every use');
    await connections.invalidate(server.id);
    assert.notEqual(await connections.kube(server.id), client, 'dropped by invalidate');
    assert.equal(checks(), 2);

    // What only a machine with Docker can do.
    await assert.rejects(connections.docker(server.id), refused('bad_request', 'not_docker'));
    await assert.rejects(connections.shell(server.id, 'true'), refused('bad_request', 'kubernetes'));
    await assert.rejects(connections.shellWithInput(server.id, 'cat', 'x'), refused('bad_request', 'kubernetes'));
    assert.throws(() => connections.sessionFor(server), /not reachable over SSH/);
    const local = stores.servers.ensureLocal('main');
    await assert.rejects(connections.kube(local.id), refused('bad_request', 'kubernetes'));

    // Somebody else's cluster: refused, and asked again every time, so it opens as soon as the mark is this row's.
    await connections.invalidate(server.id);
    const mark = fake.put({ kind: 'Namespace', metadata: { name: SYSTEM_NAMESPACE, annotations: { [ANNOTATION_INSTALLATION]: 'another-panel', [ANNOTATION_SERVER]: 'srv_theirs' } } });
    await assert.rejects(connections.kube(server.id), refused('conflict', 'kube_other_panel'));
    await assert.rejects(connections.kube(server.id), refused('conflict', 'kube_other_panel'));
    assert.equal(checks(), 4, 'a refusal is not kept');
    // Taking it over opens it without asking.
    const unchecked = await connections.kube(server.id, false);
    assert.equal(checks(), 4);
    assert.equal((await unchecked.request<{ gitVersion: string }>('GET', '/version')).gitVersion, 'v1.37.4+k3s1');
    await connections.invalidate(server.id);
    // Another row of this very panel holds it, for as long as that row exists.
    const other = stores.servers.createKube({ teamId: team.id, name: 'first', sealedKubeconfig: secrets.seal(kubeconfig(fake.url), 'kube') });
    mark.metadata.annotations = { [ANNOTATION_INSTALLATION]: readFileSync(join(dir, 'data', 'installation'), 'utf8').trim(), [ANNOTATION_SERVER]: other.id };
    await assert.rejects(connections.kube(server.id), refused('conflict', 'kube_in_use'));
    await connections.kube(other.id);
    stores.servers.delete(other.id);
    await connections.kube(server.id);

    await connections.closeAll();
    assert.notEqual(await connections.kube(server.id), client);
  } finally {
    await ctx.connections.closeAll();
    await fake.close();
    ctx.stores.db.close();
  }
});

test('k3s on a machine of the panel\'s is reached through ssh: the API over a tunnel, commands over the same session', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-cn-'));
  let cert: string;
  let key: string;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '300', '-subj', '/CN=k3s.test'], { stdio: 'ignore' });
    cert = readFileSync(join(dir, 'cert.pem'), 'utf8');
    key = readFileSync(join(dir, 'key.pem'), 'utf8');
  } catch {
    return t.skip('no openssl binary to make a certificate with');
  }
  process.env.PLOY_RUN_DIR = join(dir, 'r');
  const ctx = await createContext({ dataDir: join(dir, 'data'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const fake = await startFakeCluster({ tickMs: 0 });
  // k3s serves TLS on the machine and wants a client certificate; the fake speaks plain HTTP behind it.
  const shown: boolean[] = [];
  const front = createTlsServer({ cert, key, ca: cert, requestCert: true, rejectUnauthorized: false }, (socket) => {
    shown.push(socket.authorized);
    const upstream = connect(Number(new URL(fake.url).port), '127.0.0.1');
    socket.pipe(upstream).pipe(socket);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
  });
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
  // A stand-in `ssh`: `-W` ends at the machine's API, a command is run here.
  const bin = join(dir, 'bin');
  execFileSync('mkdir', [bin]);
  writeFileSync(join(dir, 'mode'), String((front.address() as AddressInfo).port));
  writeFileSync(
    join(bin, 'ssh'),
    `#!/usr/bin/env node
const { readFileSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { connect } = require('node:net');
const args = process.argv.slice(2);
if (args.includes('-O')) process.exit(0);
const mode = readFileSync(${JSON.stringify(join(dir, 'mode'))}, 'utf8').trim();
if (!args.includes('-W')) {
  const done = spawnSync('/bin/sh', ['-c', args[args.indexOf('--') + 1]], { stdio: 'inherit' });
  process.exit(done.status ?? 1);
} else if (mode === 'disabled') {
  process.stderr.write(args.includes('ControlPath=none') ? 'channel 0: open failed: administratively prohibited: open failed\\nstdio forwarding failed\\n' : 'Stdio forwarding request failed: Session open refused by peer\\n');
  process.exit(255);
} else {
  const socket = connect(Number(mode), '127.0.0.1');
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.on('close', () => process.exit(0));
  socket.on('error', () => process.exit(255));
}
`,
  );
  chmodSync(join(bin, 'ssh'), 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = [bin, previousPath].join(delimiter);
  try {
    const { connections, stores, secrets } = ctx;
    const team = stores.teams.create('Acme');
    const machine = { teamId: team.id, host: '192.0.2.7', port: 22, username: 'root', sealedPrivateKey: secrets.seal('KEY', 'ssh'), publicKey: 'ssh-ed25519 AAAA' };
    // As k3s writes it: the machine's own address, which only the tunnel makes reachable.
    const config = kubeconfig('https://127.0.0.1:6443', [`    certificate-authority-data: ${b64(cert)}`, '    tls-server-name: k3s.test'], [`    client-certificate-data: ${b64(cert)}`, `    client-key-data: ${b64(key)}`]);

    // Not verified yet: no host key, or no kubeconfig read from the machine.
    const fresh = stores.servers.createK3s({ ...machine, name: 'fresh' });
    await assert.rejects(connections.kube(fresh.id), (error: unknown) => error instanceof AppError && error.code === 'server_unreachable');
    const session = connections.sessionFor(fresh);
    assert.equal(readFileSync(session.keyPath, 'utf8'), 'KEY\n', 'a k3s row has a machine to sign in to');
    session.dispose();

    const server = stores.servers.createK3s({ ...machine, name: 'k3s', hostKey: '192.0.2.7 ssh-ed25519 AAAA', hostKeyFingerprint: 'SHA256:x' });
    await assert.rejects(connections.kube(server.id), (error: unknown) => error instanceof AppError && error.code === 'server_unreachable');
    stores.servers.setKubeconfig(server.id, secrets.seal(config, 'kube'));

    const client = await connections.kube(server.id);
    assert.equal((await client.request<{ gitVersion: string }>('GET', '/version')).gitVersion, 'v1.37.4+k3s1');
    assert.ok(shown.length > 0 && shown.every((authorized) => authorized), 'the client certificate of the kubeconfig is shown');
    assert.equal(await connections.kube(server.id), client);
    assert.equal((await connections.shell(server.id, 'echo on the machine'))?.stdout, 'on the machine\n');
    assert.equal((await connections.shellWithInput(server.id, 'cat', 'fed'))?.stdout, 'fed');
    await assert.rejects(connections.docker(server.id), refused('bad_request', 'not_docker'));

    const sessions = (): string[] => readdirSync(join(dir, 'r')).filter((name) => name.startsWith('ssh-'));
    assert.equal(sessions().length, 1, 'one session carries the tunnel and the commands');
    await connections.invalidate(server.id);
    assert.deepEqual(sessions(), [], 'the session goes with the connection');
    await assert.rejects(client.request('GET', '/version', { timeoutMs: 2_000 }), 'and the tunnel with it');

    // sshd that forbids forwarding: said so, and nothing is left behind.
    writeFileSync(join(dir, 'mode'), 'disabled');
    await assert.rejects(connections.kube(server.id), (error: unknown) => refused('server_unreachable', 'ssh_forwarding_disabled')(error) && /AllowTcpForwarding/.test((error as Error).message));
    assert.deepEqual(sessions(), []);
  } finally {
    process.env.PATH = previousPath;
    await ctx.connections.closeAll();
    front.close();
    await fake.close();
    ctx.stores.db.close();
  }
});
