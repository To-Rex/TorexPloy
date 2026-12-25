import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../db/database.ts';
import { LABEL_APP, LABEL_DEPLOYMENT } from '../docker/naming.ts';
import type { AppConfig } from '../lib/config.ts';
import { AppError } from '../lib/errors.ts';
import { silentLogger } from '../lib/logger.ts';
import { Secrets } from '../lib/secrets.ts';
import type { ConnectionManager } from '../servers/connections.ts';
import { createStores, type ApplicationRecord, type Stores } from '../store/index.ts';
import { KubeClient, KubeError } from './client.ts';
import { startFakeCluster, type FakeObject } from './fake.fixture.ts';
import { appLabels, kubeName, projectNamespace } from './names.ts';
import { KubePods, type KubeLogOptions } from './pods.ts';

const never = new AbortController().signal;

function podsOn(stores: Stores, client: KubeClient): KubePods {
  const connections = { kube: async () => client } as unknown as ConnectionManager;
  return new KubePods({ stores, connections, config: {} as AppConfig, logger: silentLogger() });
}

async function setup(t: TestContext) {
  const fake = await startFakeCluster({ tickMs: 0, nodes: 2 });
  const db = openDatabase(':memory:');
  const stores = createStores(db, new Secrets('k'.repeat(48)));
  const team = stores.teams.create('Acme');
  const server = stores.servers.createKube({ teamId: team.id, name: 'Cluster', sealedKubeconfig: 'sealed' });
  const project = stores.projects.create(team.id, 'Shop', null);
  const client = new KubeClient(fake.access);
  t.after(async () => {
    client.close();
    await fake.close();
    db.close();
  });
  const newApp = (name: string, projectId = project.id): ApplicationRecord =>
    stores.applications.create({
      projectId,
      teamId: team.id,
      serverId: server.id,
      name,
      slug: stores.projects.uniqueResourceSlug(projectId, name, 'app'),
      kind: 'web',
      sourceType: 'image',
      githubInstallationId: null,
      repository: null,
      gitUrl: null,
      branch: null,
      image: 'nginx:alpine',
      sealedHookToken: 'x',
    });
  const app = newApp('API');
  const namespace = projectNamespace(app.projectId);
  /** A Deployment of the application as the platform makes one, rolled out as far as it gets. */
  const deploy = (target: ApplicationRecord, options: { name?: string; replicas?: number; image?: string; deployment?: string } = {}): void => {
    const where = projectNamespace(target.projectId);
    if (fake.find('Namespace', null, where) === undefined) fake.put({ kind: 'Namespace', metadata: { name: where } });
    const labels = appLabels(target, team.id);
    fake.put({
      kind: 'Deployment',
      metadata: { name: options.name ?? kubeName(target), namespace: where, labels },
      spec: {
        replicas: options.replicas ?? 1,
        selector: { matchLabels: { [LABEL_APP]: target.id } },
        template: { metadata: { labels: { ...labels, [LABEL_DEPLOYMENT]: options.deployment ?? 'dep_1' } }, spec: { containers: [{ name: 'app', image: options.image ?? 'nginx:alpine' }] } },
      },
    });
    fake.settle();
  };
  /** The application's only pod, running. */
  const onePod = (): string => {
    deploy(app);
    return fake.all('Pod', namespace)[0]!.metadata.name;
  };
  return { fake, stores, team, server, project, client, app, namespace, newApp, deploy, onePod, pods: podsOn(stores, client) };
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > 5_000) throw new Error(`timed out waiting until ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function read(lines: AsyncIterable<{ stream: string; text: string }>): Promise<string[]> {
  const out: string[] = [];
  for await (const line of lines) {
    assert.equal(line.stream, 'stdout');
    out.push(line.text);
  }
  return out;
}

const stamp = (second: number, fraction = '000000000'): string => `2026-12-25T10:00:${String(second).padStart(2, '0')}.${fraction}Z`;

function rejection(reason: string): (error: unknown) => boolean {
  return (error) => {
    assert.ok(error instanceof AppError, `an AppError, not ${String(error)}`);
    assert.equal(error.params?.reason, reason);
    return true;
  };
}

// ---------------------------------------------------------------------------
// list, containers
// ---------------------------------------------------------------------------

test('list: the live pods of the application, oldest first then by name, without the ones being deleted', async (t) => {
  const { fake, pods, app, namespace, newApp, deploy } = await setup(t);
  assert.deepEqual(await pods.list(app), [], 'a namespace that does not exist holds no pods');

  deploy(app, { replicas: 3 });
  deploy(newApp('Worker'));
  const [a, b, c] = fake.all('Pod', namespace).filter((pod) => pod.metadata.labels?.[LABEL_APP] === app.id) as [FakeObject, FakeObject, FakeObject];
  a.metadata.creationTimestamp = '2026-12-25T10:00:02Z';
  b.metadata.creationTimestamp = '2026-12-25T10:00:01Z';
  c.metadata.creationTimestamp = '2026-12-25T10:00:01Z';

  const listed = await pods.list(app);
  assert.deepEqual(listed.map((pod) => pod.name), [b.metadata.name, c.metadata.name, a.metadata.name]);
  assert.deepEqual([listed[0]!.uid, listed[0]!.ready, listed[0]!.deployment, listed[0]!.phase], [b.metadata.uid, true, 'dep_1', 'Running']);
  const call = fake.calls.at(-1)!;
  assert.deepEqual([call.method, call.path, call.query], ['GET', `/api/v1/namespaces/${namespace}/pods`, { labelSelector: `ploy.app=${app.id}` }]);

  b.metadata.deletionTimestamp = '2026-12-25T10:05:00Z';
  assert.deepEqual((await pods.list(app)).map((pod) => pod.name), [c.metadata.name, a.metadata.name], 'a terminating pod is no replica');

  fake.failNext(/\/pods$/, 404);
  assert.deepEqual(await pods.list(app), [], 'a 404 is an empty list');
});

test('an unreachable cluster is a KubeError the caller sees', async (t) => {
  const { stores, app, server } = await setup(t);
  const gone = await startFakeCluster({ tickMs: 0 });
  const access = gone.access;
  await gone.close();
  const client = new KubeClient(access);
  t.after(() => client.close());
  const pods = podsOn(stores, client);
  const unreachable = (error: unknown): boolean => error instanceof KubeError && error.reason === 'kube_unreachable';
  await assert.rejects(pods.list(app), unreachable);
  await assert.rejects(pods.containers(app), unreachable);
  await assert.rejects(pods.state(app), unreachable);
  await assert.rejects(pods.sample(server), unreachable);
  await assert.rejects(pods.run(app, ['true']), unreachable);
  await assert.rejects(pods.tty(app, 'pod', ['sh'], { cols: 80, rows: 24 }), unreachable);
  await assert.rejects(read(pods.logs(app, 'pod', { follow: false, tail: 10, signal: never })), unreachable);
});

test('containers: pods in the words Docker has for containers', async (t) => {
  const { fake, pods, app, namespace, team, deploy } = await setup(t);
  fake.fault('unready', { image: 'slow:1' });
  fake.fault('unschedulable', { image: 'big:1' });
  fake.fault('crash', { image: 'crashy:1' });
  fake.fault('oom', { image: 'hungry:1' });
  const images = ['nginx:alpine', 'slow:1', 'big:1', 'crashy:1', 'hungry:1'];
  for (const image of images) deploy(app, { name: `api-${images.indexOf(image)}`, image });
  // What is left of a pod that ended (evicted, its node shut down): it stays in the API, and is no replica.
  fake.put({
    kind: 'Pod',
    metadata: { name: 'api-finished', namespace, labels: appLabels(app, team.id) },
    spec: { nodeName: 'node-1', containers: [{ name: 'app', image: 'done:1' }] },
    status: { phase: 'Succeeded', containerStatuses: [{ name: 'app', restartCount: 0, state: { terminated: { exitCode: 0, reason: 'Completed' } }, lastState: {} }] },
  });
  const byImage = [...images, 'done:1'].map((image) => fake.all('Pod', namespace).find((pod) => pod.spec.containers[0].image === image)!);
  byImage.forEach((pod, index) => (pod.metadata.creationTimestamp = `2026-12-25T10:00:0${index}Z`));
  const [running, unready, pending, crashing, hungry, finished] = byImage as [FakeObject, FakeObject, FakeObject, FakeObject, FakeObject, FakeObject];
  const restarts = (pod: FakeObject): number => pod.status.containerStatuses[0].restartCount;
  assert.ok(restarts(crashing) > 0 && restarts(hungry) > 0);

  assert.deepEqual(await pods.containers(app), [
    { replica: 0, name: running.metadata.name, node: running.spec.nodeName, service: null, state: 'running', health: 'healthy', startedAt: running.status.containerStatuses[0].state.running.startedAt, restartCount: 0, exitCode: null, oomKilled: false },
    { replica: 1, name: unready.metadata.name, node: unready.spec.nodeName, service: null, state: 'running', health: 'unhealthy', startedAt: unready.status.containerStatuses[0].state.running.startedAt, restartCount: 0, exitCode: null, oomKilled: false },
    { replica: 2, name: pending.metadata.name, node: null, service: null, state: 'created', health: null, startedAt: null, restartCount: 0, exitCode: null, oomKilled: false },
    { replica: 3, name: crashing.metadata.name, node: crashing.spec.nodeName, service: null, state: 'restarting', health: null, startedAt: null, restartCount: restarts(crashing), exitCode: 1, oomKilled: false },
    { replica: 4, name: hungry.metadata.name, node: hungry.spec.nodeName, service: null, state: 'restarting', health: null, startedAt: null, restartCount: restarts(hungry), exitCode: 137, oomKilled: true },
  ]);
  // The oldest pod is the one that ended: the first replica is still the first that lives.
  finished.metadata.creationTimestamp = '2026-12-25T09:00:00Z';
  finished.status.phase = 'Failed';
  assert.equal((await pods.containers(app))[0]!.name, running.metadata.name);
  assert.match(running.spec.nodeName, /^node-[12]$/);
  assert.ok(typeof running.status.containerStatuses[0].state.running.startedAt === 'string');
});

// ---------------------------------------------------------------------------
// logs
// ---------------------------------------------------------------------------

test('logs: the last lines, all of them, and the ones since a time, each with its time in front', async (t) => {
  const { fake, pods, app, namespace, onePod, deploy } = await setup(t);
  const pod = onePod();
  fake.log(namespace, pod, 'one', stamp(0));
  fake.log(namespace, pod, 'two', stamp(10));
  fake.log(namespace, pod, 'three', stamp(20));
  const logs = (options: Partial<KubeLogOptions>, name = pod): Promise<string[]> => read(pods.logs(app, name, { follow: false, tail: 'all', signal: never, ...options }));
  const query = (): Record<string, string> => fake.calls.at(-1)!.query;

  assert.deepEqual(await logs({ tail: 2 }), [`${stamp(10)} two\n`, `${stamp(20)} three\n`]);
  assert.equal(fake.calls.at(-1)!.path, `/api/v1/namespaces/${namespace}/pods/${pod}/log`);
  assert.deepEqual(query(), { container: 'app', timestamps: 'true', follow: 'false', tailLines: '2' });

  assert.deepEqual(await logs({ tail: 'all' }), [`${stamp(0)} one\n`, `${stamp(10)} two\n`, `${stamp(20)} three\n`]);
  assert.deepEqual(query(), { container: 'app', timestamps: 'true', follow: 'false' }, 'all sends no tailLines');

  // `since` is the epoch second `logWindow` gives, not a number of seconds back.
  assert.deepEqual(await logs({ tail: 100, since: Date.parse(stamp(5)) / 1000 }), [`${stamp(10)} two\n`, `${stamp(20)} three\n`]);
  assert.deepEqual(query(), { container: 'app', timestamps: 'true', follow: 'false', tailLines: '100', sinceTime: '2026-12-25T10:00:05.000Z' });

  assert.deepEqual(await logs({}, 'api-gone'), [], 'a pod that is gone has no log');
  fake.fault('unschedulable', { image: 'big:1' });
  deploy(app, { name: 'api-big', image: 'big:1' });
  const waiting = fake.all('Pod', namespace).find((entry) => entry.spec.containers[0].image === 'big:1')!;
  assert.equal(waiting.status.phase, 'Pending');
  assert.deepEqual(await logs({}, waiting.metadata.name), [], 'a pod that has not started has no log yet');
});

test('logs: a follow gets the lines added later and ends when it is aborted', async (t) => {
  const { fake, pods, app, namespace, onePod } = await setup(t);
  const pod = onePod();
  fake.log(namespace, pod, 'one', stamp(0));
  const controller = new AbortController();
  const lines = pods.logs(app, pod, { follow: true, tail: 10, signal: controller.signal });
  assert.deepEqual(await lines.next(), { done: false, value: { stream: 'stdout', text: `${stamp(0)} one\n` } });
  assert.equal(fake.calls.at(-1)!.query.follow, 'true');
  fake.log(namespace, pod, 'two', stamp(1));
  assert.deepEqual(await lines.next(), { done: false, value: { stream: 'stdout', text: `${stamp(1)} two\n` } });
  const next = lines.next();
  controller.abort();
  assert.deepEqual(await next, { done: true, value: undefined });

  assert.deepEqual(await read(pods.logs(app, pod, { follow: true, tail: 10, signal: controller.signal })), [], 'an aborted signal opens nothing');
});

test('logs: a stream that ends is over, and opening it again from the last line repeats nothing', async (t) => {
  const { fake, pods, app, namespace, onePod } = await setup(t);
  const pod = onePod();
  fake.log(namespace, pod, 'one', stamp(0, '100000000'));
  fake.log(namespace, pod, 'two', stamp(0, '200000000'));
  const lines = pods.logs(app, pod, { follow: true, tail: 10, signal: never });
  const got = [await lines.next(), await lines.next()].map((entry) => entry.value?.text);
  assert.deepEqual(got, [`${stamp(0, '100000000')} one\n`, `${stamp(0, '200000000')} two\n`]);
  const next = lines.next();
  fake.endLogs(namespace, pod);
  assert.deepEqual(await next, { done: true, value: undefined }, 'the container stopped: the iteration ends, with no error');

  fake.log(namespace, pod, 'three', stamp(0, '300000000'));
  const last = got[1]!.slice(0, got[1]!.indexOf(' '));
  assert.deepEqual(await read(pods.logs(app, pod, { follow: false, tail: 1, sinceTime: last, signal: never })), [`${stamp(0, '300000000')} three\n`]);
  assert.deepEqual(fake.calls.at(-1)!.query, { container: 'app', timestamps: 'true', follow: 'false', sinceTime: last }, 'everything after the line: no tailLines');
});

test('logs: a line cut in two by the network arrives whole, and times are compared to the nanosecond', async (t) => {
  const { stores, app } = await setup(t);
  const text = `${stamp(0, '123456789')} old\n${stamp(0, '123456790')} salom ўзбек\n2026-12-25T15:00:01.000000000+05:00 the end, without a newline`;
  const whole = Buffer.from(text);
  // One cut inside the two bytes of a letter, one inside a time.
  const cuts = [whole.indexOf(Buffer.from('ў')) + 1, whole.indexOf(Buffer.from('2026-12-25T15')) + 7];
  const parts = [whole.subarray(0, cuts[0]), whole.subarray(cuts[0], cuts[1]), whole.subarray(cuts[1])];
  let open = 0;
  const server = createServer((req, res) => {
    open += 1;
    res.once('close', () => (open -= 1));
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    // A container that goes on for ever, for the caller that stops listening.
    if (req.url?.includes('/endless/') === true) return void res.write(`${stamp(0)} first\n`);
    // A connection that breaks in the middle of a line.
    if (req.url?.includes('/broken/') === true) {
      res.write(`${stamp(0)} whole\n${stamp(1)} half a li`);
      return void setTimeout(() => res.destroy(), 25);
    }
    const send = (index: number): void => {
      if (index === parts.length) return void res.end();
      res.write(parts[index]);
      setTimeout(() => send(index + 1), 25);
    };
    send(0);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const client = new KubeClient({ server: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  t.after(() => {
    client.close();
    server.closeAllConnections();
    server.close();
  });
  const pods = podsOn(stores, client);

  assert.deepEqual(await read(pods.logs(app, 'pod', { follow: true, tail: 'all', signal: never })), text.split('\n').map((line) => `${line}\n`));
  // In milliseconds the first two lines have the same time; only the first was seen.
  assert.deepEqual(await read(pods.logs(app, 'pod', { follow: true, tail: 'all', sinceTime: stamp(0, '123456789'), signal: never })), text.split('\n').slice(1).map((line) => `${line}\n`));
  // The same instant written with another offset.
  assert.deepEqual(await read(pods.logs(app, 'pod', { follow: true, tail: 'all', sinceTime: '2026-12-25T13:00:00.12345679+03:00', signal: never })), [`${text.split('\n')[2]}\n`]);

  // A container that stopped in the middle of a line: opening its log again from that line gives it no second time.
  assert.deepEqual(await read(pods.logs(app, 'pod', { follow: true, tail: 'all', sinceTime: '2026-12-25T15:00:01.000000000+05:00', signal: never })), []);

  // Half a line is not a line: whoever opens the log again from the last whole one gets it complete.
  assert.deepEqual(await read(pods.logs(app, 'broken', { follow: true, tail: 'all', signal: never })), [`${stamp(0)} whole\n`]);

  // A caller that stops reading leaves no connection behind.
  await until(() => open === 0, 'the answers that ended are closed');
  const endless = pods.logs(app, 'endless', { follow: true, tail: 'all', signal: never });
  assert.equal((await endless.next()).value?.text, `${stamp(0)} first\n`);
  assert.equal(open, 1);
  await endless.return();
  await until(() => open === 0, 'the abandoned follow is closed');
});

test('logs: a huge line is cut at 64 KiB and the next one is unharmed', async (t) => {
  const { fake, pods, app, namespace, onePod } = await setup(t);
  const pod = onePod();
  fake.log(namespace, pod, 'x'.repeat(300_000), stamp(0));
  fake.log(namespace, pod, 'after', stamp(1));
  const lines = await read(pods.logs(app, pod, { follow: false, tail: 'all', signal: never }));
  assert.equal(lines.length, 2);
  assert.equal(lines[0], `${`${stamp(0)} ${'x'.repeat(300_000)}`.slice(0, 64 * 1024)}\n`);
  assert.equal(lines[1], `${stamp(1)} after\n`);
});

test('logs: a follow that gets no answer in time asks again, anything else that does not answer is an error', async (t) => {
  const { fake, stores, client, app, namespace, onePod } = await setup(t);
  const pod = onePod();
  fake.log(namespace, pod, 'one', stamp(0));
  // The error the client really gives when its wait runs out, without waiting its 30 seconds for a stream.
  fake.delayMs = 300;
  const timeout: unknown = await client.request('GET', '/version', { timeoutMs: 20 }).catch((error: unknown) => error);
  fake.delayMs = 0;
  assert.ok(timeout instanceof KubeError && timeout.reason === 'kube_unreachable');
  let failures = 0;
  const quiet = Object.create(client) as KubeClient;
  quiet.stream = (...args) => (failures++ < 2 ? Promise.reject(timeout) : client.stream(...args));
  const pods = podsOn(stores, quiet);

  const controller = new AbortController();
  const lines = pods.logs(app, pod, { follow: true, tail: 10, signal: controller.signal });
  assert.deepEqual(await lines.next(), { done: false, value: { stream: 'stdout', text: `${stamp(0)} one\n` } });
  assert.equal(failures, 3, 'asked a third time after two silent waits');
  controller.abort();
  assert.deepEqual(await lines.next(), { done: true, value: undefined });

  failures = 0;
  await assert.rejects(read(pods.logs(app, pod, { follow: false, tail: 10, signal: never })), (error) => error === timeout, 'without follow an answer always comes: silence is the cluster');
});

// ---------------------------------------------------------------------------
// tty, run
// ---------------------------------------------------------------------------

test('tty: output, input, size and exit code travel as through a Docker exec', async (t) => {
  const { fake, pods, app, namespace, onePod } = await setup(t);
  const pod = onePod();
  fake.exec = (session) => {
    session.stdout('ready$ ');
    session.onInput = (data) => {
      if (data.toString() === 'exit\n') session.exit(3);
      else session.stdout(`echo ${data.toString()}`);
    };
  };
  const tty = await pods.tty(app, pod, ['bash', '-l'], { cols: 100, rows: 30 });
  const output: Buffer[] = [];
  const text = (): string => Buffer.concat(output).toString();
  tty.socket.on('data', (chunk: Buffer) => output.push(chunk));
  const closed = once(tty.socket, 'close');
  await until(() => text() === 'ready$ ', 'the first output arrives');
  tty.socket.write('ls\n');
  await until(() => text() === 'ready$ echo ls\n', 'the input comes back');
  tty.resize(120, 40);
  tty.socket.write(Buffer.from('exit\n'));
  await closed;
  assert.equal(await tty.exitCode(), 3);

  const session = fake.execs[0]!;
  assert.deepEqual([session.namespace, session.pod, session.container, session.tty, session.stdin], [namespace, pod, 'app', true, true]);
  assert.deepEqual(session.command, ['sh', '-c', 'export TERM=xterm-256color COLORTERM=truecolor; exec "$@"', 'sh', 'bash', '-l']);
  assert.deepEqual(session.resizes, [{ cols: 100, rows: 30 }, { cols: 120, rows: 40 }], 'the size it was opened with goes first');

  // Destroying the socket, as the gateway does when the browser leaves, ends the session.
  const left = await pods.tty(app, pod, ['sh'], { cols: 80, rows: 24 });
  left.socket.resume();
  left.socket.destroy();
  assert.equal(await left.exitCode(), null);
  await until(() => fake.execs[1]!.closed, 'the cluster sees the session end');
});

test('tty: output nobody takes is held back, as the gateway asks while a browser is behind, and none is lost', async (t) => {
  const { fake, pods, app, onePod } = await setup(t);
  const pod = onePod();
  const total = 8 * 1024 * 1024;
  fake.exec = (session) => {
    for (let sent = 0; sent < total; sent += 65_536) session.stdout(Buffer.alloc(65_536, 120));
    session.exit(0);
  };
  const tty = await pods.tty(app, pod, ['cat', 'big'], { cols: 80, rows: 24 });
  let received = 0;
  tty.socket.on('data', (chunk: Buffer) => (received += chunk.length));
  tty.socket.pause();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(received + tty.socket.readableLength < 1024 * 1024, `held ${received + tty.socket.readableLength} of ${total} bytes while paused`);
  assert.equal(tty.socket.isPaused(), true);
  tty.socket.resume();
  await once(tty.socket, 'close');
  assert.equal(received, total);
  assert.equal(await tty.exitCode(), 0);
});

test('tty: the command gets the terminal variables and its arguments untouched (run by a real shell)', async (t) => {
  const { fake, pods, app, onePod } = await setup(t);
  const pod = onePod();
  fake.exec = () => ({ code: 0 });
  const awkward = `it's "$HOME"; echo no`;
  const tty = await pods.tty(app, pod, ['sh', '-c', 'printf "%s|%s|%s|%s" "$TERM" "$COLORTERM" "$1" "$#"', 'sh', awkward], { cols: 80, rows: 24 });
  tty.socket.resume();
  assert.equal(await tty.exitCode(), 0);
  const [program, ...args] = fake.execs[0]!.command as [string, ...string[]];
  assert.equal(execFileSync(program, args, { encoding: 'utf8', env: { PATH: process.env.PATH } }), `xterm-256color|truecolor|${awkward}|1`);
});

