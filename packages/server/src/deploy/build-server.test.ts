/** Images on their way from the build server, between two stand-ins for Docker that really read and write the archive. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { DockerClient } from '../docker/client.ts';
import { createTar, readTar } from '../lib/tar.ts';
import { createContext } from '../main.ts';
import { moveImage } from './build-server.ts';
import type { LogWriter } from './logs.ts';

const digest = (content: Buffer): string => createHash('sha256').update(content).digest('hex');

/** A Docker that keeps layers by what lies beneath them, as its older storage does, and refuses an image without one. */
function dockerDouble() {
  const images = new Map<string, Buffer[]>();
  const id = (layers: Buffer[]): string => `sha256:${digest(Buffer.concat(layers))}`;
  const received: number[] = [];
  return {
    images,
    received,
    inspectImage: async (tag: string) => (images.has(tag) ? { Id: id(images.get(tag)!), RootFS: { Layers: images.get(tag)!.map((layer) => `sha256:${digest(layer)}`) } } : null),
    listImages: async () => [...images].map(([tag, layers]) => ({ Id: id(layers), RepoTags: [tag] })),
    removeImage: async (tag: string) => images.delete(tag),
    saveImage: async (tag: string) => {
      const layers = images.get(tag)!;
      const files = new Map(layers.map((layer) => [`blobs/sha256/${digest(layer)}`, layer]));
      const tar = createTar([...[...files].map(([name, content]) => ({ name, content })), { name: 'manifest.json', content: JSON.stringify({ tag, layers: layers.map(digest) }) }]);
      // In pieces that respect no boundary.
      return Readable.from(Array.from({ length: Math.ceil(tar.length / 70_001) }, (_, index) => tar.subarray(index * 70_001, (index + 1) * 70_001)));
    },
    loadImage: async (stream: AsyncIterable<Buffer>) => {
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk);
      const files = new Map(readTar(Buffer.concat(chunks)).map((file) => [file.name, file.content]));
      received.push(Buffer.concat(chunks).length);
      const manifest = JSON.parse(files.get('manifest.json')!.toString()) as { tag: string; layers: string[] };
      const layers: Buffer[] = [];
      for (const [index, name] of manifest.layers.entries()) {
        const beneath = id(layers);
        const held = [...images.values()].find((other) => id(other.slice(0, index)) === beneath && other[index] !== undefined && digest(other[index]) === name)?.[index];
        const layer = held ?? files.get(`blobs/sha256/${name}`);
        if (layer === undefined) throw new Error(`open blobs/sha256/${name}: no such file or directory`);
        layers.push(layer);
      }
      images.set(manifest.tag, layers);
      return [manifest.tag];
    },
  };
}

test('only what the server lacks is sent, and the whole image when it turns out to lack more', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ploy-move-'));
  process.env.PLOY_RUN_DIR = join(dir, 'run');
  const ctx = await createContext({ dataDir: join(dir, 'data'), dockerSocket: join(dir, 'none.sock'), logLevel: 'error' });
  try {
    const server = ctx.stores.servers.ensureLocal('main');
    const strong = dockerDouble();
    const small = dockerDouble();
    const lines: string[] = [];
    const move = async (tag: string, layers: Buffer[]): Promise<number> => {
      strong.images.set(tag, layers);
      lines.length = 0;
      await moveImage(ctx, { image: tag, from: strong as unknown as DockerClient, to: small as unknown as DockerClient, serverId: server.id, log: { info: (line: string) => lines.push(line) } as unknown as LogWriter, signal: new AbortController().signal });
      assert.deepEqual(small.images.get(tag)!.map(digest), layers.map(digest), 'the image is whole');
      assert.equal(strong.images.size, 0, 'and gone from the build server');
      return small.received.at(-1)!;
    };
    const [base, deps, code1, code2, assets] = [900_000, 700_000, 300_000, 300_000, 400_000].map((size) => randomBytes(size)) as [Buffer, Buffer, Buffer, Buffer, Buffer];
    const tiny = Buffer.from('WORKDIR');

    assert.ok((await move('app:1', [base, deps, tiny, code1, assets])) > 2_300_000, 'everything the first time');
    // The code changed. What lies above it is sent too, although the server has the same bytes: older Docker needs them.
    const second = await move('app:2', [base, deps, tiny, code2, assets]);
    assert.ok(second > 700_000 && second < 720_000, `${second} bytes`);
    assert.match(lines.at(-1)!, /Moved .* \(1\.5 MB were there already\)/);
    // Another application on the same base has a head start.
    assert.ok((await move('other:1', [base, code1])) < 320_000);
    assert.equal(ctx.stores.servers.movedImages(server.id).length, 3);

    // Images that were cleaned up, or replaced under the same name, are not counted on.
    small.images.clear();
    small.images.set('app:2', [assets]);
    assert.ok((await move('app:3', [base, deps, code1])) > 1_900_000);
    assert.deepEqual(ctx.stores.servers.movedImages(server.id).map((entry) => entry.image), ['app:3']);

    // Docker says it has the image but not all of it: the second try sends the whole.
    const inspect = await small.inspectImage('app:3');
    small.listImages = async () => [{ Id: inspect!.Id, RepoTags: ['app:3'] }];
    small.images.clear();
    small.received.length = 0;
    assert.ok((await move('app:4', [base, deps, code2])) > 1_900_000);
    assert.equal(small.received.length, 2);
    assert.ok(lines.some((line) => /Sending the whole image: .*no such file/.test(line)));

    // A failure that is not about missing parts is not tried twice, and leaves nothing on the build server.
    ctx.stores.servers.forgetMoved(server.id, 'app:3');
    ctx.stores.servers.forgetMoved(server.id, 'app:4');
    small.loadImage = async () => Promise.reject(new Error('no space left on device'));
    await assert.rejects(move('app:5', [base]), /no space left/);
    assert.equal(strong.images.size, 0);
  } finally {
    await ctx.connections.closeAll();
    ctx.stores.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
