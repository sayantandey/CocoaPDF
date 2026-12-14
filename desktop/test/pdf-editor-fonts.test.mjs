import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import library from '../font-library.cjs';
import { collectEditFonts, rankFallbackFonts, resolveFallbackFont } from '../renderer/pdf-editor-fonts.mjs';

const bundledDirectory = fileURLToPath(new URL('../fonts/', import.meta.url));
const { createFontLibrary } = library;
const face = (id, family, options = {}) => ({
  id, family, style: 'Regular', postscriptName: family.replaceAll(' ', ''),
  weight: 400, italic: false, source: 'system', embedding: 'installable', allowSubset: true,
  ...options,
});

test('automatic matching ranks the requested installed family and style ahead of metric-compatible alternatives', () => {
  const source = { fontName: 'ABCDEF+ArialMT', fontFamily: 'Arial', fontWeight: 700, fontItalic: true };
  const catalog = [
    face('regular-ps', 'Arial', { postscriptName: 'ArialMT' }),
    face('bundled-metric', 'Liberation Sans', { weight: 700, italic: true, source: 'bundled' }),
    face('exact-style', 'Arial', { style: 'Bold Italic', weight: 700, italic: true }),
    face('restricted', 'Arial', { style: 'Bold Italic', weight: 700, italic: true, embedding: 'restricted' }),
  ];
  assert.deepEqual(rankFallbackFonts({ source, text: 'é', fonts: catalog }).map(({ id }) => id),
    ['exact-style', 'bundled-metric', 'regular-ps']);
});

test('a face without the required glyph is skipped automatically but retained as a manual constraint', async () => {
  const source = { fontFamily: 'Arial' };
  const fonts = [face('original-family', 'Arial'), face('metric-face', 'Liberation Sans', { source: 'bundled' })];
  const checked = [];
  const desktop = {
    async findCoveringFont(ids, text) {
      checked.push({ ids, text });
      return ids.includes('metric-face') ? 'metric-face' : null;
    },
  };
  assert.equal((await resolveFallbackFont({ text: '\u03a9', source, fonts }, desktop)).id, 'metric-face');
  assert.equal(await resolveFallbackFont({ text: '\u03a9', source, fonts, fontId: 'original-family' }, desktop), null);
  assert.deepEqual(checked, [
    { ids: ['original-family', 'metric-face'], text: '\u03a9' },
    { ids: ['original-family'], text: '\u03a9' },
  ]);
});

test('bundled choices verify their actual glyph maps for Latin labels and missing Arabic or Indic characters', async () => {
  const fonts = createFontLibrary({ bundledDirectory, roots: [] });
  const catalog = await fonts.listFonts();
  const cases = [
    ['café', { fontFamily: 'Unlisted Office Font', serif: true, fontWeight: 700, fontItalic: true },
      'Liberation Serif', 'Bold Italic'],
    ['表', { fontFamily: 'Helvetica' }, null, null],
    ['مَرْحَبًا', { fontFamily: 'Helvetica' }, 'Noto Sans Arabic', 'Regular'],
    ['किरण', { fontFamily: 'Courier' }, 'Noto Sans Devanagari', 'Regular'],
  ];
  for (const [text, source, family, style] of cases) {
    const match = await resolveFallbackFont({ text, source, fonts: catalog }, fonts);
    assert.equal(match?.family ?? null, family);
    assert.equal(match?.style ?? null, style);
  }
  const sans = catalog.find(({ family, style }) => family === 'Liberation Sans' && style === 'Regular');
  assert.equal(await resolveFallbackFont({ text: 'किरण', fonts: catalog, fontId: sans.id }, fonts), null);
});

test('coverage rejects invalid requests and never matches a system face whose file changed', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cocoapdf-coverage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installed = path.join(root, 'installed.ttf');
  await copyFile(path.join(bundledDirectory, 'LiberationSans-Regular.ttf'), installed);
  const fonts = createFontLibrary({ roots: [root] });
  const [system] = await fonts.listFonts();
  assert.equal(await fonts.findCoveringFont([system.id], 'café'), system.id);
  await assert.rejects(fonts.findCoveringFont([installed], 'café'), /Invalid Desktop font coverage request/);
  await assert.rejects(fonts.findCoveringFont([system.id], 'e'.repeat(1025)), /Invalid Desktop font coverage request/);
  await writeFile(installed, 'different bytes');
  assert.equal(await fonts.findCoveringFont([system.id], 'café'), null);
});

test('font loading reads only referenced replacement and label faces and preserves the no-subsetting preference', async () => {
  const cache = new Map([['unused', { id: 'unused' }]]);
  const requests = [];
  const draft = [
    { replacements: [{ fontId: 'shared' }], labels: [{ fontId: 'shared' }, { fontId: 'label' }] },
    { labels: [{}] },
  ];
  const result = await collectEditFonts(draft, cache, {
    async readFont(id) {
      requests.push(id);
      return { bytes: Uint8Array.of(1, 2, 3), allowSubset: id !== 'label' };
    },
  });
  assert.deepEqual(requests, ['shared', 'label']);
  assert.deepEqual(result.map(({ id, noSubsetting }) => [id, noSubsetting]), [['shared', false], ['label', true]]);
});