test('tty and run: a pod that is not there or not running is a clear refusal', async (t) => {
  const { fake, pods, app, namespace, deploy } = await setup(t);
  await assert.rejects(pods.run(app, ['true']), (error: unknown) => rejection('not_running')(error) && /has no running containers \(status: idle\)/.test((error as Error).message));
  await assert.rejects(pods.tty(app, 'api-gone', ['sh'], { cols: 80, rows: 24 }), rejection('not_running'));

  fake.fault('unschedulable');
  deploy(app);
  const pod = fake.all('Pod', namespace)[0]!.metadata.name;
  await assert.rejects(pods.run(app, ['true']), rejection('not_running'));
  await assert.rejects(pods.tty(app, pod, ['sh'], { cols: 80, rows: 24 }), rejection('not_running'));
  assert.equal(fake.execs.length, 0);
});

test('run: both outputs and the exit code, from a ready pod, without a terminal', async (t) => {
  const { fake, pods, app, namespace, deploy } = await setup(t);
  const lift = fake.fault('unready', { image: 'slow:1' });
  deploy(app, { name: 'api-slow', image: 'slow:1' });
  const unready = fake.all('Pod', namespace)[0]!;
  unready.metadata.creationTimestamp = '2026-12-25T09:00:00Z';

  fake.exec = (session) => ({ stdout: `out of ${session.command.join(' ')}\n`, stderr: 'warning: ўзбек\n', code: 2 });
  assert.deepEqual(await pods.run(app, ['sh', '-c', 'migrate']), { exitCode: 2, stdout: 'out of sh -c migrate\n', stderr: 'warning: ўзбек\n' });
  assert.equal(fake.execs[0]!.pod, unready.metadata.name, 'with no ready pod, one that runs');

  deploy(app, { name: 'api-ok' });
  const ready = fake.all('Pod', namespace).find((pod) => pod !== unready)!;
  assert.deepEqual(await pods.run(app, ['true']), { exitCode: 2, stdout: 'out of true\n', stderr: 'warning: ўзбек\n' });
  const session = fake.execs[1]!;
  assert.deepEqual([session.pod, session.container, session.tty, session.stdin, session.command], [ready.metadata.name, 'app', false, false, ['true']], 'the ready pod, though it is the younger one');
  await pods.run(app, ['true'], { replica: 0 });
  await pods.run(app, ['true'], { replica: 9 });
  assert.deepEqual([fake.execs[2]!.pod, fake.execs[3]!.pod], [unready.metadata.name, ready.metadata.name], 'the replica that was named, and the last one past the end');
  lift();

  // A command that cannot be started has no exit code; the cluster's reason is its error output.
  fake.exec = (session) => session.fail('exec: "nope": executable file not found in $PATH');
  assert.deepEqual(await pods.run(app, ['nope']), { exitCode: -1, stdout: '', stderr: 'exec: "nope": executable file not found in $PATH\n' });

  // More output than is kept: it is cut, and the command still ends with its code.
  fake.exec = () => ({ stdout: 'x'.repeat(2_500_000), stderr: 'y'.repeat(2_500_000), code: 0 });
  const big = await pods.run(app, ['cat', '/dev/urandom']);
  assert.deepEqual([big.exitCode, big.stdout.length, big.stderr.length], [0, 2_000_000, 2_000_000]);
});

