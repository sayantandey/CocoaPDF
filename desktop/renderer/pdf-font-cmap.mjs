// Read only bounded sfnt Unicode and legacy encoding subtables. An
// unsupported format retains its encoding record so callers can distinguish
// it from a missing encoding.
export function readCmapMappings(view, offset, length) {
  if (length < 4 || view.getUint16(offset) !== 0) return [];
  const count = view.getUint16(offset + 2);
  if (count > 128 || 4 + count * 8 > length) return null;
  const limit = offset + length;
  const mappings = [];
  for (let record = offset + 4; record < offset + 4 + count * 8; record += 8) {
    const platform = view.getUint16(record);
    const encoding = view.getUint16(record + 2);
    const start = offset + view.getUint32(record + 4);
    const glyphAt = start + 4 <= limit ? cmapReader(view, start, limit) : null;
    mappings.push({ platform, encoding, glyphAt });
  }
  return mappings;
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
