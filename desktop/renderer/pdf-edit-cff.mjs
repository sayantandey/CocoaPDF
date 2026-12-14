// Read the structural tables that map CIDs to existing CFF1 glyph programs.
// No PostScript or Type 2 instructions are executed.
const topFields = new Map([
  [15, 'charset'], [17, 'charStrings'], [0x0c06, 'charstringType'],
  [0x0c14, 'syntheticBase'], [0x0c1e, 'ros'], [0x0c21, 'cidFontType'],
  [0x0c22, 'cidCount'], [0x0c24, 'fdArray'], [0x0c25, 'fdSelect'],
]);

function readIndex(bytes, view, start) {
  if (start < 0 || start + 2 > bytes.length) return null;
  const count = view.getUint16(start);
  if (!count) return { count, start, end: start + 2 };
  const offSize = bytes[start + 2];
  if (!(offSize >= 1 && offSize <= 4)) return null;
  const dataStart = start + 3 + (count + 1) * offSize;
  if (dataStart > bytes.length) return null;
  const offsets = new Uint32Array(count + 1);
  let cursor = start + 3;
  let previous = 1;
  for (let i = 0; i <= count; i++) {
    let offset = 0;
    for (let j = 0; j < offSize; j++) offset = offset * 256 + bytes[cursor++];
    if ((!i && offset !== 1) || offset < previous || dataStart + offset - 1 > bytes.length) return null;
    offsets[i] = offset - 1;
    previous = offset;
  }
  return { count, start, end: dataStart + offsets[count], dataStart, offsets };
}

function endReal(bytes, start, end) {
  for (let cursor = start; cursor < end; cursor++) {
    const high = bytes[cursor] >> 4;
    const low = bytes[cursor] & 15;
    if (high === 15) return cursor + 1;
    if (high === 13 || low === 13) return -1;
    if (low === 15) return cursor + 1;
  }
  return -1;
}

function readTopDict(bytes, view, index) {
  const dict = new Map();
  let operands = [];
  for (let cursor = index.dataStart; cursor < index.end;) {
    const token = bytes[cursor++];
    if (token <= 21) {
      if (token === 12 && cursor >= index.end) return null;
      const op = token === 12 ? token * 256 + bytes[cursor++] : token;
      const field = topFields.get(op);
      if (field) {
        if (dict.has(field)) return null;
        dict.set(field, operands);
      }
      operands = [];
      continue;
    }
    if (operands.length >= 48) return null;
    if (token >= 32 && token <= 246) operands.push(token - 139);
    else if (token >= 247 && token <= 254) {
      if (cursor >= index.end) return null;
      const positive = token <= 250;
      const value = (token - (positive ? 247 : 251)) * 256 + bytes[cursor++] + 108;
      operands.push(positive ? value : -value);
    } else if (token === 28 || token === 29) {
      const length = token === 28 ? 2 : 4;
      if (cursor + length > index.end) return null;
      operands.push(token === 28 ? view.getInt16(cursor) : view.getInt32(cursor));
      cursor += length;
    } else if (token === 30) {
      cursor = endReal(bytes, cursor, index.end);
      if (cursor < 0) return null;
      // Real values can appear in a matrix, but not in a CID or table offset.
      operands.push(null);
    } else return null;
  }
  return operands.length ? null : dict;
}

function readCharset(bytes, view, start, glyphCount, cidCount) {
  const format = bytes[start];
  if (![0, 1, 2].includes(format)) return null;
  const cids = new Uint16Array(glyphCount);
  const seen = new Set();
  let cursor = start + 1;
  let glyph = 1;
  while (glyph < glyphCount) {
    if (cursor + 2 + format > bytes.length) return null;
    const first = view.getUint16(cursor);
    cursor += 2;
    const amount = 1 + (format === 0 ? 0 : format === 1 ? bytes[cursor] : view.getUint16(cursor));
    cursor += format;
    if (first === 0 || first + amount > cidCount || glyph + amount > glyphCount) return null;
    for (let cid = first; cid < first + amount; cid++) {
      if (seen.has(cid)) return null;
      seen.add(cid);
      cids[glyph++] = cid;
    }
  }
  return { start, end: cursor, cids };
}

