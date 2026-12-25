import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { test } from 'node:test';
import { createServer as createTlsServer, type TLSSocket } from 'node:tls';
import { KUBE_SERVER_REASONS } from '@ploy/shared';
import { AppError, reasonOf } from '../lib/errors.ts';
import { KubeClient, KubeError, kubePath } from './client.ts';
import { startFakeCluster, type FakeClusterOptions, type FakeObject } from './fake.fixture.ts';
import { podProblem, readPod } from './podstate.ts';

const NS = 'default';
const deployments = (name?: string): string => kubePath('apis', 'apps', 'v1', 'namespaces', NS, 'deployments', ...(name === undefined ? [] : [name]));
const pods = (...rest: string[]): string => kubePath('api', 'v1', 'namespaces', NS, 'pods', ...rest);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A fake cluster and a client for it. The controllers run only when a test says so, unless it asks for a timer. */
async function cluster(options: FakeClusterOptions = {}) {
  const fake = await startFakeCluster({ tickMs: 0, ...options });
  const client = new KubeClient(fake.access);
  return {
    fake,
    client,
    close: async (): Promise<void> => {
      client.close();
      await fake.close();
    },
  };
}

function deployment(name: string, image: string, spec: Record<string, unknown> = {}, labels: Record<string, string> = {}) {
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name, labels: { 'ploy.managed': 'true', ...labels } },
    spec: {
      replicas: 2,
      selector: { matchLabels: { app: name } },
      template: { metadata: { labels: { app: name } }, spec: { containers: [{ name: 'app', image }] } },
      ...spec,
    },
  };
}

/** A pod that already runs: one to read logs from or to exec into. */
function runningPod(fake: Awaited<ReturnType<typeof cluster>>['fake'], name = 'web-1'): FakeObject {
  fake.put({ kind: 'Pod', metadata: { name, namespace: NS, labels: { app: 'web' } }, spec: { containers: [{ name: 'app', image: 'nginx:1' }] } });
  fake.settle();
  const pod = fake.find('Pod', NS, name);
  assert.equal(pod?.status.phase, 'Running');
  return pod as FakeObject;
}

async function refused(promise: Promise<unknown>): Promise<KubeError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof KubeError, `expected a KubeError, got ${String(error)}`);
    // Whatever the client gives as a reason, the dashboard has a text for.
    assert.ok((KUBE_SERVER_REASONS as readonly string[]).includes(error.reason), error.reason);
    return error;
  }
  return assert.fail('the request was answered');
}

async function until(what: string, check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) assert.fail(`waited in vain for ${what}`);
    await sleep(5);
  }
}

async function text(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const names = (list: { items: FakeObject[] } | null): string[] => (list?.items ?? []).map((item) => item.metadata.name);
const condition = (object: FakeObject | undefined, type: string): { status: string; reason: string; lastTransitionTime: string } => object?.status.conditions.find((entry: { type: string }) => entry.type === type);

// ---------------------------------------------------------------------------- the client

test('a path is built from segments, and a name cannot change its shape', () => {
  assert.equal(kubePath('api', 'v1', 'namespaces', 'ploy-abc', 'pods', 'web-1', 'log'), '/api/v1/namespaces/ploy-abc/pods/web-1/log');
  assert.equal(kubePath('apis', 'apps', 'v1', 'namespaces', 'a/b', 'deployments', '../x?y#z'), '/apis/apps/v1/namespaces/a%2Fb/deployments/..%2Fx%3Fy%23z');
  assert.equal(kubePath('version'), '/version');
});

test('apply creates an object and then updates it; get and delete say when there is nothing', async () => {
  const { fake, client, close } = await cluster();
  try {
    const created = await client.apply<FakeObject>(deployments('web'), deployment('web', 'nginx:1'));
    assert.equal(created.metadata.generation, 1);
    const call = fake.calls.at(-1);
    assert.equal(call?.method, 'PATCH');
    assert.equal(call?.path, '/apis/apps/v1/namespaces/default/deployments/web');
    assert.deepEqual(call?.query, { fieldManager: 'torexploy', force: 'true' });
    assert.equal(call?.headers['content-type'], 'application/apply-patch+yaml');
    assert.equal(call?.body.spec.template.spec.containers[0].image, 'nginx:1');

    const updated = await client.apply<FakeObject>(deployments('web'), deployment('web', 'nginx:2'));
    assert.equal(updated.metadata.uid, created.metadata.uid);
    assert.equal(updated.metadata.creationTimestamp, created.metadata.creationTimestamp);
    assert.equal(updated.metadata.generation, 2);
    assert.notEqual(updated.metadata.resourceVersion, created.metadata.resourceVersion);

    const read = await client.get<FakeObject>(deployments('web'));
    assert.equal(read?.spec.template.spec.containers[0].image, 'nginx:2');
    assert.deepEqual(names(await client.get(deployments(), { labelSelector: 'ploy.managed=true' })), ['web']);
    assert.equal(await client.get(deployments('ghost')), null);

    assert.equal(await client.delete(deployments('web')), true);
    assert.equal(await client.delete(deployments('web')), false);
    assert.equal(await client.get(deployments('web')), null);
  } finally {
    await close();
  }
});

test('a refusal becomes a KubeError that keeps the status and carries the reason the dashboard explains', async () => {
  const { fake, client, close } = await cluster();
  try {
    const namespaces = kubePath('api', 'v1', 'namespaces');
    await client.request('POST', namespaces, { body: { metadata: { name: 'team' } } });
    const conflict = await refused(client.request('POST', namespaces, { body: { metadata: { name: 'team' } } }));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.code, 'bad_request');
    assert.equal(conflict.reason, 'kube_api');
    assert.equal(conflict.message, 'namespaces "team" already exists');
    assert.ok(conflict instanceof AppError);
    assert.equal(reasonOf(conflict), 'kube_api');

    const invalid = await refused(client.request('POST', kubePath('api', 'v1', 'namespaces', NS, 'services'), { body: { metadata: { name: '2048' }, spec: { ports: [{ port: 80 }] } } }));
    assert.equal(invalid.status, 422);
    assert.equal(invalid.reason, 'kube_api');

    fake.failNext(deployments(), 403, { message: 'deployments.apps is forbidden: User "system:serviceaccount:kube-system:reader" cannot list resource "deployments"' });
    const forbidden = await refused(client.request('GET', deployments()));
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.code, 'server_unreachable');
    assert.equal(forbidden.reason, 'kube_forbidden');
    assert.match(forbidden.message, /is forbidden/);
    // A patch on something that is not there stays readable as a 404.
    assert.equal((await refused(client.patch(deployments('ghost'), { spec: { replicas: 0 } }))).status, 404);

    fake.failNext('/version', 500, { message: 'x'.repeat(500) });
    assert.equal((await refused(client.request('GET', '/version'))).message.length, 300);

    // A body that is not the API's own Status is never repeated.
    fake.on('GET', '/broken', () => ({ status: 502, text: '<html>upstream said: token=sk-live-123</html>' }));
    const broken = await refused(client.request('GET', '/broken'));
    assert.equal(broken.message, 'The Kubernetes API answered 502');
    assert.equal(broken.status, 502);
    assert.equal(broken.reason, 'kube_api');
    assert.equal(broken.cause, undefined);
  } finally {
    await close();
  }
});

test('a cluster that wants a token refuses a request without it, and takes one with it', async () => {
  const { fake, client, close } = await cluster();
  try {
    fake.token = 'a-bearer-token';
    const error = await refused(client.request('GET', '/version'));
    assert.equal(error.status, 401);
    assert.equal(error.code, 'server_unreachable');
    assert.equal(error.reason, 'kube_unauthorized');
    assert.equal(error.params?.reason, 'kube_unauthorized');
    assert.equal(await client.get('/version').catch((caught: KubeError) => caught.status), 401, 'only a 404 means "nothing there"');

    const signedIn = new KubeClient(fake.access);
    try {
      assert.equal((await signedIn.request<{ gitVersion: string }>('GET', '/version')).gitVersion, 'v1.37.4+k3s1');
      const call = fake.calls.at(-1);
      assert.equal(call?.headers.authorization, 'Bearer a-bearer-token');
      assert.deepEqual(call?.query, {});
    } finally {
      signedIn.close();
    }
  } finally {
    await close();
  }
});

test('a cluster that does not answer is unreachable, not an unhandled socket error', async () => {
  const { fake, client, close } = await cluster();
  await fake.close();
  try {
    const error = await refused(client.request('GET', '/version'));
    assert.equal(error.code, 'server_unreachable');
    assert.equal(error.reason, 'kube_unreachable');
    assert.equal(error.status, 502);
    assert.equal(error.message, 'The Kubernetes API did not answer (ECONNREFUSED)');
    assert.equal((error.cause as NodeJS.ErrnoException).code, 'ECONNREFUSED');
    assert.equal(reasonOf(error), 'kube_unreachable');
    // The same for the other ways in.
    assert.equal((await refused(client.get('/version'))).reason, 'kube_unreachable');
    assert.equal((await refused(client.delete(deployments('web')))).reason, 'kube_unreachable');
    assert.equal((await refused(client.stream(pods('web-1', 'log'), { follow: true }, new AbortController().signal))).reason, 'kube_unreachable');
    assert.equal((await refused(client.exec(pods('web-1', 'exec'), ['true'], { tty: false, stdin: false }))).reason, 'kube_unreachable');
  } finally {
    await close();
  }
});

