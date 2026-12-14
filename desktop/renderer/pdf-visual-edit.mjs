const KINDS = new Set(['rect', 'ellipse', 'line', 'arrow', 'highlight', 'ink', 'image']);
const ANGLES = [0, 90, 180, 270];
const COLOR = /^#[\da-f]{6}$/i;
const IMAGE_ID = /^[\w:-]{1,128}$/;
const PNG_MAGIC = [137, 80, 78, 71, 13, 10, 26, 10];
const JPEG_FRAMES = new Set([0xc0, 0xc1, 0xc2]);
const PNG_DEPTHS = {
  0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16],
};
const PNG_CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4],
  [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
const MAX_IMAGE_PIXELS = 12_000_000;
const MAX_EDGE = 8192;
const MAX_INK_POINTS = 2048;
export const MAX_VISUAL_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_VISUALS_PER_PAGE = 200;

export class PdfVisualError extends Error {}
const reject = (message) => { throw new PdfVisualError(message); };
const within = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
const unit = (value) => within(value, 0, 1);
const clampUnit = (value) => Math.max(0, Math.min(1, value));

function inkGeometry(input) {
  if (!Array.isArray(input) || input.length < 2 || input.length > MAX_INK_POINTS) {
    reject('A freehand stroke needs between 2 and 2,048 points.');
  }
  const path = [];
  let left = 1;
  let right = 0;
  let top = 1;
  let bottom = 0;
  for (const point of input) {
    if (!Array.isArray(point) || point.length !== 2 || !unit(point[0]) || !unit(point[1])) {
      reject('Freehand points must stay within the page.');
    }
    const [x, y] = point;
    const previous = path.at(-1);
    if (previous?.[0] === x && previous?.[1] === y) continue;
    path.push([x, y]);
    left = Math.min(left, x); right = Math.max(right, x);
    top = Math.min(top, y); bottom = Math.max(bottom, y);
  }
  if (path.length < 2) reject('Draw a freehand stroke with a visible length.');
  return { x: left, y: top, width: right - left, height: bottom - top, path };
}

function boxGeometry(object, line) {
  const { x, y, width, height } = object;
  if (!unit(x) || !unit(y) || !within(width, line ? -1 : 0, 1) || !within(height, line ? -1 : 0, 1)
      || !within(x + width, -1e-9, 1 + 1e-9) || !within(y + height, -1e-9, 1 + 1e-9)
      || (line ? width === 0 && height === 0 : width <= 0 || height <= 0)) {
    reject('The position and dimensions must describe a visible object within the page.');
  }
  if (unit(x + width) && unit(y + height)) return { x, y, width, height };
  return { x, y, width: clampUnit(x + width) - x, height: clampUnit(y + height) - y };
}

export function normalizeVisual(object) {
  if (!object || typeof object !== 'object' || !KINDS.has(object.kind)) {
    reject('Choose a supported visual object.');
  }
  const { kind, turn = 0, stroke = 2 } = object;
  const color = object.color ?? (kind === 'highlight' ? '#ffee58' : '#25354a');
  const opacity = object.opacity ?? (kind === 'highlight' ? .28 : 1);
  const isLine = kind === 'line' || kind === 'arrow';
  const isFilledShape = kind === 'rect' || kind === 'ellipse' || kind === 'highlight';
  const fill = object.fill === true ? color : object.fill === false ? null : object.fill ?? null;
  if (!ANGLES.includes(turn) || typeof color !== 'string' || !COLOR.test(color)
      || (fill !== null && (typeof fill !== 'string' || !COLOR.test(fill)))
      || !within(stroke, 0, 32) || !unit(opacity)) {
    reject('The visual object has an invalid rotation, color, stroke, or opacity.');
  }
  if (stroke === 0 && (isLine || kind === 'ink' || (isFilledShape && kind !== 'highlight' && !fill))) {
    reject('Choose a positive stroke width for an outline.');
  }
  const result = {
    kind,
    turn,
    color: color.toLowerCase(),
    fill: isFilledShape && fill ? fill.toLowerCase() : null,
    stroke,
    opacity,
    ...(kind === 'ink' ? inkGeometry(object.path) : boxGeometry(object, isLine)),
  };
  if (kind === 'image') {
    if (typeof object.imageId !== 'string' || !IMAGE_ID.test(object.imageId)) {
      reject('Choose an image before placing it on the page.');
    }
    result.imageId = object.imageId;
  }
  return result;
}

function checkImageSize(width, height) {
  if (!within(width, 1, MAX_EDGE) || !within(height, 1, MAX_EDGE) || width * height > MAX_IMAGE_PIXELS) {
    reject('Images must fit within 8,192 pixels per edge and 12 megapixels.');
  }
}

function readPng(bytes, view) {
  if (bytes.length < 45 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) {
    reject('The PNG header is incomplete.');
  }
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  checkImageSize(width, height);
  const depth = bytes[24];
  const channels = PNG_CHANNELS[bytes[25]];
  const interlace = bytes[28];
  if (!PNG_DEPTHS[bytes[25]]?.includes(depth) || bytes[26] !== 0 || bytes[27] !== 0 || interlace > 1) {
    reject('This PNG uses an unsupported pixel format.');
  }

  const chunks = [bytes.subarray(0, 33)];
  const compressed = [];
  let ended = false;
  let offset = 33;
  let chunkCount = 0;
  while (offset + 12 <= bytes.length && ++chunkCount <= 4096) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    const end = offset + 12 + length;
    if (end > bytes.length || ['IHDR', 'acTL', 'fcTL', 'fdAT', 'CgBI'].includes(type)) {
      reject('Choose a complete, nonanimated PNG.');
    }
    if (type === 'IDAT') {
      compressed.push(bytes.subarray(offset + 8, end - 4));
      chunks.push(bytes.subarray(offset, end));
    } else if (type === 'PLTE' || type === 'tRNS') {
      if (length > 768) reject('The PNG color table is invalid.');
      chunks.push(bytes.subarray(offset, end));
    } else if (type === 'IEND') {
      if (length !== 0 || end !== bytes.length) reject('The PNG trailer is invalid.');
      chunks.push(bytes.subarray(offset, end));
      ended = true;
      break;
    } else if ((bytes[offset + 4] & 32) === 0) {
      reject('The PNG contains an unsupported critical chunk.');
    }
    // Other metadata is irrelevant to the PDF image. Exclude it before
    // calling the decoder so compressed ancillary chunks cannot be inflated.
    offset = end;
  }
  if (!ended || !compressed.some((chunk) => chunk.length)) reject('The PNG pixel data is incomplete.');
  const rowBytes = (columns) => 1 + Math.ceil(columns * depth * channels / 8);
  const inflatedSize = interlace ? ADAM7.reduce((size, [x, y, dx, dy]) => {
    const columns = Math.ceil((width - x) / dx);
    const rows = Math.ceil((height - y) / dy);
    return size + (columns > 0 && rows > 0 ? rows * rowBytes(columns) : 0);
  }, 0) : height * rowBytes(width);
  return { kind: 'png', width, height, chunks, compressed, inflatedSize };
}

