import { readTrueTypeGlyphs } from './pdf-edit-font-glyphs.mjs';

const cmapLimit = 2 * 1024 * 1024;
const fontProgramLimit = 12 * 1024 * 1024;
const runLimit = 4096;
const cmapText = new TextDecoder();
const unicode = new TextDecoder('utf-16be', { fatal: true, ignoreBOM: true });

function name(lib, object) {
  return object instanceof lib.PDFName ? object.decodeText() : undefined;
}

function number(lib, object) {
  return object instanceof lib.PDFNumber ? object.asNumber() : undefined;
}

function width(value) {
  return Number.isFinite(value) && value >= 0 && value <= 32768 ? value : null;
}

function streamBytes(lib, object, limit) {
  if (!(object instanceof lib.PDFRawStream) || object.contents.length > limit) return null;
  const bytes = lib.decodePDFRawStream(object).getBytes(limit + 1);
  return bytes.length <= limit ? bytes : null;
}

function hex(token, maxLength) {
  if (!/^<[\da-f\s]+>$/i.test(token)) return null;
  const value = token.slice(1, -1).replace(/\s/g, '');
  return value.length && value.length <= maxLength && value.length % 2 === 0 ? value : null;
}

function textFromHex(value) {
  if (value.length % 4 !== 0) return null;
  const bytes = new Uint8Array(value.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(value.slice(i * 2, i * 2 + 2), 16);
  try {
    return unicode.decode(bytes);
  } catch {
    return null;
  }
}

function readToUnicode(lib, stream, codeSize) {
  const bytes = streamBytes(lib, stream, cmapLimit);
  if (!bytes || stream.dict.has(lib.PDFName.of('UseCMap'))) return null;
  const source = cmapText.decode(bytes).replace(/%[^\r\n]*/g, '');
  if (/\busecmap\b/.test(source)) return null;
  const ranges = [];
  const mapping = new Map();
  const maxCodes = 2 ** (8 * codeSize);
  const sourceCode = (token) => {
    const value = hex(token, codeSize * 2);
    return value?.length === codeSize * 2 ? Number.parseInt(value, 16) : -1;
  };
  for (const block of source.matchAll(/(\d+)\s+begin(codespacerange|bfchar|bfrange)\b([\s\S]*?)\bend\2\b/g)) {
    const count = Number(block[1]);
    const kind = block[2];
    const tokens = block[3].match(/<[^<>]*>|\[|\]|[^\s<>\[\]]+|[<>]/g) ?? [];
    if (count > maxCodes || count > tokens.length) return null;
    let cursor = 0;
    for (let i = 0; i < count; i++) {
      const start = sourceCode(tokens[cursor++]);
      const end = kind === 'bfchar' ? start : sourceCode(tokens[cursor++]);
      if (start < 0 || end < start) return null;
      if (kind === 'codespacerange') {
        if (ranges.length >= 64) return null;
        ranges.push([start, end]);
        continue;
      }
      if (mapping.size + end - start + 1 > maxCodes) return null;
      const array = tokens[cursor] === '[';
      if (array && kind !== 'bfrange') return null;
      const baseHex = array ? null : hex(tokens[cursor], 64);
      if (!array && !baseHex) return null;
      const base = baseHex ? BigInt('0x' + baseHex) : null;
      cursor++;
      for (let code = start; code <= end; code++) {
        const destination = array ? hex(tokens[cursor++], 64)
          : (base + BigInt(code - start)).toString(16).padStart(baseHex.length, '0');
        if (!destination || destination.length > 64 || mapping.has(code)) return null;
        mapping.set(code, textFromHex(destination));
      }
      if (array && tokens[cursor++] !== ']') return null;
    }
    if (cursor !== tokens.length) return null;
  }
  if (!ranges.length || !mapping.size || [...mapping.keys()].some((code) => !ranges.some(([lo, hi]) => code >= lo && code <= hi))) {
    return null;
  }
  return mapping;
}

// ISO 32000-1 Annex D, StandardEncoding differences from the ASCII block.
const standardHigh = new Map([
  [39, ['’', 'quoteright']], [96, ['‘', 'quoteleft']],
  [161, ['¡', 'exclamdown']], [162, ['¢', 'cent']], [163, ['£', 'sterling']],
  [164, ['⁄', 'fraction']], [165, ['¥', 'yen']], [166, ['ƒ', 'florin']],
  [167, ['§', 'section']], [168, ['¤', 'currency']], [169, ["'", 'quotesingle']],
  [170, ['“', 'quotedblleft']], [171, ['«', 'guillemotleft']], [172, ['‹', 'guilsinglleft']],
  [173, ['›', 'guilsinglright']], [174, ['ﬁ', 'fi']], [175, ['ﬂ', 'fl']],
  [177, ['–', 'endash']], [178, ['†', 'dagger']], [179, ['‡', 'daggerdbl']],
  [180, ['·', 'periodcentered']], [182, ['¶', 'paragraph']], [183, ['•', 'bullet']],
  [184, ['‚', 'quotesinglbase']], [185, ['„', 'quotedblbase']], [186, ['”', 'quotedblright']],
  [187, ['»', 'guillemotright']], [188, ['…', 'ellipsis']], [189, ['‰', 'perthousand']],
  [191, ['¿', 'questiondown']], [193, ['`', 'grave']], [194, ['´', 'acute']],
  [195, ['ˆ', 'circumflex']], [196, ['˜', 'tilde']], [197, ['¯', 'macron']],
  [198, ['˘', 'breve']], [199, ['˙', 'dotaccent']], [200, ['¨', 'dieresis']],
  [202, ['˚', 'ring']], [203, ['¸', 'cedilla']], [205, ['˝', 'hungarumlaut']],
  [206, ['˛', 'ogonek']], [207, ['ˇ', 'caron']], [208, ['—', 'emdash']],
  [225, ['Æ', 'AE']], [227, ['ª', 'ordfeminine']], [232, ['Ł', 'Lslash']],
  [233, ['Ø', 'Oslash']], [234, ['Œ', 'OE']], [235, ['º', 'ordmasculine']],
  [241, ['æ', 'ae']], [245, ['ı', 'dotlessi']], [248, ['ł', 'lslash']],
  [249, ['ø', 'oslash']], [250, ['œ', 'oe']], [251, ['ß', 'germandbls']],
]);

function standardEncoding(embedder, encoding) {
  const result = new Map();
  if (encoding === 'StandardEncoding') {
    for (let code = 32; code <= 126; code++) {
      result.set(code, [String.fromCodePoint(code), embedder.encoding.encodeUnicodeCodePoint(code).name]);
    }
    for (const [code, tuple] of standardHigh) result.set(code, tuple);
    return result;
  }
  for (const unicodePoint of embedder.encoding.supportedCodePoints) {
    const { code, name: glyph } = embedder.encoding.encodeUnicodeCodePoint(unicodePoint);
    result.set(code, result.has(code) ? null : [String.fromCodePoint(unicodePoint), glyph]);
  }
  return result;
}

function simpleWidths(lib, font, lookupStandardWidth) {
  const key = lib.PDFName.of;
  const widths = font.lookup(key('Widths'));
  if (!widths) return lookupStandardWidth;
  if (!(widths instanceof lib.PDFArray)) return null;
  const first = number(lib, font.lookup(key('FirstChar')));
  const last = number(lib, font.lookup(key('LastChar')));
  if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last > 255 || last - first + 1 !== widths.size()) {
    return null;
  }
  return (code) => code < first || code > last ? null : width(number(lib, widths.lookup(code - first)));
}