test('a request that takes too long ends as unreachable, and one the caller aborts ends with the caller\'s own abort', async () => {
  const { fake, client, close } = await cluster();
  try {
    fake.delayMs = 400;
    const started = Date.now();
    const slow = await refused(client.request('GET', '/version', { timeoutMs: 60 }));
    assert.ok(Date.now() - started < 350, 'the timeout ended the request, not the answer');
    assert.equal(slow.reason, 'kube_unreachable');
    assert.equal(slow.message, 'The Kubernetes API did not answer (timeout)');

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);
    const aborted = await client.request('GET', '/version', { signal: controller.signal }).then(
      () => null,
      (error: unknown) => error,
    );
    assert.ok(aborted instanceof Error && !(aborted instanceof KubeError));
    assert.equal(aborted.name, 'AbortError');

    const mine = new Error('the deployment was cancelled');
    const second = new AbortController();
    second.abort(mine);
    assert.equal(await client.request('GET', '/version', { signal: second.signal }).catch((error: unknown) => error), mine);

    // The client is still good afterwards.
    fake.delayMs = 0;
    assert.equal((await client.request<{ major: string }>('GET', '/version')).major, '1');
  } finally {
    await close();
  }
});

test('a path in the server address stays in front of every request, stream and exec', async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json').end('{}');
  });
  server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
    seen.push(`UPGRADE ${req.url} ${req.headers['sec-websocket-protocol']} ${req.headers.authorization}`);
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = new KubeClient({ server: `http://127.0.0.1:${(server.address() as AddressInfo).port}/k8s/clusters/c-m-abc/`, token: 'rancher-token' });
  try {
    await client.request('GET', kubePath('api', 'v1', 'namespaces', 'a b', 'pods'), { query: { labelSelector: 'ploy.app=app_1,ploy.managed=true', limit: 5, watch: false, skipped: undefined } });
    await client.apply(deployments('web'), {});
    (await client.stream(pods('web-1', 'log'), { follow: true }, new AbortController().signal)).resume();
    await client.exec(pods('web-1', 'exec'), ['sh', '-c', 'echo "$HOME" & wait'], { container: 'app', tty: true, stdin: true }).catch(() => undefined);
    assert.deepEqual(seen, [
      'GET /k8s/clusters/c-m-abc/api/v1/namespaces/a%20b/pods?labelSelector=ploy.app%3Dapp_1%2Cploy.managed%3Dtrue&limit=5&watch=false',
      'PATCH /k8s/clusters/c-m-abc/apis/apps/v1/namespaces/default/deployments/web?fieldManager=torexploy&force=true',
      'GET /k8s/clusters/c-m-abc/api/v1/namespaces/default/pods/web-1/log?follow=true',
      // The token travels in a header, never in the address; with a terminal there is no separate stderr.
      'UPGRADE /k8s/clusters/c-m-abc/api/v1/namespaces/default/pods/web-1/exec?command=sh&command=-c&command=echo+%22%24HOME%22+%26+wait&container=app&stdin=true&stdout=true&stderr=false&tty=true v5.channel.k8s.io,v4.channel.k8s.io Bearer rancher-token',
    ]);
  } finally {
    client.close();
    server.closeAllConnections();
    server.close();
  }
});

test('a kept connection that the other side dropped is tried once more, but not for a POST', async () => {
  let requests = 0;
  const served = new WeakMap<Socket, number>();
  const server = createServer((req, res) => {
    requests += 1;
    const count = (served.get(req.socket) ?? 0) + 1;
    served.set(req.socket, count);
    // The second request on a connection finds it gone, as after an idle timeout of a load balancer.
    if (count === 2) req.socket.destroy();
    else res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ count }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = new KubeClient({ server: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  try {
    assert.deepEqual(await client.request('GET', '/version'), { count: 1 });
    await sleep(20);
    assert.deepEqual(await client.request('GET', '/version'), { count: 1 }, 'answered on a fresh connection');
    assert.equal(requests, 3);
    await sleep(20);
    assert.equal((await refused(client.request('POST', '/api/v1/namespaces', { body: {} }))).reason, 'kube_unreachable');
    assert.equal(requests, 4);
  } finally {
    client.close();
    server.closeAllConnections();
    server.close();
  }
});

test('TLS: the authority, the client certificate and the server name of a kubeconfig are used for requests and for exec', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-kube-tls-'));
  let cert: string;
  let key: string;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '2', '-subj', '/CN=kube.test'], { stdio: 'ignore' });
    cert = readFileSync(join(dir, 'cert.pem'), 'utf8');
    key = readFileSync(join(dir, 'key.pem'), 'utf8');
  } catch {
    return t.skip('no openssl binary to make a certificate with');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const { fake, close } = await cluster();
  runningPod(fake);
  // The fake speaks plain HTTP; this puts TLS in front of it and notes who showed a certificate the authority signed.
  const authorized: boolean[] = [];
  const front = createTlsServer({ cert, key, ca: cert, requestCert: true, rejectUnauthorized: false }, (socket: TLSSocket) => {
    authorized.push(socket.authorized);
    const upstream = connect(Number(new URL(fake.url).port), '127.0.0.1');
    socket.pipe(upstream).pipe(socket);
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
  });
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
  const server = `https://127.0.0.1:${(front.address() as AddressInfo).port}`;
  const clients: KubeClient[] = [];
  const open = (access: ConstructorParameters<typeof KubeClient>[0]): KubeClient => {
    const client = new KubeClient(access);
    clients.push(client);
    return client;
  };
  try {
    const full = open({ server, ca: cert, clientCert: cert, clientKey: key, servername: 'kube.test' });
    assert.equal((await full.request<{ gitVersion: string }>('GET', '/version')).gitVersion, 'v1.37.4+k3s1');
    assert.deepEqual(authorized, [true]);
    const exec = await full.exec(pods('web-1', 'exec'), ['true'], { tty: false, stdin: false });
    exec.stdout.resume();
    exec.stderr.resume();
    assert.equal(await exec.exit, 0);
    assert.deepEqual(authorized, [true, true]);
    (await full.stream(pods('web-1', 'log'), {}, new AbortController().signal)).resume();
    assert.deepEqual(authorized, [true, true, true]);

    // An authority that is not the cluster's, and a name the certificate is not for: no answer is trusted.
    const stranger = await refused(open({ server, servername: 'kube.test' }).request('GET', '/version'));
    assert.equal(stranger.reason, 'kube_unreachable');
    assert.equal((stranger.cause as NodeJS.ErrnoException).code, 'DEPTH_ZERO_SELF_SIGNED_CERT');
    const misnamed = await refused(open({ server, ca: cert }).request('GET', '/version'));
    assert.equal((misnamed.cause as NodeJS.ErrnoException).code, 'ERR_TLS_CERT_ALTNAME_INVALID');
    assert.equal((await refused(open({ server, servername: 'kube.test' }).exec(pods('web-1', 'exec'), ['true'], { tty: false, stdin: false }))).reason, 'kube_unreachable');

    // `insecure-skip-tls-verify` is the owner's own choice.
    const insecure = open({ server, insecure: true });
    assert.equal((await insecure.request<{ major: string }>('GET', '/version')).major, '1');
    assert.equal(authorized.at(-1), false, 'no client certificate was shown');
  } finally {
    for (const client of clients) client.close();
    front.close();
    await close();
  }
});

// ---------------------------------------------------------------------------- logs

test('a pod\'s log is read whole, from a time, by its last lines, and followed as it grows', async () => {
  const { fake, client, close } = await cluster();
  try {
    runningPod(fake);
    fake.log(NS, 'web-1', 'one', '2026-01-05T10:00:00.000Z');
    fake.log(NS, 'web-1', 'two', '2026-01-05T10:00:01.000Z');
    fake.log(NS, 'web-1', 'three', '2026-01-05T10:00:02.000Z');
    const log = pods('web-1', 'log');
    assert.equal(await client.request('GET', log), 'one\ntwo\nthree\n');
    assert.equal(await client.request('GET', log, { query: { tailLines: 2, timestamps: true } }), '2026-01-05T10:00:01.000Z two\n2026-01-05T10:00:02.000Z three\n');
    assert.equal(await client.request('GET', log, { query: { sinceTime: '2026-01-05T10:00:01Z' } }), 'two\nthree\n');
    assert.equal(await client.request('GET', log, { query: { tailLines: 0 } }), undefined);
    fake.log(NS, 'web-1', 'now');
    assert.equal(await client.request('GET', log, { query: { sinceSeconds: 60 } }), 'now\n');

    const controller = new AbortController();
    const response = await client.stream(log, { follow: true, tailLines: 1, timestamps: true }, controller.signal);
    assert.equal(response.statusCode, 200);
    let got = '';
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => {
      got += chunk;
    });
    response.on('error', () => undefined);
    await until('the last line', () => /Z now\n$/.test(got));
    fake.log(NS, 'web-1', 'later', '2026-01-05T10:05:00.000Z');
    await until('the new line', () => got.endsWith('2026-01-05T10:05:00.000Z later\n'));
    assert.equal(got.split('\n').length, 3);
    // Aborting is an error on the stream, as with any request; a reader of it has to expect that.
    const failed = once(response, 'error');
    controller.abort();
    assert.equal(((await failed)[0] as NodeJS.ErrnoException).code, 'ECONNRESET');

    // A stream ends by itself when the container does, and when the pod goes.
    const second = await client.stream(log, { follow: true }, new AbortController().signal);
    const whole = text(second);
    fake.endLogs(NS, 'web-1');
    assert.equal(await whole, 'one\ntwo\nthree\nnow\nlater\n');
    const third = await client.stream(log, { follow: true, tailLines: 0 }, new AbortController().signal);
    const rest = text(third);
    await client.delete(pods('web-1'));
    assert.equal(await rest, '');
  } finally {
    await close();
  }
});