function readJpeg(bytes, view) {
  if (view.getUint16(bytes.length - 2) !== 0xffd9) reject('The JPEG image is incomplete.');
  for (let offset = 2; offset + 4 < bytes.length;) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1];
    const length = view.getUint16(offset + 2);
    const end = offset + 2 + length;
    if (length < 2 || end > bytes.length || marker === 0xda || marker === 0xd9) break;
    if (JPEG_FRAMES.has(marker)) {
      if (length < 11 || bytes[offset + 4] !== 8 || ![1, 3, 4].includes(bytes[offset + 9])
          || length !== 8 + 3 * bytes[offset + 9]) break;
      const width = view.getUint16(offset + 7);
      const height = view.getUint16(offset + 5);
      checkImageSize(width, height);
      return { kind: 'jpeg', width, height };
    }
    offset = end;
  }
  reject('The JPEG header uses an unsupported image format.');
}

function inspectImage(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 4 || bytes.length > MAX_VISUAL_IMAGE_BYTES) {
    reject('Choose a PNG or JPEG image up to 8 MiB.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (PNG_MAGIC.every((byte, index) => bytes[index] === byte)) return readPng(bytes, view);
  if (view.getUint16(0) === 0xffd8) return readJpeg(bytes, view);
  reject('Choose a PNG or JPEG image.');
}

export function visualImageInfo(bytes) {
  const { kind, width, height } = inspectImage(bytes);
  return { kind, width, height };
}

async function checkPngInflation(chunks, expected) {
  let index = 0;
  const data = new ReadableStream({
    pull(controller) {
      if (index < chunks.length) controller.enqueue(chunks[index++]);
      else controller.close();
    },
  });
  const reader = data.pipeThrough(new DecompressionStream('deflate')).getReader();
  let size = 0;
  try {
    for (let result = await reader.read(); !result.done; result = await reader.read()) {
      size += result.value.length;
      if (size > expected) reject('The PNG pixel data exceeds its declared size.');
    }
    if (size !== expected) reject('The PNG pixel data is incomplete.');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function embedInspectedImage(doc, bytes, image) {
  try {
    if (image.kind === 'jpeg') return await doc.embedJpg(bytes);
    await checkPngInflation(image.compressed, image.inflatedSize);
    const clean = new Uint8Array(image.chunks.reduce((size, chunk) => size + chunk.length, 0));
    let offset = 0;
    for (const chunk of image.chunks) {
      clean.set(chunk, offset);
      offset += chunk.length;
    }
    return await doc.embedPng(clean);
  } catch (error) {
    if (error instanceof PdfVisualError) throw error;
    reject('CocoaPDF could not decode this image.');
  }
}

export async function embedVisualImage(doc, bytes) {
  return embedInspectedImage(doc, bytes, inspectImage(bytes));
}

function pageBox(page) {
  const media = page.getMediaBox();
  const crop = page.getCropBox();
  const x = Math.max(media.x, crop.x);
  const y = Math.max(media.y, crop.y);
  const width = Math.min(media.x + media.width, crop.x + crop.width) - x;
  const height = Math.min(media.y + media.height, crop.y + crop.height) - y;
  const box = width > 0 && height > 0 ? { x, y, width, height } : media;
  if (!within(box.x, -1e7, 1e7) || !within(box.y, -1e7, 1e7)
      || !within(box.width, .001, 1e7) || !within(box.height, .001, 1e7)) {
    reject('The page dimensions are outside the supported range.');
  }
  return box;
}

function displayedPage(box, rotation) {
  const { x, y, width, height } = box;
  const matrices = [
    [1, 0, 0, 1, x, y],
    [0, 1, -1, 0, x + width, y],
    [-1, 0, 0, -1, x + width, y + height],
    [0, -1, 1, 0, x, y + height],
  ];
  return {
    width: rotation % 180 ? height : width,
    height: rotation % 180 ? width : height,
    matrix: matrices[rotation / 90],
  };
}

function ellipse(lib, x, y, width, height) {
  const rx = width / 2;
  const ry = height / 2;
  const cx = x + rx;
  const cy = y + ry;
  const dx = rx * .5522847498;
  const dy = ry * .5522847498;
  return [
    lib.moveTo(cx + rx, cy),
    lib.appendBezierCurve(cx + rx, cy + dy, cx + dx, cy + ry, cx, cy + ry),
    lib.appendBezierCurve(cx - dx, cy + ry, cx - rx, cy + dy, cx - rx, cy),
    lib.appendBezierCurve(cx - rx, cy - dy, cx - dx, cy - ry, cx, cy - ry),
    lib.appendBezierCurve(cx + dx, cy - ry, cx + rx, cy - dy, cx + rx, cy),
    lib.closePath(),
  ];
}

function strokedPath(lib, visual, width, height) {
  const point = (x, y) => [x * width, (1 - y) * height];
  const { x, y, kind, stroke } = visual;
  if (kind === 'ink') {
    const [first, ...rest] = visual.path;
    return [lib.moveTo(...point(...first)), ...rest.map((entry) => lib.lineTo(...point(...entry)))];
  }
  const start = point(x, y);
  const [endX, endY] = point(x + visual.width, y + visual.height);
  const path = [lib.moveTo(...start), lib.lineTo(endX, endY)];
  if (kind === 'arrow') {
    const length = Math.hypot(endX - start[0], endY - start[1]);
    if (length > 0) {
      const head = Math.min(length * .35, Math.max(6, stroke * 3));
      const dx = head * (endX - start[0]) / length;
      const dy = head * (endY - start[1]) / length;
      path.push(
        lib.moveTo(endX - dx + dy / 2, endY - dy - dx / 2), lib.lineTo(endX, endY),
        lib.lineTo(endX - dx - dy / 2, endY - dy + dx / 2),
      );
    }
  }
  return path;
}

const pdfColor = (lib, hex) => lib.rgb(...[1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255));

function geometryOperators(lib, visual, frame, imageName) {
  const { width, height } = frame;
  const x = visual.x * width;
  const y = (1 - visual.y - visual.height) * height;
  const w = visual.width * width;
  const h = visual.height * height;
  if (visual.kind === 'image') {
    return [lib.concatTransformationMatrix(w, 0, 0, h, x, y), lib.drawObject(imageName)];
  }
  const fill = visual.kind === 'highlight' ? visual.fill ?? visual.color : visual.fill;
  const stroke = visual.kind === 'highlight' ? 0 : visual.stroke;
  const result = [];
  if (fill) result.push(lib.setFillingColor(pdfColor(lib, fill)));
  if (stroke) result.push(
    lib.setStrokingColor(pdfColor(lib, visual.color)), lib.setLineWidth(stroke),
    lib.restoreDashPattern(), lib.setLineCap(lib.LineCapStyle.Round), lib.setLineJoin(lib.LineJoinStyle.Round),
  );
  if (visual.kind === 'ellipse') result.push(...ellipse(lib, x, y, w, h));
  else if (visual.kind === 'rect' || visual.kind === 'highlight') result.push(lib.rectangle(x, y, w, h));
  else result.push(...strokedPath(lib, visual, width, height));
  result.push(fill ? (stroke ? lib.fillAndStroke() : lib.fill()) : lib.stroke());
  return result;
}

// An edit can reference the same image in several places, including both
// original-image replacements and added graphics. Embed those bytes once.
const imageCache = new WeakMap();

export async function loadVisualImages(doc, visuals, images) {
  let cache = imageCache.get(doc);
  if (!cache) {
    cache = { byBytes: new WeakMap(), pixels: 0, byteCount: 0 };
    imageCache.set(doc, cache);
  }
  const pending = new Map();
  let pixels = 0;
  let byteCount = 0;
  for (const { imageId } of visuals) {
    if (!imageId || pending.has(imageId)) continue;
    const entry = images.get(imageId);
    const bytes = entry instanceof Uint8Array ? entry : entry?.bytes;
    if (!bytes) reject('An image is unavailable. Choose the image again.');
    const image = inspectImage(bytes);
    pixels += image.width * image.height;
    byteCount += bytes.length;
    if (pixels > 24_000_000 || byteCount > 16 * 1024 * 1024) reject('The images on this page exceed the combined size limit.');
    pending.set(imageId, { bytes, image });
  }
  const embedded = new Map();
  for (const [id, { bytes, image }] of pending) {
    let stored = cache.byBytes.get(bytes);
    if (!stored) {
      const area = image.width * image.height;
      if (cache.pixels + area > 36_000_000 || cache.byteCount + bytes.length > 32 * 1024 * 1024) {
        reject('The combined image size exceeds the editing limit. Choose smaller images.');
      }
      stored = await embedInspectedImage(doc, bytes, image);
      cache.pixels += area;
      cache.byteCount += bytes.length;
      cache.byBytes.set(bytes, stored);
    }
    embedded.set(id, stored);
  }
  return embedded;
}

export async function drawVisuals(lib, doc, page, visuals, baseRotation, images = new Map()) {
  if (!Array.isArray(visuals) || visuals.length > MAX_VISUALS_PER_PAGE) reject('A page can contain up to 200 visual objects.');
  const normalized = visuals.map(normalizeVisual).filter((visual) => visual.opacity !== 0);
  if (!normalized.length) return;
  if (normalized.reduce((count, visual) => count + (visual.path?.length ?? 0), 0) > 16_384) {
    reject('The freehand strokes on this page contain too many points.');
  }
  if (!Number.isSafeInteger(baseRotation) || baseRotation % 90 !== 0) reject('The page rotation is unsupported.');
  const box = pageBox(page);
  const embedded = await loadVisualImages(doc, normalized, images);
  const key = lib.PDFName.of;
  const resources = page.node.Resources()?.clone() ?? doc.context.obj({});
  const cloneGroup = (name) => {
    const original = resources.lookup(key(name));
    if (original !== undefined && !(original instanceof lib.PDFDict)) reject('The page resources are unsupported.');
    const copy = original?.clone() ?? doc.context.obj({});
    resources.set(key(name), copy);
    return copy;
  };
  const graphicsStates = cloneGroup('ExtGState');
  const xObjects = cloneGroup('XObject');
  if (resources.has(key('Font'))) cloneGroup('Font');
  const imageNames = new Map();
  for (const [id, image] of embedded) {
    const imageName = xObjects.uniqueKey('CocoaVisualImage');
    xObjects.set(imageName, image.ref);
    imageNames.set(id, imageName);
  }

  const operators = [];
  const opacities = new Map();
  for (const visual of normalized) {
    const frame = displayedPage(box, ((baseRotation + visual.turn) % 360 + 360) % 360);
    if (visual.opacity < 1 && !opacities.has(visual.opacity)) {
      const name = graphicsStates.uniqueKey('CocoaVisualOpacity');
      graphicsStates.set(name, doc.context.obj({ Type: 'ExtGState', ca: visual.opacity, CA: visual.opacity }));
      opacities.set(visual.opacity, name);
    }
    operators.push(
      lib.pushGraphicsState(), lib.endPath(), lib.concatTransformationMatrix(...frame.matrix),
      lib.rectangle(0, 0, frame.width, frame.height), lib.clip(), lib.endPath(),
    );
    const opacity = opacities.get(visual.opacity);
    if (opacity) operators.push(lib.setGraphicsState(opacity));
    operators.push(...geometryOperators(lib, visual, frame, imageNames.get(visual.imageId)), lib.popGraphicsState());
  }

  const current = page.node.Contents();
  const contents = current instanceof lib.PDFArray
    ? current.clone() : doc.context.obj(current ? [page.node.get(key('Contents'))] : []);
  contents.push(doc.context.register(doc.context.contentStream(operators)));
  page.node.set(key('Resources'), resources);
  page.node.set(key('Contents'), contents);
}
