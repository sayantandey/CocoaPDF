import assert from 'node:assert/strict';
import test from 'node:test';
import * as lib from '@cantoo/pdf-lib';
import { inspectPageTextRuns, replacePageTextRuns } from '../renderer/pdf-text-edit.mjs';
import { assertSameTextPlacement, snapshots, viewportBounds } from '../test-support/pdf-fidelity.mjs';

const key = lib.PDFName.of;
const initial = 'LEFT IIII RIGHT';
const following = 'Following same line';
const unrelated = 'Independent line';
const guide = { x: 45, y: 128, scale: 1.25, originX: 8, originY: 5, size: 18 };

function assertNear(actual, expected, tolerance = 0.001) {
  assert.ok(Math.abs(actual - expected) < tolerance, `expected ${actual} to be within ${tolerance} of ${expected}`);
}

async function fixture() {
  const doc = await lib.PDFDocument.create();
  const font = await doc.embedFont(lib.StandardFonts.Helvetica);
  const context = doc.context;
  const resources = context.register(context.obj({ Font: { Original: font.ref } }));
  const stream = context.register(context.flateStream(`
0.9 0.94 0.96 rg 20 130 510 120 re f
0.15 0.23 0.33 rg
q ${guide.scale} 0 0 ${guide.scale} ${guide.originX} ${guide.originY} cm
BT /Original ${guide.size} Tf
1 0 0 1 ${guide.x} ${guide.y} Tm (${initial}) Tj
[-1600 (${following})] TJ
1 0 0 1 ${guide.x} 64 Tm (${unrelated}) Tj ET
Q`));
  const contents = context.register(context.obj([stream]));
  doc.catalog.Pages().set(key('Resources'), resources);
  for (let i = 0; i < 2; i++) {
    const page = doc.addPage([560, 360]);
    page.setCropBox(12, 16, 520, 320);
    page.setRotation(lib.degrees(90));
    page.node.delete(key('Resources'));
    page.node.set(key('Contents'), contents);
  }
  const original = await doc.save();
  return { original, doc: await lib.PDFDocument.load(original, { forIncrementalUpdate: true, updateMetadata: false }) };
}

function runFor(page, text) {
  const { runs } = inspectPageTextRuns(lib, page);
  const run = runs.find((entry) => entry.text === text);
  assert.ok(run, `expected editable run ${text}`);
  return run;
}

function assertOnlyLocalChanges(before, after, regions) {
  let changed = 0;
  let outside = 0;
  let newColorPixels = 0;
  for (let y = 0; y < before.height; y++) {
    for (let x = 0; x < before.width; x++) {
      const offset = 4 * (y * before.width + x);
      if (before.pixels.readUInt32LE(offset) === after.pixels.readUInt32LE(offset)) continue;
      changed++;
      if (!regions.some(([left, top, right, bottom]) => x >= left && x < right && y >= top && y < bottom)) outside++;
      const [r, g, b] = after.pixels.subarray(offset, offset + 3);
      if (Math.abs(r - 186) < 3 && Math.abs(g - 28) < 3 && Math.abs(b - 72) < 3) newColorPixels++;
    }
  }
  assert.ok(changed > 100, 'both the removal and new glyphs should be visible');
  assert.ok(newColorPixels > 20, 'the selected glyphs must paint in the requested fill color');
  assert.equal(outside, 0, 'pixels outside the selected original and moved glyphs must remain identical');
}

