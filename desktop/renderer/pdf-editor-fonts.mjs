import { MAX_EDIT_FONTS, PdfEditError } from './pdf-edit-model.mjs';

const metricGroups = [
  ['helvetica', 'arial', 'arialmt', 'arimo', 'liberationsans'],
  ['times', 'timesroman', 'timesnewroman', 'timesnewromanpsmt', 'tinos', 'liberationserif'],
  ['courier', 'couriernew', 'couriernewpsmt', 'cousine', 'liberationmono'],
  ['calibri', 'carlito'],
  ['cambria', 'caladea'],
];
const metrics = new Map(metricGroups.flatMap((group) => group.map((family) => [family, group[0]])));
const scriptFamilies = [
  [/\p{Script=Arabic}/u, 'notosansarabic'],
  [/\p{Script=Devanagari}/u, 'notosansdevanagari'],
];

function nameKey(value) {
  return typeof value === 'string'
    ? value.replace(/^[A-Z]{6}\+/, '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
    : '';
}

function familyKey(family, name) {
  return nameKey(family) || name.replace(/(?:bold|italic|oblique|regular|light|medium|demi|semi|ps|mt)+$/, '');
}

function fontStyle(source) {
  const style = nameKey(source.fontStyle ?? source.style);
  const weight = source.fontWeight ?? source.weight;
  return {
    italic: source.fontItalic ?? source.italic ?? /italic|oblique/.test(style),
    weight: Number.isFinite(weight) ? weight : (style.includes('bold') ? 700 : 400),
  };
}

function portableFamily(text, source, family) {
  const script = scriptFamilies.find(([pattern]) => pattern.test(text));
  if (script) return script[1];
  if (source.monospaced || /courier|mono|code/.test(family)) return 'liberationmono';
  if (source.serif || (/^(times|cambria|georgia)|serif/.test(family) && !family.includes('sans'))) {
    return 'liberationserif';
  }
  return 'liberationsans';
}

function eligible(font) {
  return typeof font?.id === 'string' && typeof font.family === 'string' && typeof font.style === 'string'
    && (font.source === 'system' || font.source === 'bundled')
    && (font.embedding === 'editable' || font.embedding === 'installable');
}

export function rankFallbackFonts({ text = '', source = {}, fonts = [] }) {
  source ??= {};
  const originalName = nameKey(source.fontName ?? source.postscriptName);
  const originalFamily = familyKey(source.fontFamily ?? source.family, originalName);
  const originalStyle = fontStyle(source);
  const metric = metrics.get(originalFamily);
  const portable = portableFamily(text, source, originalFamily);
  return fonts.filter(eligible).map((font) => {
    const postscript = nameKey(font.postscriptName);
    const family = familyKey(font.family, postscript);
    const style = fontStyle(font);
    const weightDifference = Math.abs(style.weight - originalStyle.weight);
    const italicDifference = Number(style.italic !== originalStyle.italic);
    const sameFamily = originalFamily && family === originalFamily;
    const sameStyle = !italicDifference && weightDifference <= 100;
    const bundled = font.source === 'bundled';
    let tier = bundled ? 5 : 6;
    if (originalName && postscript === originalName && sameStyle) tier = 0;
    else if (sameFamily && sameStyle) tier = 1;
    else if (metric && metrics.get(family) === metric && !sameFamily) tier = 2;
    else if (sameFamily) tier = 3;
    else if (bundled && family === portable) tier = 4;
    return { font, tier, italicDifference, weightDifference };
  }).sort((a, b) => (
    a.tier - b.tier || a.italicDifference - b.italicDifference || a.weightDifference - b.weightDifference
      || (a.tier <= 1 ? Number(a.font.source === 'bundled') - Number(b.font.source === 'bundled') : 0)
      || a.font.family.localeCompare(b.font.family, 'en') || a.font.style.localeCompare(b.font.style, 'en')
  )).map(({ font }) => font);
}

export async function resolveFallbackFont({ text, source, fonts, fontId }, desktop = window.cocoaDesktop) {
  if (typeof text !== 'string' || !text || typeof desktop?.findCoveringFont !== 'function') return null;
  const catalog = fonts ?? await desktop.listFonts();
  const candidates = fontId
    ? catalog.filter((font) => font.id === fontId && eligible(font))
    : rankFallbackFonts({ text, source, fonts: catalog });
  if (!candidates.length) return null;
  const id = await desktop.findCoveringFont(candidates.map((font) => font.id), text);
  return candidates.find((font) => font.id === id) || null;
}

export async function collectEditFonts(draft, cache, desktop = window.cocoaDesktop) {
  const ids = new Set(draft.flatMap(({ replacements = [], labels = [] }) => (
    [...replacements, ...replacements.flatMap((entry) => entry.spans ?? []), ...labels].map(({ fontId }) => fontId)
  )).filter(Boolean));
  if (ids.size > MAX_EDIT_FONTS) throw new PdfEditError('Choose up to four fallback fonts per PDF.');
  for (const id of cache.keys()) {
    if (!ids.has(id)) cache.delete(id);
  }
  for (const id of ids) {
    if (cache.has(id)) continue;
    const font = await desktop.readFont(id);
    if (!(font?.bytes instanceof Uint8Array) || !font.bytes.byteLength) {
      throw new PdfEditError('This fallback font is unavailable. Choose another available font.');
    }
    cache.set(id, { id, bytes: font.bytes, noSubsetting: font.allowSubset !== true });
  }
  return [...cache.values()];
}
