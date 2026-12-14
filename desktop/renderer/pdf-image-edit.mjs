import { textOperations } from './pdf-text-edit-parser.mjs';
import { decodeStreams, updatedStream } from './pdf-text-edit.mjs';
import { loadVisualImages, MAX_VISUALS_PER_PAGE } from './pdf-visual-edit.mjs';

export class PdfImageEditError extends Error {}
const reject = (message = 'This page has unsupported image drawing instructions.') => {
  throw new PdfImageEditError(message);
};

export function normalizeImageEdit(raw) {
  const { id, dx = 0, dy = 0, scale = 100, remove = false, imageId } = raw ?? {};
  if (typeof id !== 'string' || !/^image:(?:0|[1-9]\d{0,5})$/.test(id)
      || ![dx, dy].every((v) => Number.isFinite(v) && Math.abs(v) <= 100000)
      || !Number.isFinite(scale) || scale < 1 || scale > 1000 || typeof remove !== 'boolean'
      || (imageId !== undefined && (typeof imageId !== 'string' || !/^[a-z0-9:_-]{1,128}$/i.test(imageId)))) {
    reject('Choose an existing image, valid offsets and a scale between 1% and 1000%.');
  }
  if (remove) return { id, remove: true };
  return imageId ? { id, dx, dy, scale, imageId } : { id, dx, dy, scale };
}

function multiply([a, b, c, d, e, f], [g, h, i, j, k, l]) {
  return [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f];
}

function imageBox([a, b, c, d, e, f]) {
  // The PDF image occupies a unit square, even when its pixels are non-square.
  return [
    e + Math.min(0, a) + Math.min(0, c), f + Math.min(0, b) + Math.min(0, d),
    e + Math.max(0, a) + Math.max(0, c), f + Math.max(0, b) + Math.max(0, d),
  ];
}

