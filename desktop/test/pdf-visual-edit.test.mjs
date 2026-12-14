import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import * as lib from '@cantoo/pdf-lib';
import {
  drawVisuals, embedVisualImage, normalizeVisual, PdfVisualError, visualImageInfo,
} from '../renderer/pdf-visual-edit.mjs';
import {
  inspectEditablePageText, originalPages, revisePages, writeEditedPdf,
} from '../renderer/pdf-edit-model.mjs';
import { assertSameTextPlacement, snapshots } from '../test-support/pdf-fidelity.mjs';

const require = createRequire(import.meta.url);
const { createCanvas } = createRequire(require.resolve('pdfjs-dist/package.json'))('@napi-rs/canvas');
const key = lib.PDFName.of;
const seedText = 'Original text stays at its source position';

function imageBytes(type) {
  const canvas = createCanvas(12, 8);
  const context = canvas.getContext('2d');
  context.fillStyle = type === 'png' ? '#e42091' : '#d4661a';
  context.fillRect(0, 0, 6, 8);
  context.fillStyle = type === 'png' ? '#305ada' : '#0acf81';
  context.fillRect(6, 0, 6, 8);
  return new Uint8Array(canvas.toBuffer(type === 'png' ? 'image/png' : 'image/jpeg'));
}

function pixel(page, x, y) {
  const offset = 4 * (Math.floor(y * page.height) * page.width + Math.floor(x * page.width));
  return [...page.pixels.subarray(offset, offset + 3)];
}

function nearColor(actual, expected, tolerance = 24) {
  assert.ok(actual.every((channel, index) => Math.abs(channel - expected[index]) <= tolerance),
    `expected a pixel near ${expected}, got ${actual}`);
}

test('normalizes displayed geometry, including reversed endpoints and copied ink points', () => {
  const original = {
    kind: 'arrow', turn: 270, x: .75, y: .625, width: -.5, height: -.375,
    color: '#AABBCC', opacity: .6, stroke: 3, ignored: 'extra',
  };
  assert.deepEqual(normalizeVisual(original), {
    kind: 'arrow', turn: 270, x: .75, y: .625, width: -.5, height: -.375,
    color: '#aabbcc', fill: null, opacity: .6, stroke: 3,
  });
  const path = [[.25, .375], [.25, .375], [.75, .875]];
  const normalized = normalizeVisual({ kind: 'ink', path });
  path[0][0] = 0;
  assert.deepEqual(normalized.path, [[.25, .375], [.75, .875]]);
  assert.deepEqual([normalized.x, normalized.y, normalized.width, normalized.height], [.25, .375, .5, .5]);
  assert.equal(normalizeVisual({ kind: 'highlight', x: 0, y: 0, width: 1, height: 1 }).opacity, .28);
});

test('rejects empty, out-of-page, and unsupported visual inputs and invalid image files', async () => {
  for (const input of [
    { kind: 'rect', x: .8, y: .2, width: .3, height: .2 },
    { kind: 'line', x: .4, y: .3, width: -.5, height: .2 },
    { kind: 'ellipse', x: .2, y: .2, width: .2, height: 0 },
    { kind: 'ink', path: [[.1, .2], [.1, .2]] },
    { kind: 'ink', path: [[.1, .1], [NaN, .3]] },
    { kind: 'image', x: .1, y: .1, width: .2, height: .3, imageId: '../bad' },
    { kind: 'arrow', x: .1, y: .1, width: .2, height: .3, turn: 12 },
    { kind: 'rect', x: 0, y: 0, width: .2, height: .3, color: 'transparent' },
  ]) assert.throws(() => normalizeVisual(input), PdfVisualError);

  const doc = await lib.PDFDocument.create();
  for (const type of ['png', 'jpeg']) {
    const bytes = imageBytes(type);
    assert.deepEqual(visualImageInfo(bytes), { kind: type, width: 12, height: 8 });
    const image = await embedVisualImage(doc, bytes);
    assert.deepEqual(image.size(), { width: 12, height: 8 });
    await assert.rejects(embedVisualImage(doc, bytes.subarray(0, 14)), /incomplete|unsupported/);
  }
  await assert.rejects(embedVisualImage(doc, new TextEncoder().encode('<svg/>')), /PNG or JPEG/);
});

