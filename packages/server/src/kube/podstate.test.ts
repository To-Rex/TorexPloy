import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseQuantity, podProblem, readPod } from './podstate.ts';
import type { KubePod } from './types.ts';

const CREATED = '2026-12-25T10:00:00Z';
const NOW = Date.parse(CREATED) + 5_000;

function rawPod(status: Record<string, unknown>, extra: { spec?: Record<string, unknown>; labels?: Record<string, string> } = {}): unknown {
  return {
    metadata: { name: 'api-7c5ddbdf54-x8k2p', uid: 'uid-1', creationTimestamp: CREATED, labels: { 'ploy.app': 'app_1', ...extra.labels } },
    spec: { nodeName: 'node-1', containers: [{ name: 'app', image: 'registry.example.com/api@sha256:abc' }], ...extra.spec },
    status,
  };
}

function pod(changes: Partial<KubePod>): KubePod {
  return { ...readPod(rawPod({ phase: 'Running', conditions: [{ type: 'Ready', status: 'False' }] })), ...changes };
}

test('a running pod is read into the fields the platform decides on', () => {
  const read = readPod(
    rawPod(
      {
        phase: 'Running',
        conditions: [
          { type: 'PodScheduled', status: 'True' },
          { type: 'Ready', status: 'True' },
        ],
        containerStatuses: [{ name: 'app', restartCount: 1, state: { running: { startedAt: '2026-12-25T10:00:03Z' } }, lastState: { terminated: { exitCode: 143, reason: 'Error' } } }],
      },
      { labels: { 'ploy.deployment': 'dep_9' } },
    ),
  );
  assert.deepEqual(read, {
    name: 'api-7c5ddbdf54-x8k2p',
    uid: 'uid-1',
    node: 'node-1',
    phase: 'Running',
    ready: true,
    startedAt: '2026-12-25T10:00:03Z',
    createdAt: CREATED,
    restartCount: 1,
    waiting: null,
    lastExit: { code: 143, reason: 'Error' },
    deployment: 'dep_9',
    unschedulable: false,
    image: 'registry.example.com/api@sha256:abc',
  });
});

