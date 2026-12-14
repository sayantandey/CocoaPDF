import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as lib from '@cantoo/pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import {
  editPageImages, inspectPageImages, normalizeImageEdit, PdfImageEditError,
} from '../renderer/pdf-image-edit.mjs';
import { inspectPageTextRuns, replacePageTextRuns } from '../renderer/pdf-text-edit.mjs';
import { inspectEditablePageText, originalPages, revisePages, writeEditedPdf } from '../renderer/pdf-edit-model.mjs';
import { assertLocalizedRasterEdit, assertSameTextPlacement, snapshots, textItem, viewportBounds } from '../test-support/pdf-fidelity.mjs';

const key = lib.PDFName.of;
const label = 'Sample title';
const originalImage = { id: 'image:0', bounds: [79, 85, 125, 117], width: 4, height: 3 };
const secondImage = { id: 'image:1', bounds: [190, 85, 240, 123], width: 4, height: 3 };

function assertPlacement({ bounds, ...actual }, { bounds: expectedBounds, ...expected }) {
  assert.deepEqual(actual, expected);
  assert.equal(bounds.length, 4);
  assert.ok(bounds.every((point, i) => Math.abs(point - expectedBounds[i]) < 1e-6));
}

function picture(color, format = 'png', width = 4) {
  const canvas = createCanvas(width, 3);
  const context = canvas.getContext('2d');
  context.fillStyle = color;
  context.fillRect(0, 0, width, 3);
  return new Uint8Array(canvas.toBuffer('image/' + format));
}

async function fixture(instructions) {
  const doc = await lib.PDFDocument.create();
  const image = await doc.embedPng(picture('#302bb2'));
  const font = await doc.embedFont(lib.StandardFonts.Helvetica);
  const form = doc.context.register(doc.context.flateStream('/Im Do', {
    Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 1, 1], Resources: { XObject: { Im: image.ref } },
  }));
  const objects = doc.context.register(doc.context.obj({ Im: image.ref, CocoaPDFImage1: image.ref, Form: form }));
  const resources = doc.context.register(doc.context.obj({ XObject: objects, Font: { Body: font.ref } }));
  doc.catalog.Pages().set(key('Resources'), resources);
  // Exercise split graphics state across a content array, an escaped name,
  // and a visible stripe drawn using exactly the same CTM after the first Do.
  const commands = instructions ?? [
    'q 1 0 0 1 70 85 cm\n',
    'BT /Body 12 Tf -20 92 Td (' + label + ') Tj ET\n' +
      'q 0 32 -46 0 55 0 cm /I#6D Do 0 .3 0 rg 1.6 0 .1 1 re f Q\n' +
      'q 50 0 0 38 120 0 cm /Im Do Q\nQ\n',
  ];
  const refs = commands.map((command) => doc.context.register(doc.context.flateStream(command)));
  const contents = doc.context.register(doc.context.obj(refs));
  for (let i = 0; i < 2; i++) {
    const page = doc.addPage([300, 240]);
    page.setCropBox(21, 25, 246, 183);
    page.setRotation(lib.degrees(90));
    page.node.delete(key('Resources'));
    page.node.set(key('Contents'), contents);
  }
  const bytes = await doc.save();
  const pdf = await lib.PDFDocument.load(bytes, { forIncrementalUpdate: true, updateMetadata: false });
  return { bytes, pdf, page: pdf.getPage(0) };
}

async function compare({ bytes, pdf }, bounds) {
  const updated = await pdf.save({ updateFieldAppearances: false });
  assert.deepEqual(updated.subarray(0, bytes.length), bytes);
  const before = await snapshots(bytes);
  const after = await snapshots(updated);
  assertLocalizedRasterEdit(before[0], after[0], viewportBounds(before[0].viewport, bounds));
  assertSameTextPlacement(before[0], after[0], label);
  assert.ok(before[1].pixels.equals(after[1].pixels), 'the shared page must be unchanged');
  const reopened = await lib.PDFDocument.load(updated);
  assert.deepEqual(inspectPageImages(lib, reopened.getPage(1)), [originalImage, secondImage]);
  return reopened;
}