test('the log of a pod that is not there, or has not started, is a refusal with its status', async () => {
  const { fake, client, close } = await cluster();
  try {
    const signal = new AbortController().signal;
    assert.equal((await refused(client.stream(pods('ghost', 'log'), { follow: true }, signal))).status, 404);
    fake.put({ kind: 'Pod', metadata: { name: 'slow', namespace: NS }, spec: { containers: [{ name: 'app', image: 'nginx:1' }] } });
    fake.tick();
    const waiting = await refused(client.stream(pods('slow', 'log'), { follow: true }, signal));
    assert.equal(waiting.status, 400);
    assert.equal(waiting.message, 'container "app" in pod "slow" is waiting to start: ContainerCreating');
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------------------- exec

for (const protocol of ['v5.channel.k8s.io', 'v4.channel.k8s.io']) {
  test(`exec over ${protocol}: output, error output, input, a resize and the exit code`, async () => {
    const { fake, client, close } = await cluster();
    try {
      runningPod(fake);
      const v5 = protocol === 'v5.channel.k8s.io';
      // A cluster older than 1.30 speaks v4 only.
      if (!v5) fake.execProtocols = [protocol];
      fake.exec = (session) => {
        session.stdout('ready\n');
        const done = (): void => {
          session.stderr('bye\n');
          session.exit(3);
        };
        session.onInput = (data) => {
          session.stdout(data.toString('utf8').toUpperCase());
          // v4 cannot say that stdin ended, so this command stops at its first line.
          if (!v5) done();
        };
        session.onInputEnd = done;
      };
      const exec = await client.exec(pods('web-1', 'exec'), ['sh', '-c', 'cat; exit 3'], { container: 'app', tty: false, stdin: true });
      exec.resize(120, 40);
      exec.write(Buffer.from('hello\n'));
      exec.end();
      const [out, err, code] = await Promise.all([text(exec.stdout), text(exec.stderr), exec.exit]);
      assert.equal(out, 'ready\nHELLO\n');
      assert.equal(err, 'bye\n');
      assert.equal(code, 3);

      const session = fake.execs[0];
      assert.equal(session?.protocol, protocol);
      assert.deepEqual(session?.command, ['sh', '-c', 'cat; exit 3']);
      assert.equal(session?.container, 'app');
      assert.equal(session?.tty, false);
      assert.equal(session?.stdin, true);
      assert.deepEqual(session?.resizes, [{ cols: 120, rows: 40 }]);
      assert.equal(Buffer.concat(session?.input ?? []).toString('utf8'), 'hello\n');
      assert.equal(session?.inputEnded, v5);
      await until('the server to see the end', () => session?.closed === true);

      // A command that succeeds.
      fake.exec = () => ({ stdout: 'v2.10.0\n' });
      const version = await client.exec(pods('web-1', 'exec'), ['caddy', 'version'], { tty: false, stdin: false });
      assert.deepEqual(await Promise.all([text(version.stdout), text(version.stderr), version.exit]), ['v2.10.0\n', '', 0]);
      assert.equal(fake.execs[1]?.stdin, false);
    } finally {
      await close();
    }
  });
}

test('exec with a terminal has one output, and an exec that cannot run says why', async () => {
  const { fake, client, close } = await cluster();
  try {
    runningPod(fake);
    const path = pods('web-1', 'exec');
    fake.exec = () => ({ stdout: 'out ', stderr: 'err', code: 0 });
    const terminal = await client.exec(path, ['sh'], { tty: true, stdin: true });
    assert.deepEqual(await Promise.all([text(terminal.stdout), text(terminal.stderr), terminal.exit]), ['out err', '', 0]);
    assert.equal(fake.calls.at(-1)?.query.stderr, 'false');
    assert.equal(fake.calls.at(-1)?.query.tty, 'true');

    // The command could not be started: there is no exit code, and the server's reason is the last output.
    fake.exec = (session) => session.fail('error executing command in container: exec: "bash": executable file not found in $PATH');
    const missing = await client.exec(path, ['bash'], { tty: false, stdin: false });
    assert.deepEqual(await Promise.all([text(missing.stdout), text(missing.stderr), missing.exit]), ['', 'error executing command in container: exec: "bash": executable file not found in $PATH\n', null]);
    const onTerminal = await client.exec(path, ['bash'], { tty: true, stdin: false });
    assert.match((await Promise.all([text(onTerminal.stdout), text(onTerminal.stderr), onTerminal.exit]))[0], /executable file not found/);

    // The connection was lost before the command ended.
    fake.exec = (session) => {
      session.stdout('partial');
      setTimeout(() => session.drop(), 20);
    };
    const lost = await client.exec(path, ['sleep', '60'], { tty: false, stdin: false });
    assert.deepEqual(await Promise.all([text(lost.stdout), text(lost.stderr), lost.exit]), ['partial', '', null]);

    // The caller ends it.
    fake.exec = () => undefined;
    const open = await client.exec(path, ['sleep', '60'], { tty: false, stdin: false });
    open.close();
    assert.equal(await open.exit, null);
    open.write(Buffer.from('ignored'));
    open.resize(1, 1);
    open.end();

    // Refusals arrive as for any request.
    assert.equal((await refused(client.exec(pods('ghost', 'exec'), ['true'], { tty: false, stdin: false }))).status, 404);
    fake.put({ kind: 'Pod', metadata: { name: 'slow', namespace: NS }, spec: { containers: [{ name: 'app', image: 'nginx:1' }] } });
    assert.equal((await refused(client.exec(pods('slow', 'exec'), ['true'], { tty: false, stdin: false }))).status, 400);
    fake.token = 'needed';
    const unauthorized = await refused(client.exec(path, ['true'], { tty: false, stdin: false }));
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.reason, 'kube_unauthorized');
  } finally {
    await close();
  }
});

test('output that is not read holds the command back instead of piling up, and closing the client ends what runs', async () => {
  const { fake, client, close } = await cluster();
  try {
    runningPod(fake);
    const chunk = Buffer.alloc(64 * 1024, 'x');
    const total = 256 * chunk.length;
    fake.exec = (session) => {
      for (let sent = 0; sent < total; sent += chunk.length) session.stdout(chunk);
      session.exit(0);
    };
    const exec = await client.exec(pods('web-1', 'exec'), ['cat', '/dev/zero'], { tty: false, stdin: false });
    exec.stderr.resume();
    await sleep(300);
    assert.ok(exec.stdout.readableLength < total / 8, `only a little is held while nobody reads: ${exec.stdout.readableLength} bytes`);
    let read = 0;
    for await (const piece of exec.stdout) read += (piece as Buffer).length;
    assert.equal(read, total);
    assert.equal(await exec.exit, 0);

    fake.exec = () => undefined;
    const running = await client.exec(pods('web-1', 'exec'), ['sleep', '600'], { tty: false, stdin: false });
    client.close();
    assert.equal(await running.exit, null);
    await until('the server to see it', () => fake.execs[1]?.closed === true);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------------------- the fake: objects

test('server-side apply: a field left out goes away, a list is replaced, and a field somebody else changed is left alone', async () => {
  const { fake, client, close } = await cluster();
  try {
    const first = deployment('web', 'nginx:1', {}, { tier: 'front', extra: 'yes' });
    Object.assign(first.spec.template.spec, { nodeSelector: { 'kubernetes.io/arch': 'amd64' }, containers: [{ name: 'app', image: 'nginx:1' }, { name: 'sidecar', image: 'envoy:1' }] });
    await client.apply(deployments('web'), first);
    fake.settle();
    const live = fake.find('Deployment', NS, 'web');
    assert.equal(live?.status.availableReplicas, 2);

    const second = await client.apply<FakeObject>(deployments('web'), deployment('web', 'nginx:1', {}, { tier: 'front' }));
    assert.deepEqual(second.metadata.labels, { 'ploy.managed': 'true', tier: 'front' });
    assert.equal(second.spec.template.spec.nodeSelector, undefined);
    assert.deepEqual(second.spec.template.spec.containers, [{ name: 'app', image: 'nginx:1' }]);
    assert.equal(second.metadata.generation, 2);
    // The status belongs to the controllers: an apply neither sends nor loses it.
    assert.equal(second.status.availableReplicas, 2);
    assert.equal(live, fake.find('Deployment', NS, 'web'), 'the stored object keeps its identity');

    // The same thing again changes nothing, and so makes no new version.
    const again = await client.apply<FakeObject>(deployments('web'), deployment('web', 'nginx:1', {}, { tier: 'front' }));
    assert.equal(again.metadata.resourceVersion, second.metadata.resourceVersion);
    assert.equal(again.metadata.generation, 2);
    // Labels are not the spec.
    assert.equal((await client.apply<FakeObject>(deployments('web'), deployment('web', 'nginx:1'))).metadata.generation, 2);

    // A scale by someone else takes `replicas` out of the applier's hands…
    const scale = `${deployments('web')}/scale`;
    assert.equal((await client.patch<FakeObject>(scale, { spec: { replicas: 5 } })).spec.replicas, 5);
    const withoutReplicas = deployment('web', 'nginx:1');
    delete (withoutReplicas.spec as { replicas?: number }).replicas;
    assert.equal((await client.apply<FakeObject>(deployments('web'), withoutReplicas)).spec.replicas, 5);
    // …until the applier names it again; leaving it out after that resets it to the API's default of one.
    assert.equal((await client.apply<FakeObject>(deployments('web'), deployment('web', 'nginx:1', { replicas: 3 }))).spec.replicas, 3);
    assert.equal((await client.apply<FakeObject>(deployments('web'), withoutReplicas)).spec.replicas, 1);

    // What another field manager applied is not this one's to remove.
    const other = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { annotations: { 'autoscaling/owner': 'hpa' } } };
    await client.request('PATCH', deployments('web'), { body: other, contentType: 'application/apply-patch+yaml', query: { fieldManager: 'other' } });
    assert.equal((await client.apply<FakeObject>(deployments('web'), deployment('web', 'nginx:1'))).metadata.annotations?.['autoscaling/owner'], 'hpa');

    // An apply has to say who applies, and what it applies to.
    assert.equal((await refused(client.request('PATCH', deployments('web'), { body: other, contentType: 'application/apply-patch+yaml' }))).status, 400);
    assert.equal((await refused(client.apply(deployments('web'), { ...deployment('api', 'nginx:1') }))).status, 400);
    assert.equal((await refused(client.apply(deployments('web'), { ...deployment('web', 'nginx:1'), kind: 'StatefulSet' }))).status, 400);
  } finally {
    await close();
  }
});

test('patches, replacing, selectors and deleting behave as the API does', async () => {
  const { client, close } = await cluster();
  try {
    await client.apply(deployments('web'), deployment('web', 'nginx:1', {}, { tier: 'front', 'ploy.app': 'app_1' }));
    await client.apply(deployments('api'), deployment('api', 'node:22', {}, { tier: 'back', 'ploy.app': 'app_2' }));
    await client.apply(deployments('job'), deployment('job', 'node:22', {}, { 'ploy.app': 'app_3' }));

    const merged = await client.patch<FakeObject>(deployments('web'), { metadata: { labels: { tier: null, color: 'blue' } }, spec: { replicas: 4 } });
    assert.deepEqual(merged.metadata.labels, { 'ploy.managed': 'true', 'ploy.app': 'app_1', color: 'blue' });
    assert.equal(merged.spec.replicas, 4);
    assert.equal(merged.spec.template.spec.containers[0].image, 'nginx:1');

    const patched = await client.patch<FakeObject>(
      deployments('web'),
      [
        { op: 'test', path: '/spec/replicas', value: 4 },
        { op: 'replace', path: '/spec/replicas', value: 1 },
        { op: 'add', path: '/metadata/annotations', value: {} },
        { op: 'add', path: '/metadata/annotations/example.com~1note', value: 'hi' },
        { op: 'remove', path: '/metadata/labels/color' },
        { op: 'add', path: '/spec/template/spec/containers/-', value: { name: 'sidecar', image: 'envoy:1' } },
      ],
      'json',
    );
    assert.equal(patched.spec.replicas, 1);
    assert.equal(patched.metadata.annotations?.['example.com/note'], 'hi');
    assert.equal(patched.metadata.labels?.color, undefined);
    assert.equal(patched.spec.template.spec.containers.length, 2);
    assert.equal((await refused(client.patch(deployments('web'), [{ op: 'test', path: '/spec/replicas', value: 9 }], 'json'))).status, 422);
    assert.equal((await refused(client.request('PATCH', deployments('web'), { body: {}, contentType: 'application/strategic-merge-patch+json' }))).status, 415);

    // Replacing an object from a version that is no longer the latest is a conflict.
    const current = (await client.get<FakeObject>(deployments('web'))) as FakeObject;
    const replaced = await client.request<FakeObject>('PUT', deployments('web'), { body: { ...current, spec: { ...current.spec, replicas: 2 } } });
    assert.equal(replaced.spec.replicas, 2);
    assert.equal(replaced.metadata.uid, current.metadata.uid);
    assert.equal((await refused(client.request('PUT', deployments('web'), { body: current }))).status, 409);

    const list = (selector: string): Promise<string[]> => client.get<{ items: FakeObject[] }>(deployments(), { labelSelector: selector }).then(names);
    assert.deepEqual(await list('ploy.managed=true'), ['api', 'job', 'web']);
    assert.deepEqual(await list('ploy.managed=true,tier=back'), ['api']);
    assert.deepEqual(await list('tier==back'), ['api']);
    assert.deepEqual(await list('tier!=back'), ['job', 'web']);
    assert.deepEqual(await list('tier'), ['api']);
    assert.deepEqual(await list('!tier, ploy.app != app_3'), ['web']);
    assert.equal((await refused(client.get(deployments(), { labelSelector: 'tier in (front,back)' }))).status, 400);
    assert.deepEqual(names(await client.get(deployments(), { fieldSelector: 'metadata.name=api' })), ['api']);
    assert.deepEqual(names(await client.get(deployments(), { fieldSelector: 'metadata.name!=api' })), ['job', 'web']);
    assert.equal((await refused(client.get(deployments(), { fieldSelector: 'spec.replicas=2' }))).status, 400);
    const everything = await client.get<{ kind: string; apiVersion: string; items: FakeObject[] }>(kubePath('apis', 'apps', 'v1', 'deployments'));
    assert.equal(everything?.kind, 'DeploymentList');
    assert.equal(everything?.apiVersion, 'apps/v1');
    assert.equal(everything?.items.length, 3);

    assert.equal(await client.delete(deployments(), { labelSelector: 'tier=back' }), true);
    assert.deepEqual(await list(''), ['job', 'web']);
  } finally {
    await close();
  }
});

test('a namespace has to exist, holds what is put in it, and takes it along when it goes', async () => {
  const { fake, client, close } = await cluster();
  try {
    const configMaps = (namespace: string, name?: string): string => kubePath('api', 'v1', 'namespaces', namespace, 'configmaps', ...(name === undefined ? [] : [name]));
    const config = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'settings' }, data: { a: '1' } };
    const absent = await refused(client.apply(configMaps('ploy-abc', 'settings'), config));
    assert.equal(absent.status, 404);
    assert.equal(absent.message, 'namespaces "ploy-abc" not found');

    const namespace = await client.apply<FakeObject>(kubePath('api', 'v1', 'namespaces', 'ploy-abc'), { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'ploy-abc', labels: { 'ploy.managed': 'true' } } });
    assert.deepEqual(namespace.metadata.labels, { 'ploy.managed': 'true', 'kubernetes.io/metadata.name': 'ploy-abc' });
    assert.equal(namespace.status.phase, 'Active');
    assert.equal(namespace.metadata.namespace, undefined);
    await client.apply(configMaps('ploy-abc', 'settings'), config);
    await client.apply(configMaps(NS, 'settings'), config);
    assert.equal(fake.find('ConfigMap', 'ploy-abc', 'settings')?.data.a, '1');
    assert.deepEqual((await client.get<{ items: FakeObject[] }>(kubePath('api', 'v1', 'configmaps')))?.items.map((item) => item.metadata.namespace), [NS, 'ploy-abc']);
    assert.deepEqual(names(await client.get(kubePath('api', 'v1', 'namespaces'), { labelSelector: 'ploy.managed=true' })), ['ploy-abc']);

    assert.equal(await client.delete(kubePath('api', 'v1', 'namespaces', 'ploy-abc')), true);
    assert.equal(await client.get(configMaps('ploy-abc', 'settings')), null);
    assert.equal(fake.all('ConfigMap').length, 1);
  } finally {
    await close();
  }
});

test('what a real API server would refuse is refused here too', async () => {
  const { client, close } = await cluster();
  try {
    const core = (resource: string, name: string): string => kubePath('api', 'v1', 'namespaces', NS, resource, name);
    const service = (name: string, ports: unknown[]) => ({ apiVersion: 'v1', kind: 'Service', metadata: { name }, spec: { selector: { app: 'web' }, ports } });
    const invalid = async (promise: Promise<unknown>, message: RegExp): Promise<void> => {
      const error = await refused(promise);
      assert.equal(error.status, 422);
      assert.match(error.message, message);
    };
    // A Service is a DNS name of its own.
    await invalid(client.apply(core('services', '2048'), service('2048', [{ port: 80 }])), /^Service "2048" is invalid: metadata.name/);
    await invalid(client.apply(core('services', 'web'), service('web', [{ port: 80 }, { port: 81 }])), /spec.ports/);
    await invalid(client.apply(core('services', 'web'), service('web', [{ name: 'p80', port: 80 }, { name: 'p80', port: 81 }])), /spec.ports/);
    const made = await client.apply<FakeObject>(core('services', 'web'), service('web', [{ name: 'p80', port: 80 }, { name: 'p81', port: 81 }]));
    assert.equal(made.spec.type, 'ClusterIP');
    assert.match(made.spec.clusterIP, /^10\.43\.\d+\.\d+$/);

    const secret = (data: Record<string, string>, extra: Record<string, unknown> = {}) => ({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 'env' }, data, ...extra });
    await invalid(client.apply(core('secrets', 'env'), secret({ PORT: 'three thousand' })), /illegal base64/);
    await invalid(client.apply(core('secrets', 'env'), secret({ PORT: 'MzAwMA' })), /illegal base64/);
    const stored = await client.apply<FakeObject>(core('secrets', 'env'), secret({ PORT: 'MzAwMA==' }, { immutable: true, stringData: { NAME: 'web' } }));
    assert.deepEqual(stored.data, { PORT: 'MzAwMA==', NAME: 'd2Vi' });
    assert.equal(stored.stringData, undefined);
    assert.equal(stored.type, 'Opaque');
    // The same content again is fine; other content is not.
    await client.apply(core('secrets', 'env'), secret({ PORT: 'MzAwMA==', NAME: 'd2Vi' }, { immutable: true }));
    await invalid(client.apply(core('secrets', 'env'), secret({ PORT: 'ODA4MA==', NAME: 'd2Vi' }, { immutable: true })), /immutable/);
    await invalid(client.apply(core('configmaps', 'proxy'), { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'proxy' }, binaryData: { 'ploy.json.gz': '{"not":"base64"}' } }), /binaryData/);

    await client.apply(deployments('web'), deployment('web', 'nginx:1'));
    await invalid(client.apply(deployments('web'), deployment('web', 'nginx:1', { selector: { matchLabels: { app: 'web', more: 'x' } }, template: { metadata: { labels: { app: 'web', more: 'x' } }, spec: { containers: [] } } })), /spec.selector.*immutable/);
    await invalid(client.apply(deployments('api'), deployment('api', 'nginx:1', { selector: { matchLabels: { app: 'other' } } })), /does not match template/);
    await invalid(client.apply(deployments('long'), deployment('long', 'nginx:1', {}, { image: 'registry.example.com/team/app:1' })), /metadata.labels/);
    await invalid(client.apply(deployments('Web_1'), deployment('Web_1', 'nginx:1')), /metadata.name/);
  } finally {
    await close();
  }
});

