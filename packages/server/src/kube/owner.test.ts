/** Who a cluster belongs to, read from the mark on its system namespace. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppError } from '../lib/errors.ts';
import type { ServerRecord } from '../store/servers.ts';
import { KubeClient } from './client.ts';
import { startFakeCluster } from './fake.fixture.ts';
import { ANNOTATION_INSTALLATION, ANNOTATION_SERVER, SYSTEM_NAMESPACE } from './names.ts';
import { checkOwner } from './owner.ts';

const server = { id: 'srv_mine' } as ServerRecord;
const deps = { installation: 'inst-here', replaced: ['inst-replaced'], exists: (serverId: string) => serverId === 'srv_other' };

const conflict = (reason: string) => (error: unknown) => error instanceof AppError && error.code === 'conflict' && error.params?.reason === reason;

test('a cluster is free, this row\'s, another row\'s, a replaced panel\'s or another panel\'s', async () => {
  const fake = await startFakeCluster({ tickMs: 0 });
  const client = new KubeClient(fake.access);
  const mark = (annotations?: Record<string, string>) => fake.put({ kind: 'Namespace', metadata: { name: SYSTEM_NAMESPACE, ...(annotations === undefined ? {} : { annotations }) } });
  try {
    // Free: no system namespace at all, or one that carries no mark yet.
    await checkOwner(client, server, deps);
    assert.deepEqual(fake.calls.map((call) => `${call.method} ${call.path}`), [`GET /api/v1/namespaces/${SYSTEM_NAMESPACE}`], 'one request');
    mark();
    await checkOwner(client, server, deps);

    // This panel, this row.
    mark({ [ANNOTATION_INSTALLATION]: 'inst-here', [ANNOTATION_SERVER]: 'srv_mine' });
    await checkOwner(client, server, deps);

    // This panel, another row: taken while that row exists, free again once it is gone.
    mark({ [ANNOTATION_INSTALLATION]: 'inst-here', [ANNOTATION_SERVER]: 'srv_other' });
    await assert.rejects(checkOwner(client, server, deps), conflict('kube_in_use'));
    mark({ [ANNOTATION_INSTALLATION]: 'inst-here', [ANNOTATION_SERVER]: 'srv_deleted' });
    await checkOwner(client, server, deps);

    // A panel this one took over from: what it owned is this panel's, whichever row it named.
    mark({ [ANNOTATION_INSTALLATION]: 'inst-replaced', [ANNOTATION_SERVER]: 'srv_other' });
    await checkOwner(client, server, deps);

    // Any other panel, even one that names a row with this row's id.
    mark({ [ANNOTATION_INSTALLATION]: 'inst-elsewhere', [ANNOTATION_SERVER]: 'srv_mine' });
    await assert.rejects(checkOwner(client, server, deps), conflict('kube_other_panel'));
  } finally {
    client.close();
    await fake.close();
  }
});

test('a cluster that does not answer is not taken for a free one', async () => {
  const fake = await startFakeCluster({ tickMs: 0 });
  const client = new KubeClient(fake.access);
  try {
    fake.failNext(`/api/v1/namespaces/${SYSTEM_NAMESPACE}`, 403);
    await assert.rejects(checkOwner(client, server, deps), (error: unknown) => error instanceof AppError && error.params?.reason === 'kube_forbidden');
  } finally {
    client.close();
    await fake.close();
  }
});
