import DOMPurify from '/vendor/dompurify/purify.es.mjs';

const TAGS = [
  'a', 'abbr', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br', 'caption',
  'code', 'col', 'colgroup', 'dd', 'del', 'div', 'dl', 'dt', 'em', 'figcaption',
  'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'input',
  'label', 'li', 'main', 'mark', 'nav', 'ol', 'option', 'p', 'pre', 's', 'section',
  'select', 'small', 'span', 'strong', 'sub', 'sup', 'table', 'tbody', 'td',
  'textarea', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul', 'wbr',
  'math', 'mrow', 'mi', 'mn', 'mo', 'msup', 'msub', 'msubsup', 'mfrac', 'msqrt',
];

const ATTRIBUTES = [
  'align', 'alt', 'checked', 'class', 'colspan', 'dir', 'disabled', 'display',
  'for', 'headers', 'height', 'href', 'id', 'lang', 'name', 'rel', 'role',
  'rowspan', 'scope', 'selected', 'src', 'start', 'style', 'tabindex', 'title',
  'type', 'value', 'width',
  'data-appearance-source', 'data-cocoapdf-fallback-kind', 'data-cocoapdf-kind',
  'data-cocoapdf-node', 'data-confidence', 'data-field-type', 'data-name',
  'data-page', 'data-source-pages', 'data-warning-count',
];

const length = String.raw`(?:0|\d{1,6}(?:\.\d{1,6})?(?:pt|px|em|rem|%))`;
const color = String.raw`(?:#[\da-f]{3}(?:[\da-f]{3})?|rgb\(\d{1,3},\s*\d{1,3},\s*\d{1,3}\))`;
const lengthValue = new RegExp(`^${length}$`);
const colorValue = new RegExp(`^${color}$`, 'i');
const borderValue = new RegExp(`^${length} solid ${color}$`, 'i');
const styleRules = new Map([
  ...[
    'width', 'height', 'max-width', 'font-size', 'inline-size', 'max-inline-size',
    'min-block-size', 'margin-inline-start', 'margin-inline-end', 'margin-block-start',
    'margin-block-end', 'column-gap', 'padding', 'padding-left',
  ].map((name) => [name, lengthValue]),
  ['margin-left', new RegExp(`^(?:auto|${length})$`)],
  ['margin-right', new RegExp(`^(?:auto|${length})$`)],
  ['text-indent', new RegExp(`^-?${length}$`)],
  ['color', colorValue],
  ['background', colorValue],
  ['background-color', colorValue],
  ['border', borderValue],
  ['border-left', borderValue],
  ['columns', /^2$/],
  ['display', /^(?:block|inline-block)$/],
  ['justify-content', /^(?:flex-start|center|flex-end)$/],
  ['list-style-type', /^(?:disc|circle|square|none)$/],
  ['object-fit', /^contain$/],
  ['text-align', /^(?:left|right|center|justify|start|end)$/],
  ['text-orientation', /^mixed$/],
  ['writing-mode', /^(?:vertical-rl|vertical-lr)$/],
]);

function safeStyle(style) {
  const declarations = [];
  for (const declaration of style.split(';')) {
    const separator = declaration.indexOf(':');
    if (separator < 0) continue;
    const name = declaration.slice(0, separator).trim().toLowerCase();
    const value = declaration.slice(separator + 1).trim();
    if (styleRules.get(name)?.test(value)) declarations.push(`${name}: ${value}`);
  }
  return declarations.join('; ');
}

const assetName = /^(?:img|vector|formula)-[\da-f]{16}\.(png|jpe?g|jp2|svg)$/;
const assetTypes = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['jp2', 'image/jp2'],
  ['svg', 'image/svg+xml'],
]);
const inlineImage = /^data:(image\/(?:png|jpeg|jp2|svg\+xml));base64,/;
const base64 = /^[A-Za-z0-9+/]+={0,2}$/;

function imageSources(assets) {
  const files = new Map();
  const embedded = new Map();
  for (const [name, value] of Object.entries(assets || {})) {
    const match = assetName.exec(name);
    if (!match || typeof value !== 'string' || value.length % 4 || !base64.test(value)) continue;
    const mime = assetTypes.get(match[1]);
    files.set(`assets/${name}`, `data:${mime};base64,${value}`);
    if (!embedded.has(mime)) embedded.set(mime, new Set());
    embedded.get(mime).add(value);
  }
  return (source) => {
    if (files.has(source)) return files.get(source);
    const match = inlineImage.exec(source);
    if (match && embedded.get(match[1])?.has(source.slice(match[0].length))) return source;
    return '';
  };
}

