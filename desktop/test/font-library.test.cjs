'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { copyFile, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createFontLibrary } = require('../font-library.cjs');
const { MaxFontBytes, embeddingPermissions } = require('../sfnt-font.cjs');

const bundledDirectory = path.resolve(__dirname, '../fonts');
const bundledFont = path.join(bundledDirectory, 'LiberationSans-Regular.ttf');
const bundledHashes = require('../fonts/manifest.json');

function patchRights(bytes, value) {
  const copy = Buffer.from(bytes);
  for (let index = 0; index < copy.readUInt16BE(4); index += 1) {
    const entry = 12 + index * 16;
    if (copy.toString('ascii', entry, entry + 4) === 'OS/2') {
      copy.writeUInt16BE(value, copy.readUInt32BE(entry + 8) + 8);
      return copy;
    }
  }
  throw new Error('The test font has no OS/2 table.');
}

test('embedding flags permit editing only when explicitly compatible', () => {
  assert.deepEqual(embeddingPermissions(0), { embedding: 'installable', allowSubset: true });
  assert.deepEqual(embeddingPermissions(8), { embedding: 'editable', allowSubset: true });
  assert.deepEqual(embeddingPermissions(0x100), { embedding: 'installable', allowSubset: false });
  assert.deepEqual(embeddingPermissions(0x108), { embedding: 'editable', allowSubset: false });
  for (const flags of [1, 2, 4, 10, 12, 0x200, 0x208, 0x4000, 0x10000, -1, undefined]) {
    assert.equal(embeddingPermissions(flags), null);
  }
});

test('the bundled open font faces are bound to the shipping manifest', async () => {
  const fonts = createFontLibrary({ bundledDirectory, roots: [] });
  const entries = await fonts.listFonts();
  assert.equal(entries.length, 14);
  assert.deepEqual(new Set(entries.map((row) => row.family)), new Set([
    'Liberation Sans', 'Liberation Serif', 'Liberation Mono', 'Noto Sans Arabic', 'Noto Sans Devanagari',
  ]));
  const family = entries.filter((entry) => entry.family === 'Liberation Sans');
  assert.equal(family.filter((entry) => entry.italic).length, 2);
  assert.equal(family.filter((entry) => entry.weight === 700).length, 2);
  for (const entry of entries) {
    assert.equal(entry.source, 'bundled');
    assert.equal(entry.embedding, 'installable');
    assert.equal(Object.hasOwn(entry, 'path') || Object.hasOwn(entry, 'file') || Object.hasOwn(entry, 'bytes'), false);
    const { bytes, ...metadata } = await fonts.readFont(entry.id);
    assert.deepEqual(metadata, entry);
    assert.ok(bytes instanceof Uint8Array);
    assert.equal(
      createHash('sha256').update(bytes).digest('hex'),
      bundledHashes[entry.family.replaceAll(' ', '') + '-' + entry.style.replaceAll(' ', '') + '.ttf'],
    );
  }
});

test('system font reads stay bounded to eligible unchanged files in approved directories', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cocoapdf-font-library-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const root = path.join(directory, 'system');
  const other = path.join(directory, 'unapproved');
  await mkdir(root);
  await mkdir(other);
  const original = await readFile(bundledFont);
  const approved = path.join(root, 'approved.ttf');
  const wholeFont = patchRights(original, 0x108);
  await writeFile(approved, wholeFont);
  await writeFile(path.join(root, 'restricted.ttf'), patchRights(original, 2));
  await writeFile(path.join(root, 'printing-only.ttf'), patchRights(original, 4));
  await copyFile(bundledFont, path.join(other, 'external.ttf'));
  await symlink(other, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const oversized = path.join(root, 'oversized.ttf');
  await writeFile(oversized, original);
  await truncate(oversized, MaxFontBytes + 1);
  await writeFile(path.join(root, 'wrong-format.ttf'), 'not a font');
  const fonts = createFontLibrary({ roots: [root] });
  const entries = await fonts.listFonts();
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry.embedding, 'editable');
  assert.equal(entry.allowSubset, false);
  assert.equal(entry.source, 'system');
  assert.match(entry.id, /^system:[a-f0-9-]+$/);
  await assert.rejects(fonts.readFont(approved), /Unknown Desktop font/);
  const loaded = await fonts.readFont(entry.id);
  assert.deepEqual(Buffer.from(loaded.bytes), wholeFont);
  await writeFile(approved, patchRights(original, 2));
  await assert.rejects(fonts.readFont(entry.id), /selected font changed/);
});

test('a modified font in the bundled directory does not inherit its trusted identity', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'cocoapdf-bundled-fonts-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const original = await readFile(bundledFont);
  await writeFile(path.join(directory, path.basename(bundledFont)), patchRights(original, 8));
  assert.deepEqual(await createFontLibrary({ bundledDirectory: directory, roots: [] }).listFonts(), []);
});
