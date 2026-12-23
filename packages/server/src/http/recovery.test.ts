/**
 * Recovery codes: stored under the slow hash, spent once, and the ones stored
 * before the slow hash keep working while they are sealed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { HttpBindings } from '@hono/node-server';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApiErrorBody, LoginResultDto } from '@ploy/shared';
import { hashPassword, isBareRecoveryHash, matchRecoveryCode, sealRecoveryCode, sha256, totpCode } from '../lib/crypto.ts';
import { createContext } from '../main.ts';
import { createHttpApp } from './app.ts';

const BINDINGS = { incoming: { socket: { remoteAddress: '127.0.0.1' } } } as unknown as HttpBindings;
const PASSWORD = 'correct horse battery staple';
const EMAIL = 'sardor@example.uz';

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-recovery-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), databasePath: join(dir, 'data', 'test.db'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  const { stores } = ctx;
  const team = stores.teams.create('Acme');
  const user = stores.users.create({ email: EMAIL, name: 'Sardor', passwordHash: await hashPassword(PASSWORD), isInstanceAdmin: false });
  stores.teams.addMember(team.id, user.id, 'owner');
  stores.users.update(user.id, { currentTeamId: team.id });
  const app = createHttpApp(ctx);
  let addresses = 0;
  const call = async <T>(path: string, body: unknown, cookie?: string | null): Promise<{ status: number; body: T; cookie: string | null }> => {
    addresses += 1;
    const response = await app.request(
      path,
      {
        method: 'POST',
        headers: { 'x-forwarded-for': `203.0.113.${(addresses % 250) + 1}`, 'x-ploy-request': '1', 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      },
      BINDINGS,
    );
    const set = response.headers.getSetCookie().find((value) => value.startsWith('ploy_session=') && !value.startsWith('ploy_session=;'));
    return { status: response.status, body: (await response.json()) as T, cookie: set === undefined ? null : set.split(';')[0]! };
  };
  /** The password step of a sign-in: a session, or the ticket the second step needs. */
  const password = () => call<LoginResultDto & { ticket?: string }>('/api/auth/login', { email: EMAIL, password: PASSWORD });
  /** The second step of a sign-in with a recovery code. Sign-ins per e-mail are limited, so a ticket is reused where the test can. */
  const ticket = async (): Promise<string> => (await password()).body.ticket!;
  const withCode = async (code: string, from?: string) => call<LoginResultDto | ApiErrorBody>('/api/auth/login/2fa', { ticket: from ?? (await ticket()), code });
  const stored = (): string[] => stores.users.getById(user.id)!.recoveryCodes;
  return { ctx, user, call, password, ticket, withCode, stored, close: () => (stores.db.close(), rmSync(dir, { recursive: true, force: true })) };
}

test('a recovery code is stored under the slow hash, matches however it is typed, and nothing else matches', async () => {
  const entry = await sealRecoveryCode('abcd-1234');
  assert.match(entry, /^scrypt\$/);
  assert.notEqual(entry, await sealRecoveryCode('abcd-1234'), 'each entry has a salt of its own');
  const others = [await sealRecoveryCode('zzzz-0000'), sha256('wxyz5678')];
  for (const typed of ['abcd-1234', 'ABCD-1234', 'abcd1234', ' abcd 1234 ']) assert.equal(await matchRecoveryCode([...others, entry], typed), entry, typed);
  assert.equal(await matchRecoveryCode([...others, entry], 'WXYZ-5678'), others[1], 'an entry from before the slow hash still matches');
  for (const typed of ['abcd-1235', '', 'abcd', entry, sha256('abcd1234')]) assert.equal(await matchRecoveryCode([...others, entry], typed), undefined, typed);
  assert.equal(await matchRecoveryCode([], 'abcd-1234'), undefined);
});

