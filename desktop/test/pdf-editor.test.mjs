import assert from 'node:assert/strict';
import test from 'node:test';
import * as lib from '@cantoo/pdf-lib';
import { collectEditFonts } from '../renderer/pdf-editor-fonts.mjs';
import {
  inspectEditablePdf, isOriginalDraft, originalPages, pagePoint, revisePages, writeEditedPdf,
} from '../renderer/pdf-edit-model.mjs';

const key = lib.PDFName.of;

async function sourcePdf() {
  const pdf = await lib.PDFDocument.create();
  const font = await pdf.embedFont(lib.StandardFonts.Helvetica);
  const first = pdf.addPage([240, 320]);
  first.drawText('Original first page', { x: 44, y: 243, font });
  first.setCropBox(20, 10, 180, 260);
  const second = pdf.addPage([320, 160]);
  second.drawText('Original second page', { x: 70, y: 100, font });
  const third = pdf.addPage([400, 300]);
  third.drawText('Original third page', { x: 40, y: 240, font });

  // Exercise an actual nested page tree with a crop box and rotation
  // inherited by its leaf rather than stored on the page itself.
  const root = pdf.catalog.Pages();
  const rootRef = pdf.catalog.get(key('Pages'));
  const subtree = lib.PDFPageTree.withContext(pdf.context, rootRef);
  const subtreeRef = pdf.context.register(subtree);
  root.set(key('Kids'), pdf.context.obj([subtreeRef, second.ref, third.ref]));
  subtree.set(key('Kids'), pdf.context.obj([first.ref]));
  subtree.set(key('Count'), lib.PDFNumber.of(1));
  subtree.set(key('CropBox'), first.node.get(key('CropBox')));
  subtree.set(key('Rotate'), lib.PDFNumber.of(90));
  first.node.delete(key('CropBox'));
  first.node.setParent(subtreeRef);
  return pdf.save();
}

function pageContents(pdf, page) {
  const object = page.node.Contents();
  const streams = object instanceof lib.PDFArray ? object.asArray().map((entry) => pdf.context.lookup(entry)) : [object];
  return streams.filter((stream) => stream instanceof lib.PDFRawStream)
    .map((stream) => new TextDecoder().decode(lib.decodePDFRawStream(stream).decode()));
}

test('draft edits are immutable and never remove the last page', () => {
  const pages = originalPages(3);
  const moved = revisePages(pages, 3, { kind: 'move', step: -1 });
  assert.deepEqual(pages.map(({ source }) => source), [1, 2, 3]);
  assert.deepEqual(moved.map(({ source }) => source), [1, 3, 2]);
  assert.equal(revisePages(moved, 1, { kind: 'move', step: -1 }), moved);
  assert.notEqual(revisePages(moved, 3, { kind: 'rotate', step: 90 })[1], moved[1]);
  assert.throws(() => revisePages(originalPages(1), 1, { kind: 'remove' }), /at least one page/);
  assert.equal(isOriginalDraft(pages, 3), true);
  assert.equal(isOriginalDraft(moved, 3), false);
});

test('revising a text run replaces its draft entry and returning to the source clears it', () => {
  const original = originalPages(2);
  const replace = (pages, text, fontId) => revisePages(pages, 1, {
    kind: 'replace-text',
    replacement: { id: '0:60', original: 'Draft 3', text, fontId },
  });
  const changed = replace(original, 'Draft 4');
  const removed = replace(changed, '');
  assert.deepEqual(changed[0].replacements, [{ id: '0:60', original: 'Draft 3', text: 'Draft 4' }]);
  assert.equal(removed[0].replacements[0].text, '');
  assert.equal(removed[1], original[1]);
  assert.equal(replace(changed, 'Draft 4'), changed);
  assert.deepEqual(replace(removed, 'Draft 3'), original);
  assert.throws(() => replace(changed, 'two\nlines'), /single line/);
  assert.throws(() => replace(changed, 'Draft 5', '../font.ttf'), /valid font/);
});

test('fallback font transport reads only selected faces and retains full-embedding flags', async () => {
  const cache = new Map();
  const seen = [];
  const desktop = {
    async readFont(id) {
      seen.push(id);
      return { bytes: Uint8Array.of(1, 2, 3), allowSubset: id === 'system:test' };
    },
  };
  const pages = [{ replacements: [{ fontId: 'system:test' }, {}, { fontId: 'system:test' }] }];
  assert.equal((await collectEditFonts(pages, cache, desktop))[0].noSubsetting, false);
  await collectEditFonts(pages, cache, desktop);
  assert.deepEqual(seen, ['system:test']);
  const fallback = [{ replacements: [{ fontId: 'bundled:test' }] }];
  assert.equal((await collectEditFonts(fallback, cache, desktop))[0].noSubsetting, true);
  assert.deepEqual([...cache.keys()], ['bundled:test']);
  assert.deepEqual(await collectEditFonts(originalPages(1), cache, desktop), []);
});

test('viewer coordinates stay aligned with rotated cropped pages', () => {
  const box = { x: 20, y: 10, width: 180, height: 260 };
  assert.deepEqual(pagePoint(box, 0, 4, 13), { x: 24, y: 257 });
  assert.deepEqual(pagePoint(box, 90, 4, 13), { x: 33, y: 14 });
  assert.deepEqual(pagePoint(box, 180, 4, 13), { x: 196, y: 23 });
  assert.deepEqual(pagePoint(box, 270, 4, 13), { x: 187, y: 266 });
});