test('what the fake does not serve answers 404 with its own words, and every request is on record', async () => {
  const { fake, client, close } = await cluster();
  try {
    for (const path of ['/nope', '/apis/unknown.example.com/v1/things', '/apis/apps/v2/deployments', kubePath('api', 'v1', 'pods', 'web-1'), kubePath('api', 'v1', 'namespaces', NS, 'nodes'), `${deployments('web')}/unknown`]) {
      const error = await refused(client.request('GET', path));
      assert.equal(error.status, 404, path);
      assert.equal(error.message, 'fake cluster: unhandled', path);
    }
    assert.equal((await refused(client.request('GET', pods('ghost')))).message, 'pods "ghost" not found');
    assert.equal((await refused(client.request('GET', deployments('ghost')))).message, 'deployments.apps "ghost" not found');

    // A test's own handler, for what the fake does not know or should answer differently.
    fake.on('GET', /^\/api\/v1\/nodes\/[^/]+\/proxy\/stats\/summary$/, (call) => ({ status: 200, body: { node: { nodeName: call.path.split('/')[4] } } }));
    assert.deepEqual(await client.request('GET', kubePath('api', 'v1', 'nodes', 'node-1', 'proxy', 'stats', 'summary')), { node: { nodeName: 'node-1' } });
    fake.on('GET', '/version', () => undefined);
    assert.equal((await client.request<{ minor: string }>('GET', '/version')).minor, '37');

    // A failure a test asks for, a given number of times, for one method.
    fake.failNext(/\/deployments\/web$/, 503, { times: 2, method: 'PATCH' });
    assert.equal(await client.get(deployments('web')), null);
    assert.equal((await refused(client.apply(deployments('web'), deployment('web', 'nginx:1')))).status, 503);
    assert.equal((await refused(client.apply(deployments('web'), deployment('web', 'nginx:1')))).status, 503);
    await client.apply(deployments('web'), deployment('web', 'nginx:1'));

    fake.calls.length = 0;
    await client.request('POST', kubePath('api', 'v1', 'namespaces'), { body: { metadata: { name: 'team' } }, query: { dryRun: 'All' } });
    assert.deepEqual(
      fake.calls.map(({ method, path, query, body }) => ({ method, path, query, body })),
      [{ method: 'POST', path: '/api/v1/namespaces', query: { dryRun: 'All' }, body: { metadata: { name: 'team' } } }],
    );
  } finally {
    await close();
  }
});

