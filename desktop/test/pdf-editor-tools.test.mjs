import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import fontkit from '@cantoo/fontkit';
import * as lib from '@cantoo/pdf-lib';
import { inspectEditablePageText, isOriginalDraft, originalPages, revisePages, writeEditedPdf } from '../renderer/pdf-edit-model.mjs';
import { mergeRangeEdit } from '../renderer/pdf-editor-precision.mjs';
import { collectEditFonts } from '../renderer/pdf-editor-fonts.mjs';
import { graphicBox, referencedImages } from '../renderer/pdf-editor-tools.mjs';
import { assertSameTextPlacement, snapshots, textItem } from '../test-support/pdf-fidelity.mjs';

const readFont = async (family) => new Uint8Array(await readFile(new URL('../fonts/' + family + '-Regular.ttf', import.meta.url)));

async function sample() {
  const doc = await lib.PDFDocument.create();
  const font = await doc.embedFont(lib.StandardFonts.Helvetica);
  for (let i = 0; i < 2; i++) {
    const page = doc.addPage([500, 600]);
    page.setCropBox(12, 30, 445, 530);
    page.setRotation(lib.degrees(90));
    page.drawText('Original heading', { x: 60, y: 80, size: 14, font });
  }
  return doc.save();
}

const note = { text: 'First line\nSecond', multiline: true, x: .5, y: .5, size: 16, align: 'center',
  color: '#990033', leading: 1.5 };

test('an unformatted substitution and a later font change share one original text run', async () => {
  const bytes = await sample();
  const { runs: [run] } = await inspectEditablePageText(lib, bytes, 1);
  const edit = { id: run.id, original: run.text, text: 'Revised heading' };
  const plain = mergeRangeEdit({ ...edit, style: { start: 0, end: 8 } });
  const draft = revisePages(originalPages(2), 1, { kind: 'replace-text', replacement: plain });
  const styled = mergeRangeEdit({ ...edit, style: { start: 9, end: 16, fontOverride: true, color: '#123456' },
    fontId: 'chosen' }, draft[0].replacements[0]);
  const changes = revisePages(draft, 1, { kind: 'replace-text', replacement: styled });
  const faces = await collectEditFonts(changes, new Map(), {
    async readFont(id) {
      assert.equal(id, 'chosen');
      return { bytes: await readFont('LiberationSans'), allowSubset: true };
    },
  });
  const fits = [];
  const edited = await writeEditedPdf(lib, bytes, changes, { fits, fontkit, fonts: new Map(faces.map((f) => [f.id, f])) });
  assert.equal(fits[0].spans.length, 2);
  const [page, untouched] = await snapshots(edited);
  assert.equal(page.items.map(({ str }) => str).join('').trim(), edit.text);
  assert.ok(textItem(untouched, run.text));
});

test('multiple lines stay aligned after a page turn and can be updated or removed independently', async () => {
  const bytes = await sample();
  const original = originalPages(2);
  const draft = revisePages(original, 1, { kind: 'label', label: note });
  const changed = revisePages(draft, 1, { kind: 'label', index: 0, label: { ...note, text: 'Updated\nSecond' } });
  assert.equal(changed[0].labels.length, 1);
  assert.equal(draft[0].labels[0].text, note.text);
  const rotated = revisePages(changed, 1, { kind: 'rotate', step: 90 });
  const before = await snapshots(bytes);
  const [after, untouched] = await snapshots(await writeEditedPdf(lib, bytes, changed));
  assertSameTextPlacement(before[0], after, 'Original heading');
  assert.equal(untouched.pixels.compare(before[1].pixels), 0);
  const first = textItem(after, 'Updated');
  const second = textItem(after, 'Second');
  const at = (item) => after.viewport.convertToViewportPoint(...item.transform.slice(4));
  assert.ok(Math.abs(at(second)[1] - at(first)[1] - 48) < .01);
  assert.ok(Math.abs(at(first)[0] + first.width - at(second)[0] - second.width) < .01);
  const [turned] = await snapshots(await writeEditedPdf(lib, bytes, rotated));
  assert.deepEqual(textItem(turned, 'Updated').transform, first.transform);
  const cleared = revisePages(changed, 1, { kind: 'remove-addition', collection: 'labels', index: 0 });
  assert.ok(isOriginalDraft(cleared, 2));
  assert.deepEqual(await writeEditedPdf(lib, bytes, cleared), bytes);
  assert.throws(() => revisePages(cleared, 1, { kind: 'remove-addition', collection: 'labels', index: 0 }));
});

test('text boxes embed searchable Arabic, Indic and non-Latin fallback glyphs with no change on page two', async () => {
  const bytes = await sample();
  const before = await snapshots(bytes);
  const fonts = new Map();
  let draft = originalPages(2);
  const labels = [['NotoSansArabic', 'مَرْحَبًا'], ['NotoSansDevanagari', 'नमस्ते दुनिया'], ['LiberationSans', 'Ελλάδα']];
  for (const [i, [family, text]] of labels.entries()) {
    fonts.set(family, { bytes: await readFont(family) });
    draft = revisePages(draft, 1, { kind: 'label', label: { ...note, text, y: .25 + .2 * i, fontId: family } });
  }
  const saved = await writeEditedPdf(lib, bytes, draft, { fonts, fontkit });
  const [first, second] = await snapshots(saved);
  for (const [, text] of labels) assert.ok(textItem(first, text));
  assertSameTextPlacement(before[0], first, 'Original heading');
  assert.equal(second.pixels.compare(before[1].pixels), 0);
  assert.deepEqual(saved.subarray(0, bytes.length), bytes);
});

test('refuses invisible text boxes, excessive lines, invalid colors, bad custom font IDs and page overflows', async () => {
  const draft = originalPages(2);
  const create = (extra) => revisePages(draft, 1, { kind: 'label', label: { ...note, ...extra } });
  for (const invalid of [{ text: ' ' }, { text: 'a\n'.repeat(33) }, { fontId: '../file' },
    { color: '#000000 Tf' }, { leading: Infinity }, { align: 'left 1' }]) assert.throws(() => create(invalid));
  await assert.rejects(writeEditedPdf(lib, await sample(), create({ size: 180, text: 'This line cannot fit' })), /fit/);
});

test('new graphics have direction-aware geometry and binary references never leak into history keys', () => {
  assert.deepEqual(graphicBox('rect', [.75, .5], [.25, .25]), { x: .25, y: .25, width: .5, height: .25 });
  assert.deepEqual(graphicBox('arrow', [.75, .5], [.25, .25]), { x: .75, y: .5, width: -.5, height: -.25 });
  const image = { kind: 'image', x: .2, y: .1, width: .35, height: .5, imageId: 'chosen' };
  const added = revisePages(originalPages(1), 1, { kind: 'visual', visual: image });
  const updated = revisePages(added, 1, { kind: 'visual', index: 0, visual: { ...image, x: .4 } });
  assert.equal(added[0].visuals[0].x, .2);
  assert.equal(updated[0].visuals.length, 1);
  assert.equal(updated[0].visuals[0].x, .4);
  const assets = new Map([['unused', new Uint8Array(7)], ['chosen', new Uint8Array(3)]]);
  assert.deepEqual([...referencedImages(updated, assets).keys()], ['chosen']);
  assert.throws(() => referencedImages(updated, new Map()), /missing/);
  const cleared = revisePages(updated, 1, { kind: 'remove-addition', collection: 'visuals', index: 0 });
  assert.ok(isOriginalDraft(cleared, 1));
});
