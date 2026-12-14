const scripts = [
  ['arab', 'rtl', /\p{Script_Extensions=Arabic}/u],
  ['hebr', 'rtl', /\p{Script_Extensions=Hebrew}/u],
  ['deva', 'ltr', /\p{Script_Extensions=Devanagari}/u],
  ['latn', 'ltr', /\p{Script_Extensions=Latin}/u],
];
const common = /[\p{Script=Common}\p{Script=Inherited}]/u;
const maxFontBytes = 8 * 1024 * 1024;
const maxCharacters = 1024;
const maxGlyphs = maxCharacters * 3;

export class PdfShapeError extends Error {
  constructor(message, code = 'SHAPE_UNSUPPORTED') {
    super(message);
    this.name = 'PdfShapeError';
    this.code = code;
  }
}

function unsupported(message) {
  throw new PdfShapeError(message);
}

function selectScript(text) {
  const points = [...text];
  if (!points.length || points.length > maxCharacters || /(?:^|[\p{Zs}\p{P}])\p{Mark}/u.test(text)
      || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) {
    unsupported('Enter a single supported line for shaping.');
  }
  const candidates = scripts.filter(([, , script]) => points.some((point) => /\p{Letter}/u.test(point) && script.test(point)));
  const [script, direction, belongs] = candidates[0] || scripts.at(-1);
  if (candidates.length > 1 || points.some((point) => !belongs.test(point) && !common.test(point))
      || (direction === 'rtl' && points.some((point) => !belongs.test(point) && !/\p{Zs}/u.test(point)
        || /\p{Number}|\p{Punctuation}/u.test(point)))) {
    unsupported('Mixed scripts or bidirectional punctuation and numbers cannot be shaped safely in one replacement.');
  }
  return { points, direction, script };
}

export function sourceScriptText(text) {
  if (typeof text !== 'string') return null;
  try {
    // An isolated decoded RTL string does not establish whether the source PDF
    // stored logical or visual order. Do not guess which sequence to edit.
    return selectScript(text).direction === 'ltr' ? text : null;
  } catch (error) {
    if (error instanceof PdfShapeError) return null;
    throw error;
  }
}

function embeddingFlags(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12 || bytes.length > maxFontBytes) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (![0x00010000, 0x74727565].includes(view.getUint32(0))) return null;
  const count = view.getUint16(4);
  if (count < 1 || count > 128 || 12 + count * 16 > bytes.length) return null;
  let flags = null;
  for (let record = 12; record < 12 + count * 16; record += 16) {
    if (view.getUint32(record) !== 0x4f532f32) continue; // OS/2
    const offset = view.getUint32(record + 8);
    const length = view.getUint32(record + 12);
    if (flags !== null || offset < 12 + count * 16 || length < 10 || offset + length > bytes.length) return null;
    flags = view.getUint16(offset + 8);
  }
  return flags;
}

function createFace(fontkit, fontSource) {
  const { bytes } = fontSource || {};
  const flags = embeddingFlags(bytes);
  if (flags === null || (flags & ~(0x0008 | 0x0100)) !== 0) {
    throw new PdfShapeError('The chosen outline font does not permit embedding in an editable PDF.', 'FONT_REQUIRED');
  }
  const face = fontkit.create(bytes);
  if (face?.type !== 'TTF' || face.cff || Object.keys(face.variationAxes || {}).length
      || !Number.isFinite(face.unitsPerEm) || face.unitsPerEm < 16 || face.unitsPerEm > 16384) {
    unsupported('The chosen font is not a supported static TrueType face.');
  }
  const subset = fontSource.noSubsetting || (flags & 0x0100) ? null : face.createSubset();
  return { bytes, face, subset, scale: 1000 / face.unitsPerEm };
}

const unitHex = (number) => number.toString(16).padStart(4, '0');
const hexText = (value) => value.split('').map((unit) => unitHex(unit.charCodeAt(0))).join('');
const decomposition = (value) => [...value.normalize('NFD')];
const sortedText = (value) => decomposition(value).sort().join('');
const pdfNumber = (value) => value.toFixed(7).replace(/\.?0+$/, '') || '0';

function rtlUnicode(points, texts) {
  const reversed = [...points].reverse();
  const isMark = (point) => /\p{Mark}/u.test(point);
  let cursor = 0;
  const result = texts.map((characters) => {
    const letters = [...characters].filter((point) => !isMark(point)).length;
    // An RTL combining mark can paint on either side of a ligature. Associate
    // its logical Unicode with the neighboring base glyph's CID, and give the
    // mark's own visual glyph an ignorable text-extraction code.
    if (!letters) return '\u200b';
    let consumed = 0;
    const start = cursor;
    while (cursor < reversed.length && consumed < letters) {
      if (!isMark(reversed[cursor])) consumed++;
      cursor++;
    }
    if (consumed !== letters) unsupported('This shaped glyph sequence cannot preserve selectable text.');
    return reversed.slice(start, cursor).join('');
  });
  if (cursor !== reversed.length) unsupported('This shaped glyph sequence cannot preserve selectable text.');
  return result;
}

