import { readCffGlyphs, readTrueTypeGlyphs } from './pdf-edit-font-glyphs.mjs';
import { characterCodes, readEncodingMap, readFontStream, readUnicodeMap } from './pdf-edit-cmap.mjs';

const fontProgramLimit = 12 * 1024 * 1024;
const runLimit = 4096;

function name(lib, object) {
  return object instanceof lib.PDFName ? object.decodeText() : undefined;
}

function number(lib, object) {
  return object instanceof lib.PDFNumber ? object.asNumber() : undefined;
}

function width(value) {
  return Number.isFinite(value) && value >= 0 && value <= 32768 ? value : null;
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

function simpleEncoding(lib, encoding, defaultName, embedder) {
  const key = lib.PDFName.of;
  const dictionary = encoding instanceof lib.PDFDict;
  const entry = dictionary ? encoding.lookup(key('BaseEncoding')) : encoding;
  if (entry && !(entry instanceof lib.PDFName)) return null;
  const base = name(lib, entry) ?? defaultName;
  if (base === 'Symbolic' && encoding) return null;
  const known = ['StandardEncoding', 'WinAnsiEncoding', 'Symbolic'].includes(base);
  const result = known ? standardEncoding(embedder, base) : null;
  if (!dictionary) return result;
  const differences = encoding.lookup(key('Differences'));
  if (!(differences instanceof lib.PDFArray) || differences.size() > 512 || base === 'Symbolic') return null;

  const names = new Map();
  for (const table of ['WinAnsiEncoding', 'StandardEncoding']) {
    for (const pair of standardEncoding(embedder, table).values()) {
      if (pair) names.set(pair[1], pair[0]);
    }
  }
  const mapped = result ?? new Map();
  const seen = new Set();
  let current = -1;
  for (let index = 0; index < differences.size(); index++) {
    const item = differences.lookup(index);
    if (item instanceof lib.PDFNumber) {
      current = item.asNumber();
      if (!Number.isInteger(current) || current < 0 || current > 255) return null;
      continue;
    }
    const glyph = name(lib, item);
    if (!glyph || current < 0 || current > 255 || seen.has(current)) return null;
    let value = names.get(glyph);
    const code = /^(?:uni([\dA-F]{4})|u([\dA-F]{4,6}))$/i.exec(glyph);
    if (!value && code) {
      const scalar = Number.parseInt(code[1] ?? code[2], 16);
      if (scalar <= 0x10ffff && (scalar < 0xd800 || scalar > 0xdfff)) value = String.fromCodePoint(scalar);
    }
    if (value) mapped.set(current, [value, glyph]);
    else mapped.delete(current);
    seen.add(current++);
  }
  return mapped.size ? mapped : null;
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
  const key = lib.PDFName.of;
  const sfnt = descriptor?.lookup(key('FontFile2'));
  const openType = descriptor?.lookup(key('FontFile3'));
  const alternate = name(lib, openType?.dict?.lookup(key('Subtype'))) === 'OpenType' ? openType : null;
  const bytes = readFontStream(lib, sfnt ?? alternate, fontProgramLimit);
  return bytes ? readTrueTypeGlyphs(bytes) : null;
}

function simpleFont(lib, font, descriptor, subtype, encoding, unicodeMap) {
  const key = lib.PDFName.of;
  const base = name(lib, font.lookup(key('BaseFont')));
  const recognized = Object.values(lib.StandardFonts).includes(base);
  const embedded = ['FontFile', 'FontFile2', 'FontFile3'].some((entry) => descriptor?.has(key(entry)));
  const standard = subtype === 'Type1' && recognized && !embedded ? lib.StandardFontEmbedder.for(base) : null;
  const symbolicStandard = base === 'Symbol' || base === 'ZapfDingbats';
  const standardMap = standard && (!symbolicStandard || !encoding)
    ? simpleEncoding(lib, encoding, symbolicStandard ? 'Symbolic' : 'StandardEncoding', standard) : null;
  const mappedEncoding = encoding && !symbolicStandard ? simpleEncoding(lib, encoding, null, lib.StandardFontEmbedder.for('Helvetica')) : null;
  const mapping = unicodeMap ?? standardMap ?? mappedEncoding;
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
    return nonSymbolic && !symbolic && mappedEncoding?.get(code)?.[0] === text
      && [...text].length === 1 && glyphs.hasUnicode(text.codePointAt(0));
  };
  return { standard, mapping, metrics, hasGlyph };
}

function compositeFont(lib, descendent, descriptor) {
  const key = lib.PDFName.of;
  const subtype = name(lib, descendent.lookup(key('Subtype')));
  if (!['CIDFontType0', 'CIDFontType2'].includes(subtype)) return null;
  const metrics = cidWidths(lib, descendent);
  if (!metrics) return null;
  if (subtype === 'CIDFontType0') {
    const cffStream = descriptor?.lookup(key('FontFile3'));
    const fontType = name(lib, cffStream?.dict?.lookup(key('Subtype')));
    const bytes = ['CIDFontType0C', 'OpenType'].includes(fontType) ? readFontStream(lib, cffStream, fontProgramLimit) : null;
    const cff = bytes ? readCffGlyphs(bytes) : null;
    if (cff?.canEdit === false) return null;
    return { metrics, hasGlyph: (cid) => cff?.hasCid(cid) ?? false };
  }
  const tt = getTrueType(lib, descriptor);
  if (tt?.canEdit === false) return null;
  const gidMap = descendent.lookup(key('CIDToGIDMap'));
  const byIdentity = !gidMap || name(lib, gidMap) === 'Identity';
  const bytes = gidMap instanceof lib.PDFRawStream ? readFontStream(lib, gidMap, 2 * 65536) : null;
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
  return { metrics, hasGlyph };
}

