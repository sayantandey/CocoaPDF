import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import fontkit from '@cantoo/fontkit';
import * as lib from '@cantoo/pdf-lib';
import { inspectEditablePageText, originalPages, revisePages, writeEditedPdf } from '../renderer/pdf-edit-model.mjs';
import {
  assertLocalizedRasterEdit, assertSameTextPlacement, replacementRun, snapshots, textItem, viewportBounds,
} from '../test-support/pdf-fidelity.mjs';

const name = lib.PDFName.of;
const initialText = 'AV Release 12.450';
const trailingText = 'Trailing evidence';
const otherCardText = 'The adjacent card stays put';
const line = { x: 38, y: 162, size: 17 };
const fontFile = async (face) => new Uint8Array(await readFile(new URL(`../fonts/${face}.ttf`, import.meta.url)));

async function makeKernedFixture({ rotation, embedded }) {
  const doc = await lib.PDFDocument.create();
  const first = doc.addPage([380, 260]);
  const second = doc.addPage([380, 260]);
  doc.registerFontkit(fontkit);
  const font = await (embedded
    ? doc.embedFont(await fontFile('LiberationSerif-Bold'), { subset: true })
    : doc.embedFont(lib.StandardFonts.Helvetica));
  if (embedded) {
    // Include the Latin replacement characters in the original font subset
    // without drawing them. Greek lambda has no code in that subset.
    font.encodeText('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 ');
  }
  for (const page of [first, second]) {
    page.setCropBox(12, 14, 350, 210);
    page.setRotation(lib.degrees(rotation));
  }
  first.drawRectangle({
    x: 20, y: 127, width: 320, height: 67, color: lib.rgb(.86, .94, .98),
  });
  first.drawRectangle({
    x: 20, y: 40, width: 320, height: 66, color: lib.rgb(.96, .88, .91),
  });
  first.drawText(otherCardText, { x: line.x, y: 67, size: 15, font });
  first.node.setFontDictionary(name('BodyFont'), font.ref);
  first.pushOperators(
    lib.beginText(),
    lib.setFontAndSize('BodyFont', line.size),
    lib.setFillingRgbColor(.11, .24, .36),
    lib.setTextMatrix(1, 0, 0, 1, line.x, line.y),
    lib.PDFOperator.of('TJ', [doc.context.obj([font.encodeText(initialText[0]), 80,
      font.encodeText(initialText.slice(1))])]),
    // No Tm or Td intervenes. The next operand must receive the original
    // text cursor even when the edited operand gets a smaller Tf or Tz.
    lib.PDFOperator.of('TJ', [doc.context.obj([-1400, font.encodeText(trailingText)])]),
    lib.endText(),
  );

  const contents = doc.context.register(first.node.Contents());
  const resources = doc.context.register(first.node.Resources());
  doc.catalog.Pages().set(name('Resources'), resources);
  for (const page of [first, second]) {
    page.node.delete(name('Resources'));
    page.node.set(name('Contents'), contents);
  }
  return { bytes: await doc.save(), font };
}