function mapUnicode(text, points, direction, glyphs) {
  const texts = glyphs.map(({ codePoints }) => String.fromCodePoint(...codePoints));
  if (sortedText(texts.join('')) !== sortedText(text)) {
    unsupported('The chosen font did not preserve the replacement characters while shaping.');
  }
  // A ligature may cover several letters, and Indic or RTL glyphs may be in
  // visual order. Map the shaped glyph slots onto the input sequence, retaining
  // each original code point and the expected order after a reader's bidi pass.
  if (direction === 'rtl') return rtlUnicode(points, texts);
  const ordered = points;
  let cursor = 0;
  const result = texts.map((characters) => {
    const width = decomposition(characters).length;
    const start = cursor;
    let used = 0;
    while (cursor < ordered.length && used < width) used += decomposition(ordered[cursor++]).length;
    if (!width || used !== width) unsupported('This shaped glyph sequence cannot preserve selectable text.');
    return ordered.slice(start, cursor).join('');
  });
  if (cursor !== ordered.length) unsupported('This shaped glyph sequence cannot preserve selectable text.');
  return result;
}

function glyphPlan(text, language, font) {
  const { face, scale } = font;
  const { points, direction, script } = language;
  if (points.some((point) => !face.hasGlyphForCodePoint(point.codePointAt(0)))) {
    throw new PdfShapeError('The chosen font cannot draw one or more replacement characters.', 'FONT_REQUIRED');
  }
  const { glyphs, positions } = face.layout(text, null, script, null, direction);
  if (!glyphs.length || glyphs.length > maxGlyphs || positions?.length !== glyphs.length
      || glyphs.some((glyph) => !Number.isInteger(glyph.id) || glyph.id < 1 || glyph.id > 65535
        || !Array.isArray(glyph.codePoints) || glyph.codePoints.length > maxCharacters)) {
    unsupported('The chosen font returned an unsupported shaped glyph sequence.');
  }
  const unicode = mapUnicode(text, points, direction, glyphs);
  let advance = 0;
  let ascent = 0;
  let descent = 0;
  let inkLeft = 0;
  let inkRight = 0;
  const plan = glyphs.map((glyph, index) => {
    const position = positions[index];
    const x = position.xOffset * scale;
    const y = position.yOffset * scale;
    const move = position.xAdvance * scale;
    const hidden = unicode[index] === '\u200b';
    const width = hidden ? 0 : glyph.advanceWidth * scale;
    if (position.yAdvance !== 0 || ![x, y, move, width].every((value) => Number.isFinite(value) && Math.abs(value) < 16000)
        || width < 0 || (hidden && move !== 0)) unsupported('The chosen font has unsupported glyph positions.');
    const { minX, maxX, minY, maxY } = glyph.bbox;
    if ([minX, maxX, minY, maxY].every(Number.isFinite)) {
      inkLeft = Math.min(inkLeft, advance + x + minX * scale);
      inkRight = Math.max(inkRight, advance + x + maxX * scale);
      ascent = Math.max(ascent, y + maxY * scale);
      descent = Math.min(descent, y + minY * scale);
    }
    advance += move;
    return { gid: glyph.id, unicode: unicode[index], width, x, y, move, hidden };
  });
  if (advance <= 0) unsupported('The shaped text does not have a horizontal advance.');
  return { plan, advance, ascent, descent, inkLeft, inkRight };
}

function registeredGlyph(font, { gid, unicode, width }) {
  const key = gid + ':' + unicode;
  let mapping = font.mappings.get(key);
  if (!mapping) {
    const cid = font.mappings.size + 1;
    if (cid > 65535) unsupported('The replacement font has too many mapped glyphs.');
    const embeddedGid = font.subset ? font.subset.includeGlyph(gid) : gid;
    if (!Number.isInteger(embeddedGid) || embeddedGid <= 0 || embeddedGid > 65535) {
      unsupported('The chosen font could not preserve a shaped glyph in the PDF.');
    }
    mapping = { cid, gid: embeddedGid, unicode, width };
    font.mappings.set(key, mapping);
  }
  return mapping.cid;
}

