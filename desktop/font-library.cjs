'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const { lstat, open, opendir, realpath } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { MaxFontBytes, inspectFont } = require('./sfnt-font.cjs');
const bundledHashes = require('./fonts/manifest.json');

const readFlags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
const fontExtension = /\.(ttf|otf)$/i;
const fontID = /^(bundled|system):[a-f0-9-]{36}$/;
const maxCatalogEntries = 1024;
const maxCoveragePoints = 1024;
const maxCmapBytes = 1024 * 1024;
// Keep the same Unicode subtable preference as the Fontkit PDF writer.
const unicodeEncodings = [[3, 10], [0, 6], [0, 4], [3, 1], [0, 3], [0, 2], [0, 1], [0, 0]];

function systemFontRoots() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const windows = process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows';
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [path.join(windows, 'Fonts'), path.join(local, 'Microsoft', 'Windows', 'Fonts')];
  }
  if (process.platform === 'darwin') {
    return ['/System/Library/Fonts', '/Library/Fonts', path.join(home, 'Library', 'Fonts')];
  }
  const dataHome = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return ['/usr/share/fonts', '/usr/local/share/fonts', path.join(dataHome, 'fonts'), path.join(home, '.fonts')];
}

function within(root, file) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep)
    && !path.isAbsolute(relative);
}

