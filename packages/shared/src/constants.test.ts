import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MOUNT_PATH_RE } from './constants.ts';

test('a mount path is an absolute path of plain segments, and a hostile one is refused at once', () => {
  for (const path of ['/', '/data', '/data/', '/var/lib/postgresql/data', '/app/.cache', '/a_b-c.d/e']) assert.ok(MOUNT_PATH_RE.test(path), path);
  for (const path of ['', 'data', '//', '/data//x', '/data/ x', '/data/x!', '/a/../$b', '/a\n']) assert.ok(!MOUNT_PATH_RE.test(path), path);
  // The pattern used to let a segment be split in every possible way: 28 letters and a "!" took two seconds, 40 would not finish.
  const started = performance.now();
  assert.ok(!MOUNT_PATH_RE.test(`/${'a'.repeat(250)}!`));
  assert.ok(performance.now() - started < 1_000, `took ${Math.round(performance.now() - started)} ms`);
});
