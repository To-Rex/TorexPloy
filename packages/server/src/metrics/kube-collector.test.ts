/**
 * Samples of a Kubernetes cluster: its applications come from the metrics
 * API, summed over their pods, into the rows the charts already read.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kubePanel } from '../http/kube-apps.fixture.ts';

test('a cluster application is sampled from the metrics API: percent of a core, memory in use, and the limit of all its pods', async () => {
  const h = await kubePanel();
  try {
    const { stores } = h.ctx;
    const app = h.application('API');
    stores.applications.update(app.id, { memoryLimitMb: 256 });
    h.deploy(app, 2);
    h.fake.usage.pod = () => ({ cpu: '250m', memory: '64Mi' });

    await h.ctx.metrics.collect();
    const [point] = stores.metrics.appSeries(app.id, 0, 1);
    assert.deepEqual([point?.cpu, point?.mem, point?.memLimit, point?.rx, point?.tx], [50, 2 * 64 * 1024 * 1024, 2 * 256 * 1024 * 1024, 0, 0]);

    // A cluster without a metrics API has no samples, and a cluster that is away fails by itself, quietly.
    h.fake.metrics = false;
    h.addCluster('Gone', 'http://127.0.0.1:1');
    await h.ctx.metrics.collect();
    assert.equal(stores.metrics.appSeries(app.id, 0, 1).length, 1);
    assert.deepEqual(h.errors, []);
  } finally {
    await h.close();
  }
});
