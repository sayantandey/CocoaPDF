import assert from 'node:assert/strict';
import test from 'node:test';
import { readCffGlyphs, readTrueTypeGlyphs } from '../renderer/pdf-edit-font-glyphs.mjs';

const text = new TextEncoder();
const word = (value) => [value >>> 8, value & 255];
const long = (value) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const operand = (value) => [29, ...long(value)];

function index(entries) {
  if (!entries.length) return [0, 0];
  const offsets = [1];
  for (const entry of entries) offsets.push(offsets.at(-1) + entry.length);
  const wide = offsets.at(-1) > 255;
  return [...word(entries.length), wide ? 2 : 1,
    ...offsets.flatMap((offset) => wide ? word(offset) : [offset]), ...entries.flat()];
}

function cidFont({ charset, glyphs, ros = true, fdSelect, cidCount = 65536 }) {
  const header = [1, 0, 4, 2];
  const names = index([[...text.encode('Synthetic-CID')]]);
  const strings = index([[...text.encode('Adobe')], [...text.encode('Identity')]]);
  const globals = index([]);
  const charStrings = index(glyphs);
  const fontDicts = index([[]]);
  const selection = fdSelect ?? [0, ...new Array(glyphs.length).fill(0)];
  const dict = (positions) => [
    ...(ros ? [...operand(391), ...operand(392), ...operand(0), 12, 30] : []),
    ...operand(cidCount), 12, 34,
    ...operand(positions[0]), 15,
    ...operand(positions[1]), 17,
    ...operand(positions[2]), 12, 36,
    ...operand(positions[3]), 12, 37,
  ];
  const start = header.length + names.length + index([dict([0, 0, 0, 0])]).length + strings.length + globals.length;
  const sections = [charset, charStrings, fontDicts, selection];
  let offset = start;
  const positions = sections.map((section) => {
    const current = offset;
    offset += section.length;
    return current;
  });
  return Uint8Array.from([...header, ...names, ...index([dict(positions)]), ...strings, ...globals, ...sections.flat()]);
}

function openType(cff, count, fsType, tag = 'CFF ') {
  const tables = [[tag, cff], ['maxp', Uint8Array.from([0, 0, 0x50, 0, ...word(count)])]];
  if (fsType !== undefined) tables.push(['OS/2', Uint8Array.from([...new Array(8).fill(0), ...word(fsType)])]);
  const directoryLength = 12 + 16 * tables.length;
  const length = tables.reduce((previous, [, table]) => previous + table.length, directoryLength);
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  bytes.set(text.encode('OTTO'));
  view.setUint16(4, tables.length);
  let offset = directoryLength;
  for (const [i, [id, table]] of tables.entries()) {
    const record = 12 + i * 16;
    bytes.set(text.encode(id), record);
    view.setUint32(record + 8, offset);
    view.setUint32(record + 12, table.length);
    bytes.set(table, offset);
    offset += table.length;
  }
  return bytes;
}

test('verifies sparse CIDs by charset rather than inferring CIDs from glyph indices', () => {
  const cff = cidFont({ charset: [0, ...word(65), ...word(9513), ...word(65535)],
    glyphs: [[14], [14], [], [139, 22, 14]],
    fdSelect: [3, 0, 2, 0, 0, 0, 0, 2, 0, 0, 4] });
  const result = readCffGlyphs(cff);
  assert.equal(result.canEdit, true);
  assert.equal(result.count, 4);
  assert.equal(result.hasCid(65), true);
  assert.equal(result.hasCid(65535), true);
  assert.equal(result.hasCid(9513), false, 'a charset entry alone is not a usable glyph program');
  assert.equal(result.hasCid(1), false);
  assert.equal(result.hasCid(0), false, '.notdef is not a replacement character');
  assert.equal(result.cidAtGlyph(0), null);
  assert.equal(result.cidAtGlyph(2), null);
  assert.equal(result.cidAtGlyph(3), 65535);
  assert.equal(result.cidAtGlyph(5), null);
});

test('verifies both CFF1 charset range representations including two-byte range lengths', () => {
  const range1 = cidFont({ charset: [1, ...word(34), 1, ...word(40000), 0], glyphs: [[14], [14], [14], [14]] });
  const result1 = readCffGlyphs(range1);
  assert.deepEqual([1, 2, 3].map(result1.cidAtGlyph), [34, 35, 40000]);
  const range2 = cidFont({ charset: [2, ...word(9500), ...word(256)], glyphs: Array.from({ length: 258 }, () => [14]) });
  const result2 = readCffGlyphs(range2);
  assert.equal(result2.cidAtGlyph(257), 9756);
  assert.equal(result2.hasCid(9756), true);
  assert.equal(result2.hasCid(9757), false);
});

test('reads OpenType CFF1 and carries the original program’s OS/2 editing permission', () => {
  const cff = cidFont({ charset: [0, ...word(65)], glyphs: [[14], [14]] });
  for (const fsType of [undefined, 0, 0x0008, 0x0108, 0x0002, 0x0004, 0x0200]) {
    const font = openType(cff, 2, fsType);
    const result = readCffGlyphs(font);
    assert.equal(result.canEdit, ![0x0002, 0x0004, 0x0200].includes(fsType));
    assert.equal(result.hasCid(65), true);
    assert.equal(readTrueTypeGlyphs(font), null);
  }
  assert.equal(readCffGlyphs(openType(cff, 1, 0)), null, 'mismatched SFNT glyph count');
  assert.equal(readCffGlyphs(openType(cff, 2, 0, 'CFF2')), null, 'unsupported CFF2 table');
});

test('rejects non-CID, truncated, out-of-bounds, and ambiguous CFF data', () => {
  const good = { charset: [0, ...word(65), ...word(66)], glyphs: [[14], [14], [14]] };
  const cff = cidFont(good);
  for (let size = 0; size < cff.length; size++) assert.equal(readCffGlyphs(cff.subarray(0, size)), null, `truncated at ${size}`);
  for (const update of [
    { ros: false },
    { cidCount: 66 },
    { charset: [0, ...word(65), ...word(65)] },
    { charset: [1, ...word(65535), 1] },
    { charset: [1, ...word(65), 2] },
    { fdSelect: [0, 0, 1, 0] },
    { fdSelect: [3, 0, 1, 0, 0, 0, 0, 2] },
  ]) assert.equal(readCffGlyphs(cidFont({ ...good, ...update })), null);
});
