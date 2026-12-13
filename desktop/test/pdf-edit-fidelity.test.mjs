import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test from 'node:test';
import fontkit from '@cantoo/fontkit';
import * as lib from '@cantoo/pdf-lib';
import { getDocument, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as editor from '../renderer/pdf-edit-model.mjs';

const require = createRequire(import.meta.url);
const pdfjsDirectory = dirname(require.resolve('pdfjs-dist/package.json'));
// PDF.js requires a trailing slash even when its Node backend reads a path.
const standardFontDataUrl = join(pdfjsDirectory, 'standard_fonts') + '/';
const name = lib.PDFName.of;
const initialText = 'Release 12.450';
const replacementText = 'Release 7.0';
const trailingText = 'Trailing evidence';
const lowerCardText = 'Lower card stays put';
const line = { x: 38, y: 162, size: 17 };

async function makeSharedPageFixture({ rotation = 0 } = {}) {
  const doc = await lib.PDFDocument.create();
  const first = doc.addPage([348, 240]);
  const second = doc.addPage([348, 240]);
  const font = await doc.embedFont(lib.StandardFonts.Helvetica);
  for (const page of [first, second]) {
    page.setCropBox(12, 14, 312, 200);
    page.setRotation(lib.degrees(rotation));
  }

  first.drawRectangle({
    x: 20, y: 128, width: 288, height: 66, color: lib.rgb(.88, .94, .97),
  });
  first.drawRectangle({
    x: 20, y: 38, width: 288, height: 66, color: lib.rgb(.96, .89, .93),
  });
  first.drawText(lowerCardText, { x: 38, y: 65, size: 14, font });
  first.node.setFontDictionary(name('BodyFont'), font.ref);
  first.pushOperators(
    lib.beginText(),
    lib.setFontAndSize('BodyFont', line.size),
    lib.setFillingRgbColor(.12, .28, .38),
    lib.setTextMatrix(1, 0, 0, 1, line.x, line.y),
    lib.showText(font.encodeText(initialText)),
    // A distinct text run still depends on the preceding run's advance.
    // The gap makes PDF.js expose their positions individually.
    lib.PDFOperator.of('TJ', [doc.context.obj([-1400, font.encodeText(trailingText)])]),
    lib.endText(),
  );

  // The source pages deliberately share both the content array and inherited
  // resources. A mutation of either is visible on the untouched page.
  const contents = doc.context.register(first.node.Contents());
  const resources = doc.context.register(first.node.Resources());
  doc.catalog.Pages().set(name('Resources'), resources);
  for (const page of [first, second]) {
    page.node.delete(name('Resources'));
    page.node.set(name('Contents'), contents);
  }

  return {
    bytes: await doc.save(),
    maxTextWidth: Math.max(
      font.widthOfTextAtSize(initialText, line.size), font.widthOfTextAtSize(replacementText, line.size),
    ),
  };
}

async function snapshots(bytes) {
  const task = getDocument({
    data: bytes.slice(),
    standardFontDataUrl,
    useSystemFonts: false,
    verbosity: VerbosityLevel.ERRORS,
  });
  try {
    const pdf = await task.promise;
    const captures = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const viewport = page.getViewport({ scale: 2 });
      const width = Math.ceil(viewport.width);
      const height = Math.ceil(viewport.height);
      const target = pdf.canvasFactory.create(width, height);
      try {
        const { canvas, context } = target;
        await page.render({ canvas, viewport }).promise;
        const pixels = Buffer.from(context.getImageData(0, 0, width, height).data);
        const { items, styles } = await page.getTextContent({ disableNormalization: true });
        captures.push({ width, height, pixels, viewport, items, styles });
      } finally {
        pdf.canvasFactory.destroy(target);
      }
    }
    return captures;
  } finally {
    await task.destroy();
  }
}

function textItem(page, text) {
  const found = page.items.filter((item) => item.str?.trim() === text);
  assert.equal(found.length, 1, `expected exactly one extracted occurrence of "${text}"`);
  return found[0];
}

function replacementRun(page, expected) {
  const limit = textItem(page, trailingText).transform[4];
  const lineItems = page.items.filter((item) => (
    item.str && item.transform[5] === line.y && item.transform[4] >= line.x && item.transform[4] < limit
  ));
  // PDF.js can emit a separate item when the embedded font changes. Joining
  // exactly retains a space synthesized from any unintended glyph gap.
  assert.equal(lineItems.map((item) => item.str).join('').trim(), expected);
  const glyphs = lineItems.filter((item) => item.str.trim());
  const first = glyphs[0];
  const last = glyphs.at(-1);
  return { ...first, width: last.transform[4] + last.width - first.transform[4] };
}

function assertSameTextPlacement(before, after, text) {
  const original = textItem(before, text);
  const edited = textItem(after, text);
  assert.ok(edited.transform.every((value, index) => Math.abs(value - original.transform[index]) < 1e-6),
    `"${text}" must stay at its source coordinates`);
  assert.equal(edited.width, original.width);
  assert.equal(edited.height, original.height);
}

function viewportBounds(viewport, [left, bottom, right, top]) {
  const [x0, y0] = viewport.convertToViewportPoint(left, bottom);
  const [x1, y1] = viewport.convertToViewportPoint(right, top);
  return [Math.floor(Math.min(x0, x1)), Math.floor(Math.min(y0, y1)),
    Math.ceil(Math.max(x0, x1)), Math.ceil(Math.max(y0, y1))];
}

