const SAVE_LIMIT = 192 * 1024 * 1024;
const encoder = new TextEncoder();
const assetName = /^(?:img|vector|formula)-[0-9a-f]{16}\.(?:jpg|jp2|png|svg)$/;
const reservedName = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export function safeDocumentName(name) {
  const sanitized = name
    .normalize('NFC')
    .replace(/\.pdf$/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '-')
    .replace(/^[. ]+|[. ]+$/g, '');
  const namePart = Array.from(sanitized).slice(0, 56).join('').replace(/[. ]+$/g, '') || 'document';
  return reservedName.test(namePart) ? '_' + namePart : namePart;
}

const values = {
  md: ['.md', 'markdown'],
  html: ['.html', 'html'],
  json: ['.json', 'semanticJSON'],
  report: ['.report.json', 'reportJSON'],
};

export function buildExport(payload, base, options) {
  const files = options.formats.map((format) => {
    const [extension, field] = values[format];
    const value = payload[field];
    if (typeof value !== 'string') throw new Error(`The conversion did not return ${field}.`);
    return { name: base + extension, data: encoder.encode(value) };
  });

  if (options.image_mode === 'reference' && options.formats.some((f) => f === 'md' || f === 'html')) {
    for (const [name, data] of Object.entries(payload.assets)) {
      if (!assetName.test(name)) throw new Error('The conversion returned an invalid asset name.');
      files.push({
        name: 'assets/' + name,
        data: Uint8Array.from(atob(data), (letter) => letter.charCodeAt(0)),
      });
    }
  }
  return files;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return value;
});

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function header(size, signature) {
  const view = new DataView(new ArrayBuffer(size));
  view.setUint32(0, signature, true);
  return view;
}

export async function zipFiles(files) {
  if (!files.length || files.length > 65535) throw new Error('Too many files for a ZIP export.');
  let offset = 0;
  let directorySize = 0;
  const used = new Set();
  const contents = [];
  const directory = [];
  for (const file of files) {
    const key = file.name.toLowerCase();
    if (used.has(key) || file.name.split('/').some((segment) => (
      !segment || segment === '.' || segment === '..' || segment.includes('\\') || segment.includes(':')
    ))) throw new Error('Invalid or duplicate ZIP entry.');
    used.add(key);

    const name = encoder.encode(file.name);
    const size = file.data.length;
    const entrySize = 30 + name.length + size;
    const centralSize = 46 + name.length;
    if (22 + offset + entrySize + directorySize + centralSize > SAVE_LIMIT) {
      throw new Error('The export exceeds the 192 MiB save limit. Select fewer files or pages.');
    }

    const checksum = crc32(file.data);
    const local = header(30, 0x04034b50);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 name
    local.setUint16(12, 0x21, true); // 1980-01-01 (ZIP epoch)
    local.setUint32(14, checksum, true);
    local.setUint32(18, size, true);
    local.setUint32(22, size, true);
    local.setUint16(26, name.length, true);
    contents.push(local.buffer, name, file.data);

    const central = header(46, 0x02014b50);
    central.setUint16(4, 20, true);
    central.setUint16(6, 20, true);
    central.setUint16(8, 0x0800, true);
    central.setUint16(14, 0x21, true);
    central.setUint32(16, checksum, true);
    central.setUint32(20, size, true);
    central.setUint32(24, size, true);
    central.setUint16(28, name.length, true);
    central.setUint32(42, offset, true);
    directory.push(central.buffer, name);

    offset += entrySize;
    directorySize += centralSize;
  }
  const end = header(22, 0x06054b50);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, directorySize, true);
  end.setUint32(16, offset, true);
  return new Uint8Array(await new Blob([...contents, ...directory, end.buffer]).arrayBuffer());
}
