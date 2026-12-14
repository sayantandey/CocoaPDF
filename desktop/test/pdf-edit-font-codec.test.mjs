import assert from 'node:assert/strict';
import test from 'node:test';
import * as lib from '@cantoo/pdf-lib';
import { fontCodec } from '../renderer/pdf-edit-font-codec.mjs';

const key = lib.PDFName.of;

function codeMap(context, body, range = '<00> <FF>') {
  return context.flateStream(`1 begincodespacerange\n${range}\nendcodespacerange\n${body}`);
}

// This small synthetic SFNT uses a Macintosh format-6 cmap, the same table
// layout that simple symbolic TrueType subsets often use in PDFs.
function subsetProgram(first, glyphs, { platform = 1, encoding = 0, fsType } = {}) {
  const tables = fsType === undefined ? 2 : 3;
  const maxp = 12 + tables * 16;
  const os2 = maxp + 6;
  const cmap = os2 + (fsType === undefined ? 0 : 10);
  const subtable = cmap + 12;
  const length = 10 + glyphs.length * 2;
  const program = new Uint8Array(subtable + length);
  const data = new DataView(program.buffer);
  data.setUint32(0, 0x00010000);
  data.setUint16(4, tables);
  data.setUint32(12, 0x6d617870);
  data.setUint32(20, maxp);
  data.setUint32(24, 6);
  data.setUint32(28, 0x636d6170);
  data.setUint32(36, cmap);
  data.setUint32(40, 12 + length);
  if (fsType !== undefined) {
    data.setUint32(44, 0x4f532f32);
    data.setUint32(52, os2);
    data.setUint32(56, 10);
    data.setUint16(os2 + 8, fsType);
  }
  data.setUint32(maxp, 0x00010000);
  data.setUint16(maxp + 4, 1 + Math.max(...glyphs));
  data.setUint16(cmap + 2, 1);
  data.setUint16(cmap + 4, platform);
  data.setUint16(cmap + 6, encoding);
  data.setUint32(cmap + 8, 12);
  data.setUint16(subtable, 6);
  data.setUint16(subtable + 2, length);
  data.setUint16(subtable + 6, first);
  data.setUint16(subtable + 8, glyphs.length);
  glyphs.forEach((glyph, index) => data.setUint16(subtable + 10 + index * 2, glyph));
  return program;
}

test('measures Standard 14 glyph advances with the source encoding and no implicit kerning', () => {
  const context = lib.PDFContext.create();
  const helvetica = context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' });
  const codec = fontCodec(lib, helvetica);
  assert.equal(codec.family, 'Helvetica');
  assert.equal(codec.codeSize, 1);
  assert.deepEqual(codec.encode('AV á').map(({ code, width, space }) => [code, width, space]),
    [[65, 667, false], [86, 667, false], [32, 278, true], [225, 556, false]]);
  assert.equal(codec.decode(Uint8Array.of(65, 86, 32, 225)).map((glyph) => glyph.text).join(''), 'AV á');
  assert.equal(codec.encode('☃'), null);
  helvetica.delete(key('Encoding'));
  const standard = fontCodec(lib, helvetica);
  assert.deepEqual(standard.encode("’'‘`").map(({ code }) => code), [39, 169, 96, 193]);
  assert.equal(standard.decode(Uint8Array.of(174))[0].text, 'ﬁ');
  assert.equal(standard.encode('á'), null);
});

test('decodes simple ToUnicode subsets but encodes only verified and unambiguous glyphs', () => {
  const context = lib.PDFContext.create();
  const sourceMap = codeMap(context, `1 beginbfrange
<41> <43> <0041>
endbfrange
1 beginbfchar
<44> <0041>
endbfchar`);
  const descriptor = context.obj({ Flags: 4, Ascent: 740, Descent: -190, ItalicAngle: -11 });
  descriptor.set(key('FontFile2'), context.register(context.flateStream(subsetProgram(65, [1, 2, 0, 3]))));
  const font = context.obj({ Type: 'Font', Subtype: 'TrueType', BaseFont: 'ABCDEF+SampleSans-BoldItalic',
    FirstChar: 65, LastChar: 68, Widths: [500, 510, 520, 530], FontDescriptor: descriptor,
  });
  font.set(key('ToUnicode'), context.register(sourceMap));
  const codec = fontCodec(lib, font);
  assert.equal(codec.fullName, 'SampleSans-BoldItalic');
  assert.equal(codec.family, 'Sample Sans');
  assert.equal(codec.style, 'Bold Italic');
  assert.equal(codec.ascent, 740);
  assert.equal(codec.descent, -190);
  assert.deepEqual(codec.decode(Uint8Array.of(65, 66, 67, 68)).map(({ text, width }) => [text, width]),
    [['A', 500], ['B', 510], ['C', 520], ['A', 530]]);
  assert.equal(codec.decode(Uint8Array.of(0)), null);
  assert.equal(codec.encode('A'), null, 'two codes map to A');
  assert.equal(codec.encode('C'), null, 'mapping exists but the font has no glyph');
  assert.deepEqual(codec.encode('BB').map(({ code, width }) => [code, width]), [[66, 510], [66, 510]]);
});

