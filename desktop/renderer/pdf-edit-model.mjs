import {
  inspectPageTextRuns, MAX_REPLACEMENT_CHARACTERS, normalizeTextStyle, PdfTextEditError, replacePageTextRuns,
} from './pdf-text-edit.mjs';
import { finalizeShapedFonts, PdfShapeError, shapeReplacement } from './pdf-shaped-text.mjs';
import { drawVisuals, normalizeVisual } from './pdf-visual-edit.mjs';
import { editPageImages, inspectPageImages, normalizeImageEdit } from './pdf-image-edit.mjs';
import { structuralRecord, hasOrphanPage } from './pdf-edit-integrity.mjs';
import { applyPageFields, inspectPageFields, normalizeFieldEdit } from './pdf-form-edit.mjs';

const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_EDITED_BYTES = 72 * 1024 * 1024;
const MAX_PAGES = 300;
const MAX_LABELS = 150;
const MAX_REPLACEMENTS = 150;
const MAX_VISUALS = 200;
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
  return pages.length === count && pages.every(({ source, turn, labels, replacements, visuals, imageEdits, fields }, index) => (
    source === index + 1 && turn === 0 && labels.length === 0 && !replacements?.length
      && !visuals?.length && !imageEdits?.length && !fields?.length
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
      const previous = page.labels[edit.index];
      if (edit.index !== undefined && (!Number.isInteger(edit.index) || !previous)) reject('Select a text label.');
      const label = checkLabel({ ...edit.label, turn: previous?.turn ?? page.turn });
      if (!previous && pages.reduce((count, item) => count + item.labels.length, 0) >= MAX_LABELS) {
        reject('The experimental editor supports up to 150 text labels.');
      }
      const labels = [...page.labels];
      labels[edit.index ?? labels.length] = label;
      updated[index] = { ...page, labels };
      break;
    }
    case 'visual': {
      const visuals = [...(page.visuals ?? [])];
      if (edit.index !== undefined && (!Number.isInteger(edit.index) || !visuals[edit.index])) reject('Select a graphic.');
      const turn = visuals[edit.index]?.turn ?? page.turn;
      visuals[edit.index ?? visuals.length] = normalizeVisual({ ...edit.visual, turn });
      updated[index] = { ...page, visuals };
      break;
    }
    case 'remove-addition': {
      const key = edit.collection;
      if (!['labels', 'visuals'].includes(key) || !Number.isInteger(edit.index) || !page[key]?.[edit.index]) {
        reject('Select a label or graphic to remove.');
      }
      const entries = page[key].filter((_, i) => i !== edit.index);
      updated[index] = { ...page, [key]: entries };
      if (!entries.length && key === 'visuals') delete updated[index].visuals;
      break;
    }
    case 'edit-image': {
      const image = normalizeImageEdit(edit.image);
      const imageEdits = (page.imageEdits ?? []).filter((entry) => entry.id !== image.id);
      if (image.remove || image.imageId || image.dx || image.dy || image.scale !== 100) imageEdits.push(image);
      updated[index] = { ...page, imageEdits };
      if (!imageEdits.length) delete updated[index].imageEdits;
      break;
    }
    case 'field': {
      const field = normalizeFieldEdit(edit.field);
      const fields = (page.fields ?? []).filter((item) => item.id !== field.id);
      if (edit.original !== field.value) fields.push(field);
      updated[index] = { ...page, fields };
      if (!fields.length) delete updated[index].fields;
      break;
    }
    case 'replace-text': {
      const replacement = checkReplacement(edit.replacement);
      const previous = page.replacements?.find((item) => item.id === replacement.id);
      if (JSON.stringify(previous) === JSON.stringify(replacement)) return pages;
      const changed = replacement.text !== replacement.original || replacement.style || replacement.spans;
      if (!previous && !changed) return pages;
      const replacements = (page.replacements || []).filter((item) => item.id !== replacement.id);
      if (changed) replacements.push(replacement);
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

function checkFontId(fontId) {
  if (fontId !== undefined && (typeof fontId !== 'string' || !/^[a-z\d:_-]{1,128}$/i.test(fontId))) {
    reject('Choose a valid font from the available fonts.');
  }
}

function checkLabel(label) {
  if (!label || typeof label.text !== 'string') reject('Enter text to place on the page.');
  const text = label.text.trim().replace(/\r\n?/g, '\n').normalize('NFC');
  const multiline = label.multiline === true;
  if (!multiline && (text.length > 160 || text.includes('\n'))) {
    reject('Enter a single line of text with at most 160 characters.');
  }
  if (!text || text.length > 2048 || !text.isWellFormed() || text.split('\n').length > 32
      || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text.replaceAll('\n', ''))) {
    reject('Enter up to 32 lines and 2,048 characters.');
  }
  const { x, y, size, turn } = label;
  if (![x, y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)
      || !Number.isFinite(size) || size < 4 || size > 200 || !angles.includes(turn)) {
    reject('The text position or font size is invalid.');
  }
  const { fontId, color = '#1a2942', align = 'left', leading = 1.3 } = label;
  checkFontId(fontId);
  if (typeof color !== 'string' || !/^#[a-f0-9]{6}$/i.test(color) || !['left', 'center', 'right'].includes(align)
      || !Number.isFinite(leading) || leading < 1 || leading > 3) reject('Invalid text box styling.');
  return { text, x, y, size, turn, multiline, fontId, color, align, leading };
}

function checkReplacement(replacement) {
  const { id, original, text, fontId } = replacement || {};
  if (typeof id !== 'string' || !/^\d+:\d+$/.test(id)
      || typeof original !== 'string' || !original.length || [...original].length > MAX_REPLACEMENT_CHARACTERS
      || typeof text !== 'string' || [...text].length > MAX_REPLACEMENT_CHARACTERS || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)
      || !text.isWellFormed()) {
    reject('Choose an editable text run and enter a single line of replacement text.');
  }
  checkFontId(fontId);
  const checked = { id, original, text };
  if (fontId !== undefined) checked.fontId = fontId;
  const style = normalizeTextStyle(replacement.style, original);
  if (style) checked.style = style;
  else if (text !== original && replacement.style?.start !== undefined) {
    // Keep an unformatted selection in the draft. A later, disjoint edit
    // addresses the original glyph indices even if this one changed length.
    const { start, end } = replacement.style;
    if (start !== 0 || end !== original.length) checked.style = { start, end };
  }
  if (replacement.spans !== undefined) {
    if (!Array.isArray(replacement.spans) || !replacement.spans.length || replacement.spans.length > 32) {
      reject('Apply up to 32 independent styles to one run.');
    }
    checked.spans = replacement.spans.map((span) => {
      const range = normalizeTextStyle(span?.style, original);
      const { start, end } = span?.style ?? {};
      if (!Number.isInteger(start) || !Number.isInteger(end) || typeof span.text !== 'string' || !span.text.isWellFormed()
          || span.text.length > 2 * MAX_REPLACEMENT_CHARACTERS || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(span.text)) {
        reject('Select a complete range of original characters to format.');
      }
      checkFontId(span.fontId);
      return { style: { ...range, start, end }, text: span.text, fontId: span.fontId };
    });
  }
  return checked;
}

