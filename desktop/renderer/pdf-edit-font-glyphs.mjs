import { readCmapMappings } from './pdf-font-cmap.mjs';
import { readCidCff } from './pdf-edit-cff.mjs';

const openTypeCff = 0x4f54544f;

function readSfnt(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset) => view.getUint16(offset);
  const u32 = (offset) => view.getUint32(offset);
  if (bytes.length < 12) return null;
  const flavor = u32(0);
  if (![0x00010000, 0x74727565, openTypeCff].includes(flavor)) return null;
  const tables = u16(4);
  if (tables < 1 || tables > 128 || 12 + tables * 16 > bytes.length) return null;
  const table = (tag) => {
    for (let record = 12; record < 12 + tables * 16; record += 16) {
      if (u32(record) !== tag) continue;
      const offset = u32(record + 8);
      const length = u32(record + 12);
      return offset + length <= bytes.length ? { offset, length } : null;
    }
    return null;
  };
  const os2 = table(0x4f532f32);
  const fsType = os2?.length >= 10 ? u16(os2.offset + 8) : null;
  // This is the already-embedded program. Honor explicit restrictions and
  // leave older subsets that omit the optional OS/2 table as originally saved.
  const canEdit = fsType === null || (fsType & ~(0x0008 | 0x0100)) === 0;
  const maxp = table(0x6d617870);
  const count = maxp?.length >= 6 ? u16(maxp.offset + 4) : 0;
  return { view, table, flavor, count, canEdit };
}

// The PDF dictionaries supply metrics. Read only the tables needed to
// verify that a PDF's embedded TrueType program contains a particular glyph.
export function readTrueTypeGlyphs(bytes) {
  const font = readSfnt(bytes);
  if (!font?.count || font.flavor === openTypeCff) return null;
  const { view, table, count, canEdit } = font;
  const cmap = table(0x636d6170);
  const mappings = cmap ? readCmapMappings(view, cmap.offset, cmap.length) : [];
  if (!mappings) return null;
  const readers = mappings.filter(({ glyphAt }) => glyphAt);
  const isGlyph = (glyph) => glyph > 0 && glyph < count;
  return {
    count,
    canEdit,
    hasUnicode(codePoint) {
      return readers.some(({ platform, encoding, glyphAt }) => (
        (platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10))) && isGlyph(glyphAt(codePoint))
      ));
    },
    hasSymbolCode(code) {
      const windows = readers.filter(({ platform, encoding }) => platform === 3 && encoding === 0);
      if (windows.length) {
        return windows.some(({ glyphAt }) => isGlyph(glyphAt(code)) || isGlyph(glyphAt(0xf000 | code)));
      }
      return readers.some(({ platform, encoding, glyphAt }) => platform === 1 && encoding === 0 && isGlyph(glyphAt(code)));
    },
  };
}

export function readCffGlyphs(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length) return null;
  if (bytes[0] === 1) {
    const glyphs = readCidCff(bytes);
    return glyphs ? { ...glyphs, canEdit: true } : null;
  }
  const font = readSfnt(bytes);
  if (font?.flavor !== openTypeCff || !font.count) return null;
  const cff = font.table(0x43464620); // 'CFF ', not the CFF2 program format.
  if (!cff) return null;
  const glyphs = readCidCff(bytes.subarray(cff.offset, cff.offset + cff.length));
  return glyphs?.count === font.count ? { ...glyphs, canEdit: font.canEdit } : null;
}
