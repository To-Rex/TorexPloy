/**
 * Minimal POSIX ustar writer, and a filter for streams of any tar.
 *
 * Used to hand files to a container through the Engine API's archive endpoint
 * (proxy config, restore dumps). Only regular files are written, which is
 * all the platform ever needs to upload.
 */
import { Transform } from 'node:stream';

export interface TarEntry {
  /** Path inside the archive, relative, forward slashes. */
  name: string;
  content: Buffer | string;
  mode?: number;
}

const BLOCK = 512;

function writeOctal(header: Buffer, value: number, offset: number, length: number): void {
  // Field is NUL-terminated octal, left-padded with zeros.
  header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii');
}

function headerFor(name: string, size: number, mode: number, mtime: number): Buffer {
  const header = Buffer.alloc(BLOCK, 0);
  let prefix = '';
  let base = name;
  if (Buffer.byteLength(name) > 100) {
    // ustar splits long paths into a 155-byte prefix and a 100-byte name at a slash.
    const cut = name.lastIndexOf('/', 155);
    if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new Error(`Path too long for tar: ${name}`);
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
  }
  header.write(base, 0, 100, 'utf8');
  writeOctal(header, mode, 100, 8);
  writeOctal(header, 0, 108, 8); // uid
  writeOctal(header, 0, 116, 8); // gid
  writeOctal(header, size, 124, 12);
  writeOctal(header, mtime, 136, 12);
  header.fill(' ', 148, 156); // checksum placeholder: spaces while summing
  header.write('0', 156, 1, 'ascii'); // regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

export function createTar(entries: TarEntry[]): Buffer {
  const mtime = Math.floor(Date.now() / 1000);
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const content = typeof entry.content === 'string' ? Buffer.from(entry.content, 'utf8') : entry.content;
    parts.push(headerFor(entry.name.replace(/^\/+/, ''), content.length, entry.mode ?? 0o644, mtime));
    parts.push(content);
    const padding = (BLOCK - (content.length % BLOCK)) % BLOCK;
    if (padding > 0) parts.push(Buffer.alloc(padding, 0));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(parts);
}

function parseHeader(header: Buffer): { name: string; size: number; type: string } {
  const text = (from: number, to: number): string => header.toString('utf8', from, to).replace(/\0.*$/s, '');
  const prefix = text(345, 500);
  // Past 8 GB the size is binary, marked by the first bit.
  const size = header[124]! >= 0x80 ? Number(header.readBigUInt64BE(128)) : parseInt(text(124, 136).trim() || '0', 8);
  return { name: `${prefix.length > 0 ? `${prefix}/` : ''}${text(0, 100)}`, size, type: header.toString('ascii', 156, 157) };
}

/** Read the regular files out of a tar buffer (used for archives fetched from containers). */
export function readTar(buffer: Buffer): { name: string; content: Buffer }[] {
  const files: { name: string; content: Buffer }[] = [];
  let offset = 0;
  while (offset + BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const { name, size, type } = parseHeader(header);
    offset += BLOCK;
    if (type === '0' || type === '\0') files.push({ name, content: buffer.subarray(offset, offset + size) });
    offset += Math.ceil(size / BLOCK) * BLOCK;
  }
  return files;
}

/**
 * Stream a single file as a tar archive without buffering it (used to upload
 * multi-gigabyte database dumps into a container for restore).
 */
export function tarSingleFile(name: string, size: number, content: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  return (async function* generate() {
    yield headerFor(name.replace(/^\/+/, ''), size, 0o600, Math.floor(Date.now() / 1000));
    let written = 0;
    for await (const chunk of content) {
      written += chunk.length;
      yield chunk;
    }
    if (written !== size) throw new Error(`File size changed while archiving (${written} != ${size})`);
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    yield Buffer.alloc(padding + BLOCK * 2, 0);
  })();
}

/** A tar stream without the entries `drop` names; whatever the size of an entry, none is held in memory. */
export function dropFromTar(drop: (name: string, size: number) => boolean): Transform {
  let header: Buffer = Buffer.alloc(0);
  /** Bytes of the current entry still to come, its padding included. */
  let left = 0;
  let dropping = false;
  /** An extended header, which belongs to the entry after it and shares its fate. */
  let extended: Buffer[] | null = null;
  let extending = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      for (let at = 0; at < chunk.length; ) {
        if (left > 0) {
          const part = chunk.subarray(at, at + left);
          at += part.length;
          left -= part.length;
          if (extending) extended!.push(part);
          else if (!dropping) this.push(part);
          continue;
        }
        const part = chunk.subarray(at, at + BLOCK - header.length);
        at += part.length;
        header = Buffer.concat([header, part]);
        if (header.length < BLOCK) break;
        const entry = parseHeader(header);
        extending = entry.type === 'x' || entry.type === 'L' || entry.type === 'K';
        if (extending) (extended ??= []).push(header);
        else {
          // A size too large for its field stands in the extended header.
          const real = /[\0\n]\d+ size=(\d+)\n/.exec(extended === null ? '' : Buffer.concat(extended).toString('latin1'));
          if (real !== null) entry.size = Number(real[1]);
          dropping = drop(entry.name, entry.size);
          if (!dropping) for (const block of [...(extended ?? []), header]) this.push(block);
          extended = null;
        }
        left = Math.ceil(entry.size / BLOCK) * BLOCK;
        header = Buffer.alloc(0);
      }
      callback();
    },
    flush(callback) {
      for (const block of [...(extended ?? []), header]) this.push(block);
      callback();
    },
  });
}
