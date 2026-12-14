import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { getDocument, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';

const require = createRequire(import.meta.url);
const pdfjsDirectory = dirname(require.resolve('pdfjs-dist/package.json'));
// PDF.js requires a trailing slash even when its Node backend reads a path.
const standardFontDataUrl = join(pdfjsDirectory, 'standard_fonts') + '/';

export async function snapshots(bytes, scale = 2) {
  const task = getDocument({
    data: bytes.slice(),
    standardFontDataUrl,
    useSystemFonts: false,
    verbosity: VerbosityLevel.ERRORS,
  });
  try {
    const pdf = await task.promise;
    const captures = [];
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const viewport = page.getViewport({ scale });
      const width = Math.ceil(viewport.width);
      const height = Math.ceil(viewport.height);
      const target = pdf.canvasFactory.create(width, height);
      try {
        const { canvas, context } = target;
        await page.render({ canvas, viewport }).promise;
        const pixels = Buffer.from(context.getImageData(0, 0, width, height).data);
        const { items, styles } = await page.getTextContent({ disableNormalization: true });
        captures.push({ width, height, pixels, viewport, items, styles });
      } finally {
        pdf.canvasFactory.destroy(target);
      }
    }
    return captures;
  } finally {
    await task.destroy();
  }
}

export function textItem(page, text) {
  const found = page.items.filter((item) => item.str?.trim() === text);
  assert.equal(found.length, 1, `expected exactly one extracted occurrence of "${text}"`);
  return found[0];
}

export function replacementRun(page, expected, line, trailingText) {
  const limit = textItem(page, trailingText).transform[4];
  const lineItems = page.items.filter((item) => (
    item.str && item.transform[5] === line.y && item.transform[4] >= line.x && item.transform[4] < limit
  ));
  // PDF.js can emit a separate item when the embedded font changes. Joining
  // exactly retains a space synthesized from any unintended glyph gap.
  assert.equal(lineItems.map((item) => item.str).join('').trim(), expected);
  const glyphs = lineItems.filter((item) => item.str.trim());
  const first = glyphs[0];
  const last = glyphs.at(-1);
  return { ...first, width: last.transform[4] + last.width - first.transform[4] };
}

export function assertSameTextPlacement(before, after, text) {
  const original = textItem(before, text);
  const edited = textItem(after, text);
  assert.ok(edited.transform.every((value, index) => Math.abs(value - original.transform[index]) < 1e-6),
    `"${text}" must stay at its source coordinates`);
  assert.ok(Math.abs(edited.width - original.width) < 1e-6, `"${text}" must keep its width`);
  assert.ok(Math.abs(edited.height - original.height) < 1e-6, `"${text}" must keep its height`);
}

export function viewportBounds(viewport, [left, bottom, right, top]) {
  const [x0, y0] = viewport.convertToViewportPoint(left, bottom);
  const [x1, y1] = viewport.convertToViewportPoint(right, top);
  return [Math.floor(Math.min(x0, x1)), Math.floor(Math.min(y0, y1)),
    Math.ceil(Math.max(x0, x1)), Math.ceil(Math.max(y0, y1))];
}

export function rasterDifferences(before, after, expectedBounds) {
  assert.equal(after.width, before.width);
  assert.equal(after.height, before.height);
  const [left, top, right, bottom] = expectedBounds;
  let changed = 0;
  let outside = 0;
  for (let y = 0; y < before.height; y++) {
    for (let x = 0; x < before.width; x++) {
      const offset = 4 * (y * before.width + x);
      if (before.pixels.readUInt32LE(offset) === after.pixels.readUInt32LE(offset)) continue;
      changed++;
      if (x < left || x >= right || y < top || y >= bottom) outside++;
    }
  }
  return { changed, outside };
}

export function assertLocalizedRasterEdit(before, after, expectedBounds) {
  const { changed, outside } = rasterDifferences(before, after, expectedBounds);
  assert.ok(changed >= 50, `expected visible edited glyphs, got ${changed} changed pixels`);
  assert.equal(outside, 0, 'pixels outside the expected edit region must stay identical');
}
