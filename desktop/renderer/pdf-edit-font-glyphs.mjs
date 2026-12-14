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
  return { view, u16, u32, table, flavor, count, canEdit };
}

// The PDF dictionaries supply metrics. Read only the tables needed to
// verify that a PDF's embedded TrueType program contains a particular glyph.
export function readTrueTypeGlyphs(bytes) {
  const font = readSfnt(bytes);
  if (!font?.count || font.flavor === openTypeCff) return null;
  const { view, u16, u32, table, count, canEdit } = font;
  const cmap = table(0x636d6170);
  const readers = [];
  if (cmap?.length >= 4 && u16(cmap.offset) === 0) {
    const subtables = u16(cmap.offset + 2);
    if (subtables > 128 || 4 + subtables * 8 > cmap.length) return null;
    for (let record = cmap.offset + 4; record < cmap.offset + 4 + subtables * 8; record += 8) {
      const platform = u16(record);
      const encoding = u16(record + 2);
      const offset = cmap.offset + u32(record + 4);
      const limit = cmap.offset + cmap.length;
      if (offset + 4 > limit) continue;
      const glyphAt = cmapReader(view, offset, limit);
      if (glyphAt) readers.push({ platform, encoding, glyphAt });
    }
  }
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

function cmapReader(view, offset, limit) {
  const u16 = (relative) => view.getUint16(offset + relative);
  const u32 = (relative) => view.getUint32(offset + relative);
  const format = u16(0);
  const maxLength = limit - offset;
  if (format === 12) {
    if (maxLength < 16) return null;
    const length = u32(4);
    const groups = u32(12);
    if (length > maxLength || groups > 65536 || 16 + groups * 12 > length) return null;
    return (code) => {
      const group = firstCovering(groups, (index) => u32(20 + index * 12), code);
      if (group >= groups) return 0;
      const start = u32(16 + group * 12);
      return code < start ? 0 : u32(24 + group * 12) + code - start;
    };
  }
  const length = u16(2);
  if (length > maxLength) return null;
  if (format === 0 && length >= 262) {
    return (code) => code < 256 ? view.getUint8(offset + 6 + code) : 0;
  }
  if (format === 6 && length >= 10) {
    const first = u16(6);
    const count = u16(8);
    if (10 + count * 2 > length) return null;
    return (code) => code >= first && code < first + count ? u16(10 + (code - first) * 2) : 0;
  }
  if (format !== 4 || length < 16) return null;
  const count = u16(6) / 2;
  if (!Number.isInteger(count) || count < 1 || 16 + count * 8 > length) return null;
  return (code) => {
    const index = firstCovering(count, (i) => u16(14 + i * 2), code);
    if (index >= count) return 0;
    const start = u16(16 + (count + index) * 2);
    if (code < start) return 0;
    const delta = u16(16 + (count * 2 + index) * 2);
    const rangePosition = 16 + (count * 3 + index) * 2;
    const range = u16(rangePosition);
    if (!range) return (code + delta) & 0xffff;
    const glyphPosition = rangePosition + range + (code - start) * 2;
    if (glyphPosition + 2 > length) return 0;
    const glyph = u16(glyphPosition);
    return glyph ? (glyph + delta) & 0xffff : 0;
  };
}

function firstCovering(count, endCode, code) {
  let left = 0;
  let right = count;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (code > endCode(middle)) left = middle + 1;
    else right = middle;
  }
  return left;
}