function sameFile(before, after) {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size
    && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

async function readExact(handle, offset, length) {
  const data = Buffer.alloc(length);
  let cursor = 0;
  while (cursor < length) {
    const { bytesRead } = await handle.read(data, cursor, length - cursor, offset + cursor);
    if (bytesRead === 0) throw new Error('Incomplete font file.');
    cursor += bytesRead;
  }
  return data;
}

async function withFont(root, file, expected, read) {
  let handle;
  try {
    const resolved = await realpath(file);
    if (!within(root, resolved) || (expected && resolved !== file)) return null;
    const before = await lstat(resolved, { bigint: true });
    if (!before.isFile() || before.size < 12n || before.size > BigInt(MaxFontBytes)
        || (expected && !sameFile(expected, before))) return null;
    handle = await open(resolved, readFlags);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameFile(before, opened) || await realpath(resolved) !== resolved) return null;
    const result = await read(Number(opened.size), (offset, length) => readExact(handle, offset, length));
    if (!result || !sameFile(opened, await handle.stat({ bigint: true }))) return null;
    return { resolved, fingerprint: opened, result };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

async function* scanFonts(root, budget) {
  const pending = [{ directory: root, depth: 0 }];
  while (pending.length && budget.directories > 0 && budget.entries > 0) {
    const { directory, depth } = pending.shift();
    budget.directories -= 1;
    const handle = await opendir(directory).catch(() => null);
    if (!handle) continue;
    try {
      for await (const entry of handle) {
        if (budget.entries === 0) return;
        budget.entries -= 1;
        const file = path.join(directory, entry.name);
        if (entry.isDirectory() && depth < 6 && pending.length < budget.directories) {
          pending.push({ directory: file, depth: depth + 1 });
        } else if (entry.isFile() && fontExtension.test(entry.name)) {
          yield file;
        }
      }
    } catch {
      // An optional OS font directory can disappear during enumeration.
    }
  }
}

function digestOf(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function inspectBytes(bytes) {
  return inspectFont(bytes.length, (offset, length) => bytes.subarray(offset, offset + length));
}

async function coversFont(entry, points, readCmapMappings) {
  if (entry.cmap.length > maxCmapBytes) return false;
  const loaded = await withFont(entry.root, entry.file, entry.fingerprint, async (_size, read) => {
    const bytes = await read(entry.cmap.offset, entry.cmap.length);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const mappings = readCmapMappings(view, 0, bytes.length);
    if (!mappings) return false;
    for (const [platform, encoding] of unicodeEncodings) {
      const match = mappings.find((map) => map.platform === platform && map.encoding === encoding);
      if (!match) continue;
      if (!match.glyphAt) return false;
      return points.every((point) => {
        const glyph = match.glyphAt(point);
        return glyph > 0 && glyph < entry.glyphCount;
      });
    }
    return false;
  });
  return loaded?.result === true;
}

function createFontLibrary({ bundledDirectory, roots = systemFontRoots() } = {}) {
  let pending;
  let readers = 0;

  async function scan() {
    const entries = new Map();
    const seen = new Set();
    async function add(root, file, source, digest) {
      const loaded = await withFont(root, file, null, async (size, read) => {
        if (!digest) return inspectFont(size, read);
        const bytes = await read(0, size);
        return digestOf(bytes) === digest ? inspectBytes(bytes) : null;
      });
      if (!loaded || seen.has(loaded.resolved)) return;
      seen.add(loaded.resolved);
      const id = source + ':' + randomUUID();
      entries.set(id, {
        metadata: { ...loaded.result.metadata, id, source },
        cmap: loaded.result.cmap,
        glyphCount: loaded.result.glyphCount,
        file: loaded.resolved,
        fingerprint: loaded.fingerprint,
        root,
        digest,
      });
    }

    const bundled = bundledDirectory && await realpath(bundledDirectory).catch(() => null);
    if (bundled) {
      for (const [name, digest] of Object.entries(bundledHashes)) {
        await add(bundled, path.join(bundled, name), 'bundled', digest);
      }
    }
    const budget = { directories: 512, entries: 8192, files: 2048 };
    for (const candidate of roots) {
      if (!path.isAbsolute(candidate)) continue;
      const root = await realpath(candidate).catch(() => null);
      if (!root) continue;
      const batch = [];
      for await (const file of scanFonts(root, budget)) {
        if (budget.files === 0 || entries.size + batch.length >= maxCatalogEntries) break;
        budget.files -= 1;
        batch.push(add(root, file, 'system'));
        if (batch.length === 8) await Promise.all(batch.splice(0));
      }
      await Promise.all(batch);
      if (budget.files === 0 || entries.size >= maxCatalogEntries) break;
    }
    return entries;
  }

  return {
    async listFonts() {
      const entries = await (pending ||= scan());
      return [...entries.values()].map(({ metadata }) => metadata).sort((a, b) => (
        a.family.localeCompare(b.family, 'en') || a.weight - b.weight || Number(a.italic) - Number(b.italic)
          || a.source.localeCompare(b.source, 'en')
      ));
    },
    async findCoveringFont(ids, text) {
      if (!Array.isArray(ids) || ids.length > maxCatalogEntries
          || ids.some((id) => typeof id !== 'string' || !fontID.test(id))
          || typeof text !== 'string' || text.length > maxCoveragePoints * 2
          || !text.isWellFormed() || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)) {
        throw new Error('Invalid Desktop font coverage request.');
      }
      const codePoints = [...text];
      if (codePoints.length > maxCoveragePoints) throw new Error('Invalid Desktop font coverage request.');
      if (!ids.length || !codePoints.length) return null;
      const points = [...new Set(codePoints.map((point) => point.codePointAt(0)))];
      const entries = await (pending ||= scan());
      const candidates = [...new Set(ids)].map((id) => entries.get(id)).filter(Boolean);
      if (readers >= 2) throw new Error('Wait for the current font to load.');
      readers += 1;
      try {
        const { readCmapMappings } = await import('./renderer/pdf-font-cmap.mjs');
        for (let index = 0; index < candidates.length; index += 4) {
          const batch = candidates.slice(index, index + 4);
          const coverage = await Promise.all(batch.map((entry) => coversFont(entry, points, readCmapMappings)));
          const match = coverage.indexOf(true);
          if (match !== -1) return batch[match].metadata.id;
        }
        return null;
      } finally {
        readers -= 1;
      }
    },
    async readFont(id) {
      if (typeof id !== 'string' || !fontID.test(id)) throw new Error('Unknown Desktop font.');
      const entries = await (pending ||= scan());
      const entry = entries.get(id);
      if (!entry) throw new Error('Unknown Desktop font.');
      if (readers >= 2) throw new Error('Wait for the current font to load.');
      readers += 1;
      try {
        const loaded = await withFont(entry.root, entry.file, entry.fingerprint, async (size, read) => {
          const bytes = await read(0, size);
          if (entry.digest && digestOf(bytes) !== entry.digest) return null;
          const parsed = await inspectBytes(bytes);
          return parsed ? { ...parsed.metadata, bytes: new Uint8Array(bytes) } : null;
        });
        if (!loaded) throw new Error('The selected font changed or no longer permits embedding. Choose another font.');
        return { ...loaded.result, id, source: entry.metadata.source };
      } finally {
        readers -= 1;
      }
    },
  };
}

module.exports = { createFontLibrary };