test('moves a rotated image in page points and scales about its center without moving subsequent operators', async () => {
  const source = await fixture();
  const { pdf, page } = source;
  assert.deepEqual(inspectPageImages(lib, page), [originalImage, secondImage]);
  const reports = await editPageImages(lib, pdf, page, [{ id: originalImage.id, dx: 15, dy: 5, scale: 125 }]);
  const bounds = [88.25, 86, 145.75, 126];
  assertPlacement(reports[0], { id: originalImage.id, bounds });
  const reopened = await compare(source, [78, 84, 147, 127]);
  const [target, ...others] = inspectPageImages(lib, reopened.getPage(0));
  assertPlacement(target, { ...originalImage, bounds });
  assert.deepEqual(others, [secondImage]);
});

for (const format of ['png', 'jpeg']) {
  test('replaces one ' + format + ' image occurrence without changing any other uses of the shared resource', async () => {
    const source = await fixture();
    const { pdf, page } = source;
    const images = new Map([['replacement', picture('#dd8811', format, 7)]]);
    await editPageImages(lib, pdf, page, [{ id: originalImage.id, imageId: 'replacement' }], images);
    const reopened = await compare(source, originalImage.bounds);
    assert.deepEqual(inspectPageImages(lib, reopened.getPage(0)), [{ ...originalImage, width: 7 }, secondImage]);
    const [first, second] = reopened.getPages().map((entry) => entry.node.Resources().lookup(key('XObject')));
    assert.equal(first.get(key('Im')).toString(), second.get(key('Im')).toString());
    assert.equal(first.get(key('CocoaPDFImage1')).toString(), second.get(key('CocoaPDFImage1')).toString());
    assert.ok(first.has(key('CocoaPDFImage2')));
    assert.ok(!second.has(key('CocoaPDFImage2')));
  });
}

test('removes only the requested invocation, retaining text and a repeated image on a shared page', async () => {
  const source = await fixture();
  const { pdf, page } = source;
  await editPageImages(lib, pdf, page, [{ id: secondImage.id, remove: true }]);
  const reopened = await compare(source, secondImage.bounds);
  assert.deepEqual(inspectPageImages(lib, reopened.getPage(0)), [originalImage]);
});

test('honors UserUnit for mirrored placements and embeds one replacement per shared asset', async () => {
  const { pdf, page } = await fixture([
    'q -50 0 0 40 120 80 cm /Im Do Q q 50 0 0 40 170 80 cm /Im Do Q',
  ]);
  page.node.set(key('UserUnit'), lib.PDFNumber.of(2));
  const imageId = 'shared';
  await editPageImages(lib, pdf, page, [
    { id: 'image:0', imageId, dx: 20, dy: -30 }, { id: 'image:1', imageId, dx: -20, dy: 30 },
  ], new Map([[imageId, picture('#128234', 'png', 5)]]));
  const reopened = (await lib.PDFDocument.load(await pdf.save())).getPage(0);
  assert.deepEqual(inspectPageImages(lib, reopened), [
    { id: 'image:0', bounds: [80, 65, 130, 105], width: 5, height: 3 },
    { id: 'image:1', bounds: [160, 95, 210, 135], width: 5, height: 3 },
  ]);
  assert.equal(reopened.node.Resources().lookup(key('XObject')).keys().length, 4);
});

test('stable image ordinals survive a variable-length text patch in the same stream', async () => {
  const { pdf, page } = await fixture();
  const run = inspectPageTextRuns(lib, page).runs[0];
  const text = 'Longer sample heading';
  await replacePageTextRuns(lib, page, [{ id: run.id, original: run.text, text }]);
  assert.deepEqual(inspectPageImages(lib, page), [originalImage, secondImage]);
  await editPageImages(lib, pdf, page, [{ id: originalImage.id, dx: 10 }, { id: secondImage.id, remove: true }]);
  const saved = await pdf.save();
  const after = await lib.PDFDocument.load(saved);
  const images = inspectPageImages(lib, after.getPage(0));
  assert.equal(images.length, 1);
  assertPlacement(images[0], { ...originalImage, bounds: [89, 85, 135, 117] });
  const [capture] = await snapshots(saved);
  textItem(capture, text);
});

