import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { finished } from 'node:stream/promises';
import { createTar, dropFromTar, readTar } from './tar.ts';

test('createTar output is readable by the system tar and round-trips through readTar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-tar-'));
  try {
    const long = `${'nested/'.repeat(20)}config.json`;
    const archive = createTar([
      { name: 'caddy.json', content: '{"apps":{}}' },
      { name: 'bin/run.sh', content: '#!/bin/sh\necho hi\n', mode: 0o755 },
      { name: long, content: Buffer.alloc(1025, 7) },
    ]);
    assert.equal(archive.length % 512, 0);
    writeFileSync(join(dir, 'a.tar'), archive);
    const result = spawnSync('tar', ['-xf', 'a.tar'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr.toString());
    assert.equal(readFileSync(join(dir, 'caddy.json'), 'utf8'), '{"apps":{}}');
    assert.equal(readFileSync(join(dir, 'bin/run.sh'), 'utf8'), '#!/bin/sh\necho hi\n');
    assert.equal(readFileSync(join(dir, long)).length, 1025);

    const files = readTar(archive);
    assert.deepEqual(files.map((file) => file.name), ['caddy.json', 'bin/run.sh', long]);
    assert.equal(files[2]!.content.length, 1025);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('entries are left out of a stream together with their extended headers, wherever the chunks end', async () => {
  const block = (content: Buffer): Buffer => Buffer.concat([content, Buffer.alloc((512 - (content.length % 512)) % 512)]);
  /** One entry as raw blocks, its type and size field changed. */
  const entry = (name: string, content: Buffer, type = '0', size = content.length): Buffer => {
    const header = createTar([{ name, content: '' }]).subarray(0, 512);
    header.write(type, 156, 1, 'ascii');
    header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    return Buffer.concat([header, block(content)]);
  };
  const big = Buffer.alloc(3000, 7);
  const end = Buffer.alloc(1024);
  const a = entry('a', Buffer.from('first'));
  // Past 8 GB the real size stands in the extended header, and the field of the entry itself is 0.
  const dropped = [entry('PaxHeaders/b', Buffer.from('13 size=3000\n'), 'x'), entry('b', big, '0', 0)];
  const c = [entry('PaxHeaders/c', Buffer.from('11 path=c\n'), 'x'), entry('c', Buffer.from('last'))];
  const tar = Buffer.concat([a, ...dropped, ...c, end]);

  for (const step of [1, 511, 512, 700, 100_000]) {
    const seen: [string, number][] = [];
    const filter = dropFromTar((name, size) => (seen.push([name, size]), name === 'b'));
    const out: Buffer[] = [];
    filter.on('data', (chunk: Buffer) => out.push(chunk));
    for (let at = 0; at < tar.length; at += step) filter.write(tar.subarray(at, at + step));
    filter.end();
    await finished(filter);
    assert.deepEqual(Buffer.concat(out), Buffer.concat([a, ...c, end]), `in chunks of ${step}`);
    assert.deepEqual(seen.filter(([name]) => name.length > 0), [['a', 5], ['b', 3000], ['c', 4]]);
  }
});
