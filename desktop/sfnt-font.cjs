'use strict';

const MaxFontBytes = 8 * 1024 * 1024;
const requiredTables = ['OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post'];
const unsupportedTables = ['CFF ', 'CFF2', 'fvar', 'gvar', 'COLR', 'CPAL', 'SVG ', 'sbix', 'CBDT', 'CBLC', 'EBDT', 'EBLC'];
const unicodeText = new TextDecoder('utf-16be', { fatal: true });

function embeddingPermissions(fsType) {
  const editableEmbedding = 0x0008;
  const noSubsetting = 0x0100;
  // Restricted, preview/print, bitmap-only, mixed and reserved values are
  // unsuitable for embedding into an editable PDF.
  if (!Number.isInteger(fsType) || fsType < 0 || fsType > 0xFFFF
      || (fsType & ~(editableEmbedding | noSubsetting)) !== 0) return null;
  return {
    embedding: fsType & editableEmbedding ? 'editable' : 'installable',
    allowSubset: !(fsType & noSubsetting),
  };
}

function fontNames(table) {
  const count = table.readUInt16BE(2);
  const storage = table.readUInt16BE(4);
  if (table.readUInt16BE(0) > 1 || count > 512 || 6 + count * 12 > storage || storage > table.length) return null;
  const names = new Map();
  for (let index = 0; index < count; index += 1) {
    const offset = 6 + index * 12;
    const platform = table.readUInt16BE(offset);
    const encoding = table.readUInt16BE(offset + 2);
    const language = table.readUInt16BE(offset + 4);
    const id = table.readUInt16BE(offset + 6);
    if (![1, 2, 6, 16, 17].includes(id)) continue;
    const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    if (!unicode && !(platform === 1 && encoding === 0)) continue;
    const length = table.readUInt16BE(offset + 8);
    const start = storage + table.readUInt16BE(offset + 10);
    if (!length || length > 480 || start + length > table.length) continue;
    const raw = table.subarray(start, start + length);
    if (!unicode && raw.some((byte) => byte > 0x7F)) continue;
    let value;
    try {
      value = (unicode ? unicodeText.decode(raw) : raw.toString('ascii')).trim();
    } catch {
      continue;
    }
    if (!value || value.length > 120 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) continue;
    const score = (language === 0x0409 ? 4 : 0) + (unicode ? 2 : 0);
    if (!names.has(id) || score > names.get(id).score) names.set(id, { value, score });
  }
  return {
    family: names.get(16)?.value || names.get(1)?.value,
    style: names.get(17)?.value || names.get(2)?.value || 'Regular',
    postscriptName: names.get(6)?.value || null,
  };
}

// Read only the directory and selected metadata tables. Both the system
// catalog and the checked copy sent to the editor use the same parser.
async function inspectFont(size, read) {
  if (!Number.isSafeInteger(size) || size < 12 || size > MaxFontBytes) return null;
  const header = await read(0, 12);
  if (header.readUInt32BE(0) !== 0x00010000 && header.toString('ascii', 0, 4) !== 'true') return null;
  const count = header.readUInt16BE(4);
  const directorySize = 12 + count * 16;
  if (!count || count > 128 || directorySize > size) return null;
  const directory = await read(12, count * 16);
  const tables = new Map();
  for (let index = 0; index < directory.length; index += 16) {
    const tag = directory.toString('latin1', index, index + 4);
    const offset = directory.readUInt32BE(index + 8);
    const length = directory.readUInt32BE(index + 12);
    if (tables.has(tag) || offset < directorySize || offset > size - length || !/^[ -~]{4}$/.test(tag)) return null;
    tables.set(tag, { offset, length });
  }
  if (requiredTables.some((tag) => !tables.get(tag)?.length)
      || unsupportedTables.some((tag) => tables.has(tag))) return null;
  const ranges = [...tables.values()].filter(({ length }) => length).sort((a, b) => a.offset - b.offset);
  if (ranges.some(({ offset, length }, index) => offset + length > (ranges[index + 1]?.offset ?? size))) return null;

  const os2 = tables.get('OS/2');
  const name = tables.get('name');
  const head = tables.get('head');
  const post = tables.get('post');
  const maxp = tables.get('maxp');
  const cmap = tables.get('cmap');
  if (os2.length < 64 || name.length < 6 || name.length > 65536 || head.length < 54
      || post.length < 32 || maxp.length < 6) return null;
  const metrics = await read(os2.offset, 64);
  if (metrics.readUInt16BE(0) > 5) return null;
  const permissions = embeddingPermissions(metrics.readUInt16BE(8));
  if (!permissions) return null;
  const fontHead = await read(head.offset, 54);
  const units = fontHead.readUInt16BE(18);
  if (fontHead.readUInt32BE(12) !== 0x5F0F3CF5 || units < 16 || units > 16384) return null;
  const glyphCount = (await read(maxp.offset, 6)).readUInt16BE(4);
  if (glyphCount === 0 || cmap.length < 4) return null;
  const names = fontNames(await read(name.offset, name.length));
  if (!names?.family) return null;
  const postscript = await read(post.offset, 16);
  const familyClass = metrics.readUInt16BE(30) >> 8;
  const selection = metrics.readUInt16BE(62);
  const weightClass = metrics.readUInt16BE(4);
  return {
    cmap,
    glyphCount,
    metadata: {
      ...names,
      ...permissions,
      weight: weightClass >= 1 && weightClass <= 1000 ? weightClass : (selection & 0x20 ? 700 : 400),
      italic: Boolean(selection & 0x201 || fontHead.readUInt16BE(44) & 0x02 || postscript.readInt32BE(4)),
      monospaced: postscript.readUInt32BE(12) !== 0,
      serif: [1, 2, 3, 4, 5, 7].includes(familyClass) ? true : (familyClass === 8 ? false : null),
    },
  };
}

module.exports = { MaxFontBytes, embeddingPermissions, inspectFont };
