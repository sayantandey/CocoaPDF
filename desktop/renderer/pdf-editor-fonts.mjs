import { MAX_EDIT_FONTS, PdfEditError } from './pdf-edit-model.mjs';

export async function collectEditFonts(draft, cache, desktop = window.cocoaDesktop) {
  const ids = new Set(draft.flatMap((page) => (page.replacements || []).map(({ fontId }) => fontId)).filter(Boolean));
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