test('renders every visual kind into a cropped, rotated PDF without changing the other page', async () => {
  const source = await lib.PDFDocument.create();
  const first = source.addPage([400, 300]);
  const second = source.addPage([400, 300]);
  const font = await source.embedFont(lib.StandardFonts.Helvetica);
  for (const page of [first, second]) {
    page.setCropBox(20, 30, 320, 200);
    page.setRotation(lib.degrees(90));
  }
  first.drawText(seedText, { x: 100, y: 55, size: 11, font });
  const contents = source.context.register(first.node.Contents());
  const inherited = source.context.register(first.node.Resources());
  source.catalog.Pages().set(key('Resources'), inherited);
  for (const page of [first, second]) {
    page.node.delete(key('Resources'));
    page.node.set(key('Contents'), contents);
  }
  const bytes = await source.save();
  const doc = await lib.PDFDocument.load(bytes, { forIncrementalUpdate: true, updateMetadata: false });
  const colors = { red: '#c02131', green: '#2d922d', blue: '#2056aa', dark: '#2e3038' };
  const visuals = [
    { kind: 'rect', x: .07, y: .08, width: .23, height: .13, fill: colors.red, stroke: 0 },
    { kind: 'ellipse', x: .39, y: .08, width: .22, height: .13, fill: colors.green, stroke: 0 },
    { kind: 'highlight', x: .72, y: .08, width: .2, height: .13, color: '#ffff00', opacity: .5 },
    { kind: 'line', x: .28, y: .38, width: -.2, height: -.1, color: colors.blue, stroke: 4 },
    { kind: 'arrow', x: .58, y: .28, width: .25, height: .1, color: colors.dark, stroke: 4 },
    { kind: 'ink', path: [[.08, .62], [.17, .54], [.28, .62]], color: '#703495', stroke: 4 },
    { kind: 'image', imageId: 'png', x: .39, y: .55, width: .22, height: .12 },
    { kind: 'image', imageId: 'jpeg', x: .72, y: .55, width: .2, height: .12 },
  ];
  const images = new Map([['png', imageBytes('png')], ['jpeg', imageBytes('jpeg')]]);
  await drawVisuals(lib, doc, doc.getPage(0), visuals, 90, images);
  const output = await doc.save({ updateFieldAppearances: false });
  assert.deepEqual(output.subarray(0, bytes.length), bytes);
  const before = await snapshots(bytes);
  const after = await snapshots(output);
  assertSameTextPlacement(before[0], after[0], seedText);
  assert.equal(after[1].pixels.compare(before[1].pixels), 0);
  nearColor(pixel(after[0], .18, .145), [192, 33, 49]);
  nearColor(pixel(after[0], .5, .145), [45, 146, 45]);
  nearColor(pixel(after[0], .82, .145), [255, 255, 128]);
  nearColor(pixel(after[0], .18, .33), [32, 86, 170]);
  nearColor(pixel(after[0], .705, .33), [46, 48, 56]);
  nearColor(pixel(after[0], .17, .54), [112, 52, 149]);
  nearColor(pixel(after[0], .43, .61), [228, 32, 145]);
  nearColor(pixel(after[0], .56, .61), [48, 90, 218]);
  nearColor(pixel(after[0], .76, .61), [212, 102, 26]);
  nearColor(pixel(after[0], .88, .61), [10, 207, 129]);

  const parsed = await lib.PDFDocument.load(output);
  assert.equal(parsed.getPage(0).node.Resources().lookup(key('XObject'), lib.PDFDict).keys().length, 2);
  assert.equal(parsed.getPage(1).node.Resources().lookup(key('XObject'), lib.PDFDict).keys().length, 0);
  assert.equal(parsed.getPage(1).node.Resources().lookup(key('ExtGState'), lib.PDFDict).keys().length, 0);
});

test('keeps an image upright in the displayed frame after a page quarter turn', async () => {
  const doc = await lib.PDFDocument.create();
  const page = doc.addPage([320, 240]);
  page.setRotation(lib.degrees(90));
  await drawVisuals(lib, doc, page, [{
    kind: 'image', imageId: 'sample', x: .2, y: .15, width: .5, height: .22, turn: 90,
  }], 90, new Map([['sample', imageBytes('png')]]));
  page.setRotation(lib.degrees(180));
  const [after] = await snapshots(await doc.save());
  nearColor(pixel(after, .32, .25), [228, 32, 145]);
  nearColor(pixel(after, .59, .25), [48, 90, 218]);
  nearColor(pixel(after, .32, .45), [255, 255, 255]);
});