test('a test can serve a kind the fake does not list, and reach into the store directly', async () => {
  const { fake, client, close } = await cluster();
  try {
    const routes = (name?: string): string => kubePath('apis', 'traefik.io', 'v1alpha1', 'namespaces', NS, 'ingressroutes', ...(name === undefined ? [] : [name]));
    assert.equal((await refused(client.request('GET', routes()))).message, 'fake cluster: unhandled');
    fake.register('traefik.io', 'v1alpha1', 'ingressroutes', 'IngressRoute', true);
    const made = await client.apply<FakeObject>(routes('web'), { apiVersion: 'traefik.io/v1alpha1', kind: 'IngressRoute', metadata: { name: 'web' }, spec: { entryPoints: ['websecure'] } });
    assert.deepEqual([made.apiVersion, made.kind, made.metadata.namespace], ['traefik.io/v1alpha1', 'IngressRoute', NS]);
    assert.deepEqual(names(await client.get(routes())), ['web']);
    assert.ok((await client.request<{ groups: { name: string }[] }>('GET', '/apis')).groups.some((group) => group.name === 'traefik.io'));
    assert.equal(fake.find('IngressRoute', NS, 'web')?.spec.entryPoints[0], 'websecure');

    // A name the server makes up.
    const event = await client.request<FakeObject>('POST', kubePath('api', 'v1', 'namespaces', NS, 'events'), { body: { metadata: { generateName: 'web.' }, reason: 'Pulled' } });
    assert.match(event.metadata.name, /^web\.[a-z0-9]{5}$/);

    // What an object owns goes with it, unless the delete says to leave it.
    await client.apply(deployments('web'), deployment('web', 'nginx:1'));
    await client.apply(deployments('api'), deployment('api', 'node:22'));
    fake.settle();
    assert.equal(fake.all('Pod', NS).length, 4);
    await client.delete(deployments('web'), { propagationPolicy: 'Orphan' });
    assert.equal(fake.all('Pod', NS).length, 4);
    fake.remove('Deployment', NS, 'api');
    assert.deepEqual(fake.all('Pod', NS).map((pod) => pod.metadata.labels?.app), ['web', 'web']);
    fake.remove('Deployment', NS, 'api');

    // `put` writes past the API: a cluster-wide object has no namespace, and an object written again stays the same one.
    const node = fake.put({ kind: 'Node', metadata: { name: 'node-1', namespace: 'ignored', labels: { zone: 'a' } }, status: { conditions: [{ type: 'Ready', status: 'False' }] } });
    assert.equal(node.metadata.namespace, undefined);
    assert.equal(fake.find('Node', null, 'node-1'), node);
    assert.equal((await client.get<FakeObject>(kubePath('api', 'v1', 'nodes', 'node-1')))?.status.conditions[0].status, 'False');
    assert.throws(() => fake.put({ kind: 'Gadget', metadata: { name: 'x' } }), /Gadget/);
  } finally {
    await close();
  }
});

