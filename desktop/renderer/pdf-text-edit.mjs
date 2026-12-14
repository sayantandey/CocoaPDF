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
  constructor(message, code) {
    super(message);
    this.code = code;
  }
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

function decodeStreams(lib, all) {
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

function boundsFor(page, matrix, codec, text, state) {
  const [a, b, c, d, e, f] = multiply(state.ctm, matrix);
  const factor = state.size * state.scale / 1000;
  let min = 0;
  let max = 0;
  for (const glyph of text.glyphs) {
    min = Math.min(min, glyph.start);
    max = Math.max(max, glyph.start + glyph.width);
  }
  const ascent = (codec.ascent ?? 850) * state.size / 1000 + state.rise;
  const descent = (codec.descent ?? -220) * state.size / 1000 + state.rise;
  const points = [min * factor, max * factor].flatMap((x) => (
    [descent, ascent].map((y) => [a * x + c * y + e, b * x + d * y + f])
  ));
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  const crop = page.getCropBox();
  const bounds = [Math.max(crop.x, Math.min(...xs)), Math.max(crop.y, Math.min(...ys)),
    Math.min(crop.x + crop.width, Math.max(...xs)), Math.min(crop.y + crop.height, Math.max(...ys))];
  if (!bounds.every(Number.isFinite) || bounds[0] >= bounds[2] || bounds[1] >= bounds[3]) return null;
  return bounds;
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
  let masked = 0;
  let inText = false;
  let line = identity;
  let lineAdvance = 0;
  let positioned = false;
  let state = { ctm: identity, font: null, size: 0, scale: 1, characterSpace: 0, wordSpace: 0, leading: 0, rise: 0, mode: 0 };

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
      const bounds = boundsFor(page, translate(line, lineAdvance, 0), codec, text, state);
      if (bounds) {
        const details = { id: `${stream}:${instruction.start}`, text: content, fontName: codec.fullName,
          fontFamily: codec.family, fontStyle: codec.style, fontWeight: codec.weight, fontItalic: codec.italic,
          bounds, editable: true };
        runs.push({ ...text, codec, state, stream, prefix, instruction, details, lineAdvance });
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
        case 'gs': {
          const gs = resource(lib, resources, 'ExtGState', args[0]);
          if (!(gs instanceof lib.PDFDict) || gs.has(lib.PDFName.of('Font'))) state = { ...state, font: null };
          break;
        }
        case 'BT': inText = true; line = identity; lineAdvance = 0; positioned = true; break;
        case 'ET': inText = false; break;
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
  return value.toFixed(7).replace(/\.?0+$/, '');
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

async function encodeText(run, middle, fontId, pageFont, getFallbackFont) {
  const { codec, state } = run;
  const original = (glyph) => ({
    font: null,
    hex: hexCode(glyph.code, glyph.codeSize ?? codec.codeSize),
    width: glyph.width,
    advance: glyphAdvance(glyph, state),
  });
  const native = codec.encode(middle);
  if (native) return native.map(original);

  let fallback;
  let fallbackCharacters;
  const encoded = [];
  for (let offset = 0; offset < middle.length;) {
    const character = String.fromCodePoint(middle.codePointAt(offset));
    const glyph = codec.encodePrefix ? codec.encodePrefix(middle, offset) : codec.encode(character)?.[0];
    if (glyph) {
      encoded.push(original(glyph));
      offset += glyph.text.length;
      continue;
    }
    if (!fontId || !getFallbackFont) {
      throw new PdfTextEditError('The original font cannot draw one or more replacement characters.', 'FONT_REQUIRED');
    }
    if (!fallback) {
      fallback = await getFallbackFont(fontId, run.details);
      if (!fallback) throw new PdfTextEditError('The chosen font is unavailable.', 'FONT_UNAVAILABLE');
      fallbackCharacters = new Set(fallback.getCharacterSet());
    }
    if (!fallbackCharacters.has(character.codePointAt(0)) || fallback.glyphCountOfText(character) !== 1) {
      throw new PdfTextEditError('The chosen font cannot draw one or more replacement characters.', 'FONT_REQUIRED');
    }
    const hex = fallback.encodeText(character).asString();
    const metrics = { width: fallback.widthOfTextAtSize(character, 1000), space: hex === '20' };
    encoded.push({ font: pageFont(fallback), hex, width: metrics.width, advance: glyphAdvance(metrics, state) });
    offset += character.length;
  }
  return encoded;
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
  if (!fontId || !shapeText) {
    throw new PdfTextEditError('Select an embeddable font for contextual shaping and combining marks.', 'FONT_REQUIRED');
  }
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
  const shaped = await shapeText(fontId, middle);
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

function updatedStream(context, lib, stream, patches) {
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
    const run = runsById.get(id);
    if (!run || original !== run.details.text || edited.has(id)) {
      throw new PdfTextEditError('This original text run is unavailable or does not match the selected text. Reopen the editor and select it again.');
    }
    edited.add(id);
    if (text === original) continue;
    const { output, ...fit } = await replacementOperators(run, replacement, pageFont, options);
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