async function structuredFixture() {
  const doc = await lib.PDFDocument.create();
  const first = doc.addPage([320, 240]);
  const second = doc.addPage([320, 240]);
  doc.addPage([320, 240]);
  const face = await doc.embedFont(lib.StandardFonts.Helvetica);
  const { context } = doc;
  const structure = context.obj({ Type: 'StructTreeRoot' });
  const structureRef = context.register(structure);
  const paragraph = context.register(context.obj({
    Type: 'StructElem', S: 'P', P: structureRef, Pg: first.ref, K: 0,
  }));
  structure.set(key('K'), paragraph);
  structure.set(key('ParentTree'), context.register(context.obj({ Nums: [0, [paragraph]] })));
  doc.catalog.set(key('StructTreeRoot'), structureRef);
  doc.catalog.set(key('MarkInfo'), context.obj({ Marked: true }));
  first.node.set(key('StructParents'), lib.PDFNumber.of(0));
  first.pushOperators(lib.PDFOperator.of('BDC', [key('P'), context.obj({ MCID: 0 })]));
  first.drawText('Draft page', { font: face, x: 35, y: 184, size: 18 });
  first.pushOperators(lib.endMarkedContent());
  second.drawText('Destination page', { font: face, x: 35, y: 184, size: 18 });

  const form = doc.getForm();
  const field = form.createTextField('review');
  field.setText('Widget value');
  field.addToPage(first, { x: 30, y: 25, width: 100, height: 20, font: face });
  const link = context.register(context.obj({
    Type: 'Annot', Subtype: 'Link', Rect: [20, 75, 100, 95], P: first.ref, Dest: [second.ref, 'Fit'],
  }));
  first.node.addAnnot(link);
  // A final clip and transform remain active at the end of the source
  // stream. New graphics must be isolated from that source graphics state.
  first.pushOperators(lib.translate(180, 0), lib.rectangle(0, 0, 8, 8), lib.clip(), lib.endPath());
  return {
    bytes: await doc.save(),
    first: first.ref.toString(),
    second: second.ref.toString(),
    link: link.toString(),
    structure: structureRef.toString(),
  };
}

test('commits combined text, graphics, image and page changes while keeping tagged, form and link references', async () => {
  const fixture = await structuredFixture();
  const { bytes } = fixture;
  const { runs } = await inspectEditablePageText(lib, bytes, 1);
  const run = runs.find(({ text }) => text === 'Draft page');
  assert.ok(run);
  let draft = originalPages(3);
  draft = revisePages(draft, 1, {
    kind: 'replace-text', replacement: { id: run.id, original: run.text, text: 'Final page' },
  });
  draft = revisePages(draft, 1, {
    kind: 'visual', visual: { kind: 'rect', x: .42, y: .42, width: .21, height: .16, fill: '#28a544', stroke: 0 },
  });
  draft = revisePages(draft, 1, { kind: 'rotate', step: 90 });
  draft = revisePages(draft, 1, {
    kind: 'visual', visual: { kind: 'image', imageId: 'sample', x: .52, y: .07, width: .38, height: .17 },
  });
  draft = revisePages(draft, 1, { kind: 'move', step: 1 });
  draft = revisePages(draft, 3, { kind: 'remove' });
  const updated = await writeEditedPdf(lib, bytes, draft, { images: new Map([['sample', imageBytes('png')]]) });
  assert.deepEqual(updated.subarray(0, bytes.length), bytes);
  const pdf = await lib.PDFDocument.load(updated);
  assert.deepEqual(pdf.getPages().map((page) => page.ref.toString()), [fixture.second, fixture.first]);
  const editedPage = pdf.getPage(1);
  assert.equal(editedPage.getRotation().angle, 90);
  assert.equal(pdf.getForm().getTextField('review').getText(), 'Widget value');
  const annotations = editedPage.node.Annots().asArray();
  assert.equal(annotations.length, 2);
  const link = annotations.find((annotation) => annotation.toString() === fixture.link);
  assert.equal(pdf.context.lookup(link).lookup(key('Dest'), lib.PDFArray).get(0).toString(), fixture.second);
  assert.equal(pdf.catalog.get(key('StructTreeRoot')).toString(), fixture.structure);
  const parent = pdf.catalog.lookup(key('StructTreeRoot'), lib.PDFDict);
  assert.equal(parent.lookup(key('K'), lib.PDFDict).get(key('Pg')).toString(), fixture.first);
  assert.equal(editedPage.node.get(key('StructParents')).asNumber(), 0);
  const originalViews = await snapshots(bytes);
  const newViews = await snapshots(updated);
  assert.equal(newViews[0].pixels.compare(originalViews[1].pixels), 0);
  const text = newViews[1].items.map((item) => item.str || '').join(' ');
  assert.ok(text.includes('Final page'));
  assert.ok(!text.includes('Draft page'));
  // PDF.js showed the image and rectangle despite the source clip.
  nearColor(pixel(newViews[1], .60, .14), [228, 32, 145]);
  nearColor(pixel(newViews[1], .50, .525), [40, 165, 68]);
});

test('refuses to remove a page still referenced by a link or tag and widget', async () => {
  const { bytes } = await structuredFixture();
  const pristine = bytes.slice();
  for (const source of [1, 2]) {
    const draft = revisePages(originalPages(3), source, { kind: 'remove' });
    await assert.rejects(writeEditedPdf(lib, bytes, draft), /still references this page/);
  }
  assert.deepEqual(bytes, pristine);
});
