const MAX_CMAP_BYTES = 2 * 1024 * 1024;
const MAX_MAP_ENTRIES = 65536;
const cmapText = new TextDecoder();
const utf16 = new TextDecoder('utf-16be', { fatal: true, ignoreBOM: true });

const keyHex = (value, size) => value.toString(16).padStart(size * 2, '0');

export function readFontStream(lib, stream, limit) {
  if (!(stream instanceof lib.PDFRawStream) || stream.contents.length > limit) return null;
  const decoded = lib.decodePDFRawStream(stream);
  let length = 0;
  while (length <= limit) {
    const request = Math.min(16 * 1024, limit - length + 1);
    const chunk = decoded.getBytes(request);
    length += chunk.length;
    if (chunk.length < request) break;
  }
  if (length > limit) return null;
  decoded.reset();
  return length ? decoded.getBytes(length) : new Uint8Array();
}

function hex(token, maxLength) {
  if (!/^<[\da-f\s]+>$/i.test(token)) return null;
  const value = token.slice(1, -1).replace(/\s/g, '');
  return value.length && value.length <= maxLength && value.length % 2 === 0 ? value : null;
}

function unhex(value) {
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

function unicode(value) {
  if (value.length % 4) return null;
  try { return utf16.decode(unhex(value)); } catch { return null; }
}

function parseInteger(token) {
  return /^\d+$/.test(token) ? Number(token) : NaN;
}

function findRange(ranges, value) {
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const middle = Math.floor((lo + hi) / 2);
    if (value > ranges[middle].end) lo = middle + 1;
    else hi = middle;
  }
  return ranges[lo]?.start <= value ? ranges[lo] : undefined;
}

function compileRanges(ranges, merge = false) {
  const bySize = Array.from({ length: 5 }, () => []);
  for (const range of ranges) bySize[range.size].push(range);
  for (const group of bySize) {
    group.sort((a, b) => a.start - b.start);
    let end = 0;
    for (const range of group) {
      const previous = group[end - 1];
      if (previous && previous.end >= range.start) {
        if (!merge) return null;
        group[end - 1] = { ...previous, end: Math.max(previous.end, range.end) };
      } else group[end++] = range;
    }
    group.length = end;
  }
  const sizes = bySize.flatMap((group, size) => group.length ? [size] : []);
  for (const short of sizes) {
    for (const long of sizes.filter((size) => size > short)) {
      const divisor = 256 ** (long - short);
      for (const candidate of bySize[long]) {
        const start = Math.floor(candidate.start / divisor);
        const end = Math.floor(candidate.end / divisor);
        if (bySize[short].some((range) => start <= range.end && end >= range.start)) return null;
      }
    }
  }
  return { bySize, sizes };
}

export function characterCodes(ranges) {
  const compiled = compileRanges(ranges, true);
  if (!compiled || !compiled.sizes.length) return null;
  const { bySize, sizes } = compiled;
  return {
    codeSize: sizes.length === 1 ? sizes[0] : undefined,
    includes(code, size) { return Boolean(findRange(bySize[size] ?? [], code)); },
    read(bytes, offset) {
      let value = 0;
      for (let end = offset; end < Math.min(offset + 4, bytes.length); end++) {
        value = value * 256 + bytes[end];
        const size = end - offset + 1;
        if (findRange(bySize[size], value)) return { value, size };
      }
      return null;
    },
  };
}

function addUnicode(mapping, tokens, cursor, { start, end, size }, kind) {
  const array = tokens[cursor] === '[';
  if (array && kind !== 'bfrange') return -1;
  const baseHex = array ? null : hex(tokens[cursor], 64);
  if ((!array && !baseHex) || mapping.size + end - start + 1 > MAX_MAP_ENTRIES) return -1;
  const base = baseHex ? BigInt(`0x${baseHex}`) : null;
  cursor++;
  for (let code = start; code <= end; code++) {
    const value = array ? hex(tokens[cursor++], 64)
      : (base + BigInt(code - start)).toString(16).padStart(baseHex.length, '0');
    const index = keyHex(code, size);
    if (!value || (!array && value.length !== baseHex.length) || mapping.has(index)) return -1;
    mapping.set(index, { code, size, text: unicode(value) });
  }
  return array && tokens[cursor++] !== ']' ? -1 : cursor;
}

