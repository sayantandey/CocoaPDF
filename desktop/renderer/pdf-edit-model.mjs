import {
  inspectPageTextRuns, MAX_REPLACEMENT_CHARACTERS, PdfTextEditError, replacePageTextRuns,
} from './pdf-text-edit.mjs';
import { finalizeShapedFonts, PdfShapeError, shapeReplacement } from './pdf-shaped-text.mjs';

const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_EDITED_BYTES = 72 * 1024 * 1024;
const MAX_PAGES = 300;
const MAX_LABELS = 150;
const MAX_REPLACEMENTS = 150;
export { MAX_REPLACEMENT_CHARACTERS };
export const MAX_EDIT_FONTS = 4;

export const DEFAULT_TEXT_SIZE = 14;

export class PdfEditError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}
const reject = (message) => { throw new PdfEditError(message); };
const angles = [0, 90, 180, 270];
const normalizeAngle = (angle) => ((angle % 360) + 360) % 360;

export function originalPages(count) {
  if (!Number.isInteger(count) || count < 1 || count > MAX_PAGES) {
    reject('The experimental editor supports PDFs with 1 to 300 pages.');
  }
  return Array.from({ length: count }, (_, index) => ({ source: index + 1, turn: 0, labels: [] }));
}

export function isOriginalDraft(pages, count) {
  return pages.length === count && pages.every(({ source, turn, labels, replacements }, index) => (
    source === index + 1 && turn === 0 && labels.length === 0 && !replacements?.length
  ));
}

export function revisePages(pages, source, edit) {
  const index = pages.findIndex((page) => page.source === source);
  if (index < 0) reject('Choose an existing page.');
  const updated = [...pages];
  const page = pages[index];
  switch (edit.kind) {
    case 'move': {
      if (![1, -1].includes(edit.step)) reject('Choose a direction to move the page.');
      const target = index + edit.step;
      if (target < 0 || target >= pages.length) return pages;
      [updated[target], updated[index]] = [page, pages[target]];
      break;
    }
    case 'rotate':
      if (![90, -90].includes(edit.step)) reject('Rotation must be a quarter turn.');
      updated[index] = { ...page, turn: normalizeAngle(page.turn + edit.step) };
      break;
    case 'remove':
      if (pages.length === 1) reject('Keep at least one page in the edited PDF.');
      updated.splice(index, 1);
      break;
    case 'label': {
      const label = checkLabel({ ...edit.label, turn: page.turn });
      if (pages.reduce((count, item) => count + item.labels.length, 0) >= MAX_LABELS) {
        reject('The experimental editor supports up to 150 text labels.');
      }
      updated[index] = { ...page, labels: [...page.labels, label] };
      break;
    }
    case 'replace-text': {
      const replacement = checkReplacement(edit.replacement);
      const previous = page.replacements?.find((item) => item.id === replacement.id);
      if (previous?.text === replacement.text && previous.fontId === replacement.fontId) return pages;
      if (!previous && replacement.text === replacement.original) return pages;
      const replacements = (page.replacements || []).filter((item) => item.id !== replacement.id);
      if (replacement.text !== replacement.original) replacements.push(replacement);
      replacements.sort((left, right) => left.id.localeCompare(right.id));
      updated[index] = { ...page, replacements };
      if (!replacements.length) delete updated[index].replacements;
      break;
    }
    default:
      reject('Unsupported change.');
  }
  return updated;
}

function checkLabel(label) {
  if (!label || typeof label.text !== 'string') reject('Enter text to place on the page.');
  const text = label.text.trim().normalize('NFC');
  if (!text || text.length > 160 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) {
    reject('Enter a single line of text with at most 160 characters.');
  }
  const { x, y, size, turn } = label;
  if (![x, y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)
      || !Number.isInteger(size) || size < 8 || size > 32 || !angles.includes(turn)) {
    reject('The text position or font size is invalid.');
  }
  return { text, x, y, size, turn };
}

