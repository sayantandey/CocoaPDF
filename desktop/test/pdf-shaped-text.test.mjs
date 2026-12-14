import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import fontkit from '@cantoo/fontkit';
import * as lib from '@cantoo/pdf-lib';
import { createCanvas } from '@napi-rs/canvas';
import { finalizeShapedFonts, PdfShapeError, shapeReplacement, sourceScriptText } from '../renderer/pdf-shaped-text.mjs';
import { snapshots, textItem } from '../test-support/pdf-fidelity.mjs';

const origin = { x: 38, y: 140 };
const state = { size: 36, rise: 3 };
const tail = 'AFTER';

const loadFont = (family) => readFile(new URL('../fonts/' + family + '-Regular.ttf', import.meta.url));

async function shapedDocument(fontSource, text) {
  const document = await lib.PDFDocument.create();
  const page = document.addPage([480, 240]);
  const cache = new Map();
  const shape = shapeReplacement({ fontkit, lib, document, fontSource, text, cache });
  const suffixFont = await document.embedFont(lib.StandardFonts.Helvetica);
  page.node.setFontDictionary(lib.PDFName.of('SelectedFace'), shape.font.ref);
  page.node.setFontDictionary(lib.PDFName.of('TailFace'), suffixFont.ref);
  const commands = [
    'BT', '/SelectedFace ' + state.size + ' Tf',
    '1 0 0 1 ' + origin.x + ' ' + origin.y + ' Tm',
    state.rise + ' Ts', shape.operators(state),
    '/TailFace ' + state.size + ' Tf', '[-500 <' + suffixFont.encodeText(tail).asString() + '>] TJ', 'ET',
  ].join('\n');
  page.node.addContentStream(document.context.register(document.context.flateStream(commands)));
  await finalizeShapedFonts({ lib, document, cache });
  return { shape, bytes: await document.save(), commands };
}

function referenceInk(face, text, script, direction, capture, maxX) {
  const canvas = createCanvas(capture.width, capture.height);
  const context = canvas.getContext('2d');
  const scale = capture.viewport.scale;
  const unit = state.size / face.unitsPerEm;
  const { glyphs, positions } = face.layout(text, null, script, null, direction);
  let pen = 0;
  context.fillStyle = '#000';
  for (const [index, glyph] of glyphs.entries()) {
    const position = positions[index];
    context.save();
    context.translate((origin.x + (pen + position.xOffset) * unit) * scale,
      capture.height - (origin.y + state.rise + position.yOffset * unit) * scale);
    context.scale(scale, -scale);
    context.beginPath();
    glyph.render(context, state.size);
    context.restore();
    pen += position.xAdvance;
  }
  const expected = context.getImageData(0, 0, capture.width, capture.height).data;
  let union = 0;
  let intersection = 0;
  for (let y = 0; y < capture.height; y++) {
    for (let x = 0; x < Math.floor(maxX * scale); x++) {
      const offset = (y * capture.width + x) * 4;
      const actualHasInk = capture.pixels[offset] < 160;
      const expectedHasInk = expected[offset + 3] > 95;
      if (actualHasInk || expectedHasInk) union++;
      if (actualHasInk && expectedHasInk) intersection++;
    }
  }
  assert.ok(union >= 50, 'visible glyph ink is present');
  assert.ok(intersection / union >= 0.87, 'PDF raster matches independently drawn Fontkit-positioned glyphs');
}

for (const { family, text, script, direction } of [
  { family: 'NotoSansArabic', text: 'سَلَام مَرْحَبًا بِكُمْ', script: 'arab', direction: 'rtl' },
  { family: 'NotoSansDevanagari', text: 'किरण कर्म नमस्ते', script: 'deva', direction: 'ltr' },
  { family: 'LiberationSans', text: 'q̇ x̄ ạ̄', script: 'latn', direction: 'ltr' },
]) {
  test('shaped ' + family + ' retains exact Unicode, glyph positions and the following text matrix', async () => {
    const fontSource = { id: family, bytes: await loadFont(family) };
    const { shape, bytes, commands } = await shapedDocument(fontSource, text);
    const [capture] = await snapshots(bytes);
    const run = textItem(capture, text);
    assert.equal(run.dir, direction);
    const suffix = textItem(capture, tail);
    assert.ok(Math.abs(suffix.transform[4] - (origin.x + (shape.advance + 500) * state.size / 1000)) < 1e-5);
    assert.equal(suffix.transform[5], origin.y + state.rise);
    assert.ok(commands.includes('/ActualText ' + lib.PDFHexString.fromText(text).toString()));
    referenceInk(fontkit.create(fontSource.bytes), text, script, direction, capture, suffix.transform[4] - 1);
  });
}

test('a no-subsetting face is embedded verbatim while sharing the shaped font across runs', async () => {
  const source = { id: 'whole-font', bytes: await loadFont('NotoSansArabic'), noSubsetting: true };
  const document = await lib.PDFDocument.create();
  const cache = new Map();
  const first = shapeReplacement({ fontkit, lib, document, fontSource: source, text: 'سلام', cache });
  const second = shapeReplacement({ fontkit, lib, document, fontSource: source, text: 'مَرْحَبًا', cache });
  assert.equal(first.font.ref, second.font.ref);
  await finalizeShapedFonts({ lib, document, cache });
  const key = lib.PDFName.of;
  const type0 = document.context.lookup(first.font.ref, lib.PDFDict);
  const cid = type0.lookup(key('DescendantFonts'), lib.PDFArray).lookup(0, lib.PDFDict);
  const descriptor = cid.lookup(key('FontDescriptor'), lib.PDFDict);
  const stream = descriptor.lookup(key('FontFile2'), lib.PDFRawStream);
  assert.deepEqual(Buffer.from(lib.decodePDFRawStream(stream).decode()), source.bytes);
});

test('unknown source order, missing outlines and mixed directional layouts are declined', async () => {
  const source = { id: 'arabic', bytes: await loadFont('NotoSansArabic') };
  const document = await lib.PDFDocument.create();
  const cache = new Map();
  for (const text of ['سلام 123', 'Latin سلام', 'َسلام', 'سلام\u200d']) {
    assert.throws(() => shapeReplacement({ fontkit, lib, document, fontSource: source, text, cache }), PdfShapeError);
  }
  assert.throws(() => shapeReplacement({ fontkit, lib, document, fontSource: source, text: 'किरण', cache }),
    { name: 'PdfShapeError', code: 'FONT_REQUIRED' });
  assert.equal(sourceScriptText('किरण'), 'किरण');
  assert.equal(sourceScriptText('q̇'), 'q̇');
  assert.equal(sourceScriptText('שלום'), null);
  assert.equal(sourceScriptText('a ̄'), null);
});