test('run: a command that outlives its time is stopped, and so is one whose caller gives up', async (t) => {
  const { fake, pods, app, onePod } = await setup(t);
  onePod();
  fake.exec = (session) => session.stdout('still going');
  const started = Date.now();
  await assert.rejects(pods.run(app, ['sleep', '600'], { timeoutMs: 80 }), (error: unknown) => rejection('timeout')(error) && /timed out/.test((error as Error).message));
  assert.ok(Date.now() - started < 5_000);
  await until(() => fake.execs[0]!.closed, 'the session of the command that timed out ends');

  const controller = new AbortController();
  const reason = new Error('stopped by the person');
  const running = pods.run(app, ['sleep', '600'], { signal: controller.signal });
  await until(() => fake.execs.length === 2, 'the second command starts');
  controller.abort(reason);
  await assert.rejects(running, (error) => error === reason);
  await until(() => fake.execs[1]!.closed, 'the session of the command that was stopped ends');
  await assert.rejects(pods.run(app, ['true'], { signal: controller.signal }), (error) => error === reason);
  assert.equal(fake.execs.length, 2, 'nothing is started for a caller that already gave up');
});

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

test('state: a healthy application, and one whose Deployment is missing', async (t) => {
  const { fake, pods, app, namespace, newApp, deploy } = await setup(t);
  const missing = { exists: false, deployment: null, replicas: 0, available: 0, unavailableSince: null, crashing: false };
  assert.deepEqual(await pods.state(app), missing, 'no namespace yet');

  deploy(app, { replicas: 2, deployment: 'dep_active' });
  const before = fake.calls.length;
  assert.deepEqual(await pods.state(app), { exists: true, deployment: 'dep_active', replicas: 2, available: 2, unavailableSince: null, crashing: false });
  assert.deepEqual(
    fake.calls.slice(before).map((call) => call.path).sort(),
    [`/api/v1/namespaces/${namespace}/pods`, `/apis/apps/v1/namespaces/${namespace}/deployments/${kubeName(app)}`],
    'two requests',
  );
  assert.deepEqual(await pods.state(newApp('Other')), missing, 'another application of the same namespace');

  // Stopped: scaled to nothing, which is not a failure.
  fake.find('Deployment', namespace, kubeName(app))!.spec.replicas = 0;
  fake.settle();
  assert.deepEqual(await pods.state(app), { exists: true, deployment: 'dep_active', replicas: 0, available: 0, unavailableSince: null, crashing: false });

  fake.remove('Deployment', namespace, kubeName(app));
  assert.deepEqual(await pods.state(app), missing);
});

