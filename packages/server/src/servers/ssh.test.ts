/**
 * SSH credentials: pasted keys are normalized (passphrase stripped, public key
 * derived), password sessions hand the secret to ssh through an askpass helper,
 * and the authorized_keys installer is idempotent. And the tunnel to the
 * Kubernetes API of a k3s machine.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLogger } from '../lib/logger.ts';
import { runProcess } from '../lib/process.ts';
import { describeSshFailure, importPrivateKey, INSTALL_KEY_COMMAND, KubeTunnel, sshFailureReason, SshKeyError, SshSession } from './ssh.ts';

const logger = createLogger({ level: 'error', json: true, write: () => {} });

async function keygen(dir: string, name: string, args: string[]): Promise<{ privateKey: string; publicKey: string }> {
  const path = join(dir, name);
  const result = await runProcess('ssh-keygen', ['-q', '-f', path, ...args], { timeoutMs: 30_000 });
  assert.equal(result.code, 0, result.stderr);
  return { privateKey: readFileSync(path, 'utf8'), publicKey: readFileSync(`${path}.pub`, 'utf8').trim() };
}

/** "ssh-ed25519 AAAA… comment" → "ssh-ed25519 AAAA…": comments differ between tools. */
const keyBody = (publicKey: string): string => publicKey.split(/\s+/).slice(0, 2).join(' ');