async function assertFittedEdit({ rotation, embedded, text, fontId, shaped = false }) {
  const { bytes, font } = await makeKernedFixture({ rotation, embedded });
  const pristine = bytes.slice();
  const before = await snapshots(bytes);
  const original = textItem(before[0], initialText);
  const { runs } = await inspectEditablePageText(lib, bytes, 1);
  const run = runs.find((item) => item.text === initialText);
  assert.ok(run?.bounds, 'the kerned source TJ must provide editable text and geometry');
  const fontBytes = fontId ? await fontFile(shaped ? 'NotoSansDevanagari-Regular' : 'LiberationSans-Bold') : null;
  const fallback = fontBytes ? fontkit.create(fontBytes) : null;

  // Measure without any fit or replacement operators. The test must require
  // stronger fitting than the former 72%-of-natural-width minimum allowed.
  const naturalWidth = shaped
    ? fallback.layout(text).advanceWidth * line.size / fallback.unitsPerEm
    : [...text].reduce((width, character) => {
      if (character === 'λ') {
        const glyph = fallback.glyphForCodePoint(character.codePointAt(0));
        return width + glyph.advanceWidth * line.size / fallback.unitsPerEm;
      }
      return width + font.widthOfTextAtSize(character, line.size);
    }, 0);
  const widthRatio = naturalWidth / original.width;
  assert.ok(widthRatio >= 1.5 && widthRatio <= 2.05, `fixture natural-width ratio was ${widthRatio}`);

  const draft = revisePages(originalPages(2), 1, {
    kind: 'replace-text',
    replacement: { id: run.id, original: run.text, text, fontId },
  });
  const fits = [];
  const fonts = fontId ? new Map([[fontId, { bytes: fontBytes }]]) : new Map();
  const edited = await writeEditedPdf(lib, bytes, draft, { fontkit, fonts, fits });
  assert.deepEqual(bytes, pristine);
  assert.deepEqual(edited.subarray(0, bytes.length), pristine);
  const after = await snapshots(edited);

  assert.equal(fits.length, 1);
  assert.equal(fits[0].page, 1);
  assert.equal(fits[0].id, run.id);
  assert.equal(fits[0].shaped, shaped);
  assert.ok(fits[0].scaleX >= .40 && fits[0].scaleX < .72);
  assert.ok(fits[0].scaleY >= .55 && fits[0].scaleY < 1);
  assert.equal(after.length, 2);
  const fitted = replacementRun(after[0], text, line, trailingText);
  assert.deepEqual(fitted.transform.slice(4), original.transform.slice(4), 'the edited text starts on the original baseline');
  assert.ok(fitted.width <= original.width + .01, 'the replacement stays within the original text advance');
  assert.ok(fitted.height < original.height, 'long replacement uses a reduced font size');
  assertSameTextPlacement(before[0], after[0], trailingText);
  assertSameTextPlacement(before[0], after[0], otherCardText);
  assertSameTextPlacement(before[1], after[1], initialText);
  assert.equal(after[1].pixels.compare(before[1].pixels), 0, 'the other page keeps its exact raster');

  const [left, bottom, right, top] = run.bounds;
  // Font boxes describe advances and vertical metrics, with small glyph
  // overhangs possible. The margin is in PDF points at both test rotations.
  assertLocalizedRasterEdit(before[0], after[0], viewportBounds(before[0].viewport, [
    left - 2, bottom - 2, right + 2, top + 2,
  ]));
  if (shaped) {
    assert.ok(fallback.layout(text).glyphs.length < [...text].length, 'the fixture includes a ligature or shaped cluster');
    assert.notEqual(fitted.fontName, textItem(after[0], trailingText).fontName);
  } else if (fontId) {
    const lambda = after[0].items.find((item) => item.str?.includes('λ'));
    assert.ok(lambda && lambda.fontName !== fitted.fontName, 'only the unavailable character needs the embedded fallback');
  }
}

test('long replacement fits a kerned run on a cropped page rotated 90 degrees', async () => {
  await assertFittedEdit({
    rotation: 90,
    embedded: false,
    text: 'Expanded release revision 42',
  });
});

test('long replacement fits an embedded CID subset with a fallback character', async () => {
  await assertFittedEdit({
    rotation: 270,
    embedded: true,
    text: 'Supplemental revision λ 4202',
    fontId: 'test-liberation',
  });
});

test('long Devanagari replacement preserves shaped logical text and neighboring raster', async () => {
  await assertFittedEdit({
    rotation: 90,
    embedded: false,
    text: 'परीक्षण सूचना संशोधित संस्करण तैयार',
    fontId: 'test-noto-indic',
    shaped: true,
  });
});