test('applies size, fill, font, tracking and geometry only to the requested text range', async () => {
  const { original, doc } = await fixture();
  const [page] = doc.getPages();
  const run = runFor(page, initial);
  const originalY = guide.originY + guide.y * guide.scale;
  const [start, end] = [5, 9];
  assert.equal(initial.slice(start, end), 'IIII');
  assertNear(run.size, guide.size * guide.scale);
  const selected = run.glyphs.filter((glyph) => glyph.start >= start && glyph.end <= end);
  assert.equal(selected.length, 4);
  const left = selected[0].bounds[0];
  const right = selected.at(-1).bounds[2];
  const style = { start, end, color: '#BA1C48', dx: -8, dy: 50, size: 24, tracking: 2.5, scale: 75, angle: 25, fontOverride: true };
  let requested = 0;
  await replacePageTextRuns(lib, page, [{ id: run.id, original: initial, text: initial, style, fontId: 'courier' }], {
    getFallbackFont(id) {
      assert.equal(id, 'courier');
      requested++;
      return doc.embedFont(lib.StandardFonts.Courier);
    },
  });
  assert.equal(requested, 1, 'explicit font selection must replace existing glyphs even if the source can encode them');
  const bytes = await doc.save();
  assert.deepEqual(bytes.subarray(0, original.length), original);
  const edited = await lib.PDFDocument.load(bytes);
  const [first, second] = edited.getPages();
  assert.equal(first.node.Resources().lookup(key('Font'), lib.PDFDict).keys().length, 2);
  assert.equal(second.node.Resources().lookup(key('Font'), lib.PDFDict).keys().length, 1);

  const updatedRun = runFor(first, 'IIII');
  assert.equal(updatedRun.fontName, 'Courier');
  assertNear(updatedRun.size, style.size);
  assert.equal(updatedRun.glyphs.length, 4);
  const radians = style.angle * Math.PI / 180;
  // Courier I advances by 0.6 em. Tracking is specified in effective page
  // points, so only the glyph width receives the horizontal scale.
  const advance = style.size * 0.6 * style.scale / 100 + style.tracking;
  const firstGlyph = updatedRun.glyphs[0].bounds;
  const secondGlyph = updatedRun.glyphs[1].bounds;
  assertNear(secondGlyph[0] - firstGlyph[0], advance * Math.cos(radians));
  assertNear(secondGlyph[1] - firstGlyph[1], advance * Math.sin(radians));

  const [before, beforeOther] = await snapshots(original);
  const [after, afterOther] = await snapshots(bytes);
  assert.equal(afterOther.pixels.compare(beforeOther.pixels), 0);
  assertSameTextPlacement(before, after, following);
  assertSameTextPlacement(before, after, unrelated);
  const movedX = left + style.dx;
  const movedY = originalY + style.dy;
  const item = after.items.find(({ str, transform }) => str?.startsWith('I') && Math.abs(transform[5] - movedY) < 0.001);
  assert.ok(item, 'PDF.js should extract the changed glyphs at their new location');
  const [a, b, c, d, x, y] = item.transform;
  assertNear(x, movedX);
  assertNear(y, movedY);
  assertNear(Math.atan2(b, a), radians);
  assertNear(Math.hypot(c, d), style.size);
  assertNear(Math.hypot(a, b), style.size * style.scale / 100);
  const margin = 4;
  const [, , movedRight, movedTop] = updatedRun.bounds;
  const [movedLeft, movedBottom] = updatedRun.bounds;
  assertOnlyLocalChanges(before, after, [
    viewportBounds(before.viewport, [left - margin, originalY - 6, right + margin, originalY + run.size]),
    viewportBounds(before.viewport, [movedLeft - margin, movedBottom - margin, movedRight + margin, movedTop + margin]),
  ]);
});

test('a rejected style or changed text outside its selected range does not write page mutations', async () => {
  const { doc } = await fixture();
  const [page] = doc.getPages();
  const run = runFor(page, initial);
  const trailing = runFor(page, following);
  const contents = page.node.Contents();
  const resources = page.node.Resources();
  const originalObjectCount = doc.context.enumerateIndirectObjects().length;
  const valid = { id: trailing.id, original: trailing.text, text: trailing.text, style: { color: '#006A90' } };
  for (const invalid of [
    { text: initial, style: { color: '1 0 0 rg' } },
    { text: initial, style: { size: -5 } },
    { text: initial, style: { start: 5 } },
    { text: initial, style: { start: 9, end: 5 } },
    { text: 'LOST IIII RIGHT', style: { start: 5, end: 9, color: '#BA1C48' } },
  ]) {
    await assert.rejects(replacePageTextRuns(lib, page, [valid, { id: run.id, original: initial, ...invalid }]));
    assert.strictEqual(page.node.Contents(), contents);
    assert.strictEqual(page.node.Resources(), resources);
    assert.equal(doc.context.enumerateIndirectObjects().length, originalObjectCount);
  }
  await replacePageTextRuns(lib, page, [valid]);
  assert.notStrictEqual(page.node.Contents(), contents, 'the valid operation preceding each rejection can write on its own');
});

test('UTF-16 selection offsets cannot split a source glyph mapped to a surrogate pair', async () => {
  const doc = await lib.PDFDocument.create();
  const context = doc.context;
  const cmap = context.register(context.flateStream(`1 begincodespacerange <00> <FF> endcodespacerange
3 beginbfchar <41> <0041> <58> <D83DDE00> <42> <0042> endbfchar`));
  const font = context.register(context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica',
    Encoding: 'WinAnsiEncoding', ToUnicode: cmap }));
  const page = doc.addPage([200, 200]);
  page.node.set(key('Resources'), context.obj({ Font: { Source: font } }));
  page.node.set(key('Contents'), context.register(context.flateStream('BT /Source 14 Tf 1 0 0 1 20 100 Tm (AXB) Tj ET')));
  const run = runFor(page, 'A😀B');
  assert.deepEqual(run.glyphs.map(({ start, end }) => [start, end]), [[0, 1], [1, 3], [3, 4]]);
  const contents = page.node.Contents();
  const change = { id: run.id, original: run.text, text: run.text };
  await assert.rejects(replacePageTextRuns(lib, page, [{ ...change, style: { start: 2, end: 3, color: '#BA1C48' } }]));
  assert.strictEqual(page.node.Contents(), contents);
  await replacePageTextRuns(lib, page, [{ ...change, style: { start: 3, end: 4, color: '#BA1C48' } }]);
  assert.notStrictEqual(page.node.Contents(), contents);
  assert.equal(runFor(page, 'B').text, 'B');
});