test('invalid, duplicate, clipped and stale image edits leave original page dictionaries untouched', async () => {
  const { pdf, page } = await fixture();
  const id = originalImage.id;
  const original = page.node.get(key('Contents'));
  for (const edits of [
    [{ id: 'image:2' }], [{ id, remove: true }, { id }], [{ id, dx: -59 }],
    [{ id, scale: 780 }], [{ id, imageId: 'missing' }], [{ id, imageId: 'unsupported' }],
  ]) {
    await assert.rejects(editPageImages(lib, pdf, page, edits, new Map([['unsupported', Uint8Array.of(1, 2)]])), PdfImageEditError);
    assert.equal(page.node.get(key('Contents')), original);
    assert.ok(!page.node.has(key('Resources')));
  }
  for (const invalid of [{ id, dx: NaN }, { id, dy: Infinity }, { id, scale: -1 }, { id, imageId: '../path' }]) {
    assert.throws(() => normalizeImageEdit(invalid), PdfImageEditError);
  }
});

test('ignores form internals, marked or clipped images and refuses unbalanced or inline-image streams', async () => {
  const { page } = await fixture([
    '50 0 0 40 70 50 cm /Form Do /Figure << /MCID 1 >> BDC /Im Do EMC ' +
      'q 0 0 .5 .5 re W n /Im Do Q /Im Do',
  ]);
  assert.deepEqual(inspectPageImages(lib, page), [{ ...originalImage, id: 'image:3', bounds: [70, 50, 120, 90] }]);
  for (const unsafe of ['q /Im Do', 'Q /Im Do', '/Im Do BI /W 2 ID /Im Do EI', '/Im Do /Figure BMC', 'BT /Im Do ET']) {
    const source = await fixture(['50 0 0 40 70 50 cm ' + unsafe]);
    assert.deepEqual(inspectPageImages(lib, source.page), []);
    await assert.rejects(editPageImages(lib, source.pdf, source.page, [{ id: originalImage.id, remove: true }]), PdfImageEditError);
  }
});

test('moves the embedded chart in the strategic sample within its rectangular page clip', async () => {
  const sample = new URL('../../examples/cases/strategic_corner_cases/input.pdf', import.meta.url);
  const bytes = new Uint8Array(await readFile(sample));
  const { images: [target] } = await inspectEditablePageText(lib, bytes, 6);
  assert.deepEqual([target.width, target.height], [900, 220]);
  const edit = (dx, dy, scale) => revisePages(originalPages(8), 6, {
    kind: 'edit-image', image: { id: target.id, dx, dy, scale },
  });
  // This position fits the media box but extends into the clipped margin.
  await assert.rejects(writeEditedPdf(lib, bytes, edit(-80, 0, 100)), /clipping area/);
  const fits = [];
  const updated = await writeEditedPdf(lib, bytes, edit(10, 4, 80), { fits });
  assert.deepEqual(updated.subarray(0, bytes.length), bytes);
  const [l, b, r, t] = target.bounds;
  assertPlacement(fits[0], { id: target.id, page: 6, bounds: [
    l + (r - l) * .1 + 10, b + (t - b) * .1 + 4,
    r - (r - l) * .1 + 10, t - (t - b) * .1 + 4,
  ] });
  const before = await snapshots(bytes, .8);
  const after = await snapshots(updated, .8);
  // PDF.js assigns each load a distinct set of internal font IDs.
  const textGeometry = ({ items }) => items.map(({ fontName, ...item }) => item);
  for (const [i, capture] of before.entries()) {
    assert.deepEqual(textGeometry(capture), textGeometry(after[i]));
    if (i === 5) assertLocalizedRasterEdit(capture, after[i], viewportBounds(capture.viewport, target.bounds));
    else assert.ok(capture.pixels.equals(after[i].pixels), 'untouched pages have identical pixels');
  }
});
