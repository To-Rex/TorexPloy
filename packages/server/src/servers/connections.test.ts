/** Several sessions to one server at a time: a check, a connection being dropped and the one that replaces it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