test('state: a crash loop, and since when too few pods are available', async (t) => {
  const { fake, pods, app, namespace, deploy } = await setup(t);
  fake.fault('crash');
  deploy(app, { replicas: 2 });
  const state = await pods.state(app);
  const condition = fake.find('Deployment', namespace, kubeName(app))!.status.conditions.find((entry: { type: string }) => entry.type === 'Available');
  assert.equal(condition.status, 'False');
  assert.deepEqual(state, { exists: true, deployment: 'dep_1', replicas: 2, available: 0, unavailableSince: condition.lastTransitionTime, crashing: true });
  assert.ok(!Number.isNaN(Date.parse(state.unavailableSince!)));

  condition.lastTransitionTime = '2026-12-25T09:30:00Z';
  assert.equal((await pods.state(app)).unavailableSince, '2026-12-25T09:30:00Z');
  condition.status = 'True';
  assert.equal((await pods.state(app)).unavailableSince, null);
});

test('state: a restart since the last call is a crash, once, and what was before the first look is not', async (t) => {
  const { fake, pods, app, namespace, deploy } = await setup(t);
  deploy(app, { replicas: 2 });
  const [first, second] = fake.all('Pod', namespace) as [FakeObject, FakeObject];
  const restart = (pod: FakeObject, count: number): void => {
    pod.status.containerStatuses[0].restartCount = count;
  };
  restart(first, 4);
  const crashing = async (): Promise<boolean> => (await pods.state(app)).crashing;
  assert.equal(await crashing(), false, 'restarts from before the first look are history');
  assert.equal(await crashing(), false);
  restart(second, 1);
  assert.equal(await crashing(), true, 'one pod restarted while it stayed ready');
  assert.equal(await crashing(), false, 'and has been quiet since');

  // A pod that came since the last look began at nothing, whatever the one before it had: it has restarted already.
  fake.remove('Pod', namespace, first.metadata.name);
  fake.settle();
  const replacement = fake.all('Pod', namespace).find((pod) => pod !== second)!;
  restart(replacement, 2);
  assert.equal(await crashing(), true, 'a restart in the first seconds of a pod');
  assert.equal(await crashing(), false);
  restart(replacement, 3);
  assert.equal(await crashing(), true);

  // The same after the application was stopped and started: the look in between found no pod.
  for (const pod of fake.all('Pod', namespace)) fake.remove('Pod', namespace, pod.metadata.name);
  assert.equal(await crashing(), false);
  fake.settle();
  restart(fake.all('Pod', namespace)[0]!, 1);
  assert.equal(await crashing(), true);

  // A deployment replaces the pods and judges them itself: afterwards the first look is the first again.
  pods.forget(app.id);
  restart(fake.all('Pod', namespace)[0]!, 5);
  assert.equal(await crashing(), false);
});