test('a pod that has not started says why it waits, and one without a node says so', () => {
  const waiting = readPod(rawPod({ phase: 'Pending', containerStatuses: [{ name: 'app', restartCount: 0, state: { waiting: { reason: 'ImagePullBackOff' } } }] }));
  assert.equal(waiting.waiting, 'ImagePullBackOff');
  assert.equal(waiting.ready, false);
  assert.equal(waiting.startedAt, null);
  assert.equal(waiting.lastExit, null);
  assert.equal(waiting.deployment, null);

  const homeless = readPod(rawPod({ phase: 'Pending', conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable' }] }, { spec: { nodeName: undefined } }));
  assert.equal(homeless.unschedulable, true);
  assert.equal(homeless.node, null);
  // Waiting for a node for another reason (a scheduling gate) is not "no room".
  assert.equal(readPod(rawPod({ conditions: [{ type: 'PodScheduled', status: 'False', reason: 'SchedulingGated' }] })).unschedulable, false);
});

test('the application container is the one read, wherever a sidecar sits, and a container that has just stopped counts as its last exit', () => {
  const read = readPod(
    rawPod(
      {
        phase: 'Running',
        containerStatuses: [
          { name: 'aaa-sidecar', restartCount: 9, state: { running: { startedAt: '2026-12-25T09:00:00Z' } } },
          { name: 'app', restartCount: 2, state: { terminated: { exitCode: 137, reason: 'OOMKilled' } }, lastState: { terminated: { exitCode: 1, reason: 'Error' } } },
        ],
      },
      { spec: { containers: [{ name: 'aaa-sidecar', image: 'mesh:1' }, { name: 'app', image: 'api:2' }] } },
    ),
  );
  assert.equal(read.restartCount, 2);
  assert.deepEqual(read.lastExit, { code: 137, reason: 'OOMKilled' });
  assert.equal(read.image, 'api:2');

  // The proxy's pod has no container called `app`: its first one is read.
  const proxy = readPod(rawPod({ containerStatuses: [{ name: 'caddy', restartCount: 4 }] }, { spec: { containers: [{ name: 'caddy', image: 'caddy:2' }] } }));
  assert.equal(proxy.restartCount, 4);
  assert.equal(proxy.image, 'caddy:2');
});

test('an object that is hardly a pod still reads without throwing', () => {
  const read = readPod({});
  assert.equal(read.name, '');
  assert.equal(read.phase, 'Unknown');
  assert.equal(read.ready, false);
  assert.equal(read.restartCount, 0);
  assert.equal(podProblem(read, NOW), null);
});

test('an image that cannot be pulled is a problem at once', () => {
  for (const waiting of ['ImagePullBackOff', 'ErrImagePull', 'InvalidImageName']) {
    const problem = podProblem(pod({ phase: 'Pending', waiting, image: 'ghost:1' }), NOW);
    assert.equal(problem?.reason, 'pull_failed');
    assert.match(problem?.text ?? '', /ghost:1/);
  }
  // Still starting: not a problem yet.
  assert.equal(podProblem(pod({ phase: 'Pending', waiting: 'ContainerCreating' }), NOW), null);
});

test('a crash loop, or a second restart, is a crash; a container killed for its memory says so instead', () => {
  assert.equal(podProblem(pod({ waiting: 'CrashLoopBackOff', restartCount: 1, lastExit: { code: 1, reason: 'Error' } }), NOW)?.reason, 'crash');
  assert.match(podProblem(pod({ restartCount: 2, lastExit: { code: 3, reason: 'Error' } }), NOW)?.text ?? '', /exit code 3/);
  assert.equal(podProblem(pod({ restartCount: 1 }), NOW), null);
  assert.equal(podProblem(pod({ waiting: 'CrashLoopBackOff', restartCount: 5, lastExit: { code: 137, reason: 'OOMKilled' } }), NOW)?.reason, 'oom');
  assert.equal(podProblem(pod({ restartCount: 1, lastExit: { code: 137, reason: 'OOMKilled' } }), NOW)?.reason, 'oom');
});

test('a pod that is ready has no problem, whatever its history', () => {
  assert.equal(podProblem(pod({ ready: true, restartCount: 6, lastExit: { code: 137, reason: 'OOMKilled' } }), NOW), null);
});

test('a pod without a node is a problem only after half a minute', () => {
  const homeless = pod({ phase: 'Pending', node: null, unschedulable: true });
  assert.equal(podProblem(homeless, Date.parse(CREATED) + 29_000), null);
  assert.equal(podProblem(homeless, Date.parse(CREATED) + 30_000)?.reason, 'unschedulable');
  assert.equal(podProblem(pod({ phase: 'Pending', node: null, unschedulable: false }), Date.parse(CREATED) + 600_000), null);
});

test('a quantity becomes cores or bytes, whatever suffix it carries', () => {
  // CPU, as the metrics API and a node's capacity write it.
  assert.equal(parseQuantity('487558164n'), 0.487558164);
  assert.equal(parseQuantity('1500u'), 0.0015);
  assert.equal(parseQuantity('250m'), 0.25);
  assert.equal(parseQuantity('100m'), 0.1);
  assert.equal(parseQuantity('4'), 4);
  assert.equal(parseQuantity('0.5'), 0.5);
  assert.equal(parseQuantity('0'), 0);
  // Memory.
  assert.equal(parseQuantity('732212Ki'), 732212 * 1024);
  assert.equal(parseQuantity('64Mi'), 67108864);
  assert.equal(parseQuantity('1.5Gi'), 1.5 * 1024 ** 3);
  assert.equal(parseQuantity('2Ti'), 2 * 1024 ** 4);
  assert.equal(parseQuantity('128974848'), 128974848);
  assert.equal(parseQuantity('129k'), 129_000);
  assert.equal(parseQuantity('129M'), 129_000_000);
  assert.equal(parseQuantity('2G'), 2_000_000_000);
  assert.equal(parseQuantity('1T'), 1e12);
  assert.equal(parseQuantity('129e6'), 129_000_000);
  assert.equal(parseQuantity('1E'), 1e18);
  assert.equal(parseQuantity(' 16Mi '), 16 * 1024 ** 2);
});

test('what is not a quantity counts as nothing rather than poisoning a sum', () => {
  for (const value of ['', 'lots', '12 Mi', '1Kb', 'Mi', '1.2.3', 'NaN']) assert.equal(parseQuantity(value), 0, value);
});