function assertLocalizedRasterEdit(before, after, expectedBounds) {
  assert.equal(after.width, before.width);
  assert.equal(after.height, before.height);
  const [left, top, right, bottom] = expectedBounds;
  let changed = 0;
  let outside = 0;
  for (let y = 0; y < before.height; y++) {
    for (let x = 0; x < before.width; x++) {
      const offset = 4 * (y * before.width + x);
      if (before.pixels.readUInt32LE(offset) === after.pixels.readUInt32LE(offset)) continue;
      changed++;
      if (x < left || x >= right || y < top || y >= bottom) outside++;
    }
  }
  assert.ok(changed >= 50, `expected visible edited glyphs, got ${changed} changed pixels`);
  assert.equal(outside, 0, 'pixels outside the expected edit region must stay identical');
}

function dominantInkColor(page, [left, top, right, bottom]) {
  const colors = new Map();
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const offset = 4 * (y * page.width + x);
      const [r, g, b] = page.pixels.subarray(offset, offset + 3);
      if (Math.max(r, g, b) >= 128) continue;
      const color = page.pixels.readUInt32BE(offset) >>> 8;
      colors.set(color, (colors.get(color) || 0) + 1);
    }
  }
  const ink = [...colors].sort((a, b) => b[1] - a[1])[0];
  assert.ok(ink?.[1] > 25, 'expected clear dark source or replacement text');
  return ink[0];
}

async function replacementDraft(bytes, text, fontId) {
  const { runs } = await editor.inspectEditablePageText(lib, bytes, 1);
  const run = runs.find((entry) => entry.text === initialText);
  assert.ok(run, 'the editor must expose the real source text as an editable run');
  return editor.revisePages(editor.originalPages(2), 1, {
    kind: 'replace-text',
    replacement: { id: run.id, original: run.text, text, fontId },
  });
}

test('replacing existing PDF text preserves cropped/rotated raster regions and downstream text positions', async () => {
  const { bytes, maxTextWidth } = await makeSharedPageFixture({ rotation: 90 });
  const pristine = bytes.slice();
  const before = await snapshots(bytes);
  assert.equal(before.length, 2);
  const original = textItem(before[0], initialText);
  const draft = await replacementDraft(bytes, replacementText);
  const editedBytes = await editor.writeEditedPdf(lib, bytes, draft);
  assert.deepEqual(bytes, pristine, 'writing an edit preserves the original buffer');
  assert.deepEqual(editedBytes.subarray(0, bytes.length), pristine, 'the edit is an incremental PDF update');
  const after = await snapshots(editedBytes);

  assert.equal(after.length, 2);
  const replacement = replacementRun(after[0], replacementText);
  assert.deepEqual(replacement.transform, original.transform, 'replacement keeps font size and baseline');
  assert.notEqual(replacement.width, original.width, 'the fixture exercises a changed text advance');
  assert.deepEqual(after[0].styles[replacement.fontName], before[0].styles[original.fontName]);
  assertSameTextPlacement(before[0], after[0], trailingText);
  assertSameTextPlacement(before[0], after[0], lowerCardText);
  assertSameTextPlacement(before[1], after[1], initialText);
  assert.equal(after[1].pixels.compare(before[1].pixels), 0, 'a page sharing the original streams and resources must remain pixel-identical');
  const region = viewportBounds(before[0].viewport, [
    line.x - 4, line.y - 5, line.x + maxTextWidth + 4, line.y + line.size + 4,
  ]);
  assertLocalizedRasterEdit(before[0], after[0], region);
  assert.equal(dominantInkColor(after[0], region), dominantInkColor(before[0], region),
    'replacement keeps the source text fill color');
});

test('explicit fallback embeds missing characters while neighboring PDF pixels stay unchanged', async () => {
  const { bytes, maxTextWidth } = await makeSharedPageFixture();
  const fallbackText = 'Release λ';
  const draft = await replacementDraft(bytes, fallbackText, 'test-liberation');
  const fontBytes = new Uint8Array(await readFile(new URL('../fonts/LiberationSans-Regular.ttf', import.meta.url)));
  const fonts = new Map([['test-liberation', { bytes: fontBytes }]]);
  const updated = await editor.writeEditedPdf(lib, bytes, draft, { fontkit, fonts });
  const before = await snapshots(bytes);
  const after = await snapshots(updated);
  assert.deepEqual(replacementRun(after[0], fallbackText).transform, textItem(before[0], initialText).transform);
  assertSameTextPlacement(before[0], after[0], trailingText);
  assertSameTextPlacement(before[0], after[0], lowerCardText);
  assert.equal(after[1].pixels.compare(before[1].pixels), 0);
  assertLocalizedRasterEdit(before[0], after[0], viewportBounds(before[0].viewport, [
    line.x - 4, line.y - 5, line.x + maxTextWidth + 4, line.y + line.size + 4,
  ]));

  const parsed = await lib.PDFDocument.load(updated);
  const resources = parsed.getPage(0).node.Resources().lookup(name('Font'), lib.PDFDict);
  const embedded = resources.entries().some(([, ref]) => {
    const font = parsed.context.lookup(ref, lib.PDFDict);
    const descendant = font.lookupMaybe(name('DescendantFonts'), lib.PDFArray)?.lookup(0, lib.PDFDict);
    return descendant?.lookupMaybe(name('FontDescriptor'), lib.PDFDict)?.has(name('FontFile2'));
  });
  assert.ok(embedded, 'fallback glyph data must be embedded in the saved PDF');
});