test('the cluster describes itself: version, readiness, API groups, access review, nodes and storage', async () => {
  const { fake, client, close } = await cluster({ nodes: 2, version: 'v1.36.8+k3s1' });
  try {
    assert.deepEqual(await client.request('GET', '/version').then((version) => [(version as { gitVersion: string }).gitVersion, (version as { minor: string }).minor]), ['v1.36.8+k3s1', '36']);
    assert.equal(await client.request('GET', '/readyz', { timeoutMs: 5_000 }), 'ok');

    const groups = (await client.request<{ groups: { name: string }[] }>('GET', '/apis')).groups.map((group) => group.name);
    for (const group of ['apps', 'autoscaling', 'networking.k8s.io', 'storage.k8s.io', 'metrics.k8s.io']) assert.ok(groups.includes(group), group);
    const metrics = await client.get<{ versions: { groupVersion: string; version: string }[]; preferredVersion: { version: string } }>('/apis/metrics.k8s.io');
    assert.deepEqual(metrics?.versions, [{ groupVersion: 'metrics.k8s.io/v1beta1', version: 'v1beta1' }]);
    assert.equal(metrics?.preferredVersion.version, 'v1beta1');
    const resources = await client.request<{ resources: { name: string; namespaced: boolean }[] }>('GET', '/apis/apps/v1');
    assert.deepEqual(resources.resources.find((resource) => resource.name === 'deployments'), { name: 'deployments', singularName: 'deployment', namespaced: true, kind: 'Deployment' });

    const review = { apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview', spec: { resourceAttributes: { verb: '*', resource: '*', group: '*' } } };
    const reviews = kubePath('apis', 'authorization.k8s.io', 'v1', 'selfsubjectaccessreviews');
    assert.equal((await client.request<FakeObject>('POST', reviews, { body: review })).status.allowed, true);
    fake.allowed = false;
    const denied = await client.request<FakeObject>('POST', reviews, { body: review });
    assert.equal(denied.status.allowed, false);
    assert.deepEqual(denied.spec, review.spec);

    const nodes = await client.get<{ items: FakeObject[] }>(kubePath('api', 'v1', 'nodes'));
    assert.deepEqual(names(nodes), ['node-1', 'node-2']);
    const node = nodes?.items[0];
    assert.equal(node?.metadata.labels?.['node-role.kubernetes.io/control-plane'], 'true');
    assert.equal(nodes?.items[1]?.metadata.labels?.['node-role.kubernetes.io/control-plane'], undefined);
    assert.equal(node?.metadata.labels?.['kubernetes.io/arch'], 'amd64');
    assert.equal(node?.status.nodeInfo.kubeletVersion, 'v1.36.8+k3s1');
    assert.equal(node?.status.capacity.cpu, '4');
    assert.equal(node?.status.conditions[0].status, 'True');
    fake.addNode('arm-1', { arch: 'arm64', ready: false, cpus: 2, memory: '4Gi', address: '10.0.0.9' });
    const arm = await client.get<FakeObject>(kubePath('api', 'v1', 'nodes', 'arm-1'));
    assert.equal(arm?.status.nodeInfo.architecture, 'arm64');
    assert.equal(arm?.status.conditions[0].status, 'False');
    assert.equal(arm?.status.addresses[0].address, '10.0.0.9');

    const classes = await client.get<{ items: FakeObject[] }>(kubePath('apis', 'storage.k8s.io', 'v1', 'storageclasses'));
    assert.equal(classes?.items[0]?.metadata.annotations?.['storageclass.kubernetes.io/is-default-class'], 'true');
    assert.equal(classes?.items[0]?.provisioner, 'rancher.io/local-path');
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------------------- the fake: controllers

test('a Deployment becomes a ReplicaSet, pods spread over the nodes, and a status that says when it is done', async () => {
  const { fake, client, close } = await cluster({ nodes: 2 });
  try {
    await client.apply(deployments('web'), deployment('web', 'nginx:1', { replicas: 3 }));
    assert.equal(fake.all('Pod', NS).length, 0, 'nothing happens until the controllers run');

    assert.equal(fake.tick(), true);
    const started = (await client.get<FakeObject>(deployments('web'))) as FakeObject;
    assert.equal(started.status.observedGeneration, 1);
    assert.equal(started.status.replicas, 3);
    assert.equal(started.status.updatedReplicas, 3);
    assert.equal(started.status.unavailableReplicas, 3);
    assert.equal('availableReplicas' in started.status, false, 'a count of zero is left out');
    assert.equal(condition(started, 'Available').status, 'False');
    assert.deepEqual([condition(started, 'Progressing').status, condition(started, 'Progressing').reason], ['True', 'ReplicaSetUpdated']);
    const creating = await client.get<{ items: FakeObject[] }>(pods(), { labelSelector: 'app=web' });
    assert.equal(creating?.items.length, 3);
    for (const item of creating?.items ?? []) {
      assert.equal(item.status.phase, 'Pending');
      assert.equal(readPod(item).waiting, 'ContainerCreating');
      assert.equal(readPod(item).ready, false);
      assert.equal(podProblem(readPod(item), Date.now()), null);
    }

    fake.settle();
    const done = (await client.get<FakeObject>(deployments('web'))) as FakeObject;
    assert.deepEqual([done.status.replicas, done.status.updatedReplicas, done.status.readyReplicas, done.status.availableReplicas], [3, 3, 3, 3]);
    assert.equal('unavailableReplicas' in done.status, false);
    assert.equal(done.status.observedGeneration, done.metadata.generation);
    assert.deepEqual([condition(done, 'Available').status, condition(done, 'Available').reason], ['True', 'MinimumReplicasAvailable']);
    assert.deepEqual([condition(done, 'Progressing').status, condition(done, 'Progressing').reason], ['True', 'NewReplicaSetAvailable']);
    assert.equal(done.metadata.annotations?.['deployment.kubernetes.io/revision'], '1');
    assert.equal(fake.tick(), false, 'a settled cluster stays as it is');

    const [set] = fake.all('ReplicaSet', NS);
    assert.match(set?.metadata.name ?? '', /^web-[bcdfghjklmnpqrstvwxz2456789]{10}$/);
    assert.equal(set?.metadata.ownerReferences?.[0]?.uid, done.metadata.uid);
    assert.equal(set?.metadata.ownerReferences?.[0]?.kind, 'Deployment');
    assert.deepEqual([set?.spec.replicas, set?.status.replicas, set?.status.readyReplicas], [3, 3, 3]);
    const running = fake.all('Pod', NS).map(readPod);
    for (const [index, pod] of running.entries()) {
      const raw = fake.all('Pod', NS)[index];
      assert.match(pod.name, /^web-[bcdfghjklmnpqrstvwxz2456789]{10}-[bcdfghjklmnpqrstvwxz2456789]{5}$/);
      assert.equal(raw?.metadata.ownerReferences?.[0]?.uid, set?.metadata.uid);
      assert.equal(raw?.metadata.labels?.app, 'web');
      assert.equal(raw?.metadata.labels?.['pod-template-hash'], set?.metadata.labels?.['pod-template-hash']);
      assert.match(raw?.status.podIP, /^10\.42\.\d+\.\d+$/);
      assert.deepEqual([pod.phase, pod.ready, pod.restartCount, pod.waiting, pod.image], ['Running', true, 0, null, 'nginx:1']);
      assert.ok(pod.startedAt !== null && !Number.isNaN(Date.parse(pod.startedAt)));
    }
    assert.deepEqual(running.map((pod) => pod.node).sort(), ['node-1', 'node-1', 'node-2']);

    // A pod that goes is made again; the Deployment going takes everything along.
    const victim = running[0]?.name ?? '';
    await client.delete(pods(victim));
    fake.settle();
    assert.equal(fake.all('Pod', NS).length, 3);
    assert.equal(fake.find('Pod', NS, victim), undefined);
    await client.delete(deployments('web'));
    assert.equal(fake.all('ReplicaSet', NS).length + fake.all('Pod', NS).length, 0);
  } finally {
    await close();
  }
});

test('a rolling update keeps the old pods serving until the new ones are ready, and a template that comes back reuses its ReplicaSet', async () => {
  const { fake, client, close } = await cluster();
  try {
    const rolling = { replicas: 4, revisionHistoryLimit: 2, strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: '25%' } } };
    await client.apply(deployments('web'), deployment('web', 'nginx:1', rolling));
    fake.settle();

    await client.apply(deployments('web'), deployment('web', 'nginx:2', rolling));
    const live = fake.find('Deployment', NS, 'web');
    let passes = 0;
    while (fake.tick()) {
      passes += 1;
      const ready = fake.all('Pod', NS).filter((pod) => readPod(pod).ready).length;
      assert.ok(ready >= 4, `pass ${passes}: ${ready} pods serve`);
      assert.ok(fake.all('Pod', NS).length <= 5, `pass ${passes}: no more than one pod above the wanted four`);
      assert.equal(condition(live, 'Available').status, 'True');
    }
    assert.ok(passes >= 4 && passes <= 20, `a rollout takes a few passes, took ${passes}`);
    assert.deepEqual(fake.all('Pod', NS).map((pod) => readPod(pod).image), ['nginx:2', 'nginx:2', 'nginx:2', 'nginx:2']);
    assert.deepEqual([live?.status.replicas, live?.status.updatedReplicas, live?.status.availableReplicas, live?.status.observedGeneration], [4, 4, 4, 2]);
    assert.equal(condition(live, 'Progressing').reason, 'NewReplicaSetAvailable');
    assert.equal(live?.metadata.annotations?.['deployment.kubernetes.io/revision'], '2');
    // The old ReplicaSet stays, empty, with the template a rollback needs.
    const sets = fake.all('ReplicaSet', NS);
    assert.deepEqual(sets.map((set) => [set.spec.template.spec.containers[0].image, set.spec.replicas]).sort(), [['nginx:1', 0], ['nginx:2', 4]]);

    await client.apply(deployments('web'), deployment('web', 'nginx:1', rolling));
    fake.settle();
    assert.equal(fake.all('ReplicaSet', NS).length, 2);
    assert.equal(live?.metadata.annotations?.['deployment.kubernetes.io/revision'], '3');
    assert.deepEqual(fake.all('Pod', NS).map((pod) => readPod(pod).image), ['nginx:1', 'nginx:1', 'nginx:1', 'nginx:1']);

    // History is kept only as far as it is asked for.
    for (const image of ['nginx:3', 'nginx:4', 'nginx:5']) {
      await client.apply(deployments('web'), deployment('web', image, rolling));
      fake.settle();
    }
    assert.equal(fake.all('ReplicaSet', NS).length, 3, 'the running one and two old ones');
  } finally {
    await close();
  }
});

test('a new version that never gets ready leaves the old one running, and the status says the rollout is not done', async () => {
  const { fake, client, close } = await cluster();
  try {
    const spec = { replicas: 2, progressDeadlineSeconds: 0, strategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: '25%' } } };
    await client.apply(deployments('web'), deployment('web', 'nginx:1', spec));
    fake.settle();
    const lift = fake.fault('unready', { deployment: 'web', image: 'nginx:2' });
    await client.apply(deployments('web'), deployment('web', 'nginx:2', spec));
    fake.settle();

    const live = fake.find('Deployment', NS, 'web');
    const all = fake.all('Pod', NS).map(readPod);
    assert.deepEqual(all.filter((pod) => pod.image === 'nginx:1').map((pod) => pod.ready), [true, true]);
    const fresh = all.filter((pod) => pod.image === 'nginx:2');
    assert.equal(fresh.length, 1);
    assert.deepEqual([fresh[0]?.phase, fresh[0]?.ready, fresh[0]?.waiting], ['Running', false, null]);
    assert.ok(fresh[0]?.startedAt !== null, 'its container runs, so the health timer of a rollout can start');
    assert.equal(podProblem(fresh[0] as ReturnType<typeof readPod>, Date.now()), null, 'not ready yet is not a problem by itself');
    assert.deepEqual([live?.status.replicas, live?.status.updatedReplicas, live?.status.availableReplicas, live?.status.unavailableReplicas], [3, 1, 2, 1]);
    assert.equal(live?.status.observedGeneration, live?.metadata.generation);
    assert.equal(condition(live, 'Available').status, 'True');

    // Kubernetes reports a rollout that makes no progress, and does nothing else about it.
    await sleep(5);
    fake.tick();
    assert.deepEqual([condition(live, 'Progressing').status, condition(live, 'Progressing').reason], ['False', 'ProgressDeadlineExceeded']);
    assert.equal(fake.all('Pod', NS).length, 3);

    lift();
    fake.settle();
    assert.deepEqual(fake.all('Pod', NS).map((pod) => [readPod(pod).image, readPod(pod).ready]), [['nginx:2', true], ['nginx:2', true]]);
    assert.equal(condition(live, 'Progressing').reason, 'NewReplicaSetAvailable');
  } finally {
    await close();
  }
});