test('keeps a text-only recolor in the source text object and restores its fill color', async () => {
  const { doc } = await fixture();
  const [page] = doc.getPages();
  const run = runFor(page, initial);
  await replacePageTextRuns(lib, page, [{ id: run.id, original: initial, text: initial,
    style: { start: 5, end: 9, color: '#BA1C48' } }]);
  const stream = page.node.Contents().lookup(0);
  const instructions = new TextDecoder().decode(lib.decodePDFRawStream(stream).decode());
  assert.equal(instructions.match(/\bBT\b/g).length, 1);
  assert.match(instructions, /<49494949>\]\s+TJ\s+0\.15 0\.23 0\.33 rg/);
});

test('keeps positioned text inside a known clip and refuses an unknown clip expansion', async () => {
  for (const path of ['20 100 90 60 re', '20 100 m 110 100 l 110 160 l h']) {
    const doc = await lib.PDFDocument.create();
    const font = await doc.embedFont(lib.StandardFonts.Helvetica);
    await font.embed();
    const page = doc.addPage([280, 220]);
    page.node.set(key('Resources'), doc.context.obj({ Font: { Source: font.ref } }));
    page.node.set(key('Contents'), doc.context.register(doc.context.flateStream(
      `q ${path} W n BT /Source 14 Tf 1 0 0 1 55 123 Tm (Keep) Tj ET Q`,
    )));
    const run = runFor(page, 'Keep');
    const original = page.node.Contents();
    await assert.rejects(replacePageTextRuns(lib, page, [{ id: run.id, original: run.text,
      text: run.text, style: { dx: 80 } }]), { code: 'TEXT_STYLE_BOUNDS' });
    assert.strictEqual(page.node.Contents(), original);
  }
});

test('reports the actual unencodable glyphs for automatic fallback font matching', async () => {
  const { doc } = await fixture();
  const [page] = doc.getPages();
  const run = runFor(page, initial);
  await assert.rejects(replacePageTextRuns(lib, page, [{ id: run.id, original: initial, text: 'LEFT ΩΩ😀 RIGHT' }]), {
    code: 'FONT_REQUIRED', missing: 'Ω😀',
  });
});

test('cumulative formatting writes independent same-run ranges and preserves the following cursor', async () => {
  const { original, doc } = await fixture();
  const [page] = doc.getPages();
  const run = runFor(page, initial);
  const moved = { start: 10, end: 15, dx: -5, dy: 45, angle: 7 };
  const recolor = { start: 5, end: 9, color: '#BA1C48' };
  const text = 'LIFT IIII RIGHT';
  const [fit] = await replacePageTextRuns(lib, page, [{ id: run.id, original: initial, text, fontId: 'ignored',
    style: { fontOverride: true }, spans: [
      { style: moved, text: 'RIGHT' }, { style: recolor, text: 'IIII' }, { style: { start: 0, end: 4 }, text: 'LIFT' },
    ] }]);
  assert.deepEqual(fit.spans.map(({ start, end }) => [start, end]), [[0, 4], [5, 9], [10, 15]]);
  assert.ok(fit.spans[2].bounds[1] > fit.spans[1].bounds[3]);
  const bytes = await doc.save();
  assert.deepEqual(bytes.subarray(0, original.length), original);
  const [before, beforeShared] = await snapshots(original);
  const [after, afterShared] = await snapshots(bytes);
  assert.equal(afterShared.pixels.compare(beforeShared.pixels), 0);
  assertSameTextPlacement(before, after, following);
  assertSameTextPlacement(before, after, unrelated);
  assert.match(after.items.map(({ str }) => str).join(''), /LIFT\s*IIII\s*RIGHT/);
  const regions = fit.spans.flatMap(({ start, end, bounds }) => {
    const source = run.glyphs.filter((glyph) => glyph.start >= start && glyph.end <= end);
    return [bounds, ...source.map((glyph) => glyph.bounds)].map(([left, bottom, right, top]) => (
      viewportBounds(before.viewport, [left - 4, bottom - 4, right + 4, top + 4])
    ));
  });
  assertOnlyLocalChanges(before, after, regions);
});

test('overlapping character ranges or a mismatched cumulative replacement leave content intact', async () => {
  const { doc } = await fixture();
  const [page] = doc.getPages();
  const run = runFor(page, initial);
  const original = page.node.Contents();
  const base = { id: run.id, original: initial, text: initial };
  const spans = [{ style: { start: 0, end: 4, color: '#102030' }, text: 'LEFT' },
    { style: { start: 2, end: 4, color: '#303030' }, text: 'FT' }];
  await assert.rejects(replacePageTextRuns(lib, page, [{ ...base, spans }]), /overlap/);
  await assert.rejects(replacePageTextRuns(lib, page, [{ ...base, spans: [spans[0]], text: 'BROKEN IIII RIGHT' }]), /do not match/);
  assert.strictEqual(page.node.Contents(), original);
});