test('importPrivateKey takes OpenSSH and PEM keys, unlocks a passphrase and refuses what it cannot read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-ssh-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  try {
    const plain = await keygen(dir, 'ed', ['-t', 'ed25519', '-N', '', '-C', 'me@laptop']);
    const imported = await importPrivateKey(plain.privateKey, undefined);
    assert.equal(keyBody(imported.publicKey), keyBody(plain.publicKey));
    assert.ok(imported.privateKey.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----'));
    // Pasted from Windows, or without the final newline: still the same key.
    assert.equal(keyBody((await importPrivateKey(plain.privateKey.trim().replace(/\n/g, '\r\n'), undefined)).publicKey), keyBody(plain.publicKey));

    const pem = await keygen(dir, 'rsa', ['-t', 'rsa', '-b', '2048', '-m', 'PEM', '-N', '']);
    assert.ok(pem.privateKey.startsWith('-----BEGIN RSA PRIVATE KEY-----'));
    assert.equal(keyBody((await importPrivateKey(pem.privateKey, undefined)).publicKey), keyBody(pem.publicKey));

    const locked = await keygen(dir, 'locked', ['-t', 'ed25519', '-N', 'hunter2']);
    const unlocked = await importPrivateKey(locked.privateKey, 'hunter2');
    assert.equal(keyBody(unlocked.publicKey), keyBody(locked.publicKey));
    // The stored copy has no passphrase: it imports again without one.
    assert.equal(keyBody((await importPrivateKey(unlocked.privateKey, undefined)).publicKey), keyBody(locked.publicKey));

    await assert.rejects(importPrivateKey(locked.privateKey, 'wrong'), (error: unknown) => error instanceof SshKeyError && error.reason === 'ssh_key_passphrase');
    await assert.rejects(importPrivateKey(locked.privateKey, undefined), (error: unknown) => error instanceof SshKeyError && error.reason === 'ssh_key_passphrase');
    await assert.rejects(importPrivateKey('not a key at all', undefined), (error: unknown) => error instanceof SshKeyError && error.reason === 'ssh_key_invalid');
    await assert.rejects(importPrivateKey(plain.publicKey, undefined), (error: unknown) => error instanceof SshKeyError && error.reason === 'ssh_key_invalid');
    assert.deepEqual(
      (await runProcess('ls', [join(dir, 'run')])).stdout.trim().split('\n').filter((entry) => entry.startsWith('import-')),
      [],
      'scratch directories are removed',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a password session authenticates through askpass and never writes a key; a key session is batch-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-ssh-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  try {
    const target = { serverId: 'srv_password_test', host: 'example.test', port: 2222, username: 'deploy', hostKey: null };
    const password = new SshSession({ ...target, auth: { kind: 'password', password: 'correct horse battery' } }, logger);
    const args = password.args();
    assert.ok(!args.includes('-i'));
    assert.ok(args.includes('PubkeyAuthentication=no') && args.includes('BatchMode=no') && args.includes('NumberOfPasswordPrompts=1'));
    assert.ok(args.includes('deploy@example.test') && args.includes('2222'));
    assert.ok(!existsSync(password.keyPath));
    const env = password.env();
    assert.equal(env.SSH_ASKPASS_REQUIRE, 'force');
    assert.equal(statSync(env.SSH_ASKPASS!).mode & 0o777, 0o700);
    const answer = await runProcess(env.SSH_ASKPASS!, ['Password:'], { env });
    assert.equal(answer.stdout, 'correct horse battery\n', 'the helper prints the secret from its environment');
    assert.ok(!readFileSync(env.SSH_ASKPASS!, 'utf8').includes('correct horse'), 'the secret is not written to disk');
    password.dispose();
    assert.ok(!existsSync(env.SSH_ASKPASS!));

    const key = new SshSession({ ...target, serverId: 'srv_key_test', auth: { kind: 'key', privateKey: 'PRIVATE' } }, logger);
    const keyArgs = key.args();
    assert.ok(keyArgs.includes('-i') && keyArgs.includes('BatchMode=yes') && keyArgs.includes('PasswordAuthentication=no'));
    assert.equal(readFileSync(key.keyPath, 'utf8'), 'PRIVATE\n');
    assert.equal(statSync(key.keyPath).mode & 0o777, 0o600);
    assert.deepEqual(key.env(), {});
    key.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a refused password session tells a wrong password from a server that takes no passwords at all', () => {
  const denied = (methods: string) => ({ code: 255, signal: null, stdout: '', stderr: `root@example.test: Permission denied (${methods}).\n`, timedOut: false, aborted: false, durationMs: 1 });
  assert.equal(sshFailureReason(denied('publickey,password'), 'password'), 'ssh_auth');
  assert.equal(sshFailureReason(denied('publickey,keyboard-interactive'), 'password'), 'ssh_auth');
  assert.equal(sshFailureReason(denied('publickey'), 'password'), 'ssh_password_disabled');
  assert.equal(sshFailureReason(denied('publickey'), 'key'), 'ssh_auth');
  assert.equal(sshFailureReason(denied('publickey')), 'ssh_auth');
  assert.match(describeSshFailure(denied('publickey'), 'password'), /does not accept passwords/);
  assert.match(describeSshFailure(denied('publickey,password'), 'password'), /rejected the password/);
  assert.match(describeSshFailure(denied('publickey')), /authorized_keys/);
});

test('the authorized_keys installer creates ~/.ssh with strict modes and adds a key once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-ssh-'));
  try {
    const home = join(dir, 'home');
    const install = (key: string) => runProcess('sh', ['-c', INSTALL_KEY_COMMAND], { env: { HOME: home }, stdin: `${key}\n` });
    assert.equal((await install('ssh-ed25519 AAAAC3 panel')).code, 0);
    assert.equal((await install('ssh-ed25519 AAAAC3 panel')).code, 0);
    assert.equal((await install('ssh-ed25519 AAAAC3other second')).code, 0);
    assert.equal(readFileSync(join(home, '.ssh', 'authorized_keys'), 'utf8'), 'ssh-ed25519 AAAAC3 panel\nssh-ed25519 AAAAC3other second\n');
    assert.equal(statSync(join(home, '.ssh')).mode & 0o777, 0o700);
    assert.equal(statSync(join(home, '.ssh', 'authorized_keys')).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A stand-in `ssh` for the tunnel: `-W` is piped to the port named in `<dir>/mode`, or refused in the words OpenSSH
 * has for it: through a master only "refused by peer", on a connection of its own the reason sshd gave.
 */
function fakeSsh(dir: string): void {
  writeFileSync(
    join(dir, 'ssh'),
    `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require('node:fs');
const { connect } = require('node:net');
const dir = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
appendFileSync(dir + '/calls', JSON.stringify(args) + '\\n');
if (args.includes('-O') || !args.includes('-W')) process.exit(0);
const mode = readFileSync(dir + '/mode', 'utf8').trim();
const said = { disabled: 'administratively prohibited: open failed', down: 'connect failed: Connection refused' }[mode];
if (mode === 'denied') {
  process.stderr.write('root@example.test: Permission denied (publickey).\\n');
  process.exit(255);
} else if (said !== undefined) {
  const own = args.includes('ControlPath=none');
  process.stderr.write(own ? 'channel 0: open failed: ' + said + '\\nstdio forwarding failed\\n' : 'Stdio forwarding request failed: Session open refused by peer\\n');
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
  chmodSync(join(dir, 'ssh'), 0o755);
}

/** Open a connection to the tunnel; resolves with the socket once it is connected. */
function dial(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => resolve(socket));
    socket.once('error', reject);
  });
}

const closed = (socket: Socket): Promise<void> => new Promise((resolve) => (socket.destroyed ? resolve() : socket.once('close', () => resolve())));
/** What comes back for a line; null when the connection ends instead. */
const said = (socket: Socket, line: string): Promise<string | null> =>
  new Promise((resolve) => {
    socket.once('data', (chunk: Buffer) => resolve(chunk.toString())).once('close', () => resolve(null));
    socket.write(line);
  });

test('the Kubernetes tunnel pipes each connection through ssh -W, holds 64 at a time and knows why sshd refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-tunnel-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const previousPath = process.env.PATH;
  process.env.PATH = [dir, previousPath].join(delimiter);
  fakeSsh(dir);
  // What k3s would be on the far side: it answers every line in capitals.
  const arrived = new Set<Socket>();
  const far = createServer((socket) => {
    arrived.add(socket);
    socket.on('data', (chunk: Buffer) => socket.write(chunk.toString().toUpperCase())).on('error', () => undefined);
  });
  await new Promise<void>((resolve) => far.listen(0, '127.0.0.1', resolve));
  writeFileSync(join(dir, 'mode'), String((far.address() as AddressInfo).port));
  const session = new SshSession({ serverId: 'srv_tunnel_test', host: 'example.test', port: 22, username: 'root', auth: { kind: 'key', privateKey: 'KEY' }, hostKey: 'example.test ssh-ed25519 AAAA' }, logger);
  const tunnel = new KubeTunnel(session);
  const open: Socket[] = [];
  try {
    assert.equal(tunnel.port, 0);
    await tunnel.start();
    assert.ok(tunnel.port > 0);

    const first = await dial(tunnel.port);
    open.push(first);
    assert.equal(await said(first, 'hello\n'), 'HELLO\n');
    const call = (JSON.parse(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n')[0]!) as string[]).join(' ');
    assert.match(call, /root@example\.test -W 127\.0\.0\.1:6443$/, 'the forward goes to the API on the machine itself');
    assert.ok(call.includes(`ControlPath=${session.controlPath}`), 'over the session\'s one connection');

    // 63 more is the limit; the next one is closed at once and the others keep working.
    for (let index = 1; index < 64; index++) open.push(await dial(tunnel.port));
    const extra = await dial(tunnel.port);
    await closed(extra);
    assert.equal(await said(open[63]!, 'still\n'), 'STILL\n');
    assert.equal(tunnel.error, null);
    assert.equal(await tunnel.reason(), null);
    // A place that came free is taken again, once the tunnel has seen the first connection go.
    first.destroy();
    let answer: string | null = null;
    for (let tries = 0; answer === null && tries < 100; tries++) {
      const again = await dial(tunnel.port);
      open.push(again);
      answer = await said(again, 'again\n');
      if (answer === null) await sleep(20);
    }
    assert.equal(answer, 'AGAIN\n');
    for (const socket of open) socket.destroy();
    // Until the far side has seen them go, which is after the tunnel has: the places are free again.
    await Promise.all([...arrived].map(closed));
    assert.equal(tunnel.error, null, 'a connection the panel ends is not a failure of ssh');

    // sshd with `AllowTcpForwarding no`.
    writeFileSync(join(dir, 'mode'), 'disabled');
    await closed(await dial(tunnel.port));
    assert.equal(await tunnel.reason(), 'ssh_forwarding_disabled');
    assert.match(tunnel.error ?? '', /AllowTcpForwarding/);
    // Nothing listens on 6443: that is the cluster's trouble, not the connection's.
    writeFileSync(join(dir, 'mode'), 'down');
    await closed(await dial(tunnel.port));
    assert.equal(await tunnel.reason(), null);
    // Any other failure keeps ssh's own reason.
    writeFileSync(join(dir, 'mode'), 'denied');
    await closed(await dial(tunnel.port));
    assert.equal(await tunnel.reason(), 'ssh_auth');

    const port = tunnel.port;
    await tunnel.stop();
    assert.equal(tunnel.port, 0);
    await assert.rejects(dial(port), 'nothing listens after stop');
  } finally {
    process.env.PATH = previousPath;
    await tunnel.stop();
    session.dispose();
    for (const socket of arrived) socket.destroy();
    await new Promise<void>((resolve) => far.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