// ---------------------------------------------------------------------------
// sample
// ---------------------------------------------------------------------------

test('sample: one request for the whole cluster, summed per application in the units of the collector', async (t) => {
  const { fake, pods, stores, server, team, app, newApp, deploy } = await setup(t);
  const limited = stores.applications.update(app.id, { memoryLimitMb: 256 });
  const other = newApp('Worker', stores.projects.create(team.id, 'Other', null).id);
  deploy(limited, { replicas: 2 });
  deploy(other);
  // The proxy is the platform's too, and no application.
  fake.put({ kind: 'Namespace', metadata: { name: 'torexploy' } });
  fake.put({ kind: 'Pod', metadata: { name: 'ploy-proxy-1', namespace: 'torexploy', labels: { 'ploy.managed': 'true' } }, spec: { nodeName: 'node-1', containers: [{ name: 'proxy', image: 'caddy' }] }, status: { phase: 'Running' } });
  fake.put({ kind: 'Pod', metadata: { name: 'somebody-else', namespace: 'default', labels: { [LABEL_APP]: 'app_of_another_panel' } }, spec: { nodeName: 'node-1', containers: [{ name: 'app', image: 'x' }] }, status: { phase: 'Running' } });
  fake.usage.pod = (pod) => (pod.metadata.labels?.[LABEL_APP] === other.id ? { cpu: '123456789n', memory: '50000Ki' } : { cpu: '250m', memory: '100Mi' });

  const before = Date.now();
  const samples = (await pods.sample(server)).sort((a, b) => b.cpu - a.cpu);
  assert.equal(samples.length, 2);
  for (const sample of samples) assert.ok(sample.t >= before && sample.t <= Date.now());
  assert.equal(samples[0]!.t, samples[1]!.t);
  assert.deepEqual(
    samples.map(({ t: _t, ...rest }) => rest),
    [
      { ownerId: app.id, cpu: 50, mem: 2 * 100 * 1024 * 1024, memLimit: 2 * 256 * 1024 * 1024, rx: 0, tx: 0 },
      { ownerId: other.id, cpu: 12.3, mem: 51_200_000, memLimit: 0, rx: 0, tx: 0 },
    ],
  );
  stores.metrics.insertApps(samples);
  assert.equal(stores.metrics.appSeries(app.id, before - 60_000, 15_000).length, 1, 'the store takes them as they are');

  await pods.sample(server);
  const asked = fake.calls.filter((call) => call.path.startsWith('/apis/metrics.k8s.io')).map((call) => [call.path, call.query.labelSelector]);
  assert.deepEqual(asked, [
    ['/apis/metrics.k8s.io', undefined],
    ['/apis/metrics.k8s.io/v1beta1/pods', 'ploy.managed=true'],
    ['/apis/metrics.k8s.io/v1beta1/pods', 'ploy.managed=true'],
  ]);
});

test('sample: nothing without the metrics API, and numbers once it is there', async (t) => {
  const { fake, pods, server, app, deploy } = await setup(t);
  deploy(app);
  fake.usage.pod = () => ({ cpu: '10m', memory: '1Mi' });
  fake.metrics = false;
  assert.deepEqual(await pods.sample(server), []);
  assert.deepEqual(await pods.sample(server), []);
  fake.metrics = true;
  assert.deepEqual((await pods.sample(server)).map((sample) => [sample.ownerId, sample.cpu, sample.mem]), [[app.id, 1, 1024 * 1024]]);
});
