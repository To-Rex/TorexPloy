import assert from 'node:assert/strict';
import { test } from 'node:test';
import { envSecret, expandSafe, goArch, kubeName, projectNamespace, pullSecret, upstreamHost } from './names.ts';

test('an application is named after its slug, and gets a safe name when the slug cannot be one', () => {
  assert.equal(kubeName({ id: 'app_k3m9x2aaaaaaaa', slug: 'api' }), 'api');
  // A Service name must start with a letter.
  assert.equal(kubeName({ id: 'app_k3m9x2aaaaaaaa', slug: '2048' }), 'app-2048-k3m9x2');
  const longest = kubeName({ id: 'app_k3m9x2aaaaaaaa', slug: `1${'a'.repeat(39)}` });
  assert.ok(longest.length <= 63 && /^[a-z]([-a-z0-9]*[a-z0-9])?$/.test(longest));
});

test('the other names follow from it', () => {
  const app = { id: 'app_k3m9x2aaaaaaaa', slug: 'api', projectId: 'prj_abcdefghijklmn' };
  assert.equal(projectNamespace(app.projectId), 'ploy-abcdefghijklmn');
  assert.equal(upstreamHost(app), 'api.ploy-abcdefghijklmn.svc');
  assert.equal(envSecret(app, 'dep_12345678901234'), 'api-env-12345678');
  assert.equal(pullSecret(app), 'api-pull');
});

test('an architecture is said the way Kubernetes says it', () => {
  assert.deepEqual(['x86_64', 'aarch64', 'armv7l', 'amd64', 'riscv64'].map(goArch), ['amd64', 'arm64', 'arm', 'amd64', 'riscv64']);
});

test('a command reaches the container as it was written', () => {
  assert.deepEqual(expandSafe(['sh', '-c', 'echo $$ $(PORT) $HOME']), ['sh', '-c', 'echo $$$$ $$(PORT) $$HOME']);
});