test('a non-symbolic WinAnsi font must also supply the expected Unicode glyph', () => {
  const context = lib.PDFContext.create();
  const descriptor = context.obj({ Flags: 32 });
  descriptor.set(key('FontFile2'), context.register(context.flateStream(subsetProgram(65, [1, 0], { platform: 3, encoding: 1 }))));
  const font = context.obj({ Subtype: 'TrueType', BaseFont: 'SampleSans', Encoding: 'WinAnsiEncoding',
    FirstChar: 65, LastChar: 66, Widths: [550, 580], FontDescriptor: descriptor });
  const codec = fontCodec(lib, font);
  assert.deepEqual(codec.encode('A').map(({ code }) => code), [65]);
  assert.equal(codec.encode('B'), null);
  assert.equal(codec.decode(Uint8Array.of(66))[0].width, 580);
  font.set(key('ToUnicode'), context.register(codeMap(context, '1 beginbfchar <41> <0042> endbfchar')));
  const conflicting = fontCodec(lib, font);
  assert.equal(conflicting.decode(Uint8Array.of(65))[0].text, 'B');
  assert.equal(conflicting.encode('B'), null);
});

test('honors verified PDF Encoding Differences and TrueType programs embedded as OpenType', () => {
  const context = lib.PDFContext.create();
  const descriptor = context.obj({ Flags: 32 });
  const program = subsetProgram(65, [0, 1], { platform: 3, encoding: 1, fsType: 0 });
  descriptor.set(key('FontFile3'), context.register(context.flateStream(program, { Subtype: 'OpenType' })));
  const font = context.obj({ Subtype: 'TrueType', BaseFont: 'OpenTypeSample',
    Encoding: { BaseEncoding: 'WinAnsiEncoding', Differences: [65, 'uni0042'] },
    FirstChar: 65, LastChar: 65, Widths: [620], FontDescriptor: descriptor });
  const codec = fontCodec(lib, font);
  assert.equal(codec.decode(Uint8Array.of(65))[0].text, 'B');
  assert.equal(codec.encode('B')[0].width, 620);
  assert.equal(codec.encode('A'), null);

  font.set(key('ToUnicode'), context.register(codeMap(context, '1 beginbfchar <41> <0041> endbfchar')));
  const conflicting = fontCodec(lib, font);
  assert.equal(conflicting.decode(Uint8Array.of(65))[0].text, 'A');
  assert.equal(conflicting.encode('A'), null);
});

test('honors embedding restrictions already present in a source TrueType program', () => {
  const context = lib.PDFContext.create();
  const descriptor = context.obj({ Flags: 4 });
  const font = context.obj({ Subtype: 'TrueType', BaseFont: 'SampleSans', FirstChar: 65,
    LastChar: 65, Widths: [550], FontDescriptor: descriptor });
  font.set(key('ToUnicode'), context.register(codeMap(context, '1 beginbfchar <41> <0041> endbfchar')));
  for (const fsType of [undefined, 0, 0x0002, 0x0004, 0x0008, 0x0108, 0x0200]) {
    descriptor.set(key('FontFile2'), context.register(context.flateStream(subsetProgram(65, [1], { fsType }))));
    const codec = fontCodec(lib, font);
    if ([0x0002, 0x0004, 0x0200].includes(fsType)) assert.equal(codec, null);
    else assert.deepEqual(codec.encode('A').map(({ code }) => code), [65]);
  }
});

test('decodes horizontal CID widths, UTF-16, and CID-to-glyph mappings', () => {
  const context = lib.PDFContext.create();
  const descriptor = context.obj({ Flags: 4 });
  descriptor.set(key('FontFile2'), context.register(context.flateStream(subsetProgram(0, [0, 1, 2, 3, 4]))));
  const gidMap = new Uint8Array(2 * 33);
  gidMap.set([0, 1, 0, 2, 0, 3, 0, 4], 2);
  gidMap[65] = 4;
  const descendant = context.obj({ Subtype: 'CIDFontType2', DW: 900, W: [1, [550, 350], 3, 4, 620], FontDescriptor: descriptor });
  descendant.set(key('CIDToGIDMap'), context.register(context.flateStream(gidMap)));
  const font = context.obj({ Subtype: 'Type0', BaseFont: 'ABCDEF+SampleCID', Encoding: 'Identity-H', DescendantFonts: [descendant] });
  font.set(key('ToUnicode'), context.register(codeMap(context, `1 beginbfrange
<0001> <0002> [<0041> <D83DDE00>]
endbfrange
2 beginbfchar
<0003> <00660069>
<0020> <0020>
endbfchar`, '<0000> <FFFF>')));
  const codec = fontCodec(lib, font);
  assert.equal(codec.codeSize, 2);
  assert.equal(codec.decode(Uint8Array.of(0, 1, 0)), null);
  assert.deepEqual(codec.decode(Uint8Array.of(0, 1, 0, 2, 0, 3, 0, 32)).map(({ text, width, space }) => [text, width, space]),
    [['A', 550, false], ['😀', 350, false], ['fi', 620, false], [' ', 900, false]]);
  assert.deepEqual(codec.encode('😀 A').map(({ code }) => code), [2, 32, 1]);
  assert.deepEqual(codec.encode('fi').map(({ code }) => code), [3]);
  assert.equal(codec.encodePrefix('xfi?', 1).code, 3);
  font.set(key('Encoding'), key('Identity-V'));
  assert.equal(fontCodec(lib, font), null);
});