test('pods can be made to fail the ways pods fail: no image, a crash loop, no memory, no node', async () => {
  const { fake, client, close } = await cluster();
  try {
    const only = async (name: string): Promise<FakeObject> => {
      await client.apply(deployments(name), deployment(name, `${name}:1`, { replicas: 1 }));
      fake.settle();
      return fake.all('Pod', NS).find((pod) => pod.metadata.labels?.app === name) as FakeObject;
    };

    fake.fault('pull', { image: 'ghost:1' });
    await client.apply(deployments('ghost'), deployment('ghost', 'ghost:1', { replicas: 1 }));
    fake.tick();
    fake.tick();
    const ghost = fake.all('Pod', NS)[0] as FakeObject;
    assert.deepEqual([readPod(ghost).phase, readPod(ghost).waiting], ['Pending', 'ErrImagePull']);
    fake.settle();
    assert.equal(readPod(ghost).waiting, 'ImagePullBackOff');
    assert.equal(readPod(ghost).node, 'node-1');
    assert.deepEqual(podProblem(readPod(ghost), Date.now()), { reason: 'pull_failed', text: 'The image ghost:1 could not be pulled (ImagePullBackOff)' });
    assert.equal(fake.find('Deployment', NS, 'ghost')?.status.unavailableReplicas, 1);
    assert.equal(condition(fake.find('Deployment', NS, 'ghost'), 'Available').status, 'False');

    fake.fault('crash', { deployment: 'crash' });
    const crash = await only('crash');
    const before = readPod(crash);
    assert.deepEqual([before.phase, before.ready, before.waiting, before.lastExit], ['Running', false, 'CrashLoopBackOff', { code: 1, reason: 'Error' }]);
    assert.equal(podProblem(before, Date.now())?.reason, 'crash');
    // It restarts on every pass; `settle` does not wait for that to end.
    assert.equal(fake.tick(), false);
    assert.equal(readPod(crash).restartCount, before.restartCount + 1);
    assert.notEqual(crash.metadata.resourceVersion, '');

    fake.fault('oom', { labels: { app: 'oom' } });
    const oom = await only('oom');
    assert.deepEqual(readPod(oom).lastExit, { code: 137, reason: 'OOMKilled' });
    assert.equal(podProblem(readPod(oom), Date.now())?.reason, 'oom');

    const lift = fake.fault('unschedulable', (pod) => pod.metadata.labels?.app === 'big');
    const big = await only('big');
    assert.deepEqual([readPod(big).phase, readPod(big).node, readPod(big).unschedulable], ['Pending', null, true]);
    assert.equal(podProblem(readPod(big), Date.now()), null);
    assert.equal(podProblem(readPod(big), Date.now() + 31_000)?.reason, 'unschedulable');
    lift();
    fake.settle();
    assert.deepEqual([readPod(big).ready, readPod(big).node], [true, 'node-1']);

    // A node selector no ready node satisfies has the same effect, and a node that fits ends it.
    await client.apply(deployments('arm'), deployment('arm', 'arm:1', { replicas: 1, template: { metadata: { labels: { app: 'arm' } }, spec: { nodeSelector: { 'kubernetes.io/arch': 'arm64' }, containers: [{ name: 'app', image: 'arm:1' }] } } }));
    fake.settle();
    const arm = fake.all('Pod', NS).find((pod) => pod.metadata.labels?.app === 'arm') as FakeObject;
    assert.equal(readPod(arm).unschedulable, true);
    fake.addNode('arm-1', { arch: 'arm64' });
    fake.settle();
    assert.deepEqual([readPod(arm).ready, readPod(arm).node], [true, 'arm-1']);
  } finally {
    await close();
  }
});

