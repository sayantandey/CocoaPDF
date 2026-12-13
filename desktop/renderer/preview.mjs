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

const VIEWER_CSS = `
:host { display: block; color-scheme: light; font-size: 1rem; container-type: inline-size; }
img { max-inline-size: 100%; }
a[href] { color: #0969da; }
[data-cocoapdf-node] { border-radius: 4px; transition: box-shadow .1s; cursor: pointer; scroll-margin: 90px; }
.c-hov { box-shadow: 0 0 0 3px rgba(46, 106, 230, .22); }
.c-sel { box-shadow: 0 0 0 2px rgba(138, 79, 50, .55), 0 0 0 6px rgba(138, 79, 50, .10); }
@container (max-width: 48rem) {
  .cocoapdf-columns { columns: auto; }
  .cocoapdf-form-field { grid-template-columns: 1fr; }
  .cocoapdf-document img { height: auto !important; }
}
@media (prefers-reduced-motion: reduce) {
  [data-cocoapdf-node] { transition: none; }
}
`;

export function previewStyles(engineStyles) {
  // The sidecar sends the packaged stylesheet directly. Never adopt the
  // <style> elements of the converted document or CSS from a source PDF.
  const stylesheet = typeof engineStyles === 'string'
    ? engineStyles.replace(/^([ \t]*)body(?=\s*\{)/gm, '$1:host')
    : ':host { font-family: system-ui, sans-serif; line-height: 1.5; color: #1f2328; background: #fff; }';
  return stylesheet + '\n' + VIEWER_CSS;
}