function cidWidths(lib, font) {
  const key = lib.PDFName.of;
  const defaultWidth = width(font.has(key('DW')) ? number(lib, font.lookup(key('DW'))) : 1000);
  const definition = font.lookup(key('W'));
  if (defaultWidth === null || (definition && !(definition instanceof lib.PDFArray))) return null;
  if (!definition) return () => defaultWidth;
  const widths = new Map();
  for (let i = 0; i < definition.size();) {
    const first = number(lib, definition.lookup(i++));
    if (!Number.isInteger(first) || first < 0 || first > 0xffff || i >= definition.size()) return null;
    const entry = definition.lookup(i++);
    const isList = entry instanceof lib.PDFArray;
    const last = isList ? first + entry.size() - 1 : number(lib, entry);
    if (!Number.isInteger(last) || last < first || last > 0xffff || widths.size + last - first + 1 > 65536) return null;
    if (!isList && i >= definition.size()) return null;
    const shared = isList ? null : width(number(lib, definition.lookup(i++)));
    for (let code = first; code <= last; code++) {
      const metric = isList ? width(number(lib, entry.lookup(code - first))) : shared;
      if (metric === null || widths.has(code)) return null;
      widths.set(code, metric);
    }
  }
  return (code) => widths.get(code) ?? defaultWidth;
}