test('shaping a word inside a Latin run keeps the surrounding words pixel-identical', async () => {
  const document = await lib.PDFDocument.create();
  const page = document.addPage([380, 260]);
  const font = await document.embedFont(lib.StandardFonts.Helvetica);
  const source = 'LEFT Summary RIGHT';
  page.drawText(source, { font, ...line });
  const bytes = await document.save();
  const [before] = await snapshots(bytes);
  const { runs: [run] } = await inspectEditablePageText(lib, bytes, 1);
  const advance = (text) => [...text].reduce((width, char) => width + font.widthOfTextAtSize(char, line.size), 0);
  const left = line.x + advance('LEFT ');
  const right = line.x + advance('LEFT Summary');
  const bounds = viewportBounds(before.viewport, [left, run.bounds[1], right, run.bounds[3]]);
  for (const [face, word] of [
    ['NotoSansArabic-Regular', 'مَرْحَبًا'],
    ['NotoSansDevanagari-Regular', 'परीक्षण'],
    ['LiberationSans-Regular', 'Su\u0301mmary'],
  ]) {
    const text = source.replace('Summary', word);
    const draft = revisePages(originalPages(1), 1, {
      kind: 'replace-text', replacement: { id: run.id, original: source, text, fontId: 'chosen' },
    });
    const fonts = new Map([['chosen', { bytes: await fontFile(face) }]]);
    const edited = await writeEditedPdf(lib, bytes, draft, { fontkit, fonts });
    const [after] = await snapshots(edited);
    assert.equal(after.items.map((item) => item.str).join(''), text);
    const suffix = textItem(after, 'RIGHT');
    assert.ok(Math.abs(suffix.transform[4] - right - advance(' ')) < 1e-6);
    assert.equal(suffix.transform[5], line.y);
    assertLocalizedRasterEdit(before, after, bounds);
  }
});

test('shifting a shaped baseline restores both the earlier text advance and the next line origin', async () => {
  const doc = await lib.PDFDocument.create();
  const page = doc.addPage([440, 260]);
  const font = await doc.embedFont(lib.StandardFonts.Helvetica);
  const prefix = 'Prefix marker';
  const original = 'Roomy edit box';
  const suffix = 'Suffix marker';
  const nextLine = 'Next line marker';
  const show = (text) => lib.showText(font.encodeText(text));
  const gapBefore = (text) => lib.PDFOperator.of('TJ', [doc.context.obj([-1800, font.encodeText(text)])]);
  page.node.setFontDictionary(name('BodyFont'), font.ref);
  page.pushOperators(
    lib.beginText(),
    lib.setTextMatrix(1, 0, 0, 1, line.x, line.y),
    lib.PDFOperator.of('TL', [lib.PDFNumber.of(26)]),
    lib.setFontAndSize('BodyFont', 12),
    show(prefix),
    lib.PDFOperator.of('TJ', [doc.context.obj([-2100])]),
    lib.setFontAndSize('BodyFont', line.size),
    show(original),
    gapBefore(suffix),
    lib.nextLine(),
    show(nextLine),
    lib.endText(),
  );
  const bytes = await doc.save();
  const { runs } = await inspectEditablePageText(lib, bytes, 1);
  const run = runs.find(({ text }) => text === original);
  assert.ok(run?.bounds);
  const text = 'नमस्ते दुनिया';
  const fontId = 'test-noto-indic';
  const draft = revisePages(originalPages(1), 1, {
    kind: 'replace-text',
    replacement: { id: run.id, original, text, fontId },
  });
  const fonts = new Map([[fontId, { bytes: await fontFile('NotoSansDevanagari-Regular') }]]);
  const [before] = await snapshots(bytes);
  const [after] = await snapshots(await writeEditedPdf(lib, bytes, draft, { fontkit, fonts }));
  const shaped = textItem(after, text);
  assert.ok(Math.abs(shaped.transform[5] - textItem(before, original).transform[5]) > .1,
    'the chosen script and source sizes must exercise a nonzero baseline shift');
  for (const neighbor of [prefix, suffix, nextLine]) assertSameTextPlacement(before, after, neighbor);
  const [left, bottom, right, top] = run.bounds;
  assertLocalizedRasterEdit(before, after, viewportBounds(before.viewport, [
    left - 2, bottom - 2, right + 2, top + 2,
  ]));
});