test('uses variable-length CMap bytes to reach CID widths and verifies each native glyph', () => {
  const context = lib.PDFContext.create();
  const descriptor = context.obj({ Flags: 4 });
  descriptor.set(key('FontFile2'), context.register(context.flateStream(subsetProgram(0, [0, 1, 2, 3, 4, 5, 6]))));
  const widthTable = [1, [550, 350, 620, 400, 200]];
  const descendant = context.obj({ Subtype: 'CIDFontType2', DW: 700, W: widthTable, FontDescriptor: descriptor });
  const spaces = `4 begincodespacerange
<20> <7F>
<8100> <81FF>
<900000> <90FFFF>
<F0000000> <F000FFFF>
endcodespacerange`;
  const font = context.obj({ Subtype: 'Type0', BaseFont: 'ABCDEF+VariableWidth', DescendantFonts: [descendant] });
  font.set(key('Encoding'), context.register(context.flateStream(`${spaces}
1 begincidrange <8101> <8102> 2 endcidrange
4 begincidchar <41> 1 <900001> 4 <F0000020> 5 <20> 6 endcidchar`)));
  font.set(key('ToUnicode'), context.register(context.flateStream(`${spaces}
6 beginbfchar
<41> <0041>
<8101> <00660069>
<8102> <0066006C>
<900001> <0042>
<F0000020> <2009>
<20> <0020>
endbfchar`)));
  const codec = fontCodec(lib, font);
  assert.equal(codec.codeSize, undefined);
  const decoded = codec.decode(Uint8Array.of(65, 0x81, 1, 0x90, 0, 1, 0xf0, 0, 0, 32, 32));
  assert.deepEqual(decoded.map(({ text, codeSize, width, space }) => [text, codeSize, width, space]),
    [['A', 1, 550, false], ['fi', 2, 350, false], ['B', 3, 400, false], ['\u2009', 4, 200, false], [' ', 1, 700, true]]);
  assert.deepEqual(codec.encode('flfiB').map(({ code, codeSize }) => [code, codeSize]), [[0x8102, 2], [0x8101, 2], [0x900001, 3]]);
  assert.equal(codec.decode(Uint8Array.of(0x81)), null);
  assert.equal(codec.decode(Uint8Array.of(0x82, 1)), null);
  assert.equal(codec.encode('snowman ☃'), null);
});

test('resolves an explicit horizontal Identity-H base and refuses ambiguous custom code widths', () => {
  const context = lib.PDFContext.create();
  const descriptor = context.obj({ Flags: 4 });
  descriptor.set(key('FontFile2'), context.register(context.flateStream(subsetProgram(0, [0, 1, 2]))));
  const descendant = context.obj({ Subtype: 'CIDFontType2', DW: 700, W: [1, [550, 350]], FontDescriptor: descriptor });
  const font = context.obj({ Subtype: 'Type0', BaseFont: 'ABCDEF+InheritedCID', DescendantFonts: [descendant] });
  const encoding = context.flateStream('/Identity-H usecmap 1 begincidchar <0001> 2 endcidchar');
  font.set(key('Encoding'), context.register(encoding));
  const base = context.register(codeMap(context, '1 beginbfchar <0001> <0041> endbfchar', '<0000> <FFFF>'));
  const unicode = context.flateStream('1 beginbfchar <0002> <0042> endbfchar');
  unicode.dict.set(key('UseCMap'), base);
  font.set(key('ToUnicode'), context.register(unicode));
  const codec = fontCodec(lib, font);
  assert.deepEqual(codec.decode(Uint8Array.of(0, 1, 0, 2)).map(({ text, width }) => [text, width]), [['A', 350], ['B', 350]]);
  font.set(key('Encoding'), context.register(context.flateStream(`/Identity-H usecmap
    2 begincodespacerange <00> <7F> <0000> <FFFF> endcodespacerange
    1 begincidchar <0001> 2 endcidchar`)));
  assert.equal(fontCodec(lib, font), null);
});

test('refuses an oversized, inherited, ambiguous, or malformed CMap', () => {
  const context = lib.PDFContext.create();
  const font = context.obj({ Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' });
  const maps = [
    '1 beginbfrange <00> <100000> <0041> endbfrange',
    'Base-CMap usecmap 1 beginbfchar <41> <0041> endbfchar',
    '2 beginbfchar <41> <0041> <41> <0042> endbfchar',
    '1 beginbfrange <41> <42> [<0041>] endbfrange',
    '1 beginbfchar <41> <D800> endbfchar',
  ];
  for (const contents of maps) {
    font.set(key('ToUnicode'), context.register(codeMap(context, contents)));
    assert.equal(fontCodec(lib, font), null, contents);
  }
});
