import assert from 'node:assert/strict';
import test from 'node:test';
import * as lib from '@cantoo/pdf-lib';
import { inspectPageTextRuns, replacePageTextRuns } from '../renderer/pdf-text-edit.mjs';

const key = lib.PDFName.of;
const differentFont = 'suggested';

async function fixture(instructions, { shared = false } = {}) {
  const doc = await lib.PDFDocument.create();
  const font = await doc.embedFont(lib.StandardFonts.Helvetica);
  const drawing = doc.context.register(doc.context.flateStream(instructions));
  const contents = doc.context.register(doc.context.obj([drawing]));
  const resources = doc.context.register(doc.context.obj({ Font: { Source: font.ref } }));
  doc.catalog.Pages().set(key('Resources'), resources);
  for (let i = 0; i < (shared ? 2 : 1); i++) {
    const page = doc.addPage([280, 320]);
    page.node.delete(key('Resources'));
    page.node.set(key('Contents'), contents);
  }
  const original = await doc.save();
  return { original, doc: await lib.PDFDocument.load(original, { forIncrementalUpdate: true, updateMetadata: false }) };
}

function readContents(page) {
  const stream = page.node.Contents().lookup(0, lib.PDFRawStream);
  return new TextDecoder().decode(lib.decodePDFRawStream(stream).decode());
}

function run(page, text) {
  const { runs } = inspectPageTextRuns(lib, page);
  const found = runs.find((item) => item.text === text);
  assert.ok(found, `${text} should be an independently editable run: ${runs.map((item) => item.text).join(', ')}`);
  return found;
}

function unchangedBounds(left, right) {
  assert.equal(left.length, right.length);
  for (let i = 0; i < left.length; i++) assert.ok(Math.abs(left[i] - right[i]) < 0.0001);
}

test('edits a character inside a kerned TJ in place and retains the downstream text origin', async () => {
  const instructions = String.raw`q
0.2 0.3 0.4 rg
1 0 0 1 5 10 cm
BT
/Source 14 Tf 0.5 Tc 2 Tw 100 Tz 18 TL
1 0 0 1 40 160 Tm
[(Hel) -20 (l\157 World)] TJ
(Following) Tj
(Next line) '
ET
Q
0 0 50 50 re f
`;
  const { original, doc } = await fixture(instructions, { shared: true });
  const [page] = doc.getPages();
  const selected = run(page, 'Hello World');
  const following = run(page, 'Following');
  const next = run(page, 'Next line');
  assert.equal(selected.fontName, 'Helvetica');
  assert.ok(selected.bounds[0] >= 44.9);
  await replacePageTextRuns(lib, page, [{ id: selected.id, original: selected.text, text: 'Hello Xorld' }]);
  const bytes = await doc.save();
  assert.deepEqual(bytes.subarray(0, original.length), original);
  const updated = await lib.PDFDocument.load(bytes);
  const [first, untouched] = updated.getPages();
  const ink = readContents(first);
  assert.match(ink, /0\.2 0\.3 0\.4 rg\n1 0 0 1 5 10 cm/);
  assert.match(ink, /\(Following\) Tj\n\(Next line\) '/);
  assert.match(ink, /<586F726C64> Tj/);
  assert.doesNotMatch(ink, /World\)\] TJ/);
  assert.ok(ink.endsWith('Q\n0 0 50 50 re f\n'));
  unchangedBounds(run(first, 'Following').bounds, following.bounds);
  unchangedBounds(run(first, 'Next line').bounds, next.bounds);
  assert.equal(readContents(untouched), instructions);
  assert.equal(first.node.Resources(), untouched.node.Resources());
});

test('removes a text operand without changing quote spacing, line matrix or following operators', async () => {
  const { doc } = await fixture(`BT /Source 16 Tf 22 TL 1 0 0 1 30 180 Tm
3 2 (Erase me) " (Stay here) Tj (Stay next line) ' ET`);
  const [page] = doc.getPages();
  const selected = run(page, 'Erase me');
  const sameLine = run(page, 'Stay here');
  const next = run(page, 'Stay next line');
  await replacePageTextRuns(lib, page, [{ id: selected.id, original: selected.text, text: '' }]);
  const output = readContents(page);
  assert.doesNotMatch(output, /Erase me/);
  assert.match(output, /3 Tw 2 Tc T\*\n/);
  unchangedBounds(run(page, 'Stay here').bounds, sameLine.bounds);
  unchangedBounds(run(page, 'Stay next line').bounds, next.bounds);
});

test('only missing glyphs use the selected fallback and keep shared resources isolated', async () => {
  const { doc } = await fixture('BT /Source 14 Tf 1 0 0 1 20 160 Tm (Wide word) Tj (Tail) Tj ET', { shared: true });
  const [page, second] = doc.getPages();
  const selected = run(page, 'Wide word');
  const replacement = { id: selected.id, original: selected.text, text: 'Ωide work' };
  await assert.rejects(replacePageTextRuns(lib, page, [replacement]), { code: 'FONT_REQUIRED' });
  let requests = 0;
  await replacePageTextRuns(lib, page, [{ ...replacement, fontId: differentFont }], {
    getFallbackFont(id) {
      assert.equal(id, differentFont);
      requests++;
      return doc.embedFont(lib.StandardFonts.Symbol);
    },
  });
  assert.equal(requests, 1);
  assert.match(readContents(page), /\/CocoaPDFEdit1 14 Tf\n<\w+> Tj\n\/Source 14 Tf/);
  assert.match(readContents(page), /<69646520776F726B> Tj/);
  assert.match(readContents(page), /\(Tail\) Tj ET$/);
  assert.equal(page.node.Resources().lookup(key('Font'), lib.PDFDict).keys().length, 2);
  assert.equal(second.node.Resources().lookup(key('Font'), lib.PDFDict).keys().length, 1);
});