function checkReplacement(replacement) {
  const { id, original, text, fontId } = replacement || {};
  if (typeof id !== 'string' || !/^\d+:\d+$/.test(id)
      || typeof original !== 'string' || !original.length || [...original].length > MAX_REPLACEMENT_CHARACTERS
      || typeof text !== 'string' || [...text].length > MAX_REPLACEMENT_CHARACTERS || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)
      || !text.isWellFormed()) {
    reject('Choose an editable text run and enter a single line of replacement text.');
  }
  if (fontId !== undefined && (typeof fontId !== 'string' || !/^[a-z\d:_-]{1,128}$/i.test(fontId))) {
    reject('Choose a valid font from the available fonts.');
  }
  return fontId === undefined ? { id, original, text } : { id, original, text, fontId };
}

function checkDraft(draft, sourceCount) {
  if (!Array.isArray(draft) || !draft.length || draft.length > sourceCount) reject('The page list is invalid.');
  const seen = new Set();
  const fontIds = new Set();
  let labelCount = 0;
  let replacementCount = 0;
  for (const page of draft) {
    if (!page || !Number.isInteger(page.source) || page.source < 1 || page.source > sourceCount
        || seen.has(page.source) || !angles.includes(page.turn) || !Array.isArray(page.labels)) {
      reject('The page order or rotation is invalid.');
    }
    seen.add(page.source);
    labelCount += page.labels.length;
    if (labelCount > MAX_LABELS) reject('The experimental editor supports up to 150 text labels.');
    page.labels.forEach(checkLabel);
    if (page.replacements === undefined) continue;
    if (!Array.isArray(page.replacements)) reject('The text replacement list is invalid.');
    replacementCount += page.replacements.length;
    if (replacementCount > MAX_REPLACEMENTS) reject('The editor supports up to 150 text replacements per PDF.');
    const ids = new Set();
    for (const replacement of page.replacements) {
      const { id, fontId } = checkReplacement(replacement);
      if (ids.has(id)) reject('Apply one replacement per source text run.');
      ids.add(id);
      if (fontId) fontIds.add(fontId);
    }
  }
  if (fontIds.size > MAX_EDIT_FONTS) reject('Choose up to four fallback fonts per PDF.');
}

async function readEditablePdf(lib, bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > MAX_INPUT_BYTES) {
    reject('Choose a PDF file up to 64 MiB.');
  }
  let doc;
  try {
    doc = await lib.PDFDocument.load(bytes, {
      forIncrementalUpdate: true,
      preserveXFA: true,
      throwOnInvalidObject: true,
      updateMetadata: false,
    });
  } catch (error) {
    if (error instanceof lib.EncryptedPDFError) reject('Encrypted PDFs cannot be edited.');
    // Encrypted object streams can fail strict parsing before the reader
    // reaches the trailer. Use a tolerant parse only to identify encryption.
    const context = await lib.PDFParser.forBytesWithOptions(bytes).parseDocument().catch(() => null);
    if (context?.trailerInfo.Encrypt) reject('Encrypted PDFs cannot be edited.');
    reject('The experimental editor could not read this PDF. You can still open it in the conversion workspace.');
  }
  if (doc.isEncrypted || doc.context.trailerInfo.Encrypt) reject('Encrypted PDFs cannot be edited.');

  const key = lib.PDFName.of;
  const isSignature = (object) => object instanceof lib.PDFDict
    && (object.get(key('Type')) === key('Sig') || object.has(key('ByteRange')));
  const signed = doc.catalog.has(key('Perms')) || doc.context.enumerateIndirectObjects().some(([, object]) => (
    isSignature(object) || (object instanceof lib.PDFDict && isSignature(object.get(key('V'))))
  ));
  if (signed) reject('Digitally signed PDFs cannot be edited because changes can invalidate their signatures.');

  const startxref = doc.context.pdfFileDetails.prevStartXRef;
  if (!Number.isSafeInteger(startxref) || startxref <= 0 || startxref >= bytes.byteLength) {
    reject('The editor requires a PDF with a valid cross-reference table.');
  }
  const pages = doc.getPages();
  if (!pages.length || pages.length > MAX_PAGES) {
    reject('The experimental editor supports PDFs with 1 to 300 pages.');
  }
  return { doc, pages };
}