test('signing in with a recovery code: the database holds no code and no fast hash of one, and a code is spent once', async () => {
  const h = await harness();
  try {
    const session = (await h.password()).cookie;
    const setup = await h.call<{ secret: string }>('/api/me/2fa/setup', {}, session);
    // The form sent twice at once: one request enables, and the codes it hands out are the ones that are stored.
    const enable = () => h.call<{ recoveryCodes: string[] }>('/api/me/2fa/enable', { code: totpCode(setup.body.secret) }, session);
    const both = await Promise.all([enable(), enable()]);
    assert.deepEqual(both.map((reply) => reply.status).sort(), [200, 409]);
    const codes = both.find((reply) => reply.status === 200)!.body.recoveryCodes;
    assert.equal(codes.length, 10);
    assert.match(codes[0]!, /^[a-z0-9]{4}-[a-z0-9]{4}$/);
    assert.equal(h.stored().length, 10);
    for (const entry of h.stored()) {
      assert.match(entry, /^scrypt\$/);
      assert.ok(!isBareRecoveryHash(entry));
    }
    const everything = JSON.stringify(h.ctx.stores.db.all('SELECT * FROM users'));
    for (const code of codes) assert.ok(!everything.includes(code) && !everything.includes(sha256(code.replace('-', ''))), 'neither the code nor its SHA-256 is stored');

    const one = await h.ticket();
    assert.equal((await h.withCode('zzzz-zzzz', one)).status, 401);
    assert.equal(h.stored().length, 10, 'a wrong code spends nothing');
    const first = await h.withCode(codes[0]!.toUpperCase(), one);
    assert.equal(first.status, 200);
    assert.ok(first.cookie, 'the code opens a session');
    assert.equal(h.stored().length, 9);
    const [two, three] = [await h.ticket(), await h.ticket()];
    assert.equal((await h.withCode(codes[0]!, two)).status, 401, 'a spent code is refused');

    // The same code in two sign-ins at once opens one session, not two.
    const twice = await Promise.all([h.withCode(codes[1]!, two), h.withCode(codes[1]!, three)]);
    assert.deepEqual(twice.map((reply) => reply.status).sort(), [200, 401]);
    assert.equal(h.stored().length, 8);

    // New codes replace the old ones (a later time step: the one used to enable is spent).
    const fresh = await h.call<{ recoveryCodes: string[] }>('/api/me/2fa/recovery-codes', { code: totpCode(setup.body.secret, Date.now() + 30_000) }, first.cookie);
    assert.equal(fresh.status, 200);
    const four = await h.ticket();
    assert.equal((await h.withCode(codes[2]!, four)).status, 401, 'an old code no longer works');
    assert.equal((await h.withCode(fresh.body.recoveryCodes[9]!, four)).status, 200);
  } finally {
    h.close();
  }
});

test('codes stored before the slow hash keep working, and are sealed at start without changing', async () => {
  const h = await harness();
  try {
    const { stores, maintenance } = h.ctx;
    stores.users.setTotpPending(h.user.id, h.ctx.secrets.seal('JBSWY3DPEHPK3PXP', 'totp'));
    const modern = await sealRecoveryCode('mmmm-0001');
    stores.users.enableTotp(h.user.id, 0, [sha256('aaaa1111'), sha256('bbbb2222'), sha256('cccc3333'), modern]);

    assert.equal((await h.withCode('AAAA-1111')).status, 200, 'a bare entry works before it is sealed');
    assert.equal(h.stored().length, 3);

    assert.equal(await maintenance.sealRecoveryCodes(), 2);
    assert.equal(h.stored().length, 3);
    assert.ok(h.stored().every((entry) => entry.startsWith('scrypt$')));
    assert.equal(h.stored()[2], modern, 'an entry that was sealed already is left as it is');
    assert.equal(await maintenance.sealRecoveryCodes(), 0, 'nothing is left to seal');

    assert.equal((await h.withCode('aaaa-1111')).status, 401, 'sealing does not bring a spent code back');
    assert.equal((await h.withCode('bbbb-2222')).status, 200);
    assert.equal((await h.withCode('cccc-3333')).status, 200);
    assert.equal((await h.withCode('mmmm-0001')).status, 200);
    assert.deepEqual(h.stored(), []);
  } finally {
    h.close();
  }
});
