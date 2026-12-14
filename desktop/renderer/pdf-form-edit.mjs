import { textOperations } from './pdf-text-edit-parser.mjs';

export class PdfFieldError extends Error {}
const reject = (message = 'This form field cannot be changed safely.') => { throw new PdfFieldError(message); };
const limit = 1024;
const oneLine = (value) => typeof value === 'string' && value.length <= limit && value.isWellFormed()
  && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);

export function normalizeFieldEdit(edit) {
  const { id, value } = edit ?? {};
  if (typeof id !== 'string' || !/^field:\d{1,10}:\d{1,5}$/.test(id)
      || (typeof value !== 'boolean' && !oneLine(value))) {
    reject('Choose a form checkbox or enter up to 1,024 characters on one line.');
  }
  return { id, value };
}

const decimal = (value) => value.toFixed(5).replace(/\.?0+$/, '');
const colorOps = { 1: 'g', 3: 'rg', 4: 'k' };
function color(values, stroke = false) {
  if (!values) return '';
  const op = colorOps[values.length];
  if (!op || !values.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) reject();
  return values.map(decimal).join(' ') + ' ' + (stroke ? op.toUpperCase() : op);
}

// The default appearance is a PDF program. Parse supported values and never
// concatenate raw PDF instructions or user-entered text into the new stream.
function textStyle(lib, form, field, widget) {
  const key = lib.PDFName.of;
  const da = [widget, field, form].map((item) => item.lookup(key('DA'))).find(Boolean);
  const style = { size: 0, color: '0 g', face: lib.StandardFonts.Helvetica };
  const fonts = form.lookup(key('DR'))?.lookup(key('Font'));
  let faceKey = fonts?.keys()[0];
  if (da) {
    const bytes = da.asBytes();
    if (bytes.length > 2048) reject();
    for (const { op, args } of textOperations(bytes)) {
      if (op === 'Tf' && args.length === 2 && args[0].kind === 'name' && args[1].kind === 'number') {
        faceKey = key(args[0].value);
        style.size = args[1].value;
        if (style.size < 0 || style.size > 1000) reject();
      } else if (op === colorOps[args.length] && args.every((arg) => arg.kind === 'number')) {
        style.color = color(args.map((arg) => arg.value));
      } else reject();
    }
  }
  const base = fonts?.lookup(faceKey)?.lookup(key('BaseFont'))?.decodeText() ?? faceKey?.decodeText();
  const face = base?.replace(/^[A-Z]{6}\+/, '');
  if (/^(Helvetica|Courier|Times)/.test(face) && Object.values(lib.StandardFonts).includes(face)) style.face = face;
  if (!da && faceKey && face === style.face && /^\/[a-z0-9_.-]+$/i.test(faceKey.asString())) {
    style.defaultAppearance = faceKey.asString() + ' 0 Tf 0 g';
  }
  const mk = widget.lookup(key('MK'));
  const bs = widget.lookup(key('BS'));
  if (mk?.lookup(key('R'))?.asNumber() || (bs?.has(key('S')) && bs.lookup(key('S')) !== key('S'))) reject();
  const components = (name) => mk?.lookup(key(name))?.asArray().map((value) => value.asNumber());
  style.background = color(components('BG'));
  style.border = color(components('BC'), true);
  style.stroke = style.border ? bs?.lookup(key('W'))?.asNumber() ?? 1 : 0;
  style.align = (field.lookup(key('Q')) ?? form.lookup(key('Q')))?.asNumber() ?? 0;
  if (!(style.stroke >= 0 && style.stroke <= 32) || ![0, 1, 2].includes(style.align)) reject();
  return style;
}