function intersect(a, b) {
  return [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
}

function within(clip, [left, bottom, right, top]) {
  return right > left && top > bottom && left >= clip[0] - 1e-6 && bottom >= clip[1] - 1e-6
    && right <= clip[2] + 1e-6 && top <= clip[3] + 1e-6;
}

function resourceName(lib, token) {
  if (token?.kind !== 'name' || !token.value || /#(?![a-f0-9]{2})/i.test(token.value)) reject();
  return lib.PDFName.of(token.value.replace(/#[a-f0-9]{2}/ig, (escape) => escape.toUpperCase()));
}

function placements(lib, page) {
  const key = lib.PDFName.of;
  const resources = page.node.Resources();
  const objects = resources?.lookup(key('XObject'));
  const contents = page.node.Contents();
  const found = new Map();
  if (!(objects instanceof lib.PDFDict) || !contents) return { found };
  const streams = decodeStreams(lib, contents);
  const saved = [];
  const userUnit = page.node.lookupMaybe(key('UserUnit'), lib.PDFNumber)?.asNumber() ?? 1;
  if (!Number.isFinite(userUnit) || userUnit <= 0 || userUnit > 75000) reject();
  const edges = ({ x, y, width, height }) => [x, y, x + width, y + height];
  const clip = intersect(edges(page.getMediaBox()), edges(page.getCropBox()));
  let state = { matrix: [1, 0, 0, 1, 0, 0], restricted: false, clip };
  let path = null;
  let inText = false;
  let marks = 0;
  let ordinal = 0;
  for (const [index, stream] of streams.entries()) {
    for (const { op, args, start, end } of textOperations(stream.bytes)) {
      switch (op) {
        case 'q':
          if (args.length || saved.length >= 128) reject();
          saved.push(state);
          break;
        case 'Q':
          if (args.length || !saved.length) reject();
          state = saved.pop();
          break;
        case 'cm': {
          if (inText || args.length !== 6 || args.some((arg) => arg.kind !== 'number')) reject();
          const matrix = multiply(state.matrix, args.map(({ value }) => value));
          if (matrix.some((value) => !Number.isFinite(value) || Math.abs(value) > 1e10)) reject();
          state = { ...state, matrix };
          break;
        }
        case 'BMC': case 'BDC':
          if (++marks > 128) reject();
          break;
        case 'EMC':
          if (--marks < 0) reject();
          break;
        case 'BT':
          if (inText || args.length) reject();
          inText = true;
          break;
        case 'ET':
          if (!inText || args.length) reject();
          inText = false;
          break;
        case 'gs': {
          const gs = resources.lookup(key('ExtGState'))?.lookup(resourceName(lib, args[0]));
          if (!(gs instanceof lib.PDFDict)) reject();
          if (gs.has(key('SMask')) && gs.lookup(key('SMask')) !== key('None')) state = { ...state, restricted: true };
          break;
        }
        case 'Tr':
          if (args[0]?.value >= 4) state = { ...state, restricted: true };
          break;
        // Many PDF producers apply a rectangular page-margin clip. Retain
        // its intersection across q/Q. Arbitrary paths stay read-only.
        case 're': {
          if (args.length !== 4 || args.some((arg) => arg.kind !== 'number')) reject();
          const [a, b, c, d] = state.matrix;
          const [x, y, w, h] = args.map((arg) => arg.value);
          path = path === null && ((!b && !c) || (!a && !d))
            ? imageBox(multiply(state.matrix, [w, 0, 0, h, x, y])) : false;
          break;
        }
        case 'm': case 'l': case 'c': case 'v': case 'y': case 'h':
          path = false;
          break;
        case 'W': case 'W*':
          state = path ? { ...state, clip: intersect(state.clip, path) } : { ...state, restricted: true };
          break;
        case 'S': case 's': case 'f': case 'F': case 'f*':
        case 'B': case 'B*': case 'b': case 'b*': case 'n':
          path = null;
          break;
        case 'Do': {
          if (args.length !== 1 || inText || path !== null || ordinal >= 100000) reject();
          // Stable even after rewriting a preceding Tj/TJ of a different size.
          const id = 'image:' + ordinal++;
          if (marks || state.restricted) break;
          const name = resourceName(lib, args[0]);
          const object = objects.lookup(name);
          if (!(object instanceof lib.PDFStream)) reject();
          const { dict } = object;
          if (dict.lookup(key('Subtype')) !== key('Image')
              || (dict.has(key('ImageMask')) && dict.lookup(key('ImageMask')) !== lib.PDFBool.False)
              || ['F', 'OC', 'OPI', 'StructParent', 'StructParents'].some((item) => dict.has(key(item)))) break;
          const width = dict.lookup(key('Width'), lib.PDFNumber).asNumber();
          const height = dict.lookup(key('Height'), lib.PDFNumber).asNumber();
          if (![width, height].every((v) => Number.isSafeInteger(v) && v > 0)) break;
          const [a, b, c, d] = state.matrix;
          const bounds = imageBox(state.matrix);
          if (Math.abs(a * d - b * c) < 1e-6 || !within(state.clip, bounds)) break;
          if (found.size >= 1000) reject();
          found.set(id, { details: { id, bounds, width, height }, name, matrix: state.matrix, clip: state.clip, userUnit,
            index, instruction: { start, end } });
          break;
        }
      }
    }
  }
  if (saved.length || inText || marks) reject();
  return { found, streams, contents, objects, resources };
}

export function inspectPageImages(lib, page) {
  try {
    return Array.from(placements(lib, page).found.values(), (image) => image.details);
  } catch {
    return [];
  }
}

function imageTransform({ matrix, clip, userUnit }, { dx, dy, scale }) {
  // Invert only the linear part to translate in page points through a
  // rotated, sheared or mirrored CTM. Scale about the original image center.
  const [a, b, c, d] = matrix;
  const det = a * d - b * c;
  const factor = scale / 100;
  const x = (1 - factor) / 2 + (dx * d - dy * c) / (det * userUnit);
  const y = (1 - factor) / 2 + (dy * a - dx * b) / (det * userUnit);
  const transform = [factor, 0, 0, factor, x, y].map((value) => {
    if (!Number.isFinite(value) || Math.abs(value) > 1e6) reject();
    return value.toFixed(10).replace(/\.?0+$/, '');
  });
  const bounds = imageBox(multiply(matrix, transform.map(Number)));
  if (!within(clip, bounds)) reject('The image must stay within the visible page and its clipping area.');
  return { bounds, command: transform.join(' ') + ' cm' };
}

export async function editPageImages(lib, doc, page, edits, images = new Map()) {
  if (!Array.isArray(edits) || edits.length > MAX_VISUALS_PER_PAGE) reject(`Choose up to ${MAX_VISUALS_PER_PAGE} existing images to edit.`);
  if (!edits.length) return [];
  let data;
  try { data = placements(lib, page); } catch { reject(); }
  const { found, streams, contents, objects, resources } = data;
  const reports = [];
  const patches = new Map();
  const names = new Map();
  let nextName = 0;
  const key = lib.PDFName.of;
  for (const raw of edits) {
    const edit = normalizeImageEdit(raw);
    const { id, imageId } = edit;
    const target = found.get(id);
    if (!target) reject('Select an available image once per page revision.');
    found.delete(id);
    const { index, instruction } = target;
    let output = '\n';
    if (edit.remove) {
      reports.push({ id, removed: true });
    } else {
      const { bounds, command } = imageTransform(target, edit);
      reports.push({ id, bounds });
      if (edit.dx === 0 && edit.dy === 0 && edit.scale === 100 && !imageId) continue;
      let name = target.name;
      if (imageId) {
        if (!names.has(imageId)) {
          do { name = key('CocoaPDFImage' + (++nextName)); } while (objects.has(name));
          names.set(imageId, name);
        }
        name = names.get(imageId);
      }
      output = '\nq ' + command + ' ' + name.asString() + ' Do Q\n';
    }
    if (!patches.has(index)) patches.set(index, []);
    patches.get(index).push({ instruction, output });
  }
  if (!patches.size) return reports;
  // Never edit a shared image, resource map, stream or content array in place.
  // Only the selected Do call gets the new object reference or local CTM.
  let local;
  if (names.size) {
    local = resources.clone();
    const replacements = objects.clone();
    let embedded;
    try { embedded = await loadVisualImages(doc, Array.from(names.keys(), (imageId) => ({ imageId })), images); }
    catch (error) { reject(error.message); }
    for (const [imageId, name] of names) replacements.set(name, embedded.get(imageId).ref);
    local.set(key('XObject'), replacements);
  }
  const array = contents instanceof lib.PDFArray ? contents.clone() : null;
  for (const [index, changes] of patches) {
    const stream = updatedStream(doc.context, lib, streams[index], changes);
    if (array) array.set(index, stream);
    else page.node.set(key('Contents'), stream);
  }
  if (array) page.node.set(key('Contents'), array);
  if (local) page.node.set(key('Resources'), local);
  return reports;
}