function parseMap(source, kind) {
  const spaces = [];
  const cids = [];
  const mapping = new Map();
  const expected = source.match(/\bbegin(?:codespacerange|bfchar|bfrange|cidchar|cidrange)\b/g)?.length ?? 0;
  let blocks = 0;
  for (const block of source.matchAll(/(\d+)\s+begin(codespacerange|bfchar|bfrange|cidchar|cidrange)\b([\s\S]*?)\bend\2\b/g)) {
    blocks++;
    const count = parseInteger(block[1]);
    const type = block[2];
    const tokens = block[3].match(/<[^<>]*>|\[|\]|[^\s<>\[\]]+|[<>]/g) ?? [];
    if (count > MAX_MAP_ENTRIES || count > tokens.length) return null;
    let cursor = 0;
    for (let index = 0; index < count; index++) {
      const start = hex(tokens[cursor++], 8);
      const end = type.endsWith('char') ? start : hex(tokens[cursor++], 8);
      if (!start || !end || start.length !== end.length) return null;
      const range = { size: start.length / 2, start: Number.parseInt(start, 16), end: Number.parseInt(end, 16) };
      if (range.end < range.start) return null;
      if (type === 'codespacerange') {
        if (spaces.length >= 128) return null;
        spaces.push(range);
      } else if (type.startsWith('cid') && kind === 'cid') {
        const cid = parseInteger(tokens[cursor++]);
        if (!Number.isInteger(cid) || cid < 0 || cid + range.end - range.start > 65535 || cids.length >= MAX_MAP_ENTRIES) return null;
        cids.push({ ...range, cid });
      } else if (type.startsWith('bf') && kind === 'unicode') {
        cursor = addUnicode(mapping, tokens, cursor, range, type);
        if (cursor < 0) return null;
      } else return null;
    }
    if (cursor !== tokens.length) return null;
  }
  return blocks === expected ? { spaces, cids, mapping } : null;
}

function readMap(lib, object, kind, seen = []) {
  const key = lib.PDFName.of;
  const nameOf = (entry) => entry instanceof lib.PDFName ? entry.decodeText() : null;
  if (kind === 'cid' && nameOf(object) === 'Identity-H') {
    return { spaces: [{ size: 2, start: 0, end: 65535 }], cid: (value, size) => size === 2 ? value : null };
  }
  if (seen.length > 4 || seen.includes(object)) return null;
  const bytes = readFontStream(lib, object, MAX_CMAP_BYTES);
  if (!bytes) return null;
  const source = cmapText.decode(bytes).replace(/%[^\r\n]*/g, '');
  const mode = object.dict.lookup(key('WMode'));
  if (mode !== undefined && (!(mode instanceof lib.PDFNumber) || mode.asNumber() !== 0)) return null;
  for (const [, value] of source.matchAll(/\/WMode\s+([^\s]+)/g)) if (parseInteger(value) !== 0) return null;
  const local = parseMap(source, kind);
  if (!local) return null;
  const inherited = object.dict.lookup(key('UseCMap'));
  const named = [...source.matchAll(/\/([a-z0-9_.-]+)\s+usecmap\b/gi)];
  const useCount = source.match(/\busecmap\b/g)?.length ?? 0;
  if (named.length !== useCount || named.length > 1) return null;
  if (inherited && named.length && nameOf(inherited) !== named[0][1]) return null;
  const base = inherited ?? (named.length ? key(named[0][1]) : null);
  const parent = base ? readMap(lib, base, kind, [...seen, object]) : null;
  if (base && !parent) return null;

  const spaces = [...(parent?.spaces ?? []), ...local.spaces];
  if (!compileRanges(spaces, true)) return null;
  if (kind === 'unicode') {
    const mapping = new Map(parent?.mapping);
    for (const [key, value] of local.mapping) mapping.set(key, value);
    return mapping.size && mapping.size <= MAX_MAP_ENTRIES ? { spaces, mapping } : null;
  }
  const compiled = compileRanges(local.cids);
  if (!compiled || !spaces.length || (!compiled.sizes.length && !parent)) return null;
  return { spaces, cid(value, size) {
    const range = findRange(compiled.bySize[size] ?? [], value);
    return range ? range.cid + value - range.start : parent?.cid(value, size) ?? null;
  } };
}

export const readEncodingMap = (lib, object) => readMap(lib, object, 'cid');
export const readUnicodeMap = (lib, object) => readMap(lib, object, 'unicode');