function fieldsOnPage(lib, doc, page) {
  const key = lib.PDFName.of;
  const form = doc.catalog.lookup(key('AcroForm'));
  const roots = form?.lookup(key('Fields'));
  if (!(roots instanceof lib.PDFArray) || !roots.size() || roots.size() > 2000
      || ['XFA', 'CO', 'SigFlags'].some((name) => form.has(key(name)))
      || form.lookup(key('NeedAppearances'))?.asBoolean()
      || doc.catalog.has(key('Perms')) || doc.catalog.has(key('AA')) || page.node.has(key('AA'))
      || doc.catalog.lookup(key('OpenAction')) instanceof lib.PDFDict
      || doc.catalog.lookup(key('Names'))?.has(key('JavaScript'))) return [];
  // Never use getForm() here. It can synthesize a form or remove XFA. Accept
  // only indirect, single-widget fields with one unambiguous page owner.
  const owners = new Map();
  for (const candidate of doc.getPages()) {
    for (const ref of candidate.node.Annots()?.asArray() ?? []) {
      if (ref instanceof lib.PDFRef) owners.set(ref, owners.has(ref) ? null : candidate);
      if (owners.size > 10000) return [];
    }
  }
  const entries = [];
  const names = new Set();
  for (const ref of roots.asArray()) {
    if (!(ref instanceof lib.PDFRef)) continue;
    const field = doc.context.lookup(ref, lib.PDFDict);
    if (field.lookup(key('FT')) === key('Sig') || field.has(key('AA')) || field.has(key('A'))) return [];
    const name = field.lookup(key('T'))?.decodeText();
    if (!name || !oneLine(name) || field.has(key('Parent'))) continue;
    if (names.has(name)) return [];
    names.add(name);
    const kids = field.lookup(key('Kids'));
    if (kids && kids.size() !== 1) continue;
    const widgetRef = kids ? kids.get(0) : ref;
    if (owners.get(widgetRef) !== page) continue;
    const widget = doc.context.lookup(widgetRef, lib.PDFDict);
    if (widget.lookup(key('Subtype')) !== key('Widget')
        || (kids && (widget.get(key('Parent')) !== ref || ['T', 'FT', 'Ff', 'V'].some((k) => widget.has(key(k)))))
        || (widget.has(key('P')) && widget.get(key('P')) !== page.ref)
        || ['A', 'AA', 'OC', 'Lock'].some((k) => widget.has(key(k)))
        || field.has(key('RV')) || field.has(key('Lock'))) continue;
    const flags = field.lookup(key('Ff'))?.asNumber() ?? 0;
    const annotation = widget.lookup(key('F'))?.asNumber() ?? 0;
    const allowed = 2 | 4 | (1 << 22) | (1 << 23); // Required, NoExport, DoNotSpellCheck, DoNotScroll
    if (!Number.isSafeInteger(flags) || flags < 0 || flags > allowed || (flags & ~allowed) || ![0, 4].includes(annotation)) continue;
    const rect = widget.lookup(key('Rect'))?.asRectangle();
    if (!rect || !(rect.width > 0 && rect.height > 0 && rect.width < 100000 && rect.height < 100000)) continue;
    const bounds = [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height];
    if (!bounds.every(Number.isFinite)) continue;
    const id = `field:${ref.objectNumber}:${ref.generationNumber}`;
    const label = field.lookup(key('TU'))?.decodeText() || name;
    if (!oneLine(label)) continue;
    const details = { id, label, bounds };
    const entry = { field, widget, rect, required: Boolean(flags & 2) };
    const stored = field.lookup(key('V'));
    const appearance = widget.lookup(key('AP'));
    const normal = appearance?.lookup(key('N'));
    const type = field.lookup(key('FT'));
    if (type === key('Tx')) {
      if ((normal && !(normal instanceof lib.PDFStream)) || appearance?.has(key('D')) || appearance?.has(key('R'))) continue;
      const value = stored?.decodeText() ?? '';
      const maxLength = Math.min(limit, field.lookup(key('MaxLen'))?.asNumber() ?? limit);
      if (!oneLine(value) || !Number.isInteger(maxLength) || maxLength < 1 || value.length > maxLength) continue;
      let style;
      try { style = textStyle(lib, form, field, widget); } catch { continue; }
      entries.push({ ...entry, style, details: { ...details, kind: 'text', value, maxLength } });
    } else if (type === key('Btn') && normal instanceof lib.PDFDict) {
      const off = key('Off');
      const on = normal.keys().find((k) => k !== off);
      if (!on || normal.keys().length !== 2 || ![on, off].every((k) => normal.lookup(k) instanceof lib.PDFStream)) continue;
      const state = stored ?? widget.lookup(key('AS')) ?? off;
      if (![on, off].includes(state) || (widget.has(key('AS')) && widget.lookup(key('AS')) !== state)) continue;
      entries.push({ ...entry, on, details: { ...details, kind: 'checkbox', value: state === on } });
    }
  }
  return entries;
}