function checkDraft(draft, sourceCount) {
  if (!Array.isArray(draft) || !draft.length || draft.length > sourceCount) reject('The page list is invalid.');
  const seen = new Set();
  const fontIds = new Set();
  let labelCount = 0;
  let visualCount = 0;
  let fieldCount = 0;
  let replacementCount = 0;
  for (const page of draft) {
    if (!page || !Number.isInteger(page.source) || page.source < 1 || page.source > sourceCount
        || seen.has(page.source) || !angles.includes(page.turn) || !Array.isArray(page.labels)) {
      reject('The page order or rotation is invalid.');
    }
    seen.add(page.source);
    labelCount += page.labels.length;
    if (labelCount > MAX_LABELS) reject('The experimental editor supports up to 150 text labels.');
    for (const label of page.labels) {
      const { fontId } = checkLabel(label);
      if (fontId) fontIds.add(fontId);
    }
    for (const key of ['visuals', 'imageEdits']) {
      if (page[key] === undefined) continue;
      if (!Array.isArray(page[key])) reject('The graphic list is invalid.');
      visualCount += page[key].length;
      if (visualCount > MAX_VISUALS) reject('Use up to 200 graphics and image changes per document.');
      page[key].forEach(key === 'visuals' ? normalizeVisual : normalizeImageEdit);
    }
    if (page.fields !== undefined) {
      if (!Array.isArray(page.fields)) reject('The form field list is invalid.');
      fieldCount += page.fields.length;
      if (fieldCount > 200) reject('Fill up to 200 form fields per PDF.');
      page.fields.forEach(normalizeFieldEdit);
    }
    if (page.replacements === undefined) continue;
    if (!Array.isArray(page.replacements)) reject('The text replacement list is invalid.');
    replacementCount += page.replacements.length;
    if (replacementCount > MAX_REPLACEMENTS) reject('The editor supports up to 150 text replacements per PDF.');
    const ids = new Set();
    for (const replacement of page.replacements) {
      const { id, fontId, spans } = checkReplacement(replacement);
      if (ids.has(id)) reject('Apply one replacement per source text run.');
      ids.add(id);
      if (fontId) fontIds.add(fontId);
      for (const span of spans ?? []) if (span.fontId) fontIds.add(span.fontId);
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
  const { doc, pages } = await readEditablePdf(lib, bytes);
  return {
    count: pages.length,
    inspectPage(number) {
      if (!Number.isInteger(number) || number < 1 || number > pages.length) reject('Choose an existing page.');
      const page = pages[number - 1];
      let images = [];
      try { images = inspectPageImages(lib, page); } catch { /* Other edit tools remain available. */ }
      return { ...inspectPageTextRuns(lib, page), images, fields: inspectPageFields(lib, doc, page) };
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
  const original = contents instanceof lib.PDFArray ? contents.asArray() : contents ? [node.get(key('Contents'))] : [];
  const context = node.context;
  const wrapped = original.length ? [context.getPushGraphicsStateContentStream(), ...original,
    context.getPopGraphicsStateContentStream()] : [];
  node.set(key('Contents'), context.obj(wrapped));
  const resources = node.Resources()?.clone() ?? context.obj({});
  for (const group of ['Font', 'XObject', 'ExtGState']) {
    resources.set(key(group), resources.lookupMaybe(key(group), lib.PDFDict)?.clone() ?? context.obj({}));
  }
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

async function placeLabel(lib, page, label, baseRotation, font, shapeText) {
  const box = visibleBox(page);
  const angle = normalizeAngle(baseRotation + label.turn);
  const wide = angle % 180 ? box.height : box.width;
  const tall = angle % 180 ? box.width : box.height;
  const { size, fontId } = label;
  const lines = label.text.split('\n');
  const characters = new Set(font.getCharacterSet());
  const measured = [];
  for (const text of lines) {
    if (!text.trim()) {
      measured.push(null);
      continue;
    }
    if ([...text].some((character) => !characters.has(character.codePointAt(0)))) {
      throw new PdfEditError(fontId ? 'The selected font cannot display this text.' :
        'This text contains characters outside the editor’s built-in Helvetica character set.', 'FONT_REQUIRED');
    }
    if (fontId && /[\p{M}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}]/u.test(text)) {
      const shaped = shapeText(fontId, text);
      measured.push({
        width: (Math.max(shaped.advance, shaped.inkRight) - shaped.inkLeft) * size / 1000,
        left: shaped.inkLeft * size / 1000, ascent: shaped.ascent * size / 1000,
        descent: -shaped.descent * size / 1000, ref: shaped.font.ref, paint: shaped.operators({ size }),
      });
    } else {
      const ascent = font.heightAtSize(size, { descender: false });
      measured.push({ width: font.widthOfTextAtSize(text, size), left: 0, ascent,
        descent: Math.max(0, font.heightAtSize(size) - ascent), ref: font.ref, paint: font.encodeText(text) + ' Tj' });
    }
  }
  const width = Math.max(...measured.map((line) => line?.width ?? 0));
  const above = Math.max(...measured.map((line) => line?.ascent ?? 0));
  const below = Math.max(...measured.map((line) => line?.descent ?? 0));
  const step = Math.max(above + below, label.leading * size);
  const height = above + below + step * (lines.length - 1);
  const margin = 2;
  if (width + margin * 2 > wide || height + margin * 2 > tall) {
    reject('The text will not fit on this page. Break it into lines or use a smaller size.');
  }
  const align = { left: 0, center: 0.5, right: 1 }[label.align];
  const x = Math.min(Math.max(label.x * wide - width * align, margin), wide - width - margin);
  const y = Math.min(Math.max(label.y * tall - above, margin), tall - height - margin);
  const number = (value) => lib.PDFNumber.of(value).toString();
  const color = label.color.slice(1).match(/../g).map((channel) => number(parseInt(channel, 16) / 255));
  const commands = ['q', color.join(' ') + ' rg', 'BT', '0 Tc 0 Tw 0 Ts 100 Tz 0 Tr'];
  const fonts = page.node.Resources().lookup(lib.PDFName.of('Font'), lib.PDFDict);
  const names = new Map();
  const axes = ['1 0 0 1', '0 1 -1 0', '-1 0 0 -1', '0 -1 1 0'][angle / 90];
  for (const [index, line] of measured.entries()) {
    if (!line) continue;
    if (!names.has(line.ref)) {
      const key = fonts.uniqueKey('CocoaPDFLabel');
      names.set(line.ref, key);
      fonts.set(key, line.ref);
    }
    const at = pagePoint(box, angle, x + (width - line.width) * align - line.left, y + above + step * index);
    commands.push(names.get(line.ref) + ' ' + number(size) + ' Tf',
      axes + ' ' + number(at.x) + ' ' + number(at.y) + ' Tm', line.paint);
  }
  commands.push('ET', 'Q', '');
  const ctx = page.node.context;
  page.node.Contents().push(ctx.register(ctx.flateStream(commands.join('\n'))));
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

export async function writeEditedPdf(lib, bytes, draft, { fontkit, fonts = new Map(), images = new Map(), fits } = {}) {
  const { doc, pages } = await readEditablePdf(lib, bytes);
  checkDraft(draft, pages.length);
  if (isOriginalDraft(draft, pages.length)) return bytes.slice();
  const expectedStructure = structuralRecord(lib, doc, pages, draft);

  const font = draft.some((entry) => entry.labels.some((label) => !label.fontId))
    ? await doc.embedFont(lib.StandardFonts.Helvetica)
    : null;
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
    if ((entry.turn || entry.labels.length || entry.visuals?.length) && !angles.includes(normalizeAngle(baseRotation))) {
      reject('This page has an unsupported rotation.');
    }
    if (entry.replacements?.length) {
      try {
        const reports = await replacePageTextRuns(lib, page, entry.replacements.map(checkReplacement), { getFallbackFont, shapeText });
        for (const report of reports) fitReports.push({ page: entry.source, ...report });
      } catch (error) {
        if (error instanceof PdfTextEditError || error instanceof PdfShapeError) {
          throw Object.assign(new PdfEditError(error.message, error.code), { missing: error.missing });
        }
        throw error;
      }
    }
    if (entry.fields?.length) await applyPageFields(lib, doc, page, entry.fields);
    if (entry.imageEdits?.length) {
      const reports = await editPageImages(lib, doc, page, entry.imageEdits, images);
      for (const report of reports) fitReports.push({ page: entry.source, ...report });
    }
    if (entry.labels.length || entry.visuals?.length) isolatePageContent(lib, page);
    for (const raw of entry.labels) {
      const label = checkLabel(raw);
      const face = label.fontId ? await getFallbackFont(label.fontId) : font;
      await placeLabel(lib, page, label, baseRotation, face, shapeText);
    }
    if (entry.visuals?.length) await drawVisuals(lib, doc, page, entry.visuals, baseRotation, images);
    if (entry.turn) page.setRotation(lib.degrees(angle));
  }

  if (draft.length !== pages.length || draft.some((entry, index) => entry.source !== index + 1)) {
    const kept = draft.map((entry) => pages[entry.source - 1]);
    setPageOrder(lib, doc, kept);
    const removed = pages.filter((page) => !kept.includes(page));
    if (removed.length && hasOrphanPage(lib, doc, removed)) {
      reject('A link, bookmark, form or tagged element still references this page. Keep it to preserve those references.');
    }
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
  const reopened = await lib.PDFDocument.load(updated, { throwOnInvalidObject: true, updateMetadata: false, preserveXFA: true });
  if (structuralRecord(lib, reopened, reopened.getPages()) !== expectedStructure) {
    reject('The saved page structure, annotations or document references changed unexpectedly. Your previous version is intact.');
  }
  fits?.push(...fitReports);
  return updated;
}
