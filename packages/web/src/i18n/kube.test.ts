/** A reason code of a cluster that has no text reaches the person as a raw English message, in every language. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KUBE_DEPLOY_REASONS, KUBE_ISSUES, KUBE_NODE_REASONS, KUBE_REFUSALS, KUBE_SERVER_REASONS } from '@ploy/shared';
import { uz } from './uz.ts';

test('every reason code a cluster adds has an Uzbek text', () => {
  const texts: Record<string, string> = uz.reasons.kube;
  for (const code of [...KUBE_SERVER_REASONS, ...KUBE_NODE_REASONS, ...KUBE_DEPLOY_REASONS, ...KUBE_REFUSALS, ...KUBE_ISSUES]) {
    assert.ok((texts[code] ?? '').trim().length > 0, `${code} has no text in reasons.kube`);
  }
});
