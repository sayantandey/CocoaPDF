import { fontCodec } from './pdf-edit-font-codec.mjs';
import { sourceScriptText } from './pdf-shaped-text.mjs';
import { textOperations } from './pdf-text-edit-parser.mjs';

const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const MAX_RUNS = 700;
export const MAX_REPLACEMENT_CHARACTERS = 1024;
const noText = 'This page has no supported editable text. Existing text in images, forms or complex fonts may be unavailable.';
const unsupported = 'This page uses drawing instructions the experimental text editor cannot safely change.';
const identity = [1, 0, 0, 1, 0, 0];
const encoder = new TextEncoder();
const isolatedScript = /^(?:\p{Script=Latin}|\p{Script=Greek}|\p{Script=Cyrillic}|\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|[\uAC00-\uD7A3]|\p{Script=Common})$/u;
const standaloneText = (text) => !/[\p{M}\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)
  && [...text].every((character) => isolatedScript.test(character));
const tooComplex = () => { throw new Error('Unsupported PDF content stream'); };

export class PdfTextEditError extends Error {
  constructor(message, code, missing) {
    super(message);
    this.code = code;
    this.missing = missing;
  }
}

const styleNumbers = {
  dx: [-10000, 10000, 0], dy: [-10000, 10000, 0], size: [1, 600],
  tracking: [-100, 100], scale: [25, 400, 100], angle: [-360, 360, 0],
};