test('Recreate stops the old pods first, a scale to nothing leaves a status without counts, and a status set by hand stays', async () => {
  const { fake, client, close } = await cluster();
  try {
    await client.apply(deployments('worker'), deployment('worker', 'job:1', { strategy: { type: 'Recreate' } }));
    fake.settle();
    await client.apply(deployments('worker'), deployment('worker', 'job:2', { strategy: { type: 'Recreate' } }));
    fake.tick();
    assert.equal(fake.all('Pod', NS).length, 0, 'the old ones are gone before a new one exists');
    assert.equal(condition(fake.find('Deployment', NS, 'worker'), 'Available').status, 'False');
    assert.equal(condition(fake.find('Deployment', NS, 'worker'), 'Progressing').reason, 'ReplicaSetUpdated');
    fake.settle();
    assert.deepEqual(fake.all('Pod', NS).map((pod) => [readPod(pod).image, readPod(pod).ready]), [['job:2', true], ['job:2', true]]);

    // What a test writes into a status stays until the object's state moves on.
    const pod = fake.all('Pod', NS)[0] as FakeObject;
    pod.status.containerStatuses[0].restartCount = 7;
    const live = fake.find('Deployment', NS, 'worker') as FakeObject;
    live.status.conditions[0] = { type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable', lastTransitionTime: '2026-12-25T09:00:00Z' };
    fake.settle();
    assert.equal((await client.get<FakeObject>(pods(pod.metadata.name)))?.status.containerStatuses[0].restartCount, 7);
    assert.equal(condition((await client.get<FakeObject>(deployments('worker'))) as FakeObject, 'Available').lastTransitionTime, '2026-12-25T09:00:00Z');
    // …and the status subresource writes it through the API, where a write to the object does not.
    await client.patch(`${pods(pod.metadata.name)}/status`, { status: { phase: 'Failed' } });
    assert.equal(pod.status.phase, 'Failed');
    await client.patch(pods(pod.metadata.name), { status: { phase: 'Succeeded' }, metadata: { annotations: { 'ploy.config': 'abc' } } });
    assert.equal(pod.status.phase, 'Failed');
    assert.equal(pod.metadata.annotations?.['ploy.config'], 'abc');

    const scale = `${deployments('worker')}/scale`;
    const read = await client.get<FakeObject>(scale);
    assert.deepEqual([read?.kind, read?.spec.replicas, read?.status.replicas, read?.status.selector], ['Scale', 2, 2, 'app=worker']);
    await client.patch(scale, { spec: { replicas: 0 } });
    fake.settle();
    assert.equal(fake.all('Pod', NS).length, 0);
    const stopped = (await client.get<FakeObject>(deployments('worker'))) as FakeObject;
    assert.equal(stopped.spec.replicas, 0);
    assert.equal(stopped.status.observedGeneration, stopped.metadata.generation);
    assert.deepEqual(Object.keys(stopped.status).sort(), ['conditions', 'observedGeneration']);
    assert.equal(condition(stopped, 'Available').status, 'True');
    assert.equal(condition(stopped, 'Progressing').reason, 'NewReplicaSetAvailable');
    assert.equal((await client.get<FakeObject>(scale))?.spec.replicas, 0);
    assert.equal((await refused(client.patch(scale, { spec: { replicas: -1 } }))).status, 422);

    await client.request('PUT', scale, { body: { spec: { replicas: 3 } } });
    fake.settle();
    assert.equal(fake.find('Deployment', NS, 'worker')?.status.availableReplicas, 3);
  } finally {
    await close();
  }
});

test('a load balancer gets its address from the setting, and a volume claim is bound when there is storage for it', async () => {
  const { fake, client, close } = await cluster();
  try {
    const service = (name: string, type?: string) => ({ apiVersion: 'v1', kind: 'Service', metadata: { name }, spec: { ...(type === undefined ? {} : { type }), selector: { app: 'proxy' }, ports: [{ name: 'http', port: 80 }, { name: 'https', port: 443 }] } });
    const services = (name: string): string => kubePath('api', 'v1', 'namespaces', NS, 'services', name);
    await client.apply(services('proxy'), service('proxy', 'LoadBalancer'));
    await client.apply(services('inner'), service('inner'));
    fake.settle();
    assert.deepEqual((await client.get<FakeObject>(services('proxy')))?.status.loadBalancer, { ingress: [{ ip: '203.0.113.10', ipMode: 'VIP' }] });
    assert.deepEqual((await client.get<FakeObject>(services('inner')))?.status.loadBalancer, {});
    fake.loadBalancer = 'a1b2c3.elb.example.com';
    fake.settle();
    assert.deepEqual(fake.find('Service', NS, 'proxy')?.status.loadBalancer, { ingress: [{ hostname: 'a1b2c3.elb.example.com' }] });
    fake.loadBalancer = null;
    fake.settle();
    assert.deepEqual(fake.find('Service', NS, 'proxy')?.status.loadBalancer, {});
    // One Service holds the ports, another waits: an address per Service.
    await client.apply(services('traefik'), service('traefik', 'LoadBalancer'));
    fake.loadBalancer = (item) => (item.metadata.name === 'traefik' ? '10.0.0.1' : null);
    fake.settle();
    assert.deepEqual([fake.find('Service', NS, 'traefik')?.status.loadBalancer.ingress?.[0].ip, fake.find('Service', NS, 'proxy')?.status.loadBalancer.ingress], ['10.0.0.1', undefined]);

    const claim = (name: string, storageClassName?: string) => ({ apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } }, ...(storageClassName === undefined ? {} : { storageClassName }) } });
    const claims = (name: string): string => kubePath('api', 'v1', 'namespaces', NS, 'persistentvolumeclaims', name);
    await client.apply(claims('data'), claim('data'));
    fake.settle();
    // The default class of k3s makes a volume when a pod first needs it.
    assert.equal(fake.find('PersistentVolumeClaim', NS, 'data')?.status.phase, 'Pending');
    const withVolume = (name: string, claimName: string) => deployment(name, 'caddy:2', { replicas: 1, template: { metadata: { labels: { app: name } }, spec: { containers: [{ name: 'caddy', image: 'caddy:2' }], volumes: [{ name: 'data', persistentVolumeClaim: { claimName } }] } } });
    await client.apply(deployments('proxy'), withVolume('proxy', 'data'));
    fake.settle();
    const bound = await client.get<FakeObject>(claims('data'));
    assert.deepEqual([bound?.status.phase, bound?.spec.storageClassName, bound?.status.capacity.storage], ['Bound', 'local-path', '1Gi']);
    assert.match(bound?.spec.volumeName, /^pvc-/);
    assert.equal(fake.find('Deployment', NS, 'proxy')?.status.availableReplicas, 1);

    // A class that does not exist: the claim waits, and so does the pod that needs it.
    await client.apply(claims('lost'), claim('lost', 'fast-ssd'));
    await client.apply(deployments('stuck'), withVolume('stuck', 'lost'));
    fake.settle();
    assert.equal(fake.find('PersistentVolumeClaim', NS, 'lost')?.status.phase, 'Pending');
    const stuck = readPod(fake.all('Pod', NS).find((pod) => pod.metadata.labels?.app === 'stuck'));
    assert.deepEqual([stuck.phase, stuck.unschedulable, stuck.node], ['Pending', true, null]);
    fake.put({ kind: 'StorageClass', metadata: { name: 'fast-ssd' }, provisioner: 'ebs.csi.aws.com', volumeBindingMode: 'Immediate' });
    fake.settle();
    assert.equal(fake.find('PersistentVolumeClaim', NS, 'lost')?.status.phase, 'Bound');
    assert.equal(fake.find('Deployment', NS, 'stuck')?.status.availableReplicas, 1);
  } finally {
    await close();
  }
});

test('a cluster without a default storage class or a metrics API says so, and the metrics API reports what a test sets', async () => {
  const bare = await cluster({ storageClass: false });
  try {
    assert.deepEqual(names(await bare.client.get(kubePath('apis', 'storage.k8s.io', 'v1', 'storageclasses'))), []);
    const claim = { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'data' }, spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '1Gi' } } } };
    await bare.client.apply(kubePath('api', 'v1', 'namespaces', NS, 'persistentvolumeclaims', 'data'), claim);
    bare.fake.settle();
    assert.equal(bare.fake.find('PersistentVolumeClaim', NS, 'data')?.status.phase, 'Pending');

    bare.fake.metrics = false;
    assert.equal(await bare.client.get('/apis/metrics.k8s.io'), null);
    assert.equal(await bare.client.get(kubePath('apis', 'metrics.k8s.io', 'v1beta1', 'pods')), null);
    assert.equal((await bare.client.request<{ groups: { name: string }[] }>('GET', '/apis')).groups.some((group) => group.name === 'metrics.k8s.io'), false);
  } finally {
    await bare.close();
  }

  const { fake, client, close } = await cluster({ nodes: 2 });
  try {
    await client.apply(deployments('web'), deployment('web', 'nginx:1', { replicas: 2, template: { metadata: { labels: { app: 'web', 'ploy.app': 'app_1' } }, spec: { containers: [{ name: 'app', image: 'nginx:1' }] } } }));
    await client.apply(deployments('api'), deployment('api', 'node:22', { replicas: 1 }));
    fake.settle();
    const metrics = (...rest: string[]): string => kubePath('apis', 'metrics.k8s.io', 'v1beta1', ...rest);
    // Nothing is reported for a pod without a sample.
    assert.deepEqual(names(await client.get(metrics('pods'))), []);

    fake.usage.pod = (pod) => (pod.metadata.labels?.app === 'web' ? { cpu: '250m', memory: '64Mi' } : { cpu: '12345678n', memory: '20480Ki' });
    fake.usage.node = (node) => (node.metadata.name === 'node-1' ? { cpu: '1500m', memory: '2Gi' } : null);
    const all = await client.get<{ kind: string; items: FakeObject[] }>(metrics('pods'));
    assert.equal(all?.kind, 'PodMetricsList');
    assert.equal(all?.items.length, 3);
    const mine = await client.get<{ items: FakeObject[] }>(metrics('pods'), { labelSelector: 'ploy.app=app_1' });
    assert.equal(mine?.items.length, 2);
    const sample = mine?.items[0];
    assert.deepEqual(sample?.containers, [{ name: 'app', usage: { cpu: '250m', memory: '64Mi' } }]);
    assert.equal(sample?.metadata.labels?.['ploy.app'], 'app_1');
    assert.equal(sample?.metadata.namespace, NS);
    assert.equal(sample?.window, '15s');
    assert.equal((await client.get<{ items: FakeObject[] }>(metrics('namespaces', NS, 'pods')))?.items.length, 3);
    assert.equal((await client.get<{ items: FakeObject[] }>(metrics('namespaces', 'kube-system', 'pods')))?.items.length, 0);
    assert.deepEqual((await client.get<FakeObject>(metrics('namespaces', NS, 'pods', sample?.metadata.name ?? '')))?.containers[0].usage, { cpu: '250m', memory: '64Mi' });
    assert.equal(await client.get(metrics('namespaces', NS, 'pods', 'ghost')), null);

    const nodes = await client.get<{ items: FakeObject[] }>(metrics('nodes'));
    assert.deepEqual(nodes?.items.map((item) => [item.metadata.name, item.usage]), [['node-1', { cpu: '1500m', memory: '2Gi' }]]);
    assert.deepEqual((await client.get<FakeObject>(metrics('nodes', 'node-1')))?.usage, { cpu: '1500m', memory: '2Gi' });

    // A pod that does not run has no sample, as with metrics-server.
    fake.fault('pull', { deployment: 'api' });
    await client.delete(pods(), { labelSelector: 'app=api' });
    fake.settle();
    assert.equal((await client.get<{ items: FakeObject[] }>(metrics('pods')))?.items.length, 2);
  } finally {
    await close();
  }
});

test('with its timer on, the fake rolls a Deployment out by itself', async () => {
  const fake = await startFakeCluster({ tickMs: 5 });
  const client = new KubeClient(fake.access);
  try {
    await client.apply(deployments('web'), deployment('web', 'nginx:1'));
    await until('the rollout', () => fake.find('Deployment', NS, 'web')?.status?.availableReplicas === 2);
    await client.apply(deployments('web'), deployment('web', 'nginx:2'));
    await until('the update', () => fake.all('Pod', NS).length === 2 && fake.all('Pod', NS).every((pod) => readPod(pod).image === 'nginx:2' && readPod(pod).ready));
  } finally {
    client.close();
    await fake.close();
  }
});
