import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import fontkit from '@cantoo/fontkit';
import * as lib from '@cantoo/pdf-lib';
import { inspectPageTextRuns, replacePageTextRuns } from '../renderer/pdf-text-edit.mjs';
import { assertLocalizedRasterEdit, assertSameTextPlacement, replacementRun, snapshots, textItem, viewportBounds } from '../test-support/pdf-fidelity.mjs';

const key = lib.PDFName.of;
const sourceCodes = { R: '41', E: '8101', A: '920000', D: '60000001', S: '42' };

function cmap(name, type, entries) {
  return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> def
/CMapName /${name} def
/CMapType ${type} def
/WMode 0 def
4 begincodespacerange
<20> <4F>
<8100> <81FF>
<920000> <92FFFF>
<60000000> <60FFFFFF>
endcodespacerange
${entries}
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
}

async function fixture() {
  const doc = await lib.PDFDocument.create();
  doc.registerFontkit(fontkit);
  const originalFont = await readFile(new URL('../fonts/LiberationSans-Regular.ttf', import.meta.url));
  const font = await doc.embedFont(new Uint8Array(originalFont));
  const mapChars = Object.entries(sourceCodes);
  const entries = mapChars.map(([character, code]) => `<${code}> ${Number.parseInt(font.encodeText(character).asString(), 16)}`);
  await font.embed();
  const context = doc.context;
  const type0 = context.lookup(font.ref, lib.PDFDict);
  const encoding = cmap('CocoaPDFCustomEncoding', 1, `${entries.length} begincidchar\n${entries.join('\n')}\nendcidchar`);
  type0.set(key('Encoding'), context.register(context.flateStream(encoding)));
  const destinations = mapChars.map(([character, code]) => `<${code}> <${character.charCodeAt(0).toString(16).padStart(4, '0')}>`);
  const unicode = cmap('CocoaPDFCustomUnicode', 2, `${destinations.length} beginbfchar\n${destinations.join('\n')}\nendbfchar`);
  type0.set(key('ToUnicode'), context.register(context.flateStream(unicode)));

  const page = doc.addPage([380, 240]);
  page.setCropBox(12, 15, 330, 190);
  page.setRotation(lib.degrees(90));
  page.node.set(key('Resources'), context.obj({ Font: { Original: font.ref } }));
  const contents = `0.18 0.35 0.43 rg 40 69 218 3 re f
BT /Original 22 Tf 1 0 0 1 40 142 Tm <41810192000060000001> Tj [-1200] TJ <418101> Tj ET
32 100 230 80 re S`;
  page.node.set(key('Contents'), context.register(context.flateStream(contents)));
  return doc.save();
}

test('replaces a glyph in a real mixed-code Type 0 font without moving downstream PDF text', async () => {
  const original = await fixture();
  const doc = await lib.PDFDocument.load(original, { forIncrementalUpdate: true, updateMetadata: false });
  const page = doc.getPage(0);
  const run = inspectPageTextRuns(lib, page).runs.find(({ text }) => text === 'READ');
  assert.ok(run);
  const report = await replacePageTextRuns(lib, page, [{ id: run.id, original: run.text, text: 'RESD' }]);
  assert.equal(report.length, 1);
  const updated = await doc.save();
  assert.deepEqual(updated.subarray(0, original.length), original);
  const [before] = await snapshots(original);
  const [after] = await snapshots(updated);
  const source = textItem(before, 'READ');
  replacementRun(after, 'RESD', { x: source.transform[4], y: source.transform[5] }, 'RE');
  assertSameTextPlacement(before, after, 'RE');
  const [left, bottom, right, top] = run.bounds;
  assertLocalizedRasterEdit(before, after, viewportBounds(before.viewport, [left - 1, bottom - 1, right + 1, top + 1]));
});