function metadata(lib, font, descriptor, standard) {
  const key = lib.PDFName.of;
  const plainName = (object) => {
    if (![lib.PDFString, lib.PDFHexString, lib.PDFName].some((Type) => object instanceof Type)) return '';
    return object.decodeText().replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 100);
  };
  const fullName = (plainName(font.lookup(key('BaseFont'))) || plainName(descriptor?.lookup(key('FontName'))))
    .replace(/^[A-Z]{6}\+/, '');
  const familyFromName = fullName.replace(/(?:[-, _])?(?:(?:semi|demi|extra|ultra)?(?:bold|light)|regular|medium|heavy|black|book|roman|italic|oblique|boldmt|mt)+$/i, '')
    .replace(/[-_]/g, ' ').replace(/([A-Z]{2,})([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim();
  const family = plainName(descriptor?.lookup(key('FontFamily'))) || familyFromName || fullName || 'Unknown font';
  let weight = number(lib, descriptor?.lookup(key('FontWeight')));
  if (!Number.isFinite(weight) || weight < 100 || weight > 900) {
    weight = 400;
    for (const [pattern, candidate] of [[/black|heavy/i, 900], [/bold/i, 700], [/medium/i, 500], [/light/i, 300]]) {
      if (!pattern.test(fullName)) continue;
      weight = candidate;
      break;
    }
  }
  const angle = number(lib, descriptor?.lookup(key('ItalicAngle'))) ?? standard?.font.ItalicAngle ?? 0;
  const italic = angle !== 0 || /italic|oblique/i.test(fullName);
  const style = weight >= 600 ? (italic ? 'Bold Italic' : 'Bold') : (italic ? 'Italic' : 'Regular');
  const ascent = number(lib, descriptor?.lookup(key('Ascent'))) ?? standard?.font.Ascender;
  const descent = number(lib, descriptor?.lookup(key('Descent'))) ?? standard?.font.Descender;
  return { fullName: fullName || family, family, weight, italic, style,
    ascent: ascent > 0 && ascent <= 4000 ? ascent : undefined,
    descent: descent <= 0 && descent >= -4000 ? descent : undefined };
}

function getTrueType(lib, descriptor) {
  const bytes = streamBytes(lib, descriptor?.lookup(lib.PDFName.of('FontFile2')), fontProgramLimit);
  return bytes ? readTrueTypeGlyphs(bytes) : null;
}

function simpleFont(lib, font, descriptor, subtype, encoding, unicodeMap) {
  const key = lib.PDFName.of;
  const base = name(lib, font.lookup(key('BaseFont')));
  const recognized = Object.values(lib.StandardFonts).includes(base);
  const embedded = ['FontFile', 'FontFile2', 'FontFile3'].some((entry) => descriptor?.has(key(entry)));
  const standard = subtype === 'Type1' && recognized && !embedded ? lib.StandardFontEmbedder.for(base) : null;
  const symbolicStandard = base === 'Symbol' || base === 'ZapfDingbats';
  const standardKind = standard && (
    !encoding && symbolicStandard ? 'Symbolic' : !encoding ? 'StandardEncoding' : name(lib, encoding)
  );
  const standardMap = ['StandardEncoding', 'WinAnsiEncoding', 'Symbolic'].includes(standardKind)
    && (!symbolicStandard || standardKind === 'Symbolic') ? standardEncoding(standard, standardKind) : null;
  const winAnsi = name(lib, encoding) === 'WinAnsiEncoding' ? standardEncoding(lib.StandardFontEmbedder.for('Helvetica'), 'WinAnsiEncoding') : null;
  const mapping = unicodeMap ?? standardMap ?? winAnsi;
  const metrics = simpleWidths(lib, font, standardMap && ((code) => width(standard.font.getWidthOfGlyph(standardMap.get(code)?.[1]))));
  if (!mapping || !metrics) return null;
  const glyphs = subtype === 'TrueType' && getTrueType(lib, descriptor);
  if (glyphs?.canEdit === false) return null;
  const flags = number(lib, descriptor?.lookup(key('Flags'))) ?? 0;
  const hasGlyph = (code, text) => {
    if (standardMap) return standardMap.get(code)?.[0] === text;
    if (!glyphs) return false;
    const symbolic = (flags & 4) !== 0;
    const nonSymbolic = (flags & 32) !== 0;
    if (!encoding && symbolic && !nonSymbolic) return glyphs.hasSymbolCode(code);
    return nonSymbolic && !symbolic && winAnsi?.get(code)?.[0] === text && glyphs.hasUnicode(text.codePointAt(0));
  };
  return { standard, mapping, metrics, hasGlyph };
}

function identityFont(lib, descendent, descriptor, mapping) {
  const key = lib.PDFName.of;
  const subtype = name(lib, descendent.lookup(key('Subtype')));
  if (!['CIDFontType0', 'CIDFontType2'].includes(subtype)) return null;
  const metrics = cidWidths(lib, descendent);
  if (!mapping || !metrics) return null;
  const tt = subtype === 'CIDFontType2' ? getTrueType(lib, descriptor) : null;
  if (tt?.canEdit === false) return null;
  const gidMap = descendent.lookup(key('CIDToGIDMap'));
  const byIdentity = !gidMap || name(lib, gidMap) === 'Identity';
  const bytes = gidMap instanceof lib.PDFRawStream ? streamBytes(lib, gidMap, 2 * 65536) : null;
  const hasGlyph = (code) => {
    if (!tt) return false;
    const offset = code * 2;
    let gid = code;
    if (!byIdentity) {
      if (!bytes || offset + 1 >= bytes.length) return false;
      gid = bytes[offset] * 256 + bytes[offset + 1];
    }
    return gid > 0 && gid < tt.count;
  };
  return { mapping, metrics, hasGlyph };
}

function fontCodecFromDictionary(lib, font) {
  const key = lib.PDFName.of;
  const subtype = name(lib, font.lookup(key('Subtype')));
  const encoding = font.lookup(key('Encoding'));
  const composite = subtype === 'Type0';
  if (composite ? name(lib, encoding) !== 'Identity-H' : !['Type1', 'TrueType', 'MMType1'].includes(subtype)) return null;
  const descendants = composite ? font.lookup(key('DescendantFonts')) : null;
  if (composite && (!(descendants instanceof lib.PDFArray) || descendants.size() !== 1)) return null;
  const metricsFont = composite ? descendants.lookup(0) : font;
  if (!(metricsFont instanceof lib.PDFDict)) return null;
  const descriptor = metricsFont.lookup(key('FontDescriptor'));
  if (descriptor !== undefined && !(descriptor instanceof lib.PDFDict)) return null;
  const codeSize = composite ? 2 : 1;
  const cmap = font.lookup(key('ToUnicode'));
  const unicodeMap = cmap ? readToUnicode(lib, cmap, codeSize) : null;
  if (cmap && !unicodeMap) return null;
  const data = composite ? identityFont(lib, metricsFont, descriptor, unicodeMap)
    : simpleFont(lib, font, descriptor, subtype, encoding, unicodeMap);
  if (!data) return null;

  const glyphs = new Map();
  const inverse = new Map();
  for (const [code, value] of data.mapping) {
    const text = Array.isArray(value) ? value[0] : value;
    const glyphWidth = data.metrics(code);
    if (!text || /[\p{Cc}\p{Cf}]/u.test(text) || glyphWidth === null) continue;
    const glyph = Object.freeze({ text, code, width: glyphWidth, space: codeSize === 1 && code === 32 });
    glyphs.set(code, glyph);
    if ([...text].length === 1 && data.hasGlyph(code, text)) inverse.set(text, inverse.has(text) ? null : glyph);
  }
  if (!glyphs.size) return null;

  return {
    ...metadata(lib, font, descriptor, data.standard), codeSize,
    decode(bytes) {
      if (!(bytes instanceof Uint8Array) || bytes.length % codeSize || bytes.length > codeSize * runLimit) return null;
      const result = [];
      for (let i = 0; i < bytes.length; i += codeSize) {
        const glyph = glyphs.get(codeSize === 1 ? bytes[i] : bytes[i] * 256 + bytes[i + 1]);
        if (!glyph) return null;
        result.push(glyph);
      }
      return result;
    },
    encode(text) {
      if (typeof text !== 'string' || text.length > runLimit * 2) return null;
      const result = [];
      for (const character of text) {
        const glyph = inverse.get(character);
        if (!glyph || result.length >= runLimit) return null;
        result.push(glyph);
      }
      return result;
    },
  };
}

// Invalid, incomplete and unsupported PDF fonts are inspection failures.
// Decode mappings alone do not authorize writing new glyphs into a subset.
export function fontCodec(lib, font) {
  try {
    return font instanceof lib.PDFDict ? fontCodecFromDictionary(lib, font) : null;
  } catch {
    return null;
  }
}