test('rejects unsafe, stale and excessively wide alterations instead of mutating the page', async () => {
  const { doc } = await fixture(`BT /Source 12 Tf 1 0 0 1 20 160 Tm
/Span << /ActualText (Required description) >> BDC (Decorative) Tj EMC
(Short) Tj ET`);
  const [page] = doc.getPages();
  const original = readContents(page);
  const selected = run(page, 'Short');
  assert.ok(!inspectPageTextRuns(lib, page).runs.some((item) => item.text === 'Decorative'));
  await assert.rejects(replacePageTextRuns(lib, page, [{ id: selected.id, original: 'stale', text: 'Long' }]), /does not match/);
  await assert.rejects(replacePageTextRuns(lib, page, [{ id: selected.id, original: selected.text, text: 'WWWWWWWWWWWW' }]), /too wide/);
  await assert.rejects(replacePageTextRuns(lib, page, [{ id: selected.id, original: selected.text, text: 'تطبيق' }]), /contextual shaping/);
  await assert.rejects(replacePageTextRuns(lib, page, [{ id: selected.id, original: selected.text, text: 'a\u0301' }]), /combining marks/);
  assert.equal(readContents(page), original);
});

test('inserts a character within one word without moving the next text run', async () => {
  const { doc } = await fixture('BT /Source 16 Tf 1 0 0 1 40 160 Tm (Bala) Tj (Following) Tj ET');
  const page = doc.getPage(0);
  const selected = run(page, 'Bala');
  const following = run(page, 'Following');
  await replacePageTextRuns(lib, page, [{ id: selected.id, original: selected.text, text: 'Balta' }]);
  assert.match(readContents(page), /<42616C7461> Tj/);
  unchangedBounds(run(page, 'Following').bounds, following.bounds);
});

test('long edits restore all text spacing, scale, rise and cursor for consecutive lines', async () => {
  const { doc } = await fixture(`BT /Source 14 Tf 0.35 Tc 2 Tw 83 Tz 1.5 Ts 22 TL
1 0 0 1 19 211 Tm [(Line) -35 ( one)] TJ (Next word) Tj (Next line) ' ET`);
  const page = doc.getPage(0);
  const selected = run(page, 'Line one');
  const following = run(page, 'Next word');
  const nextLine = run(page, 'Next line');
  const [report] = await replacePageTextRuns(lib, page, [
    { id: selected.id, original: selected.text, text: 'Revised edition' },
  ]);
  assert.ok(report.scaleX < 0.72 && report.scaleY < 1);
  const saved = await lib.PDFDocument.load(await doc.save());
  const updated = saved.getPage(0);
  unchangedBounds(run(updated, 'Next word').bounds, following.bounds);
  unchangedBounds(run(updated, 'Next line').bounds, nextLine.bounds);
  const fitted = run(updated, 'Revised edition');
  assert.ok(Math.abs(fitted.bounds[2] - selected.bounds[2]) < 0.0001);
});

test('a long edit cannot borrow the gap or shift the second column of one TJ', async () => {
  const { doc } = await fixture('BT /Source 15 Tf 25 150 Td [(Left) -2000 (Right)] TJ (Tail) Tj ET');
  const page = doc.getPage(0);
  const selected = run(page, 'LeftRight');
  const following = run(page, 'Tail');
  const replacement = { id: selected.id, original: selected.text };
  const contents = readContents(page);
  await assert.rejects(replacePageTextRuns(lib, page, [{ ...replacement, text: 'OtherBoth' }]), /columns/);
  await assert.rejects(replacePageTextRuns(lib, page, [{ ...replacement, text: 'ImpossibleWidthRight' }]),
    { code: 'TEXT_TOO_WIDE' });
  assert.equal(readContents(page), contents);
  await replacePageTextRuns(lib, page, [{ ...replacement, text: 'LongerRight' }]);
  const right = run(page, 'Right');
  unchangedBounds([right.bounds[2]], [selected.bounds[2]]);
  unchangedBounds(run(page, 'Tail').bounds, following.bounds);
});

test('a 1024-character replacement fits without truncation and rejects one more character', async () => {
  const source = 'a'.repeat(512);
  const { doc } = await fixture(`BT /Source 0.8 Tf 18 160 Td (${source}) Tj (End) Tj ET`);
  const page = doc.getPage(0);
  const selected = run(page, source);
  const following = run(page, 'End');
  const text = 'b'.repeat(1024);
  const replacement = { id: selected.id, original: source, text };
  await assert.rejects(replacePageTextRuns(lib, page, [{ ...replacement, text: text + 'b' }]), /1024/);
  await replacePageTextRuns(lib, page, [replacement]);
  assert.equal(run(page, text).text, text);
  unchangedBounds(run(page, 'End').bounds, following.bounds);
});

test('refuses ambiguous inline image bytes instead of treating them as editable operators', async () => {
  const { doc } = await fixture('BI /W 1 /H 1 /BPC 8 /CS /G ID x EI BT /Source 14 Tf (Uncertain) Tj ET');
  const details = inspectPageTextRuns(lib, doc.getPage(0));
  assert.deepEqual(details.runs, []);
  assert.match(details.message, /cannot safely change/);
});