export function inspectPageFields(lib, doc, page) {
  try { return fieldsOnPage(lib, doc, page).map((entry) => entry.details); }
  catch { return []; }
}

function textAppearance(lib, doc, { style, rect: { width, height } }, font, value) {
  const { stroke, align } = style;
  const margin = stroke + 2;
  const available = width - 2 * margin;
  const above = font.heightAtSize(1, { descender: false });
  const below = Math.max(0, font.heightAtSize(1) - above);
  // The standard encoder silently substitutes '?' for missing glyphs.
  const supported = new Set(font.getCharacterSet());
  if ([...value].some((char) => !supported.has(char.codePointAt(0)))) {
    reject('This field requires characters supported by its standard PDF font.');
  }
  const encoded = font.encodeText(value);
  const natural = [...value].reduce((sum, char) => sum + font.widthOfTextAtSize(char, 1), 0);
  const size = Math.min(style.size || 14, (height - 2 * margin) / (above + below), natural ? available / natural : Infinity);
  if (size < 5 || available <= 0) reject('This value cannot fit legibly inside the field.');
  const x = margin + (available - natural * size) * align / 2;
  const y = (height - size * (above - below)) / 2;
  const box = (pad) => [pad, pad, width - 2 * pad, height - 2 * pad].map(decimal).join(' ') + ' re';
  const program = [
    'q', style.background && style.background + ' ' + box(0) + ' f',
    stroke && style.border + ' ' + decimal(stroke) + ' w ' + box(stroke / 2) + ' S',
    '/Tx BMC', box(stroke) + ' W n', 'BT', '/Body ' + decimal(size) + ' Tf', style.color,
    decimal(x) + ' ' + decimal(y) + ' Td', encoded.toString() + ' Tj', 'ET', 'EMC', 'Q',
  ].filter(Boolean).join('\n');
  return doc.context.register(doc.context.flateStream(program, {
    Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: [0, 0, width, height], Resources: { Font: { Body: font.ref } },
  }));
}

export async function applyPageFields(lib, doc, page, edits) {
  if (!Array.isArray(edits) || edits.length > 200) reject();
  if (!edits.length) return;
  let entries;
  try { entries = fieldsOnPage(lib, doc, page); } catch { reject(); }
  const available = new Map(entries.map((entry) => [entry.details.id, entry]));
  const fonts = new Map();
  const updates = [];
  const key = lib.PDFName.of;
  for (const raw of edits) {
    const { id, value } = normalizeFieldEdit(raw);
    const entry = available.get(id);
    if (!entry || typeof value !== typeof entry.details.value) reject();
    available.delete(id);
    if (value === entry.details.value) continue;
    if (entry.required && !value) reject('This field is required.');
    const { field, widget, style } = entry;
    if (typeof value === 'boolean') {
      const state = value ? entry.on : key('Off');
      updates.push(() => {
        field.set(key('V'), state);
        widget.set(key('AS'), state);
      });
    } else {
      if (value.length > entry.details.maxLength) reject('This value exceeds the field length limit.');
      if (!fonts.has(style.face)) fonts.set(style.face, await doc.embedFont(style.face));
      const normal = textAppearance(lib, doc, entry, fonts.get(style.face), value);
      updates.push(() => {
        field.set(key('V'), lib.PDFHexString.fromText(value));
        if (style.defaultAppearance) field.set(key('DA'), lib.PDFString.of(style.defaultAppearance));
        widget.set(key('AP'), doc.context.obj({ N: normal }));
      });
    }
  }
  for (const update of updates) update();
}