test('writes real incremental PDF edits, retaining original page references and inherited visual properties', async () => {
  const bytes = await sourcePdf();
  const pristine = bytes.slice();
  assert.deepEqual(await inspectEditablePdf(lib, bytes), { count: 3 });
  const old = await lib.PDFDocument.load(bytes);
  const before = old.getPages();
  const reorder = revisePages(originalPages(3), 3, { kind: 'move', step: -1 });
  const remove = revisePages(reorder, 2, { kind: 'remove' });
  const withLabel = revisePages(remove, 1, {
    kind: 'label',
    label: { text: 'Desk note', x: 0.4, y: 0.3, size: 14 },
  });
  const rotate = revisePages(withLabel, 1, { kind: 'rotate', step: 90 });
  const result = await writeEditedPdf(lib, bytes, rotate);

  assert.deepEqual(bytes, pristine);
  assert.deepEqual(result.subarray(0, bytes.length), pristine);
  assert.ok(result.length > bytes.length);
  const updated = await lib.PDFDocument.load(result);

  assert.deepEqual(updated.getPages().map((page) => page.ref.toString()),
    [before[0].ref.toString(), before[2].ref.toString()]);
  assert.equal(updated.getPage(0).getRotation().angle, 180);
  assert.deepEqual(updated.getPage(0).getCropBox(), before[0].getCropBox());
  const originalStream = pageContents(old, before[0])[0];
  const editedStreams = pageContents(updated, updated.getPage(0));
  assert.ok(editedStreams.includes(originalStream), 'original drawing instructions are retained');
  assert.ok(editedStreams.some((data) => data.includes('<4465736B206E6F7465>')), 'the placed text is saved into real page content');
});

test('unchanged drafts stay byte-identical and invalid edits cannot be saved', async () => {
  const bytes = await sourcePdf();
  const original = originalPages(3);
  assert.deepEqual(await writeEditedPdf(lib, bytes, original), bytes);
  await assert.rejects(writeEditedPdf(lib, bytes, [original[0], original[0]]), /page order/);
  const bad = revisePages(original, 1, {
    kind: 'label',
    label: { text: 'Unicode label ☃', x: 0.4, y: 0.3, size: 14 },
  });
  await assert.rejects(writeEditedPdf(lib, bytes, bad), /Helvetica/);
  assert.throws(() => revisePages(original, 1, {
    kind: 'label',
    label: { text: 'Two\nlines', x: 0.4, y: 0.3, size: 14 },
  }), /single line/);
});

test('adding text leaves shared content and inherited fonts on other pages untouched', async () => {
  const pdf = await lib.PDFDocument.create();
  const font = await pdf.embedFont(lib.StandardFonts.Courier);
  const first = pdf.addPage();
  first.drawText('Shared page content', { x: 25, y: 50, font });
  const second = pdf.addPage();
  const sharedContent = pdf.context.register(first.node.Contents());
  const sharedResources = pdf.context.register(first.node.Resources());
  pdf.catalog.Pages().set(key('Resources'), sharedResources);
  first.node.delete(key('Resources'));
  second.node.delete(key('Resources'));
  first.node.set(key('Contents'), sharedContent);
  second.node.set(key('Contents'), sharedContent);
  const bytes = await pdf.save();
  const original = await lib.PDFDocument.load(bytes);
  const draft = revisePages(originalPages(2), 1, {
    kind: 'label',
    label: { text: 'First page only', x: 0.4, y: 0.3, size: 14 },
  });
  const edited = await lib.PDFDocument.load(await writeEditedPdf(lib, bytes, draft));
  const [editedFirst, editedSecond] = edited.getPages();
  assert.deepEqual(pageContents(edited, editedSecond), pageContents(original, original.getPage(1)));
  assert.equal(editedSecond.node.Resources().lookup(key('Font'), lib.PDFDict).keys().length, 1);
  assert.equal(editedFirst.node.Resources().lookup(key('Font'), lib.PDFDict).keys().length, 2);
});

test('refuses editing documents with a digital signature', async () => {
  const pdf = await lib.PDFDocument.create();
  pdf.addPage();
  const signature = pdf.context.obj({ Type: key('Sig'), ByteRange: [0, 1, 2, 3] });
  const field = pdf.context.register(pdf.context.obj({ FT: key('Sig'), V: signature }));
  pdf.catalog.set(key('AcroForm'), pdf.context.register(pdf.context.obj({ Fields: [field] })));
  const bytes = await pdf.save({ updateFieldAppearances: false });
  await assert.rejects(inspectEditablePdf(lib, bytes), /Digitally signed/);
});

test('refuses editing encrypted PDFs', async () => {
  const pdf = await lib.PDFDocument.create();
  pdf.addPage();
  pdf.encrypt({ userPassword: 'local test password', ownerPassword: 'local owner password' });
  const bytes = await pdf.save();
  await assert.rejects(inspectEditablePdf(lib, bytes), /Encrypted PDFs/);
});