function renderGlyphs(lib, text, glyphs, motion, { size, rise = 0 }) {
  if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(rise)) unsupported('The replacement text state is invalid.');
  const lines = ['/Span << /ActualText ' + lib.PDFHexString.fromText(text).toString() + ' >> BDC'];
  let currentY = 0;
  let items = [];
  const flush = () => {
    if (items.length) lines.push('[' + items.join(' ') + '] TJ');
    items = [];
  };
  for (const { cid, x, y, move, width, hidden } of glyphs) {
    if (y !== currentY) {
      flush();
      lines.push(pdfNumber(rise + y * size / 1000) + ' Ts');
      currentY = y;
    }
    if (hidden && Math.abs(x) > 1e-7) {
      // Move to the visual mark and back with two ignorable text codes.
      // Bare TJ offsets on a zero-width RTL mark make extractors infer spaces.
      flush();
      const offset = x * size / 1000;
      lines.push(pdfNumber(offset) + ' Tc', '<' + unitHex(motion) + '> Tj',
        pdfNumber(-offset) + ' Tc', '<' + unitHex(cid) + '> Tj', '0 Tc');
      continue;
    }
    if (Math.abs(x) > 1e-7) items.push(pdfNumber(-x));
    items.push('<' + unitHex(cid) + '>');
    const compensation = width + x - move;
    if (Math.abs(compensation) > 1e-7) items.push(pdfNumber(compensation));
  }
  flush();
  if (currentY !== 0) lines.push(pdfNumber(rise) + ' Ts');
  lines.push('EMC');
  return lines.join('\n');
}

export function shapeReplacement({ fontkit, lib, document, fontSource, text, cache }) {
  if (typeof text !== 'string' || typeof fontSource?.id !== 'string' || !fontkit) {
    throw new PdfShapeError('Choose an available font to shape this replacement.', 'FONT_REQUIRED');
  }
  const language = selectScript(text);
  let font = cache.get(fontSource.id);
  try {
    font ||= {
      ...createFace(fontkit, fontSource),
      ref: document.context.nextRef(),
      mappings: new Map(),
    };
    if (font.finalized) unsupported('The shaped font was already saved.');
    const { plan, ...metrics } = glyphPlan(text, language, font);
    const glyphs = plan.map((glyph) => ({ ...glyph, cid: registeredGlyph(font, glyph) }));
    let motion;
    if (plan.some(({ hidden, x }) => hidden && Math.abs(x) > 1e-7)) {
      const space = font.face.glyphForCodePoint(32);
      if (!space?.id || space.path.commands.length) unsupported('The chosen font cannot place an RTL combining mark safely.');
      motion = registeredGlyph(font, { gid: space.id, unicode: '\u200b', width: 0 });
    }
    cache.set(fontSource.id, font);
    return {
      font: { ref: font.ref },
      ...metrics,
      operators: (textState) => renderGlyphs(lib, text, glyphs, motion, textState),
    };
  } catch (error) {
    if (error instanceof PdfShapeError) throw error;
    throw new PdfShapeError('The chosen font could not shape this replacement.');
  }
}

function unicodeCMap(mappings) {
  const sections = [];
  for (let index = 0; index < mappings.length; index += 100) {
    const group = mappings.slice(index, index + 100);
    const pairs = group.map(({ cid, unicode }) => '<' + unitHex(cid) + '> <' + hexText(unicode) + '>');
    sections.push(group.length + ' beginbfchar\n' + pairs.join('\n') + '\nendbfchar');
  }
  return [
    '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /CocoaPDF-Edit-UCS def', '/CMapType 2 def',
    '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange',
    ...sections, 'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end', '',
  ].join('\n');
}

export async function finalizeShapedFonts({ lib, document, cache }) {
  const context = document.context;
  for (const font of cache.values()) {
    if (font.finalized) continue;
    try {
      const mappings = [...font.mappings.values()];
      const bytes = font.subset ? font.subset.encode() : font.bytes;
      const originalName = font.face.postscriptName || 'CocoaPDFEditableFont';
      const subsetPrefix = String(font.ref.objectNumber).slice(-6).padStart(6, '0').replace(/[0-9]/g, (digit) =>
        String.fromCharCode(65 + Number(digit)));
      const baseFontName = font.subset ? subsetPrefix + '+' + originalName : originalName;
      const embedder = new lib.CustomFontEmbedder(font.face, bytes, baseFontName);
      embedder.baseFontName = baseFontName;
      const descriptor = await embedder.embedFontDescriptor(context);
      const cidMap = new Uint8Array((mappings.length + 1) * 2);
      const view = new DataView(cidMap.buffer);
      for (const { cid, gid } of mappings) view.setUint16(cid * 2, gid);
      const descendant = context.register(context.obj({
        Type: 'Font',
        Subtype: 'CIDFontType2',
        BaseFont: baseFontName,
        CIDSystemInfo: {
          Registry: lib.PDFString.of('Adobe'),
          Ordering: lib.PDFString.of('Identity'),
          Supplement: 0,
        },
        FontDescriptor: descriptor,
        CIDToGIDMap: context.register(context.flateStream(cidMap)),
        W: [1, mappings.map(({ width }) => width)],
      }));
      context.assign(font.ref, context.obj({
        Type: 'Font',
        Subtype: 'Type0',
        BaseFont: baseFontName,
        Encoding: 'Identity-H',
        DescendantFonts: [descendant],
        ToUnicode: context.register(context.flateStream(unicodeCMap(mappings))),
      }));
      font.finalized = true;
    } catch {
      unsupported('The chosen font could not be embedded while preserving the shaped text.');
    }
  }
}