export async function inspectEditablePdf(lib, bytes) {
  const { pages } = await readEditablePdf(lib, bytes);
  return { count: pages.length };
}

export async function createEditablePdfInspector(lib, bytes) {
  const { pages } = await readEditablePdf(lib, bytes);
  return {
    count: pages.length,
    inspectPage(number) {
      if (!Number.isInteger(number) || number < 1 || number > pages.length) reject('Choose an existing page.');
      return inspectPageTextRuns(lib, pages[number - 1]);
    },
  };
}

export async function inspectEditablePageText(lib, bytes, number) {
  const inspector = await createEditablePdfInspector(lib, bytes);
  return inspector.inspectPage(number);
}

function visibleBox(page) {
  const media = page.getMediaBox();
  const crop = page.getCropBox();
  const x = Math.max(media.x, crop.x);
  const y = Math.max(media.y, crop.y);
  const width = Math.min(media.x + media.width, crop.x + crop.width) - x;
  const height = Math.min(media.y + media.height, crop.y + crop.height) - y;
  const box = width > 0 && height > 0 ? { x, y, width, height } : media;
  if (![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) {
    reject('This page has invalid dimensions.');
  }
  return box;
}

function isolatePageContent(lib, page) {
  const node = page.node;
  const key = lib.PDFName.of;
  const contents = node.Contents();
  if (contents instanceof lib.PDFArray) node.set(key('Contents'), contents.clone());

  // PDF resources and content arrays can be shared by multiple pages.
  // Give this page its own dictionaries before drawText adds a font.
  const resources = node.Resources()?.clone();
  if (!resources) return;
  const fonts = resources.lookupMaybe(key('Font'), lib.PDFDict);
  if (fonts) resources.set(key('Font'), fonts.clone());
  node.set(key('Resources'), resources);
}

// Invert a PDF viewer's top-left coordinates using the same quarter-turn
// convention as the PDF /Rotate entry. Coordinates are measured in PDF units.
export function pagePoint(box, angle, rightward, downward) {
  const { x, y, width, height } = box;
  switch (normalizeAngle(angle)) {
    case 0: return { x: x + rightward, y: y + height - downward };
    case 90: return { x: x + downward, y: y + rightward };
    case 180: return { x: x + width - rightward, y: y + downward };
    case 270: return { x: x + width - downward, y: y + height - rightward };
    default: return reject('This page has an unsupported rotation.');
  }
}

function placeLabel(lib, page, font, characters, rawLabel, baseRotation) {
  const label = checkLabel(rawLabel);
  const box = visibleBox(page);
  const angle = normalizeAngle(baseRotation + label.turn);
  if (!angles.includes(angle)) reject('This page has an unsupported rotation.');
  const wide = angle % 180 ? box.height : box.width;
  const tall = angle % 180 ? box.width : box.height;
  if ([...label.text].some((character) => !characters.has(character.codePointAt(0)))) {
    reject('This text contains characters outside the editor’s built-in Helvetica character set.');
  }
  const textWidth = font.widthOfTextAtSize(label.text, label.size);
  const aboveBaseline = font.heightAtSize(label.size, { descender: false });
  const belowBaseline = Math.max(0, font.heightAtSize(label.size) - aboveBaseline);
  const margin = 2;
  if (textWidth + margin * 2 > wide || aboveBaseline + belowBaseline + margin * 2 > tall) {
    reject('The text will not fit on this page. Shorten it or choose a smaller font size.');
  }
  const rightward = Math.min(Math.max(label.x * wide, margin), wide - textWidth - margin);
  const downward = Math.min(Math.max(label.y * tall, aboveBaseline + margin), tall - belowBaseline - margin);
  page.drawText(label.text, {
    ...pagePoint(box, angle, rightward, downward),
    rotate: lib.degrees(angle),
    size: label.size,
    font,
    color: lib.rgb(0.10, 0.16, 0.26),
  });
}

function setPageOrder(lib, doc, keptPages) {
  const key = lib.PDFName.of;
  const root = doc.catalog.Pages();
  const parent = doc.catalog.get(key('Pages'));
  if (!(parent instanceof lib.PDFRef)) reject('This PDF has an unsupported page tree.');
  const inherited = ['Resources', 'MediaBox', 'CropBox', 'Rotate'].map(key);

  // Page references stay stable for links, form widgets and tagged structure.
  // Copy inherited attributes before moving leaves out of their old subtrees.
  for (const page of keptPages) {
    for (const name of inherited) {
      const attribute = page.node.getInheritableAttribute(name);
      if (attribute !== undefined && !page.node.has(name)) page.node.set(name, attribute);
    }
  }
  root.set(key('Kids'), doc.context.obj(keptPages.map((page) => page.ref)));
  root.set(key('Count'), lib.PDFNumber.of(keptPages.length));
  for (const page of keptPages) page.node.setParent(parent);
}

export async function writeEditedPdf(lib, bytes, draft, { fontkit, fonts = new Map(), fits } = {}) {
  const { doc, pages } = await readEditablePdf(lib, bytes);
  checkDraft(draft, pages.length);
  if (isOriginalDraft(draft, pages.length)) return bytes.slice();

  const font = draft.some((entry) => entry.labels.length)
    ? await doc.embedFont(lib.StandardFonts.Helvetica)
    : null;
  const characters = font ? new Set(font.getCharacterSet()) : null;
  const fitReports = [];
  const shaping = { lib, document: doc, fontkit, cache: new Map() };
  const shapeText = (id, text) => {
    const source = fonts.get(id);
    if (!source) throw new PdfEditError('Choose an available font to shape this text.', 'FONT_REQUIRED');
    return shapeReplacement({ ...shaping, fontSource: { ...source, id }, text });
  };
  const fallbackFonts = new Map();
  const getFallbackFont = async (id) => {
    const source = fonts.get(id);
    if (!fontkit || !(source?.bytes instanceof Uint8Array) || !source.bytes.byteLength) {
      reject('This fallback font is unavailable. Choose another available font.');
    }
    if (!fallbackFonts.has(id)) {
      doc.registerFontkit(fontkit);
      try {
        fallbackFonts.set(id, await doc.embedFont(source.bytes, { subset: !source.noSubsetting }));
      } catch {
        reject('This fallback font could not be embedded. Choose another available font.');
      }
    }
    return fallbackFonts.get(id);
  };
  for (const entry of draft) {
    const page = pages[entry.source - 1];
    const baseRotation = page.getRotation().angle;
    const angle = normalizeAngle(baseRotation + entry.turn);
    if ((entry.turn || entry.labels.length) && !angles.includes(normalizeAngle(baseRotation))) {
      reject('This page has an unsupported rotation.');
    }
    if (entry.replacements?.length) {
      try {
        const reports = await replacePageTextRuns(lib, page, entry.replacements, { getFallbackFont, shapeText });
        for (const report of reports) fitReports.push({ page: entry.source, ...report });
      } catch (error) {
        if (error instanceof PdfTextEditError || error instanceof PdfShapeError) {
          throw new PdfEditError(error.message, error.code);
        }
        throw error;
      }
    }
    if (entry.labels.length) isolatePageContent(lib, page);
    for (const label of entry.labels) placeLabel(lib, page, font, characters, label, baseRotation);
    if (entry.turn) page.setRotation(lib.degrees(angle));
  }

  if (draft.length !== pages.length || draft.some((entry, index) => entry.source !== index + 1)) {
    setPageOrder(lib, doc, draft.map((entry) => pages[entry.source - 1]));
  }
  try {
    await finalizeShapedFonts(shaping);
  } catch (error) {
    if (error instanceof PdfShapeError) throw new PdfEditError(error.message, error.code);
    throw error;
  }
  const updated = await doc.save({ addDefaultPage: false, updateFieldAppearances: false });
  if (updated.byteLength > MAX_EDITED_BYTES) reject('The edited PDF exceeds the 72 MiB save limit.');
  if (updated.byteLength <= bytes.byteLength || bytes.some((value, index) => value !== updated[index])) {
    reject('The editor could not preserve the original PDF bytes.');
  }
  fits?.push(...fitReports);
  return updated;
}