export function previewContent(html, assets) {
  const purifier = DOMPurify(window);
  const imageSource = imageSources(assets);
  purifier.addHook('uponSanitizeAttribute', (element, attr) => {
    if (attr.attrName === 'src') {
      attr.attrValue = element.localName === 'img' ? imageSource(attr.attrValue) : '';
      attr.keepAttr = Boolean(attr.attrValue);
    } else if (attr.attrName === 'href') {
      attr.keepAttr = element.localName === 'a' && /^#[\w.:-]+$/.test(attr.attrValue);
    } else if (attr.attrName === 'style') {
      attr.attrValue = safeStyle(attr.attrValue);
      attr.keepAttr = Boolean(attr.attrValue);
    } else if (attr.attrName === 'name') {
      attr.keepAttr = element.localName === 'a';
    } else if (attr.attrName === 'tabindex') {
      attr.keepAttr = attr.attrValue === '0' || attr.attrValue === '-1';
    }
  });

  const fragment = purifier.sanitize(html || '', {
    ALLOWED_TAGS: TAGS,
    ALLOWED_ATTR: ATTRIBUTES,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  // Checkbox, text and select fields are document evidence. They stay inert
  // even if the supplied HTML omits the disabled attribute.
  for (const field of fragment.querySelectorAll('input, select, textarea')) {
    field.disabled = true;
    if (field.localName === 'input' && !['checkbox', 'radio', 'text'].includes(field.type)) {
      field.type = 'text';
    }
  }
  return fragment;
}

export const PREVIEW_CSS = `
:host { display: block; color-scheme: light; color: #1f2328; background: #fff; font: 15px/1.55 system-ui, sans-serif; }
.cocoapdf-document { max-width: 72rem; margin: 1.4rem auto; padding: 0 1rem; }
h1, h2, h3 { line-height: 1.2; }
img { max-width: 100%; height: auto; }
a[href] { color: #0969da; }
table { border-collapse: collapse; margin: 1rem 0; max-width: 100%; }
.cocoapdf-table-container { max-width: 100%; overflow-x: auto; }
.cocoapdf-table-container:focus-visible { outline: 2px solid #0969da; outline-offset: 2px; }
th, td { border: 1px solid #999; padding: .25rem .5rem; }
caption { text-align: start; font-weight: 600; margin-bottom: .35rem; }
caption.cocoapdf-caption-bottom { caption-side: bottom; margin-top: .35rem; margin-bottom: 0; }
blockquote { border-left: .25rem solid #bbb; margin-left: 0; padding-left: 1rem; color: #333; }
pre { background: #f5f5f5; padding: .75rem; overflow-x: auto; }
mark { background: #fff59d; }
.cocoapdf-figure { margin-top: 1rem; margin-bottom: 1rem; max-width: 100%; }
.cocoapdf-figure img { display: block; object-fit: contain; }
.cocoapdf-align-left { margin-left: 0; margin-right: auto; text-align: left; }
.cocoapdf-align-center { margin-left: auto; margin-right: auto; text-align: center; }
.cocoapdf-align-right { margin-left: auto; margin-right: 0; text-align: right; }
.cocoapdf-figure figcaption { margin-top: .35rem; font-style: italic; color: #444; }
.cocoapdf-columns { columns: 2; column-gap: 2rem; margin: 1rem 0; }
.cocoapdf-columns > * { break-inside: avoid-column; }
.cocoapdf-page-break { border: 0; border-top: 1px dashed #bbb; }
.cocoapdf-toc ol { list-style-position: inside; }
.cocoapdf-toc ol ol { margin-left: 1.5rem; }
.cocoapdf-toc-page { float: inline-end; font-variant-numeric: tabular-nums; }
.cocoapdf-table-note { font-size: .9em; font-style: italic; }
.cocoapdf-callout, .cocoapdf-sidebar, .cocoapdf-annotation { margin: 1rem 0; }
.cocoapdf-callout { border-left: .25rem solid #6b8fb3; padding-left: 1rem; }
.cocoapdf-sidebar, .cocoapdf-annotation { border: 1px solid #c8ccd1; padding: .75rem; }
.cocoapdf-form, .cocoapdf-form-appearance { display: grid; gap: .65rem; margin: 1rem 0; }
.cocoapdf-form-appearance label { display: block; }
.cocoapdf-form-field { display: grid; grid-template-columns: minmax(8rem, max-content) 1fr; column-gap: .5rem; }
.cocoapdf-form-field-name { font-weight: 600; }
.cocoapdf-form-field-value-evidenced { align-items: center; box-sizing: border-box; display: inline-flex; padding: 0 .25rem; }
.cocoapdf-equation { overflow-x: auto; margin: 1rem 0; }
.cocoapdf-task-item { list-style-type: none; }
li > input[type="checkbox"][disabled] { margin-inline-end: .35rem; }
[role="doc-footnote"] { font-size: .92em; border-top: 1px solid #ddd; margin-top: .75rem; padding-top: .5rem; }
[data-cocoapdf-node] { border-radius: 4px; transition: background .1s, box-shadow .1s; cursor: pointer; scroll-margin: 90px; }
.c-hov { background: rgba(46, 106, 230, .06); box-shadow: 0 0 0 4px rgba(46, 106, 230, .06); }
.c-sel { background: rgba(138, 79, 50, .08) !important; box-shadow: 0 0 0 2px rgba(138, 79, 50, .55), 0 0 0 6px rgba(138, 79, 50, .10) !important; }
@media (max-width: 48rem) {
  .cocoapdf-columns { columns: auto; }
  .cocoapdf-form-field { grid-template-columns: 1fr; }
  .cocoapdf-document img { height: auto !important; }
}
@media (prefers-reduced-motion: reduce) {
  [data-cocoapdf-node] { transition: none; }
}
`;
