import { fontCodec } from './pdf-edit-font-codec.mjs';
import { textOperations } from './pdf-text-edit-parser.mjs';

const MAX_PAGE_BYTES = 8 * 1024 * 1024;
const MAX_RUNS = 700;
export const MAX_REPLACEMENT_CHARACTERS = 256;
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
  let matrix = identity;
  let line = identity;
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
    matrix = line;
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
    const content = text.glyphs.map((glyph) => glyph.text).join('');
    if (runs.length < MAX_RUNS && !masked && positioned && state.mode >= 0 && state.mode <= 2
        && content.trim() && [...content].length <= MAX_REPLACEMENT_CHARACTERS && text.advance > 0 && standaloneText(content)) {
      const bounds = boundsFor(page, matrix, codec, text, state);
      if (bounds) {
        const details = { id: `${stream}:${instruction.start}`, text: content, fontName: codec.fullName,
          fontFamily: codec.family, fontStyle: codec.style, fontWeight: codec.weight, fontItalic: codec.italic,
          bounds, editable: true };
        runs.push({ ...text, codec, state, stream, prefix, instruction, details });
      }
    }
    matrix = translate(matrix, text.advance * state.size * state.scale / 1000, 0);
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
        case 'BT': inText = true; matrix = identity; line = identity; positioned = true; break;
        case 'ET': inText = false; break;
        case 'Tf': setFont(args[0], args[1]?.kind === 'number' ? args[1].value : undefined); break;
        case 'Tc': state = { ...state, characterSpace: values(1)[0] }; break;
        case 'Tw': state = { ...state, wordSpace: values(1)[0] }; break;
        case 'Tz': state = { ...state, scale: values(1)[0] / 100 }; break;
        case 'Tr': state = { ...state, mode: values(1)[0] }; break;
        case 'Ts': state = { ...state, rise: values(1)[0] }; break;
        case 'TL': state = { ...state, leading: values(1)[0] }; break;
        case 'Tm': matrix = values(6); line = matrix; positioned = true; break;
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
    hex += hexCode(glyph.code, codeSize);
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
  if (!standaloneText(text)) {
    throw new PdfTextEditError('The experimental editor cannot safely change text that needs contextual shaping, bidirectional layout or combining marks.');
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

async function replacementOperators(run, replacement, pageFont, getFallbackFont) {
  const { codec, glyphs, state, advance, prefix } = run;
  const { text, fontId } = replacement;
  let { first, last, middle } = textDifference(glyphs, text);
  let fallback;
  let fallbackCharacters;

  async function encode(character) {
    const original = codec.encode(character);
    if (original?.length === 1) {
      const [glyph] = original;
      return { font: null, hex: hexCode(glyph.code, codec.codeSize), advance: glyphAdvance(glyph, state) };
    }
    if (!fontId || typeof getFallbackFont !== 'function') {
      throw new PdfTextEditError('The original font cannot draw one or more replacement characters. Choose a replacement font for these characters.', 'FONT_REQUIRED');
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
    const glyph = { width: fallback.widthOfTextAtSize(character, 1000), space: hex === '20' };
    return { font: pageFont(fallback), hex, advance: glyphAdvance(glyph, state) };
  }

  const encoded = [];
  for (const character of middle) encoded.push(await encode(character));
  const position = (index) => glyphs[index]?.start ?? advance;
  const keep = (index, nextKept) => {
    const glyph = glyphs[index];
    const spacing = nextKept ? position(index + 1) - glyph.start - glyph.advance : 0;
    return { font: null, hex: hexCode(glyph.code, codec.codeSize), advance: glyph.advance, spacing };
  };
  let left = position(first);
  let right = position(last);
  const width = () => encoded.reduce((sum, item) => sum + item.advance + (item.spacing ?? 0), 0);
  const followsWord = /\S$/u.test(middle || glyphs[first - 1]?.text || '');
  const insideWord = (index) => /^\S/u.test(glyphs[index]?.text ?? '');
  const insertion = first === last;

  // Preserve a following word's anchor. Within the edited word, a shortened
  // span would leave a visible gap and PDF readers could infer a false space.
  // Include that word's suffix and compensate after the word instead.
  if ((followsWord && right - left - width() > 10) || insertion) {
    while (insideWord(last)) {
      encoded.push(keep(last, insideWord(last + 1)));
      last++;
    }
    right = position(last);
  }
  if (insertion && width() * 0.72 > right - left) {
    const oldFirst = first;
    while (first > 0 && insideWord(first - 1)) first--;
    const kept = Array.from({ length: oldFirst - first }, (_, index) => keep(first + index, first + index + 1 < oldFirst));
    encoded.unshift(...kept);
    left = position(first);
  }
  const naturalWidth = width();
  if (naturalWidth * 0.72 > right - left + 1e-7 || !Number.isFinite(naturalWidth) || naturalWidth < 0) {
    throw new PdfTextEditError('The replacement is too wide for the original text position. Shorten it to keep neighboring content in place.');
  }

  const scale = naturalWidth ? Math.min(1, (right - left) / naturalWidth) : 1;
  const lines = [prefix, showAtOriginalPositions(glyphs.slice(0, first), 0, left, codec.codeSize)];
  const originalFont = '/' + state.font.name;
  let font = originalFont;
  let hex = '';
  function flush() {
    if (hex) lines.push(`<${hex}> Tj`);
    hex = '';
  }
  if (scale !== 1) lines.push(`${pdfNumber(state.scale * scale * 100)} Tz`);
  for (const item of encoded) {
    const name = item.font ?? originalFont;
    if (name !== font) {
      flush();
      font = name;
      lines.push(`${font} ${pdfNumber(state.size)} Tf`);
    }
    hex += item.hex;
    if (Math.abs(item.spacing ?? 0) >= 1e-7) {
      flush();
      lines.push(`[${pdfNumber(-item.spacing)}] TJ`);
    }
  }
  flush();
  if (font !== originalFont) lines.push(`${originalFont} ${pdfNumber(state.size)} Tf`);
  if (scale !== 1) lines.push(`${pdfNumber(state.scale * 100)} Tz`);
  lines.push(showAtOriginalPositions(glyphs.slice(last), left + naturalWidth * scale, advance, codec.codeSize));
  // Preserve token separation even when neighboring operators had no spaces.
  return '\n' + lines.filter(Boolean).join('\n') + '\n';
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

export async function replacePageTextRuns(lib, page, replacements, { getFallbackFont } = {}) {
  if (!replacements.length) return;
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
    const output = await replacementOperators(run, replacement, pageFont, getFallbackFont);
    if (!patches.has(run.stream)) patches.set(run.stream, []);
    patches.get(run.stream).push({ instruction: run.instruction, output });
  }
  if (!patches.size) return;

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
}