function readFdSelect(bytes, view, start, glyphCount, fontCount) {
  const format = bytes[start];
  let cursor = start + 1;
  if (format === 0) {
    const end = cursor + glyphCount;
    if (end > bytes.length || bytes.subarray(cursor, end).some((fd) => fd >= fontCount)) return null;
    return { start, end };
  }
  if (format !== 3 || cursor + 2 > bytes.length) return null;
  const ranges = view.getUint16(cursor);
  cursor += 2;
  const end = cursor + ranges * 3 + 2;
  if (!ranges || ranges > glyphCount || end > bytes.length) return null;
  let previous = -1;
  for (let i = 0; i < ranges; i++, cursor += 3) {
    const glyph = view.getUint16(cursor);
    if ((!i && glyph !== 0) || glyph <= previous || glyph >= glyphCount || bytes[cursor + 2] >= fontCount) return null;
    previous = glyph;
  }
  return view.getUint16(cursor) === glyphCount ? { start, end } : null;
}

export function readCidCff(bytes) {
  if (bytes.length < 4 || bytes[0] !== 1 || bytes[2] < 4 || bytes[3] < 1 || bytes[3] > 4) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const names = readIndex(bytes, view, bytes[2]);
  if (names?.count !== 1 || !names.offsets[1]) return null;
  const top = readIndex(bytes, view, names.end);
  if (top?.count !== 1) return null;
  const strings = readIndex(bytes, view, top.end);
  if (!strings) return null;
  const globals = readIndex(bytes, view, strings.end);
  if (!globals) return null;
  const dict = readTopDict(bytes, view, top);
  const ros = dict?.get('ros');
  if (ros?.length !== 3 || ros.some((value) => !Number.isInteger(value) || value < 0)
      || ros[0] > 390 + strings.count || ros[1] > 390 + strings.count || dict.has('syntheticBase')) return null;
  const integerField = (field, fallback) => {
    const values = dict.get(field);
    if (!values) return fallback;
    return values.length === 1 && Number.isInteger(values[0]) ? values[0] : undefined;
  };
  const offsets = ['charset', 'charStrings', 'fdArray', 'fdSelect'].map((field) => integerField(field));
  if (!offsets.every((offset) => offset >= globals.end && offset < bytes.length)) return null;
  if (integerField('charstringType', 2) !== 2 || integerField('cidFontType', 0) !== 0) return null;
  const cidCount = integerField('cidCount', 65536);
  if (!(cidCount > 0 && cidCount <= 65536)) return null;
  const [charsetOffset, charStringsOffset, fdArrayOffset, fdSelectOffset] = offsets;
  const charStrings = readIndex(bytes, view, charStringsOffset);
  const fdArray = readIndex(bytes, view, fdArrayOffset);
  if (!(charStrings?.count > 1 && fdArray?.count >= 1 && fdArray.count <= 256)) return null;
  const charset = readCharset(bytes, view, charsetOffset, charStrings.count, cidCount);
  const fdSelect = readFdSelect(bytes, view, fdSelectOffset, charStrings.count, fdArray.count);
  if (!charset || !fdSelect) return null;
  const sections = [charset, charStrings, fdArray, fdSelect].sort((a, b) => a.start - b.start);
  if (sections.some((section, i) => i > 0 && sections[i - 1].end > section.start)) return null;
  const cidByGlyph = new Uint16Array(charStrings.count);
  const present = new Set();
  for (let glyph = 1; glyph < charStrings.count; glyph++) {
    if (charStrings.offsets[glyph] === charStrings.offsets[glyph + 1]) continue;
    const cid = charset.cids[glyph];
    present.add(cid);
    cidByGlyph[glyph] = cid;
  }
  if (!present.size) return null;
  return {
    count: charStrings.count,
    hasCid: (cid) => present.has(cid),
    cidAtGlyph: (glyph) => Number.isInteger(glyph) ? cidByGlyph[glyph] || null : null,
  };
}
