import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { NO_LOGO, templateLogo } from './templateLogos.ts';

const ids = [...readFileSync(new URL('../../../../server/src/templates/catalog.ts', import.meta.url), 'utf8').matchAll(/^    id: '([^']+)',$/gm)].map((match) => match[1]!);
const dir = new URL('../../../public/template-logos/', import.meta.url);
const files = readdirSync(dir);

test('every template has a logo file or is listed as having none, and no file is left over', () => {
  assert.ok(ids.length >= 250);
  for (const id of ids) {
    assert.equal(files.includes(`${id}.webp`), !NO_LOGO.has(id), `${id}: add public/template-logos/${id}.webp (128 px WebP) or list it in NO_LOGO`);
    assert.equal(templateLogo(id), NO_LOGO.has(id) ? null : `/template-logos/${id}.webp`);
  }
  for (const id of NO_LOGO) assert.ok(ids.includes(id), `${id} in NO_LOGO is not a template`);
  for (const file of files) assert.ok(ids.includes(file.replace(/\.webp$/, '')), `${file} belongs to no template`);
});

test('a logo is a small WebP: hundreds of them ship with the panel', () => {
  for (const file of files) {
    const bytes = readFileSync(new URL(file, dir));
    assert.equal(`${bytes.subarray(0, 4).toString('latin1')}${bytes.subarray(8, 12).toString('latin1')}`, 'RIFFWEBP', `${file} is not a WebP`);
    assert.ok(bytes.length <= 12 * 1024, `${file} is ${bytes.length} bytes; resize it to 128 px`);
  }
});