function inverseEncoding(glyphs) {
  const texts = new Map();
  for (const glyph of glyphs) texts.set(glyph.text, texts.has(glyph.text) ? null : glyph);
  const trie = new Map();
  for (const [text, glyph] of texts) {
    if (!glyph) continue;
    let node = trie;
    for (let index = 0; index < text.length; index++) {
      const unit = text[index];
      if (!node.has(unit)) node.set(unit, new Map());
      node = node.get(unit);
    }
    node.set('', glyph);
  }
  function* matches(text, offset) {
    let node = trie;
    for (let index = offset; index < text.length && node; index++) {
      node = node.get(text[index]);
      if (node?.has('')) yield node.get('');
    }
  }
  return { matches };
}

function fontCodecFromDictionary(lib, font) {
  const key = lib.PDFName.of;
  const subtype = name(lib, font.lookup(key('Subtype')));
  const encoding = font.lookup(key('Encoding'));
  const composite = subtype === 'Type0';
  if (!composite && !['Type1', 'TrueType', 'MMType1'].includes(subtype)) return null;
  const descendants = composite ? font.lookup(key('DescendantFonts')) : null;
  if (composite && (!(descendants instanceof lib.PDFArray) || descendants.size() !== 1)) return null;
  const metricsFont = composite ? descendants.lookup(0) : font;
  if (!(metricsFont instanceof lib.PDFDict)) return null;
  const descriptor = metricsFont.lookup(key('FontDescriptor'));
  if (descriptor !== undefined && !(descriptor instanceof lib.PDFDict)) return null;
  const codeMap = composite ? readEncodingMap(lib, encoding) : null;
  if (composite && !codeMap) return null;
  const codes = characterCodes(codeMap?.spaces ?? [{ size: 1, start: 0, end: 255 }]);
  if (!codes) return null;
  const cmap = font.lookup(key('ToUnicode'));
  const unicodeMap = cmap ? readUnicodeMap(lib, cmap) : null;
  if ((cmap || composite) && !unicodeMap) return null;
  const declared = unicodeMap?.spaces.length ? characterCodes(unicodeMap.spaces) : null;
  if (unicodeMap?.spaces.length && !declared) return null;
  if ([...(unicodeMap?.mapping.values() ?? [])].some(({ code, size }) => (
    !codes.includes(code, size) || (declared && !declared.includes(code, size))
  ))) return null;
  const simpleUnicode = !composite && unicodeMap ? new Map([...unicodeMap.mapping.values()].map(({ code, text }) => [code, text])) : null;
  const data = composite ? compositeFont(lib, metricsFont, descriptor)
    : simpleFont(lib, font, descriptor, subtype, encoding, simpleUnicode);
  if (!data) return null;

  const glyphs = Array.from({ length: 5 }, () => new Map());
  const writable = [];
  const mapping = composite ? unicodeMap.mapping.values() : [...data.mapping].map(([code, value]) => ({
    code, size: 1, text: Array.isArray(value) ? value[0] : value,
  }));
  for (const { code, size, text } of mapping) {
    const cid = composite ? codeMap.cid(code, size) : code;
    if (cid === null) continue;
    const glyphWidth = data.metrics(cid);
    if (!text || /[\p{Cc}\p{Cf}]/u.test(text) || glyphWidth === null) continue;
    const glyph = Object.freeze({ text, code, codeSize: size, width: glyphWidth, space: size === 1 && code === 32 });
    glyphs[size].set(code, glyph);
    if (data.hasGlyph(cid, text)) writable.push(glyph);
  }
  if (!glyphs.some((group) => group.size)) return null;
  const { matches } = inverseEncoding(writable);

  return {
    ...metadata(lib, font, descriptor, data.standard), codeSize: codes.codeSize,
    decode(bytes) {
      if (!(bytes instanceof Uint8Array) || bytes.length > runLimit * 4) return null;
      const result = [];
      for (let offset = 0; offset < bytes.length;) {
        const code = codes.read(bytes, offset);
        if (!code || result.length >= runLimit) return null;
        const glyph = glyphs[code.size].get(code.value);
        if (!glyph) return null;
        result.push(glyph);
        offset += code.size;
      }
      return result;
    },
    encodePrefix(text, offset = 0) {
      if (typeof text !== 'string' || !Number.isInteger(offset) || offset < 0 || offset >= text.length) return null;
      let longest = null;
      for (const glyph of matches(text, offset)) longest = glyph;
      return longest;
    },
    encode(text) {
      if (typeof text !== 'string' || text.length > runLimit * 2) return null;
      const lengths = new Uint16Array(text.length + 1);
      lengths.fill(runLimit + 1, 0, text.length);
      const best = [];
      // Minimize glyphs so native ligatures win over letter-by-letter output.
      // Find a full encoding even when the longest local ligature is a dead end.
      for (let offset = text.length - 1; offset >= 0; offset--) {
        for (const glyph of matches(text, offset)) {
          const length = 1 + lengths[offset + glyph.text.length];
          if (length > runLimit || length > lengths[offset]) continue;
          lengths[offset] = length;
          best[offset] = glyph;
        }
      }
      if (lengths[0] > runLimit) return null;
      const result = [];
      for (let offset = 0; offset < text.length;) {
        const glyph = best[offset];
        result.push(glyph);
        offset += glyph.text.length;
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