export function normalizeTextStyle(style, original) {
  if (style === undefined || style === null) return undefined;
  if (typeof style !== 'object' || Array.isArray(style)) throw new PdfTextEditError('Invalid text formatting.');
  const result = {};
  for (const [key, value] of Object.entries(style)) {
    if (Object.hasOwn(styleNumbers, key)) {
      const [min, max, defaultValue] = styleNumbers[key];
      if (!Number.isFinite(value) || value < min || value > max) {
        throw new PdfTextEditError(`The text formatting value for ${key} is outside its supported range.`);
      }
      if (value !== defaultValue && !(key === 'angle' && Math.abs(value) === 360)) result[key] = value;
    } else if (key === 'color') {
      if (typeof value !== 'string' || !/^#[\da-f]{6}$/i.test(value)) throw new PdfTextEditError('Choose a six-digit hex text color.');
      result.color = value.toLowerCase();
    } else if (key === 'fontOverride') {
      if (typeof value !== 'boolean') throw new PdfTextEditError('Choose whether to change the selected font.');
      if (value) result.fontOverride = true;
    } else if (key !== 'start' && key !== 'end') throw new PdfTextEditError('Unknown text formatting setting.');
  }
  if (Object.hasOwn(style, 'start') || Object.hasOwn(style, 'end')) {
    const { start, end } = style;
    if (typeof original !== 'string' || !Number.isInteger(start) || !Number.isInteger(end)
      || start < 0 || start >= end || end > original.length
      || /^[\uDC00-\uDFFF]/u.test(original.slice(start)) || /^[\uDC00-\uDFFF]/u.test(original.slice(end))) {
      throw new PdfTextEditError('Choose a valid range of original characters.');
    }
    if (Object.keys(result).length && (start || end !== original.length)) Object.assign(result, { start, end });
  }
  return Object.keys(result).length ? result : undefined;
}

function multiply([a, b, c, d, e, f], [g, h, i, j, k, l]) {
  return [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f];
}

function translate([a, b, c, d, e, f], x, y) {
  return [a, b, c, d, e + a * x + c * y, f + b * x + d * y];
}

function glyphAdvance(glyph, state) {
  return glyph.width + (state.characterSpace + (glyph.space ? state.wordSpace : 0)) * 1000 / state.size;
}

const resourceName = (token) => token.value.replace(/#([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

function resource(lib, resources, group, token) {
  if (token?.kind !== 'name') return undefined;
  const dict = resources?.lookup(lib.PDFName.of(group));
  return dict instanceof lib.PDFDict ? dict.lookup(lib.PDFName.of(resourceName(token))) : undefined;
}

function decodedBytes(lib, entry, limit) {
  if (!(entry instanceof lib.PDFStream)) return tooComplex();
  if (!(entry instanceof lib.PDFRawStream)) return entry.getUnencodedContents();

  // Grow from a small buffer. Requesting the entire limit up front makes
  // pdf-lib allocate that much for every stream, even for one-line pages.
  const stream = lib.decodePDFRawStream(entry);
  let length = 0;
  while (length <= limit) {
    const request = Math.min(16 * 1024, limit - length + 1);
    const chunk = stream.getBytes(request);
    length += chunk.length;
    if (chunk.length < request) break;
  }
  if (length > limit) return tooComplex();
  stream.reset();
  return length ? stream.getBytes(length) : new Uint8Array(0);
}

export function decodeStreams(lib, all) {
  if (all instanceof lib.PDFArray && all.size() > 512) return tooComplex();
  const entries = all instanceof lib.PDFArray ? all.asArray().map((_, index) => all.lookup(index)) : [all];
  let remaining = MAX_PAGE_BYTES;
  return entries.map((entry) => {
    const bytes = decodedBytes(lib, entry, remaining);
    remaining -= bytes.length;
    if (remaining < 0) tooComplex();
    return { entry, bytes };
  });
}

function readGlyphs(tokens, codec, state) {
  const glyphs = [];
  let advance = 0;
  for (const token of tokens) {
    if (token.kind === 'number') advance -= token.value;
    else {
      if (token.kind !== 'string') return null;
      const decoded = codec.decode(token.value);
      if (!decoded) return null;
      for (const glyph of decoded) {
        const width = glyphAdvance(glyph, state);
        glyphs.push({ ...glyph, start: advance, advance: width });
        advance += width;
      }
    }
  }
  if (!Number.isFinite(advance)) return null;
  return { glyphs, advance };
}

function pageBounds(page) {
  const crop = page.getCropBox();
  const media = page.getMediaBox();
  const clipped = [Math.max(media.x, crop.x), Math.max(media.y, crop.y),
    Math.min(media.x + media.width, crop.x + crop.width), Math.min(media.y + media.height, crop.y + crop.height)];
  return clipped[0] < clipped[2] && clipped[1] < clipped[3] ? clipped : [media.x, media.y, media.x + media.width, media.y + media.height];
}

function intersectBounds(left, right) {
  const bounds = [Math.max(left[0], right[0]), Math.max(left[1], right[1]), Math.min(left[2], right[2]), Math.min(left[3], right[3])];
  if (!bounds.every(Number.isFinite) || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) return null;
  return bounds;
}

function transformedBounds([a, b, c, d, e, f], [left, bottom, right, top]) {
  return [a * (a < 0 ? right : left) + c * (c < 0 ? top : bottom) + e,
    b * (b < 0 ? right : left) + d * (d < 0 ? top : bottom) + f,
    a * (a < 0 ? left : right) + c * (c < 0 ? bottom : top) + e,
    b * (b < 0 ? left : right) + d * (d < 0 ? bottom : top) + f];
}

function glyphBounds(matrix, codec, state, left, right) {
  const factor = state.size * state.scale / 1000;
  const ascent = (codec.ascent ?? 850) * state.size / 1000 + state.rise;
  const descent = (codec.descent ?? -220) * state.size / 1000 + state.rise;
  return transformedBounds(matrix, [left * factor, descent, right * factor, ascent]);
}

function pageRuns(lib, page) {
  const all = page.node.Contents();
  if (!all) return { streams: [], runs: [] };
  const streams = decodeStreams(lib, all);
  const resources = page.node.Resources();
  const fontCache = new Map();
  const graphics = [];
  const marks = [];
  const runs = [];
  const clip = pageBounds(page);
  const scaleEntry = page.node.lookup(lib.PDFName.of('UserUnit'));
  const userUnit = scaleEntry instanceof lib.PDFNumber ? scaleEntry.asNumber() : 1;
  let inspectGlyphs = 24000;
  let firstObjectRun = 0;
  let objectClips = false;
  let path = null;
  let masked = 0;
  let inText = false;
  let line = identity;
  let lineAdvance = 0;
  let positioned = false;
  let state = { ctm: identity, clip, textMask: false, font: null, size: 0, scale: 1,
    characterSpace: 0, wordSpace: 0, leading: 0, rise: 0, mode: 0, fill: '0 g', stroke: '0 G' };

  function setFont(token, size) {
    if (token?.kind !== 'name' || !(size > 0)) return tooComplex();
    if (!fontCache.has(token.value)) {
      const dict = resource(lib, resources, 'Font', token);
      let codec;
      try { codec = dict instanceof lib.PDFDict ? fontCodec(lib, dict) : null; } catch { codec = null; }
      fontCache.set(token.value, codec);
    }
    state = { ...state, font: { name: token.value, codec: fontCache.get(token.value) }, size };
  }

  function nextLine(x, y) {
    line = translate(line, x, y);
    lineAdvance = 0;
    positioned = true;
  }

  function beginMark(args) {
    const tag = args[0]?.value;
    const property = args[1];
    const entry = resource(lib, resources, 'Properties', property);
    const mask = ['Artifact', 'OC', 'ReversedChars'].includes(tag)
      || (property?.kind === 'dict' && property.value.some((item) => item.kind === 'name'
        && ['ActualText', 'Alt'].includes(resourceName(item))))
      || (entry instanceof lib.PDFDict && (entry.has(lib.PDFName.of('ActualText')) || entry.has(lib.PDFName.of('Alt'))));
    marks.push(mask);
    if (mask) masked++;
    if (marks.length > 128) tooComplex();
  }

  function show(instruction, stream, tokens, prefix = '') {
    if (!inText) return;
    if (state.mode >= 4) objectClips = true;
    const codec = state.font?.codec;
    const text = codec && state.scale > 0 && tokens ? readGlyphs(tokens, codec, state) : null;
    if (!text) {
      positioned = false;
      return;
    }
    const decoded = text.glyphs.map((glyph) => glyph.text).join('');
    const content = standaloneText(decoded) ? decoded : sourceScriptText(decoded);
    if (runs.length < MAX_RUNS && !masked && positioned && state.mode >= 0 && state.mode <= 2
        && content?.trim() && [...content].length <= MAX_REPLACEMENT_CHARACTERS && text.advance > 0) {
      const visible = state.clip ?? clip;
      const matrix = multiply(state.ctm, translate(line, lineAdvance, 0));
      const min = Math.min(0, ...text.glyphs.map((glyph) => glyph.start));
      const max = Math.max(0, ...text.glyphs.map((glyph) => glyph.start + glyph.width));
      const bounds = intersectBounds(glyphBounds(matrix, codec, state, min, max), visible);
      if (bounds) {
        let offset = 0;
        const glyphs = decoded === content && inspectGlyphs >= text.glyphs.length ? text.glyphs.map((glyph) => {
          const start = offset;
          offset += glyph.text.length;
          return { start, end: offset, bounds: intersectBounds(glyphBounds(matrix, codec, state, glyph.start, glyph.start + glyph.width), visible) };
        }) : [];
        inspectGlyphs -= glyphs.length;
        const size = state.size * Math.hypot(matrix[2], matrix[3]) * userUnit;
        const details = { id: `${stream}:${instruction.start}`, text: content, fontName: codec.fullName,
          fontFamily: codec.family, fontStyle: codec.style, fontWeight: codec.weight, fontItalic: codec.italic,
          size: Number.isFinite(size) && size > 0 ? size : undefined, glyphs, bounds, editable: true };
        runs.push({ ...text, codec, state, stream, prefix, instruction, details, lineAdvance, line, clip: visible, userUnit });
      }
    }
    lineAdvance += text.advance * state.size * state.scale / 1000;
  }

  for (const [stream, { bytes }] of streams.entries()) {
    for (const instruction of textOperations(bytes)) {
      const { op, args } = instruction;
      const values = (length) => {
        if (args.length !== length || !args.every((arg) => arg.kind === 'number')) return tooComplex();
        return args.map(({ value }) => value);
      };
      switch (op) {
        case 'q':
          graphics.push(state);
          if (graphics.length > 128) tooComplex();
          break;
        case 'Q': state = graphics.pop() ?? tooComplex(); break;
        case 'cm': state = { ...state, ctm: multiply(state.ctm, values(6)) }; break;
        case 'g': case 'rg': case 'k': case 'G': case 'RG': case 'K': {
          const key = op === op.toLowerCase() ? 'fill' : 'stroke';
          const count = { g: 1, rg: 3, k: 4 }[op.toLowerCase()];
          state = { ...state, [key]: `${values(count).map(pdfNumber).join(' ')} ${op}` };
          break;
        }
        case 'cs': case 'sc': case 'scn': state = { ...state, fill: null }; break;
        case 'CS': case 'SC': case 'SCN': state = { ...state, stroke: null }; break;
        case 'gs': {
          const gs = resource(lib, resources, 'ExtGState', args[0]);
          if (!(gs instanceof lib.PDFDict) || gs.has(lib.PDFName.of('Font'))) state = { ...state, font: null };
          if (gs instanceof lib.PDFDict && gs.has(lib.PDFName.of('SMask'))) {
            state = { ...state, textMask: gs.lookup(lib.PDFName.of('SMask')) !== lib.PDFName.of('None') };
          }
          break;
        }
        case 're': {
          const [x, y, width, height] = values(4);
          const [a, b, c, d] = state.ctm;
          path = path === null && ((!b && !c) || (!a && !d)) ? transformedBounds(state.ctm, [
            Math.min(x, x + width), Math.min(y, y + height), Math.max(x, x + width), Math.max(y, y + height),
          ]) : false;
          break;
        }
        case 'm': case 'l': case 'c': case 'v': case 'y': case 'h': path = false; break;
        case 'W': case 'W*': state = { ...state, clip: state.clip && path ? intersectBounds(state.clip, path) : null }; break;
        case 'S': case 's': case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*': case 'n':
          path = null;
          break;
        case 'BT':
          if (inText) for (const run of runs.slice(firstObjectRun)) run.styleBlocked = true;
          firstObjectRun = runs.length;
          objectClips = false;
          inText = true;
          line = identity;
          lineAdvance = 0;
          positioned = true;
          break;
        case 'ET':
          if (objectClips) {
            for (const run of runs.slice(firstObjectRun)) run.styleBlocked = true;
            state = { ...state, clip: null };
          }
          inText = false;
          break;
        case 'Tf': setFont(args[0], args[1]?.kind === 'number' ? args[1].value : undefined); break;
        case 'Tc': state = { ...state, characterSpace: values(1)[0] }; break;
        case 'Tw': state = { ...state, wordSpace: values(1)[0] }; break;
        case 'Tz': state = { ...state, scale: values(1)[0] / 100 }; break;
        case 'Tr': state = { ...state, mode: values(1)[0] }; break;
        case 'Ts': state = { ...state, rise: values(1)[0] }; break;
        case 'TL': state = { ...state, leading: values(1)[0] }; break;
        case 'Tm': line = values(6); lineAdvance = 0; positioned = true; break;
        case 'Td': nextLine(...values(2)); break;
        case 'TD': {
          const [x, y] = values(2);
          state = { ...state, leading: -y };
          nextLine(x, y);
          break;
        }
        case 'T*': nextLine(0, -state.leading); break;
        case 'BMC': case 'BDC': beginMark(args); break;
        case 'EMC':
          if (marks.pop()) masked--;
          break;
        case 'Tj': show(instruction, stream, args.length === 1 ? args : null); break;
        case 'TJ': show(instruction, stream, args.length === 1 && args[0].kind === 'array' ? args[0].value : null); break;
        case "'":
          nextLine(0, -state.leading);
          show(instruction, stream, args.length === 1 ? args : null, 'T*');
          break;
        case '"': {
          if (args.length !== 3 || !args.slice(0, 2).every((arg) => arg.kind === 'number')) return tooComplex();
          const [wordSpace, characterSpace] = args.map(({ value }) => value);
          state = { ...state, wordSpace, characterSpace };
          nextLine(0, -state.leading);
          show(instruction, stream, args.slice(2), `${pdfNumber(wordSpace)} Tw ${pdfNumber(characterSpace)} Tc T*`);
          break;
        }
        default: break;
      }
    }
  }
  if (inText) for (const run of runs.slice(firstObjectRun)) run.styleBlocked = true;
  return { runs, streams, all, resources };
}

export function inspectPageTextRuns(lib, page) {
  try {
    const { runs } = pageRuns(lib, page);
    return runs.length ? { runs: runs.map(({ details }) => details) } : { runs: [], message: noText };
  } catch {
    return { runs: [], message: unsupported };
  }
}

function pdfNumber(value) {
  if (!Number.isFinite(value) || Math.abs(value) > 1e10) return tooComplex();
  return value.toFixed(12).replace(/\.?0+$/, '');
}

function hexCode(code, size) {
  return code.toString(16).padStart(size * 2, '0').toUpperCase();
}

// Move and paint with TJ rather than Td. TJ preserves the text line matrix,
// which the untouched T*, Td, ' and " operators use to position later lines.
function showAtOriginalPositions(glyphs, origin, end, codeSize) {
  let position = origin;
  let hex = '';
  const items = [];
  function flush() {
    if (hex) items.push(`<${hex}>`);
    hex = '';
  }
  function move(to) {
    if (Math.abs(position - to) < 1e-7) return;
    flush();
    items.push(pdfNumber(position - to));
    position = to;
  }
  for (const glyph of glyphs) {
    move(glyph.start);
    hex += hexCode(glyph.code, glyph.codeSize ?? codeSize);
    position += glyph.advance;
  }
  move(end);
  flush();
  return items.length ? `[${items.join(' ')}] TJ` : '';
}

function validateReplacement(replacement) {
  const { id, original, text } = replacement ?? {};
  if (typeof id !== 'string' || !/^\d+:\d+$/.test(id) || typeof original !== 'string' || typeof text !== 'string'
      || [...text].length > MAX_REPLACEMENT_CHARACTERS || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) {
    throw new PdfTextEditError(`Enter one line of up to ${MAX_REPLACEMENT_CHARACTERS} characters.`);
  }
  return text;
}

function textDifference(glyphs, text) {
  let first = 0;
  let last = glyphs.length;
  let middle = text;
  while (first < last && middle.startsWith(glyphs[first].text)) {
    middle = middle.slice(glyphs[first].text.length);
    first++;
  }
  while (last > first && middle.endsWith(glyphs[last - 1].text)) {
    last--;
    middle = middle.slice(0, -glyphs[last].text.length);
  }
  return { first, last, middle };
}

// Divide a TJ operand at large positioning jumps. Two columns can share a
// single text operator, but the empty gutter is never extra room for an edit.
function hasGap(glyphs, index) {
  if (index <= 0 || index >= glyphs.length) return false;
  const previous = glyphs[index - 1];
  return Math.abs(glyphs[index].start - previous.start - previous.advance) > 500;
}

function fitScales(advance, available, verticalLimit = 1) {
  if (!Number.isFinite(advance) || advance < 0 || available < 0 || (advance && available === 0)) {
    throw new PdfTextEditError('The source spacing cannot be fitted safely.');
  }
  // Moderate reductions preserve the source point size. For longer text,
  // reduce the font size as well, limiting distortion of the glyphs.
  const scaleX = Math.min(1, verticalLimit, advance ? available / advance : 1);
  const scaleY = Math.min(1, verticalLimit, Math.max(0.55, scaleX / 0.82));
  if (scaleX < 0.40 || scaleY < 0.55) {
    throw new PdfTextEditError('The replacement is too wide or tall to keep readable in this space. Shorten it or choose a different font.', 'TEXT_TOO_WIDE');
  }
  return { scaleX, scaleY };
}

function fitSpan(run, first, last, middle, encoded) {
  const { glyphs, codec, advance } = run;
  const position = (index) => glyphs[index]?.start ?? advance;
  const word = (index) => /^\S/u.test(glyphs[index]?.text ?? '');
  const keep = (index, nextKept) => {
    const glyph = glyphs[index];
    const spacing = nextKept ? position(index + 1) - glyph.start - glyph.advance : 0;
    return { font: null, hex: hexCode(glyph.code, glyph.codeSize ?? codec.codeSize),
      advance: glyph.advance, width: glyph.width, spacing };
  };
  // Word and character spacing move the cursor even after the last glyph.
  // Fit to the painted extent, then restore the cursor by its full advance.
  const width = () => {
    let cursor = 0;
    let right = 0;
    for (const item of encoded) {
      if (cursor < -1e-7) throw new PdfTextEditError('The source spacing cannot be fitted safely.');
      right = Math.max(right, cursor + item.width);
      cursor += item.advance + (item.spacing ?? 0);
    }
    return right;
  };
  const space = () => last === first ? 0 : glyphs[last - 1].start + glyphs[last - 1].width - position(first);
  const insertion = first === last;
  const followsWord = /\S$/u.test(middle || glyphs[first - 1]?.text || '');
  const extendRight = (end) => {
    while (last < end) {
      encoded.push(keep(last, last + 1 < end));
      last++;
    }
  };
  const extendLeft = (start) => {
    const kept = [];
    for (let i = start; i < first; i++) kept.push(keep(i, i + 1 < first));
    encoded.unshift(...kept);
    first = start;
  };
  // A short edit in the middle of a word must not leave a phantom space.
  // For insertions, first try fitting just the affected word.
  if ((followsWord && space() - width() > 10) || insertion || width() * 0.72 > space()) {
    let end = last;
    while (word(end) && !hasGap(glyphs, end)) end++;
    extendRight(end);
  }
  if (width() * 0.72 > space()) {
    let start = first;
    while (start > 0 && word(start - 1) && !hasGap(glyphs, start)) start--;
    extendLeft(start);
  }
  if (width() * 0.72 > space()) {
    // If one word would become too condensed, scale the continuous selection
    // uniformly. Preserve kerning within the unmodified prefix and suffix.
    let start = first;
    let end = last;
    while (start > 0 && !hasGap(glyphs, start)) start--;
    while (end < glyphs.length && !hasGap(glyphs, end)) end++;
    extendLeft(start);
    extendRight(end);
  }
  for (let index = first + 1; index < last; index++) {
    if (hasGap(glyphs, index)) throw new PdfTextEditError('Edit one group of text at a time to preserve the gap between columns.');
  }
  const naturalWidth = encoded.reduce((sum, item) => sum + item.advance + (item.spacing ?? 0), 0);
  return { first, last, left: position(first), naturalWidth, ...fitScales(width(), space()) };
}

function missingGlyphs(codec, text, force) {
  const missing = new Set();
  for (let offset = 0; offset < text.length;) {
    const character = String.fromCodePoint(text.codePointAt(offset));
    const glyph = force ? null : codec.encodePrefix(text, offset);
    if (!glyph) missing.add(character);
    offset += glyph?.text.length ?? character.length;
  }
  return [...missing].join('');
}

async function encodeText(run, middle, fontId, pageFont, getFallbackFont, force = false) {
  const { codec, state } = run;
  const original = (glyph) => ({
    font: null,
    hex: hexCode(glyph.code, glyph.codeSize ?? codec.codeSize),
    width: glyph.width,
    space: glyph.space,
    advance: glyphAdvance(glyph, state),
  });
  const native = force ? null : codec.encode(middle);
  if (native) return native.map(original);
  if (middle && (!fontId || !getFallbackFont)) {
    const message = force ? 'Choose an embeddable font for the selected text.' : 'The original font cannot draw one or more replacement characters.';
    throw new PdfTextEditError(message, 'FONT_REQUIRED', missingGlyphs(codec, middle, force));
  }

  let fallback;
  let fallbackCharacters;
  let ascent;
  let descent;
  const encoded = [];
  for (let offset = 0; offset < middle.length;) {
    const character = String.fromCodePoint(middle.codePointAt(offset));
    const glyph = force ? null : codec.encodePrefix(middle, offset);
    if (glyph) {
      encoded.push(original(glyph));
      offset += glyph.text.length;
      continue;
    }
    if (!fallback) {
      fallback = await getFallbackFont(fontId, run.details);
      if (!fallback) throw new PdfTextEditError('The chosen font is unavailable.', 'FONT_UNAVAILABLE', missingGlyphs(codec, middle, force));
      fallbackCharacters = new Set(fallback.getCharacterSet());
      ascent = fallback.heightAtSize(1000, { descender: false });
      descent = ascent - fallback.heightAtSize(1000);
    }
    if (!fallbackCharacters.has(character.codePointAt(0)) || fallback.glyphCountOfText(character) !== 1) {
      throw new PdfTextEditError('The chosen font cannot draw one or more replacement characters.', 'FONT_REQUIRED', missingGlyphs(codec, middle, force));
    }
    const hex = fallback.encodeText(character).asString();
    const metrics = { width: fallback.widthOfTextAtSize(character, 1000), space: hex === '20' };
    encoded.push({ font: pageFont(fallback), hex, width: metrics.width, space: metrics.space,
      advance: glyphAdvance(metrics, state), ascent, descent });
    offset += character.length;
  }
  return encoded;
}

async function shapeSelected(shapeText, fontId, text) {
  if (!fontId || !shapeText) {
    throw new PdfTextEditError('Select an embeddable font for contextual shaping and combining marks.', 'FONT_REQUIRED', text);
  }
  try { return await shapeText(fontId, text); } catch (error) {
    if (error?.code === 'FONT_REQUIRED') error.missing = text;
    throw error;
  }
}

async function replacementOperators(run, replacement, pageFont, { getFallbackFont, shapeText }) {
  const { codec, glyphs, state, advance, prefix } = run;
  const { text, fontId } = replacement;
  // A shaped source can map multiple code points to a single cluster. Never
  // split it by comparing an arbitrary prefix or suffix with the replacement.
  const diff = standaloneText(run.details.text)
    ? textDifference(glyphs, text)
    : { first: 0, last: glyphs.length, middle: text };
  if (!standaloneText(text)) {
    return shapedOperators(run, diff, fontId, pageFont, shapeText);
  }
  const encoded = await encodeText(run, diff.middle, fontId, pageFont, getFallbackFont);
  const { first, last, left, naturalWidth, scaleX, scaleY } = fitSpan(run, diff.first, diff.last, diff.middle, encoded);
  const lines = [prefix, showAtOriginalPositions(glyphs.slice(0, first), 0, left, codec.codeSize)];
  const originalFont = '/' + state.font.name;
  let font = originalFont;
  let hex = '';
  function flush() {
    if (hex) lines.push('<' + hex + '> Tj');
    hex = '';
  }
  const fitSize = state.size * scaleY;
  if (scaleY !== 1) {
    lines.push(originalFont + ' ' + pdfNumber(fitSize) + ' Tf');
    if (state.characterSpace) lines.push(pdfNumber(state.characterSpace * scaleY) + ' Tc');
    if (state.wordSpace) lines.push(pdfNumber(state.wordSpace * scaleY) + ' Tw');
  }
  if (scaleX !== scaleY) lines.push(pdfNumber(state.scale * scaleX / scaleY * 100) + ' Tz');
  for (const item of encoded) {
    const name = item.font ?? originalFont;
    if (name !== font) {
      flush();
      font = name;
      lines.push(font + ' ' + pdfNumber(fitSize) + ' Tf');
    }
    hex += item.hex;
    if (Math.abs(item.spacing ?? 0) >= 1e-7) {
      flush();
      lines.push('[' + pdfNumber(-item.spacing) + '] TJ');
    }
  }
  flush();
  if (font !== originalFont || scaleY !== 1) lines.push(originalFont + ' ' + pdfNumber(state.size) + ' Tf');
  if (scaleY !== 1 && state.characterSpace) lines.push(pdfNumber(state.characterSpace) + ' Tc');
  if (scaleY !== 1 && state.wordSpace) lines.push(pdfNumber(state.wordSpace) + ' Tw');
  if (scaleX !== scaleY) lines.push(pdfNumber(state.scale * 100) + ' Tz');
  lines.push(showAtOriginalPositions(glyphs.slice(last), left + naturalWidth * scaleX, advance, codec.codeSize));
  return { output: '\n' + lines.filter(Boolean).join('\n') + '\n', scaleX, scaleY, shaped: false };
}

async function shapedOperators(run, { first, last, middle }, fontId, pageFont, shapeText) {
  const { codec, glyphs, state, advance, prefix } = run;
  // Include the complete word for contextual forms, while retaining the
  // original font and exact positions of words on either side of the edit.
  while (first > 0 && /\S$/u.test(glyphs[first - 1].text) && !hasGap(glyphs, first)) {
    middle = glyphs[--first].text + middle;
  }
  while (last < glyphs.length && /^\S/u.test(glyphs[last].text) && !hasGap(glyphs, last)) {
    middle += glyphs[last++].text;
  }
  if (first === last) throw new PdfTextEditError('Select a word with room for the shaped replacement.');
  for (let index = first + 1; index < last; index++) {
    if (hasGap(glyphs, index)) throw new PdfTextEditError('Choose a continuous text run for contextual shaping.');
  }
  const shaped = await shapeSelected(shapeText, fontId, middle);
  const left = glyphs[first].start;
  const tail = glyphs[last - 1];
  const available = tail.start + tail.width - left;
  // Joined letters and marks can extend outside the font advance or below
  // the source baseline. Fit the ink, moving the baseline only as far as
  // needed to keep the marks inside the original line box.
  const ascent = codec.ascent ?? 850;
  const descent = codec.descent ?? -220;
  const verticalLimit = (ascent - descent) / (shaped.ascent - shaped.descent);
  const extent = Math.max(shaped.advance, shaped.inkRight) - shaped.inkLeft;
  const { scaleX, scaleY } = fitScales(extent, available, verticalLimit);
  const offset = Math.max(descent - shaped.descent * scaleY, Math.min(0, ascent - shaped.ascent * scaleY));
  const shift = offset * state.size / 1000;
  const start = left - shaped.inkLeft * scaleX;
  const size = state.size * scaleY;
  const lines = [prefix, showAtOriginalPositions(glyphs.slice(0, first), 0, shift ? left : start, codec.codeSize)];
  // Font metrics can force a baseline adjustment. Text rise (Ts) would mark
  // the entire word as a superscript or subscript on conversion. Move the
  // line temporarily instead. Td resets the cursor to the line origin, so
  // include all prior text advances, even those in other fonts and sizes.
  const lineOrigin = -run.lineAdvance * 1000 / (state.size * state.scale);
  if (shift) {
    lines.push('0 ' + pdfNumber(shift) + ' Td');
    lines.push(showAtOriginalPositions([], lineOrigin, start, codec.codeSize));
  }
  // Shaping supplies its own advances and mark offsets. Restore every text
  // state parameter before compensating for the cursor at the end of the run.
  if (state.characterSpace) lines.push('0 Tc');
  if (state.wordSpace) lines.push('0 Tw');
  if (scaleX !== scaleY) lines.push(pdfNumber(state.scale * scaleX / scaleY * 100) + ' Tz');
  lines.push(pageFont(shaped.font) + ' ' + pdfNumber(size) + ' Tf');
  lines.push(shaped.operators({ size, rise: state.rise }));
  lines.push('/' + state.font.name + ' ' + pdfNumber(state.size) + ' Tf');
  if (state.characterSpace) lines.push(pdfNumber(state.characterSpace) + ' Tc');
  if (state.wordSpace) lines.push(pdfNumber(state.wordSpace) + ' Tw');
  if (scaleX !== scaleY) lines.push(pdfNumber(state.scale * 100) + ' Tz');
  if (shift) lines.push('0 ' + pdfNumber(-shift) + ' Td');
  const cursor = shift ? lineOrigin : start + shaped.advance * scaleX;
  lines.push(showAtOriginalPositions(glyphs.slice(last), cursor, advance, codec.codeSize));
  return { output: '\n' + lines.filter(Boolean).join('\n') + '\n', scaleX, scaleY, shaped: true };
}

function styledSpan(run, style, text) {
  const { glyphs, details } = run;
  if (style.start === undefined) return { first: 0, last: glyphs.length, middle: text, source: details.text };
  const { start, end } = style;
  if (details.text !== glyphs.map((glyph) => glyph.text).join('')) {
    throw new PdfTextEditError('Select the whole shaped run to keep its character clusters together.');
  }
  const prefix = details.text.slice(0, start);
  const suffix = details.text.slice(end);
  if (!text.startsWith(prefix) || !text.endsWith(suffix) || text.length < prefix.length + suffix.length) {
    throw new PdfTextEditError('Keep the text outside the formatted character range unchanged.');
  }
  const boundaries = [0];
  for (const glyph of glyphs) boundaries.push(boundaries.at(-1) + glyph.text.length);
  const first = boundaries.indexOf(start);
  const last = boundaries.indexOf(end);
  if (first < 0 || last < 0) throw new PdfTextEditError('Keep each ligature or shaped glyph cluster together.');
  return { first, last, middle: text.slice(prefix.length, text.length - suffix.length), source: details.text.slice(start, end) };
}

function inverse([a, b, c, d, e, f]) {
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-9) return null;
  return [d, -b, -c, a, c * f - d * e, b * e - a * f].map((value) => value / determinant);
}

function inside(outer, inner, tolerance = 0.05) {
  return inner[0] >= outer[0] - tolerance && inner[1] >= outer[1] - tolerance
    && inner[2] <= outer[2] + tolerance && inner[3] <= outer[3] + tolerance;
}

function checkFootprint(run, { first, last }, bounds, sourceBounds, runs, placed) {
  if (!bounds.every(Number.isFinite) || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) {
    throw new PdfTextEditError('The formatted text has invalid bounds.');
  }
  if (!inside(run.clip, bounds) && !inside(sourceBounds, bounds)) {
    throw new PdfTextEditError('The formatted text would extend outside the visible page.', 'TEXT_STYLE_BOUNDS');
  }
  if ((!run.state.clip || run.state.textMask) && !inside(sourceBounds, bounds)) {
    throw new PdfTextEditError('This clipping or masking shape cannot be safely expanded beyond the original text.', 'TEXT_STYLE_BOUNDS');
  }
  const overlapping = (other) => {
    const overlap = other && intersectBounds(bounds, other);
    return overlap && overlap[2] - overlap[0] > 0.05 && overlap[3] - overlap[1] > 0.05 && !inside(sourceBounds, overlap);
  };
  if (inside(sourceBounds, bounds)) return;
  const matrix = multiply(run.state.ctm, translate(run.line, run.lineAdvance, 0));
  for (const [index, glyph] of run.glyphs.entries()) {
    if ((index < first || index >= last) && glyph.text.trim()
        && overlapping(glyphBounds(matrix, run.codec, run.state, glyph.start, glyph.start + glyph.width))) {
      throw new PdfTextEditError('The formatted text would overlap an unchanged character.', 'TEXT_STYLE_BOUNDS');
    }
  }
  for (const other of runs) {
    if (other === run || !overlapping(other.details.bounds)) continue;
    if (!other.details.glyphs.length || other.details.glyphs.some(({ bounds }, index) => other.glyphs[index].text.trim() && overlapping(bounds))) {
      throw new PdfTextEditError('The formatted text would overlap nearby text.', 'TEXT_STYLE_BOUNDS');
    }
  }
  if (placed.some(overlapping)) throw new PdfTextEditError('The formatted text would overlap another positioned edit.', 'TEXT_STYLE_BOUNDS');
}

function showStyledGlyphs(lines, encoded, originalFont, size) {
  let current = originalFont;
  let hex = '';
  function flush() {
    if (hex) lines.push(`<${hex}> Tj`);
    hex = '';
  }
  for (const glyph of encoded) {
    const font = glyph.font ?? originalFont;
    if (font !== current) {
      flush();
      lines.push(`${font} ${pdfNumber(size)} Tf`);
      current = font;
    }
    hex += glyph.hex;
    if (Math.abs(glyph.spacing ?? 0) >= 1e-7) {
      flush();
      lines.push(`[${pdfNumber(-glyph.spacing)}] TJ`);
    }
  }
  flush();
}

const rgbFor = (color) => color.slice(1).match(/../g).map((hex) => pdfNumber(Number.parseInt(hex, 16) / 255)).join(' ');

function recolorOperators(run, { first, last }, color, bounds) {
  const { codec, glyphs, state, prefix, advance } = run;
  const start = glyphs[first].start;
  const end = glyphs[last]?.start ?? advance;
  const rgb = rgbFor(color);
  const lines = [prefix, showAtOriginalPositions(glyphs.slice(0, first), 0, start, codec.codeSize)];
  if (state.mode !== 1) lines.push(`${rgb} rg`);
  if (state.mode !== 0) lines.push(`${rgb} RG`);
  lines.push(showAtOriginalPositions(glyphs.slice(first, last), start, end, codec.codeSize));
  if (state.mode !== 1) lines.push(state.fill);
  if (state.mode !== 0) lines.push(state.stroke);
  lines.push(showAtOriginalPositions(glyphs.slice(last), end, advance, codec.codeSize));
  return { output: '\n' + lines.filter(Boolean).join('\n') + '\n', scaleX: 1, scaleY: 1,
    shaped: false, bounds: intersectBounds(bounds, run.clip), size: run.details.size };
}

async function styledOperators(run, replacement, pageFont, { getFallbackFont, shapeText }, runs, placed) {
  if (run.styleBlocked) throw new PdfTextEditError('This text belongs to a clipping path and cannot be formatted safely.');
  const { style, text, fontId } = replacement;
  const { codec, glyphs, state, prefix, advance, line, lineAdvance, userUnit } = run;
  const span = styledSpan(run, style, text);
  const { first, last, middle, source } = span;
  const selected = glyphs.slice(first, last);
  const left = selected[0].start;
  if (selected.some((_, index) => index && hasGap(glyphs, first + index))) {
    throw new PdfTextEditError('Choose a continuous text group so formatting preserves the gap between columns.');
  }
  if (!middle) {
    const lines = [prefix, showAtOriginalPositions(glyphs.slice(0, first).concat(glyphs.slice(last)), 0, advance, codec.codeSize)];
    return { output: '\n' + lines.filter(Boolean).join('\n') + '\n', scaleX: 1, scaleY: 1, shaped: false, bounds: null };
  }

  const originalMatrix = multiply(state.ctm, translate(line, lineAdvance, 0));
  const scaleFactor = state.size * state.scale / 1000;
  const pageMatrix = translate(originalMatrix, left * scaleFactor, 0);
  const xUnits = Math.hypot(pageMatrix[0], pageMatrix[1]) * userUnit;
  const yUnits = Math.hypot(pageMatrix[2], pageMatrix[3]) * userUnit;
  const untransform = inverse(state.ctm);
  if (![xUnits, yUnits].every((value) => Number.isFinite(value) && value > 0.00001) || !untransform || !inverse(pageMatrix)) {
    throw new PdfTextEditError('This text has a transform that cannot be formatted safely.');
  }
  const radians = (style.angle ?? 0) * Math.PI / 180;
  const [a, b, c, d] = multiply([Math.cos(radians), Math.sin(radians), -Math.sin(radians), Math.cos(radians), 0, 0], pageMatrix);
  let transformed = [a, b, c, d, pageMatrix[4] + (style.dx ?? 0) / userUnit, pageMatrix[5] + (style.dy ?? 0) / userUnit];
  const sourceMin = Math.min(...selected.map((glyph) => glyph.start));
  const sourceMax = Math.max(...selected.map((glyph) => glyph.start + glyph.width));
  const sourceBounds = glyphBounds(originalMatrix, codec, state, sourceMin, sourceMax);
  const keep = middle === source && !style.fontOverride;
  if (keep && style.color && Object.keys(style).every((key) => ['color', 'start', 'end'].includes(key))
    && (state.mode === 1 || state.fill) && (state.mode === 0 || state.stroke)) {
    return recolorOperators(run, span, style.color, sourceBounds);
  }
  const shaped = !keep && !standaloneText(middle) ? await shapeSelected(shapeText, fontId, middle) : null;
  if (shaped && style.tracking !== undefined) throw new PdfTextEditError('Letter spacing cannot be adjusted across shaped glyph clusters.');
  const encoded = shaped ? [] : keep ? selected.map((glyph, index) => ({
    hex: hexCode(glyph.code, glyph.codeSize ?? codec.codeSize), width: glyph.width, space: glyph.space,
    spacing: index + 1 < selected.length ? selected[index + 1].start - glyph.start - glyph.advance : 0,
  })) : await encodeText(run, middle, fontId, pageFont, getFallbackFont, style.fontOverride);

  let size = style.size === undefined ? state.size : style.size / yUnits;
  let scale = state.scale * (style.scale ?? 100) / 100;
  let characterSpace = shaped ? 0 : style.tracking === undefined ? state.characterSpace * size / state.size : style.tracking / (xUnits * scale);
  let wordSpace = shaped ? 0 : state.wordSpace * size / state.size;
  const ascent = shaped?.ascent ?? Math.max(...encoded.map((glyph) => glyph.ascent ?? codec.ascent ?? 850));
  const descent = shaped?.descent ?? Math.min(...encoded.map((glyph) => glyph.descent ?? codec.descent ?? -220));

  function extent() {
    const factor = size * scale / 1000;
    if (shaped) return [shaped.inkLeft * factor, shaped.inkRight * factor];
    let x = 0;
    let min = 0;
    let max = 0;
    for (const glyph of encoded) {
      min = Math.min(min, x);
      max = Math.max(max, x + glyph.width * factor);
      const step = (glyph.width + (glyph.spacing ?? 0)) * factor + (characterSpace + (glyph.space ? wordSpace : 0)) * scale;
      if (step < -0.05 && style.tracking !== undefined) throw new PdfTextEditError('Use less negative letter spacing so characters stay in order.');
      x += step;
    }
    return [min, max];
  }

  const positioned = ['dx', 'dy', 'size', 'scale', 'angle', 'tracking'].some((key) => style[key] !== undefined);
  if (!positioned && !keep) {
    const [low, high] = extent();
    const fit = fitScales(high - low, (sourceMax - left) * scaleFactor,
      ((codec.ascent ?? 850) - (codec.descent ?? -220)) / (ascent - descent));
    size *= fit.scaleY;
    scale *= fit.scaleX / fit.scaleY;
    characterSpace *= fit.scaleY;
    wordSpace *= fit.scaleY;
  }
  const [inkLeft, inkRight] = extent();
  const height = size / 1000;
  let rise = state.rise;
  if (shaped && !positioned) {
    transformed = translate(transformed, -inkLeft, 0);
    rise += Math.max((codec.descent ?? -220) * state.size / 1000 - descent * height,
      Math.min(0, (codec.ascent ?? 850) * state.size / 1000 - ascent * height));
  }
  const bounds = transformedBounds(transformed, [inkLeft, descent * height + rise, inkRight, ascent * height + rise]);
  checkFootprint(run, span, bounds, sourceBounds, runs, placed);
  const matrix = multiply(untransform, transformed);
  const originalFont = '/' + state.font.name;
  const selectedFont = shaped ? pageFont(shaped.font) : originalFont;
  const lineOrigin = -lineAdvance / scaleFactor;
  const lines = [prefix, showAtOriginalPositions(glyphs.slice(0, first), 0, left, codec.codeSize),
    'ET q BT', `${matrix.map(pdfNumber).join(' ')} Tm`, `${selectedFont} ${pdfNumber(size)} Tf`,
    `${pdfNumber(scale * 100)} Tz`, `${pdfNumber(characterSpace)} Tc`, `${pdfNumber(wordSpace)} Tw`, `${pdfNumber(rise)} Ts`];
  if (style.color) {
    const rgb = rgbFor(style.color);
    if (state.mode !== 1) lines.push(`${rgb} rg`);
    if (state.mode !== 0) lines.push(`${rgb} RG`);
  }
  if (shaped) lines.push(shaped.operators({ size, rise }));
  else showStyledGlyphs(lines, encoded, originalFont, size);
  lines.push('ET Q BT', `${line.map(pdfNumber).join(' ')} Tm`);
  lines.push(showAtOriginalPositions(glyphs.slice(last), lineOrigin, advance, codec.codeSize));
  return { output: '\n' + lines.filter(Boolean).join('\n') + '\n',
    scaleX: size * scale / (state.size * state.scale), scaleY: size / state.size, shaped: Boolean(shaped),
    bounds: intersectBounds(bounds, run.clip), size: size * yUnits };
}

function formattedSpans(run, { spans, original, text }) {
  if (!Array.isArray(spans) || !spans.length || spans.length > 32 || !standaloneText(original)
      || original !== run.glyphs.map((glyph) => glyph.text).join('')) {
    throw new PdfTextEditError('Use up to 32 separate ranges of simple text.');
  }
  const indices = new Map([[0, 0]]);
  let offset = 0;
  for (const [index, glyph] of run.glyphs.entries()) {
    offset += glyph.text.length;
    indices.set(offset, index + 1);
  }
  const selected = spans.map((entry) => {
    const { start, end } = entry?.style ?? {};
    if (!indices.has(start) || !indices.has(end) || start >= end || typeof entry.text !== 'string' || !standaloneText(entry.text)) {
      throw new PdfTextEditError('Keep each original glyph cluster together when selecting a text range.');
    }
    const style = normalizeTextStyle(entry.style, original);
    const { start: _start, end: _end, ...format } = style ?? {};
    return { first: indices.get(start), last: indices.get(end), start, end,
      style: Object.keys(format).length ? format : undefined, text: entry.text, fontId: entry.fontId };
  }).sort((a, b) => a.start - b.start);

  let combined = '';
  let cursor = 0;
  for (const span of selected) {
    if (cursor > span.start) throw new PdfTextEditError('Select character ranges that do not overlap.');
    combined += original.slice(cursor, span.start) + span.text;
    cursor = span.end;
  }
  if (combined + original.slice(cursor) !== text) throw new PdfTextEditError('The formatted ranges do not match the replacement text.');
  return selected;
}

async function spanOperators(run, replacement, pageFont, options, runs, placed) {
  const selected = formattedSpans(run, replacement);
  const { glyphs, state, codec, advance, lineAdvance, prefix } = run;
  const scale = state.size * state.scale / 1000;
  const matrix = multiply(state.ctm, translate(run.line, lineAdvance, 0));
  const lines = [prefix];
  const reports = [];
  let index = 0;
  let cursor = 0;
  for (const { first, last, start, end, style, text, fontId } of selected) {
    const source = replacement.original.slice(start, end);
    if (text === source && !style) continue;
    const left = glyphs[first].start;
    const next = glyphs[last]?.start ?? advance;
    lines.push(showAtOriginalPositions(glyphs.slice(index, first), cursor, left, codec.codeSize));
    // A span's local cursor starts at its first source glyph. Reuse the same
    // writer for each span with the original line and absolute advance.
    const local = { ...run, glyphs: glyphs.slice(first, last).map((glyph) => ({ ...glyph, start: glyph.start - left })),
      details: { ...run.details, text: source }, prefix: '', lineAdvance: lineAdvance + left * scale, advance: next - left };
    const edit = { text, style, fontId };
    const { output, ...fit } = style
      ? await styledOperators(local, edit, pageFont, options, runs, placed)
      : await replacementOperators(local, edit, pageFont, options);
    if (fit.bounds === undefined) {
      fit.bounds = text ? intersectBounds(glyphBounds(matrix, codec, state, left, glyphs[last - 1].start + glyphs[last - 1].width), run.clip) : null;
      fit.size = run.details.size * fit.scaleY;
    }
    if (fit.bounds) placed.push(fit.bounds);
    lines.push(output);
    reports.push({ start, end, ...fit });
    cursor = next;
    index = last;
  }
  lines.push(showAtOriginalPositions(glyphs.slice(index), cursor, advance, codec.codeSize));
  const bounds = reports.flatMap((fit) => fit.bounds ? [fit.bounds] : []).reduce((outer, box) => outer ? [
    Math.min(outer[0], box[0]), Math.min(outer[1], box[1]), Math.max(outer[2], box[2]), Math.max(outer[3], box[3]),
  ] : box, null);
  return { output: '\n' + lines.filter(Boolean).join('\n') + '\n', spans: reports, bounds,
    scaleX: Math.min(1, ...reports.map((fit) => fit.scaleX)), scaleY: Math.min(1, ...reports.map((fit) => fit.scaleY)), shaped: false };
}

export function updatedStream(context, lib, stream, patches) {
  const parts = [];
  let end = 0;
  let size = 0;
  for (const patch of patches.sort((a, b) => a.instruction.start - b.instruction.start)) {
    const unmodified = stream.bytes.subarray(end, patch.instruction.start);
    const replacement = encoder.encode(patch.output);
    parts.push(unmodified, replacement);
    size += unmodified.length + replacement.length;
    end = patch.instruction.end;
  }
  const rest = stream.bytes.subarray(end);
  parts.push(rest);
  const bytes = new Uint8Array(size + rest.length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  const result = context.flateStream(bytes);
  const codecProperties = new Set(['Length', 'Filter', 'DecodeParms', 'DL'].map(lib.PDFName.of));
  for (const [key, value] of stream.entry.dict.entries()) {
    if (!codecProperties.has(key)) result.dict.set(key, value);
  }
  return context.register(result);
}

export async function replacePageTextRuns(lib, page, replacements, options = {}) {
  const reports = [];
  if (!replacements.length) return reports;
  let data;
  try { data = pageRuns(lib, page); } catch { throw new PdfTextEditError(unsupported); }
  const { streams, runs, all, resources } = data;
  const context = page.node.context;
  const key = lib.PDFName.of;
  const originalFonts = resources?.lookup(key('Font'));
  const plannedFonts = new Map();
  const patches = new Map();
  const placed = [];
  const runsById = new Map(runs.map((run) => [run.details.id, run]));
  const edited = new Set();

  function pageFont(font) {
    let name = plannedFonts.get(font.ref);
    if (!name) {
      let index = plannedFonts.size + 1;
      do {
        name = key(`CocoaPDFEdit${index++}`);
      } while (originalFonts?.has(name) || [...plannedFonts.values()].includes(name));
      plannedFonts.set(font.ref, name);
    }
    return name.asString();
  }

  for (const replacement of replacements) {
    const text = validateReplacement(replacement);
    const { id, original } = replacement;
    const compound = replacement.spans !== undefined;
    const style = compound ? undefined : normalizeTextStyle(replacement.style, original);
    const run = runsById.get(id);
    if (!run || original !== run.details.text || edited.has(id)) {
      throw new PdfTextEditError('This original text run is unavailable or does not match the selected text. Reopen the editor and select it again.');
    }
    edited.add(id);
    if (text === original && !style && !compound) continue;
    let result;
    if (compound) result = await spanOperators(run, replacement, pageFont, options, runs, placed);
    else if (style) result = await styledOperators(run, { ...replacement, style }, pageFont, options, runs, placed);
    else result = await replacementOperators(run, replacement, pageFont, options);
    const { output, ...fit } = result;
    if (compound && !fit.spans.length) continue;
    if (!compound && fit.bounds) placed.push(fit.bounds);
    reports.push({ id, ...fit });
    if (!patches.has(run.stream)) patches.set(run.stream, []);
    patches.get(run.stream).push({ instruction: run.instruction, output });
  }
  if (!patches.size) return reports;

  // Never mutate an existing contents stream, array or resource dictionary:
  // the same object may be inherited by or referenced from another page.
  const contents = all instanceof lib.PDFArray ? all.clone() : null;
  for (const [index, changes] of patches) {
    const updated = updatedStream(context, lib, streams[index], changes);
    if (contents) contents.set(index, updated);
    else page.node.set(key('Contents'), updated);
  }
  if (contents) page.node.set(key('Contents'), contents);
  if (plannedFonts.size) {
    const pageResources = resources?.clone() ?? context.obj({});
    const fonts = originalFonts?.clone() ?? context.obj({});
    for (const [ref, name] of plannedFonts) fonts.set(name, ref);
    pageResources.set(key('Font'), fonts);
    page.node.set(key('Resources'), pageResources);
  }
  return reports;
}
