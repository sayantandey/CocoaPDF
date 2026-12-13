import { PdfSource } from './pdf-source.mjs';
import { previewContent, previewStyles } from './preview.mjs';
import { mountPageLayout } from './page-layout.mjs';
import { buildExport, safeDocumentName, zipFiles } from './export.mjs';
import { hasUnsavedPdfEdits, mountPdfEditor } from './pdf-editor.mjs';
import {
  DocumentTabs, fitPageWidth, pageAnchor, pageNaturalWidth, scrollForAnchor, zoomStep,
} from './document-review.mjs';

const desktop = window.cocoaDesktop;
const PDF_LIMIT = 64 * 1024 * 1024;
const SAMPLES = [
  ['tagged_semantics', 'Tagged structure', 'tagged-semantics.pdf'],
  ['strategic_corner_cases', 'Complex layouts', 'strategic-corner-cases.pdf'],
  ['scope_and_adversarial', 'Forms and navigation', 'forms-and-navigation.pdf'],
];

/* ------------------------------------------------------------------ basics */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = isMac ? '⌘' : 'Ctrl';
const store = {
  get(k, d) { try { const v = localStorage.getItem('cocoapdf.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('cocoapdf.' + k, JSON.stringify(v)); } catch (e) { /* storage unavailable */ } },
};
const fmtBytes = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const pagesLabel = (count) => `${count} page${count === 1 ? '' : 's'}`;
const fmtS = (s) => s < 1 ? Math.round(s * 1000) + ' ms' : s.toFixed(2) + ' s';


const IC = {
  doc: '<path d="M7 3h7l5 5v13H7z"/><path d="M14 3v5h5M10 13h6M10 17h6"/>',
  lib: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  batch: '<path d="M12 3 3 7.5l9 4.5 9-4.5z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>', minus: '<path d="M5 12h14"/>',
  set: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  keys: '<rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>',
  up: '<path d="M12 15V4M7.5 8.5 12 4l4.5 4.5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
  down: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>', chev: '<path d="m9 6 6 6-6 6"/>', chevd: '<path d="m6 9 6 6 6-6"/>',
  blocks: '<rect x="4" y="4" width="16" height="6" rx="1.5"/><rect x="4" y="13" width="10" height="7" rx="1.5"/>',
  regions: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/>',
  lines: '<path d="M5 7h14M5 12h10M5 17h12"/>', flag: '<path d="M5 21V4M5 4h11l-2 4 2 4H5"/>',
  sideL: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  sideR: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>', alert: '<path d="M12 4 2.8 19.5h18.4z"/><path d="M12 10v4M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
  shield: '<path d="M12 3 5 6v5c0 4.5 3 8.5 7 10 4-1.5 7-5.5 7-10V6z"/><path d="m9 12 2 2 4-4"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>',
  redo: '<path d="M20 11a8 8 0 0 0-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16M20 20v-4h-4"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  code: '<path d="m9 8-4 4 4 4M15 8l4 4-4 4"/>',
  tree: '<path d="M9 4H8a2 2 0 0 0-2 2v4l-2 2 2 2v4a2 2 0 0 0 2 2h1M15 4h1a2 2 0 0 1 2 2v4l2 2-2 2v4a2 2 0 0 1-2 2h-1"/>',
  chart: '<path d="M5 20V10M12 20V4M19 20v-7"/>', split: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>',
  moon: '<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  monitor: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  hash: '<path d="M5 9h14M5 15h14M10 4 8 20M16 4l-2 16"/>', target: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/>',
  wrap: '<path d="M4 6h16M4 12h13a3 3 0 0 1 0 6h-4M4 18h5"/><path d="m14 16-2 2 2 2"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>', trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  zip: '<path d="M7 3h7l5 5v13H7z"/><path d="M11 6h2M11 9h2M11 12h2M11 15h2v3h-2z"/>',
};
const icon = (n, c = '') => `<svg class="i ${c}" viewBox="0 0 24 24" aria-hidden="true">${IC[n] || ''}</svg>`;

const KINDS = {
  heading: ['Heading', '#A05C36'], paragraph: ['Paragraph', '#4C7BD9'], list: ['List', '#1F9488'], item: ['List item', '#1F9488'],
  table: ['Table', '#7A5BD0'], table_head: ['Table head', '#7A5BD0'], table_body: ['Table body', '#7A5BD0'], table_row: ['Row', '#7A5BD0'], table_cell: ['Cell', '#7A5BD0'], table_note: ['Table note', '#7A5BD0'],
  figure: ['Figure', '#D9822B'], image: ['Image', '#D9822B'], caption: ['Caption', '#B8742A'], code_block: ['Code', '#5B6274'],
  quote: ['Quote', '#B0527E'], thematic_break: ['Rule', '#9A948C'], toc: ['Contents', '#2E8A57'], toc_item: ['Contents entry', '#2E8A57'],
  callout: ['Callout', '#D04A3A'], equation: ['Equation', '#D04A3A'], sidebar: ['Sidebar', '#D04A3A'], form: ['Form', '#B58A12'], form_field: ['Form field', '#B58A12'],
  footnote: ['Footnote', '#64748B'], reference_section: ['References', '#64748B'], reference: ['Reference', '#64748B'],
  section: ['Section', '#8A8279'], annotation: ['Annotation', '#8A8279'], html: ['HTML', '#8A8279'], unknown: ['Unclassified', '#8A8279'],
  anchor: ['Anchor', '#8A8279'], page_break: ['Page break', '#8A8279'], text: ['Text', '#8A8279'], outline: ['Outline', '#8A8279'],
};
const kname = (k) => (KINDS[k] || [k.replace(/_/g, ' ')])[0];
const kcol = (k) => (KINDS[k] || [0, '#8A8279'])[1];
const RCOL = { body: '#2f80ed', column: '#27ae60', table: '#9b51e0', figure: '#f2994a', callout: '#eb5757', header: '#56ccf2', footer: '#9a9a9a', footnote: '#d4a72c', caption: '#f2994a', equation: '#eb5757', sidebar: '#eb5757' };
const WARN = {
  SECURITY_UNSAFE_URI: ['sec', 'A link used a blocked scheme such as javascript:, file: or data:. The text is kept and the link is dropped.'],
  SECURITY_ACTIVE_CONTENT: ['sec', 'The PDF carries actions or scripts. They were recorded and never executed.'],
  SECURITY_ACTIVE_ACTION: ['sec', 'A link or annotation tried to launch, submit or run something. It was ignored.'],
  SECURITY_EMBEDDED_FILE: ['sec', 'Embedded files were found and were not extracted.'],
  ENCRYPTED_UNSUPPORTED: ['sec', 'The file is encrypted. CocoaPDF refuses encrypted PDFs rather than guessing at their content.'],
  ENCRYPTED_PDF_REFUSED: ['sec', 'The file is encrypted. CocoaPDF refuses encrypted PDFs rather than guessing at their content.'],
  FORMS_PRESENT_UNPROCESSED: ['inf', 'The document has an interactive form. Its fields are listed in the output as data.'],
  TABLE_SPAN_UNSUPPORTED: ['app', 'A ruled table had missing cell borders, so merged cells were approximated in HTML.'],
  VECTOR_FIGURE_APPROXIMATE: ['app', 'A vector diagram was redrawn as SVG from its paths and text. It may differ from the original artwork.'],
  FORMULA_VECTOR_FALLBACK: ['app', 'A formula drawn as outlines was kept as an SVG image because its text cannot be recovered.'],
  COLUMN_CONTAINER_HTML: ['inf', 'A multi-column region was kept as an HTML container to preserve its layout.'],
  FORM_APPEARANCE_CONTROLS: ['inf', 'Printed form controls such as boxes and lines were rendered as HTML.'],
  INVISIBLE_TEXT: ['app', 'Glyphs with almost no contrast against their background were treated as hidden and skipped.'],
  NO_TEXT_LAYER: ['app', 'This page has graphics but no extractable text. CocoaPDF does not run OCR.'],
  NO_TEXT: ['app', 'No visible text was found in the document.'],
  NO_PAGES: ['app', 'No page tree was found. The file may not be a PDF.'],
  RECOVERED: ['app', 'The cross-reference table was damaged, so objects were recovered by scanning the file.'],
  WARN_BAD_LENGTH: ['inf', 'A stream declared the wrong length. Its real end was found by scanning.'],
  FILTER_PASSTHROUGH: ['inf', 'An image codec was passed through untouched.'],
  FILTER_UNSUPPORTED: ['app', 'A stream used an encoding CocoaPDF cannot decode.'],
  FILTER_DECODE_FAILED: ['app', 'A stream could not be decoded.'],
  IMAGE_UNSUPPORTED: ['app', 'An image used an encoding that cannot be exported.'],
  IMAGE_MASK_IGNORED: ['app', 'An image mask was ignored, so transparency may differ.'],
  COLORSPACE_UNSUPPORTED: ['app', 'A pattern or separation colour was used, so colours may be approximate.'],
  PAGE_TRUNCATED: ['app', 'A page exceeded a safety limit and was truncated.'],
  CONTENT_OP_FAILED: ['app', 'A malformed drawing instruction was skipped.'],
  TAGGED_BLOCK_BOUNDARY_RECOVERED: ['inf', 'Paragraph boundaries were corrected using the PDF\'s tags.'],
  DEST_TARGET_UNRESOLVED: ['inf', 'An internal link points to a destination that does not exist.'],
  SEMANTIC_GRAPH_INVALID: ['app', 'The structure graph failed validation.'],
  TEXT_CONTROL_GLYPH_DROPPED: ['inf', 'Control characters in the text layer were removed.'],
};
const winfo = (c) => WARN[c] || ['inf', c.replace(/_/g, ' ').toLowerCase().replace(/^./, (m) => m.toUpperCase()) + '.'];
const human = (s) => String(s || '').replace(/_/g, ' ').replace(/^./, (m) => m.toUpperCase());
const confCls = (c, t) => c < t ? 'low' : c < Math.min(0.95, t + 0.08) ? 'mid' : '';

/* ------------------------------------------------------------------ state */
const W = window.innerWidth;
const S = {
  docs: [], doc: null, tabs: new DocumentTabs(), view: 'home', jobs: [],
  mode: store.get('mode', W < 760 ? 'out' : 'split'), tab: store.get('tab', 'preview'),
  side: store.get('side', W >= 1500), sideTab: 'outline', insp: store.get('insp', W > 1180),
  ov: store.get('ov', { blocks: true, regions: false, lines: false }), lowOnly: false,
  thr: store.get('thr', 0.85), zoom: 'fit', split: store.get('split', 47), wrap: store.get('wrap', true),
  theme: store.get('theme', 'system'), sel: null, hov: null, filter: '', treeLow: false,
  defaults: store.get('defaults', { image_markup: 'markdown', heading_levels: 'semantic', page_breaks: false, html_underline: true, formats: ['md', 'html'], image_mode: 'reference' }),
  setTab: 'appearance',
};
const applyTheme = () => { const r = document.documentElement; if (S.theme === 'system') r.removeAttribute('data-theme'); else r.dataset.theme = S.theme; };
applyTheme();

/* ------------------------------------------------------------------ documents */
let DOCSEQ = 0;
function makeDoc(o) {
  const d = Object.assign({ id: 'd' + (++DOCSEQ), open: new Set(), created: new Date() }, o);
  if (d.payload) indexDoc(d);
  return d;
}
function indexDoc(d) {
  const p = d.payload;
  d.idx = new Map(); d.top = []; d.heads = []; d.flat = [];
  const walk = (n, parent, depth) => {
    n.parent = parent; n.depth = depth;
    d.idx.set(n.id, n); d.flat.push(n);
    (n.ch || []).forEach((c) => walk(c, n, depth + 1));
  };
  p.nodes.forEach((n) => { walk(n, null, 0); if (n.b && n.p) d.top.push(n); if (n.k === 'heading') d.heads.push(n); });
  d.low = d.flat.filter((n) => n.b && n.c < S.thr && n.k !== 'anchor');
  d.warned = d.flat.filter((n) => n.w && n.w.length);
  d.pages = new Map(p.pages.map((page) => [page.n, page]));
  d.blocksByPage = indexByPage(d.top, (node) => node.p);
  d.linesByPage = indexByPage(p.lines, ([page]) => page);
  d.regionsByPage = indexByPage(p.report.regions, (region) => region.page);
  d.pageN = p.pages.length;
  d.title = (p.meta && p.meta.title && p.meta.title !== 'CocoaPDF Document') ? p.meta.title : d.name.replace(/\.pdf$/i, '');
  d.kinds = new Set(d.flat.map((n) => n.k));
  d.md = null; d.preview = null; d.mdPlain = null;
}
function indexByPage(items, pageOf) {
  const pages = new Map();
  for (const item of items) {
    const page = pageOf(item);
    if (!pages.has(page)) pages.set(page, []);
    pages.get(page).push(item);
  }
  return pages;
}
function refreshLow() { S.docs.forEach((d) => { if (d.payload) d.low = d.flat.filter((n) => n.b && n.c < S.thr && n.k !== 'anchor'); }); }


/* Native conversion jobs are addressed individually, including retries and exports. */
const Engine = {
  state: 'idle',
  sequence: 0,
  loading: null,
  progress: new Map(),
  async load() {
    if (this.state === 'ready') return;
    if (this.loading) return this.loading;
    this.state = 'loading';
    renderEngine();
    this.loading = (async () => {
      try {
        if (!desktop) throw new Error('Open the installed CocoaPDF desktop app to convert files.');
        const { py, ver } = await desktop.probe();
        this.py = String(py);
        this.ver = String(ver);
        this.state = 'ready';
      } catch (error) {
        this.err = String(error.message || error);
        this.state = 'error';
        throw error;
      }
    })();
    try {
      await this.loading;
    } finally {
      this.loading = null;
      renderEngine();
    }
  },
  async convert(id, bytes, opts, onProgress) {
    if (onProgress) this.progress.set(id, onProgress);
    try {
      return await desktop.convert(id, bytes, opts);
    } finally {
      this.progress.delete(id);
    }
  },
  cancel(id) {
    if (id == null) return;
    this.progress.delete(id);
    Promise.resolve(desktop?.cancel(id)).catch(() => {});
  },
};
const stopProgress = desktop?.onProgress((id, event) => Engine.progress.get(id)?.(event));

let activeSource = null;
let activeSourceDoc = null;
let stopPages = null;
let stopThumbs = null;
let stopPdfEditor = null;
let pageLayout = null;

function stopPageLayout() {
  pageLayout?.destroy();
  pageLayout = null;
}

function sizePageLayout() { pageLayout?.setZoom(S.zoom); }
function pageLayoutFitPercent() { return pageLayout?.fitPercent() ?? null; }

function sourceFor(doc) {
  if (activeSourceDoc !== doc) {
    releaseSource();
    activeSourceDoc = doc;
    activeSource = new PdfSource(doc.pdf);
  }
  return activeSource;
}

function releaseSource() {
  stopPageLayout();
  stopPages?.();
  stopThumbs?.();
  stopPages = null;
  stopThumbs = null;
  if (activeSource) Promise.resolve(activeSource.destroy()).catch(() => {});
  activeSource = null;
  activeSourceDoc = null;
}

/* ------------------------------------------------------------------ rendering: shell */

let mountedReview = null;
const reviewFields = ['mode', 'tab', 'sideTab', 'zoom', 'curPage', 'sel', 'filter', 'treeLow', 'lowOnly'];
const positions = {
  source: '#src',
  output: '#obody',
  sidebar: '#side .scr',
  inspector: '#insp .scr',
};

function rememberReview() {
  const d = S.doc;
  if (!d) return;
  d.review = Object.fromEntries(reviewFields.map((field) => [field, S[field]]));
  rememberReviewScroll();
}

function rememberReviewScroll() {
  if (!mountedReview) return;
  mountedReview.scroll ??= {};
  for (const [area, selector] of Object.entries(positions)) {
    const element = $(selector);
    if (element && element.clientWidth && element.clientHeight) {
      mountedReview.scroll[area] = { left: element.scrollLeft, top: element.scrollTop };
    }
  }
}

function restoreReviewScroll(doc) {
  for (const [area, scroll] of Object.entries(doc.scroll || {})) {
    $(positions[area])?.scrollTo({ ...scroll, behavior: 'instant' });
  }
}

function renderAll() {
  rememberReviewScroll();
  renderTop();
  renderSide();
  renderMain();
  renderInsp();
  renderStatus();
  mountedReview = S.view === 'doc' ? S.doc : null;
  if (mountedReview) restoreReviewScroll(mountedReview);
}

function renderTop() {
  const d = S.doc;
  $('#bodyGrid').classList.toggle('side-on', S.side && S.view === 'doc' && Boolean(d));
  $('#bodyGrid').classList.toggle('insp-on', S.insp && S.view === 'doc' && Boolean(d));
  $('[data-act=export]').disabled = S.view === 'editor' || !d?.payload || S.exporting;
  renderDocumentTabs();
}

function renderDocumentTabs() {
  const bar = $('#docTabs');
  const list = $('#docTabList', bar);
  const ids = S.tabs.ids;
  const previousFocus = list.contains(document.activeElement) ? document.activeElement.dataset.id : null;
  const active = S.tabs.activeId;
  const documentVisible = S.view === 'doc' || S.view === 'editor';
  bar.hidden = !ids.length;
  $('.app').classList.toggle('has-tabs', Boolean(ids.length));
  const panel = $('#main');
  if (documentVisible && active) {
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', `doc-tab-${active}`);
  } else {
    panel.removeAttribute('role');
    panel.removeAttribute('aria-labelledby');
  }
  const documents = new Map(S.docs.map((doc) => [doc.id, doc]));
  list.innerHTML = ids.map((id) => {
    const doc = documents.get(id);
    const selected = active === id && documentVisible;
    return `<div class="document-tab${selected ? ' on' : ''}">
      <button class="document-tab-label" id="doc-tab-${id}" type="button" role="tab"
        aria-controls="main" aria-selected="${selected}" tabindex="${id === active ? 0 : -1}"
        data-act="doc-tab" data-id="${id}" title="${esc(doc.name)}">
        ${icon('doc', 's')}<span>${esc(doc.name)}</span>
        ${doc.converting && !doc.prog?.error ? '<i class="dot busy" aria-label="Converting"></i>' : doc.prog?.error ? '<i class="dot err" aria-label="Conversion failed"></i>' : ''}
      </button>
      <button type="button" class="document-tab-close" tabindex="-1" data-act="close-doc"
        data-id="${id}" aria-label="Close ${esc(doc.name)}" title="Close tab">${icon('x', 's')}</button>
    </div>`;
  }).join('');
  const tab = active && document.getElementById(`doc-tab-${active}`);
  if (tab && previousFocus === active) tab.focus({ preventScroll: true });
}

function focusDocumentTab() {
  const tab = document.getElementById(`doc-tab-${S.tabs.activeId}`);
  if (!tab) {
    ($('#dropzone [data-act=open]') || $('.top [data-act=open]')).focus();
    return;
  }
  tab.focus({ preventScroll: true });
  tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function renderRail() {
  $$('.rail [data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === S.view));
}
function renderEngine() {
  const pill = $('#enginePill');
  const st = Engine.state;
  const lbl = st === 'ready' ? `Python ${Engine.py} · CocoaPDF ${Engine.ver}` : st === 'loading' ? 'Starting engine…' : st === 'error' ? 'Engine unavailable' : 'Engine idle';
  pill.innerHTML = `<i class="dot ${st === 'ready' ? 'ok' : st === 'loading' ? 'busy' : st === 'error' ? 'err' : ''}"></i><span class="lbl">${esc(lbl)}</span>`;
  pill.title = st === 'error' ? Engine.err : st === 'idle' ? 'The local engine starts when you open a PDF. Click to start it now.' : '';
  const se = $('#setEngine'); if (se) se.innerHTML = engineSettingsHTML();
  const sb = $('#sbEngine'); if (sb) sb.innerHTML = `<i class="dot ${st === 'ready' ? 'ok' : st === 'loading' ? 'busy' : st === 'error' ? 'err' : ''}"></i>${st === 'ready' ? 'Engine ready' : st === 'loading' ? 'Starting engine' : st === 'error' ? 'Engine unavailable' : 'Engine idle'}`;
}
function renderStatus() {
  const d = S.doc; const p = d && d.payload;
  const right = p ? `<span class="num">${pagesLabel(d.pageN)}</span><span class="num hide-xs">${d.flat.length} nodes</span><button data-act="tab" data-tab="report" class="num">${icon('alert', 's')}${p.report.warnings.length} warnings</button><span class="num hide-xs">Converted in ${fmtS(p.total)}</span>` : '';
  $('#status').innerHTML = `<button id="sbEngine" data-act="engine"></button><span class="hide-xs">${icon('shield', 's')}</span><span class="hide-xs">Local only · No OCR · No AI</span><span class="sp"></span>${right}`;
  renderEngine();
}

/* ------------------------------------------------------------------ sidebar */
function renderSide() {
  stopThumbs?.();
  stopThumbs = null;
  const el = $('#side'); const d = S.doc;
  if (S.view !== 'doc' || !d) { el.innerHTML = ''; return; }
  const head = `<div class="ph"><div class="seg"><button class="${S.sideTab === 'outline' ? 'on' : ''}" data-act="sidetab" data-t="outline">Outline</button><button class="${S.sideTab === 'pages' ? 'on' : ''}" data-act="sidetab" data-t="pages">Pages</button></div><span style="flex:1"></span><button class="ib" data-act="toggleSide" data-tip="Hide sidebar">${icon('sideL', 's')}</button></div>`;
  let body = '';
  if (!d.payload) body = '<div class="empty">The outline appears once conversion finishes.</div>';
  else if (S.sideTab === 'outline') {
    body = d.heads.length ? `<div class="ol">${d.heads.map((h) => {
      const lv = clamp((h.a && h.a.level) || 2, 1, 6);
      return `<button data-act="sel" data-id="${h.id}" class="${S.sel === h.id ? 'on' : ''}" style="padding-left:${8 + (lv - 1) * 12}px"><span class="${lv === 1 ? 'l1' : ''}">${esc(h.t || 'Untitled')}</span><span class="pg">${h.p || ''}</span></button>`;
    }).join('')}</div>` : '<div class="empty">No headings were detected in this document.</div>';
  } else {
    const wp = {}; d.payload.report.warnings.forEach((w) => { if (w.page) wp[w.page] = (wp[w.page] || 0) + 1; });
    body = `<div class="thumbs">${d.payload.pages.map((pg) => `<button class="thumb" data-act="page" data-p="${pg.n}"><div class="pv" style="aspect-ratio:${pg.w}/${pg.h}"><div class="thumb-image"></div>${wp[pg.n] ? `<span class="wn">${wp[pg.n]}</span>` : ''}</div>Page ${pg.n}</button>`).join('')}</div>`;
  }
  el.innerHTML = head + `<div class="scr">${body}</div>`;
  if (S.side && S.sideTab === 'pages' && d.payload && d.pdf) {
    const entries = $$('.thumb', el).map((thumb) => ({
      number: Number(thumb.dataset.p),
      element: $('.thumb-image', thumb),
      width: () => thumb.clientWidth,
    }));
    stopThumbs = sourceFor(d).observe($('.scr', el), entries);
  }
}

/* ------------------------------------------------------------------ main views */
function renderMain() {
  const m = $('#main');
  stopPdfEditor?.();
  stopPdfEditor = null;
  if (S.view === 'doc' && !S.doc) S.view = 'home';
  if (S.view === 'doc') return renderDocView();
  stopPages?.();
  stopPages = null;
  srcRO?.disconnect();
  if (S.view === 'home') m.innerHTML = homeHTML();
  else if (S.view === 'library') m.innerHTML = libraryHTML();
  else if (S.view === 'batch') m.innerHTML = batchHTML();
  else if (S.view === 'settings') m.innerHTML = settingsHTML();
  else if (S.view === 'editor') {
    m.replaceChildren();
    if (S.doc?.pdf && S.doc.payload) {
      stopPdfEditor = mountPdfEditor(m, {
        document: S.doc,
        save: (filename, bytes) => desktop.save(filename, bytes),
        notify: toast,
      });
    } else {
      m.innerHTML = `<div class="view"><div class="vh"><h1>Edit PDF</h1><span class="badge">Experimental</span></div>
        <div class="vb"><p>Open a PDF to edit its pages.</p><button class="btn pri" data-act="open">${icon('up', 's')} Open PDF</button></div></div>`;
    }
  }
  renderRail();
}

function renderDocView() {
  const d = S.doc; const m = $('#main');
  stopPageLayout();
  stopPages?.();
  stopPages = null;
  const p = d.payload;
  const sub = p ? [d.name, pagesLabel(d.pageN), d.size ? fmtBytes(d.size) : '', p.meta.tagged ? 'Tagged PDF' : 'Untagged', p.meta.producer || ''].filter(Boolean).join(' · ') : `${d.name} · converting`;
  const on = (b) => (b ? 'on' : '');
  m.innerHTML = `
  <div class="tb">
    ${S.side ? '' : `<button class="ib" data-act="toggleSide" data-tip="Show sidebar">${icon('sideL')}</button>`}
    <div class="title"><b>${esc(d.title || d.name)}</b><span>${esc(sub)}</span></div>
    <div class="seg" role="group" aria-label="Layout">
      <button class="${on(S.mode === 'src')}" data-act="mode" data-m="src" title="Source only">${icon('doc', 's')}<span class="hide-sm">Source</span></button>
      <button class="${on(S.mode === 'split')}" data-act="mode" data-m="split" title="Side by side">${icon('split', 's')}<span class="hide-sm">Split</span></button>
      <button class="${on(S.mode === 'out')}" data-act="mode" data-m="out" title="Output only">${icon('code', 's')}<span class="hide-sm">Output</span></button>
    </div>
    <span class="div hide-sm"></span>
    <div class="grp hide-sm">
      <button class="ib ${on(S.ov.blocks)}" data-act="ov" data-o="blocks" data-tip="Blocks (B)">${icon('blocks')}</button>
      <button class="ib ${on(S.ov.regions)}" data-act="ov" data-o="regions" data-tip="Regions (R)">${icon('regions')}</button>
      <button class="ib ${on(S.ov.lines)}" data-act="ov" data-o="lines" data-tip="Line trace (L)">${icon('lines')}</button>
      <button class="ib ${on(S.lowOnly)}" data-act="thrpop" id="thrBtn" data-tip="Review threshold (F)">${icon('flag')}</button>
    </div>
    <span class="div hide-sm"></span>
    <div class="grp">
      <button class="ib" data-act="zoom" data-z="-1" data-tip="Zoom out (−)">${icon('minus', 's')}</button>
      <button class="zoomv num" data-act="zoom" data-z="fit" title="Fit width (0)" id="zoomv">Fit</button>
      <button class="ib" data-act="zoom" data-z="1" data-tip="Zoom in (+)">${icon('plus', 's')}</button>
    </div>
    ${S.insp ? '' : `<button class="ib" data-act="toggleInsp" data-tip="Show inspector (I)">${icon('sideR')}</button>`}
  </div>
  <div class="split ${S.mode === 'src' ? 'only-src' : S.mode === 'out' ? 'only-out' : ''}" id="split" style="--split:${S.split}%">
    <div class="src" id="src"><div class="pages" id="pages"></div></div>
    <div class="gut" id="gut" role="separator" aria-orientation="vertical" aria-label="Resize panes"></div>
    <div class="out">
      <div class="otabs" id="otabs"></div>
      <div class="obody" id="obody"></div>
    </div>
  </div>
  <div id="progMount"></div>`;
  renderPages(); renderOutTabs(); renderOut(); setupGutter(); observeSrc();
  if (d.converting) renderProgress(d);
  renderRail();
}

/* ---------- source pages */

let srcRO = null;

function observeSrc() {
  srcRO?.disconnect();
  const src = $('#src');
  if (!src) return;
  srcRO = new ResizeObserver(() => {
    sizePages();
    sizePageLayout();
  });
  srcRO.observe(src);
}

function pageRect(element) {
  return {
    number: Number(element.dataset.p),
    left: element.offsetLeft,
    top: element.offsetTop,
    width: element.offsetWidth,
    height: element.offsetHeight,
  };
}

function sourceViewportAnchor() {
  const src = $('#src');
  const pages = $('#pages');
  if (!src?.clientWidth || !src.clientHeight || !pages?.firstElementChild?.matches('.page')) return null;
  const centerY = src.scrollTop + src.clientHeight / 2;

  // The pages are in vertical order, so finding the current one does not
  // require reading layout from every page in a long PDF.
  let lower = 0;
  let upper = pages.children.length - 1;
  while (lower < upper) {
    const middle = (lower + upper) >>> 1;
    const candidate = pages.children[middle];
    if (candidate.offsetTop + candidate.offsetHeight < centerY) lower = middle + 1;
    else upper = middle;
  }
  const page = pageRect(pages.children[lower]);
  const centerX = src.scrollLeft + src.clientWidth / 2;
  return pageAnchor(page, centerX, centerY);
}

function restoreSourceAnchor(anchor, src) {
  const element = $(`.page[data-p="${anchor?.page}"]`, src);
  if (!element) return;
  const viewport = { width: src.clientWidth, height: src.clientHeight };
  const position = scrollForAnchor(pageRect(element), anchor, viewport);
  src.scrollTo({ ...position, behavior: 'instant' });
}

function currentSourcePage() {
  return S.doc?.pages?.get(sourceViewportAnchor()?.page ?? S.curPage)
    || S.doc?.payload?.pages[0];
}

function sourceFitWidth(src, pages) {
  const style = getComputedStyle(pages);
  const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
  return fitPageWidth(src.clientWidth, padding);
}

function sizePages(anchor = undefined) {
  const src = $('#src');
  const host = $('#pages');
  if (!src || !host || !S.doc?.payload) return;
  const visible = src.clientWidth > 0;
  const before = anchor === undefined && visible ? sourceViewportAnchor() : anchor;
  const width = visible ? sourceFitWidth(src, host) : null;
  const fitted = S.zoom === 'fit';

  const fitChanged = host.classList.contains('fit-width') !== fitted;
  host.classList.toggle('fit-width', fitted);
  const previous = host.style.getPropertyValue('--fit-width');
  if (width != null) host.style.setProperty('--fit-width', `${width}px`);
  host.style.setProperty('--zoom', String(fitted ? 1 : S.zoom / 100));
  if (visible && before && (anchor !== undefined || fitChanged || previous !== `${width}px`)) {
    restoreSourceAnchor(before, src);
  }

  const label = $('#zoomv');
  if (!label) return;
  label.textContent = fitted ? 'Fit' : S.zoom + '%';
  const page = width && currentSourcePage();
  const fitPercent = page ? width / pageNaturalWidth(page.w) * 100 : pageLayoutFitPercent();
  label.title = fitted && fitPercent
    ? `Fit width (${Math.round(fitPercent)}%)`
    : 'Fit width (0)';
}

function renderPages() {
  const d = S.doc;
  const host = $('#pages');
  if (!d.payload) return;
  if (!d.payload.pages.length) {
    host.innerHTML = '<div class="empty">No source pages could be displayed. See the report for details.</div>';
    return;
  }
  host.innerHTML = d.payload.pages.map((pg) => `
    <div class="page" data-p="${pg.n}" style="aspect-ratio:${pg.w}/${pg.h};--original-width:${pageNaturalWidth(pg.w)}px">
      <span class="pn">Page ${pg.n}</span>
      <div class="pimg" role="img" aria-label="Page ${pg.n}"></div>
      <div class="ov" data-p="${pg.n}"></div>
    </div>`).join('');
  sizePages(null);
  const entries = $$('.page', host).map((page) => {
    const number = Number(page.dataset.p);
    const element = $('.pimg', page);
    return {
      number,
      element,
      width: () => page.clientWidth,
      onStart: () => paintOverlay(number),
      onLeave: () => {
        const overlay = $('.ov', page);
        overlay.replaceChildren();
        delete overlay.dataset.active;
      },
      onError: () => renderPageFallback(d, number, element),
    };
  });
  stopPages = sourceFor(d).observe($('#src'), entries);
}
function renderPageFallback(d, number, element) {
  const pg = d.pages.get(number);
  const lines = d.linesByPage.get(number) || [];
  element.innerHTML = lines.length
    ? `<div class="recon" title="Reconstructed from line evidence because the source page could not be rendered">${lines.map((line) => `
      <div style="left:${line[1] / pg.w * 100}%;top:${line[2] / pg.h * 100}%;font-size:${line[5] / pg.w * 100}cqw">${esc(line[6])}</div>`).join('')}</div>`
    : '<div class="empty">Source page unavailable.</div>';
}

function bxStyle(b, pg, pad = 1.5) {
  const x0 = Math.max(0, b[0] - pad), y0 = Math.max(0, b[1] - pad), x1 = Math.min(pg.w, b[2] + pad), y1 = Math.min(pg.h, b[3] + pad);
  return `left:${x0 / pg.w * 100}%;top:${y0 / pg.h * 100}%;width:${Math.max(0.4, (x1 - x0) / pg.w * 100)}%;height:${Math.max(0.3, (y1 - y0) / pg.h * 100)}%`;
}
function paintOverlay(n) {
  const d = S.doc; const ov = $(`.ov[data-p="${n}"]`); if (!ov) return;
  const pg = d.pages.get(n);
  let h = '';
  if (S.ov.regions) h += (d.regionsByPage.get(n) || []).filter((r) => r.bbox).map((r) => `<div class="rg" style="--k:${RCOL[r.kind] || '#555'};${bxStyle([r.bbox.x0, r.bbox.y0, r.bbox.x1, r.bbox.y1], pg, 3)}"><span>${esc(r.kind)} ${(+r.confidence).toFixed(2)}</span></div>`).join('');
  if (S.ov.lines) h += (d.linesByPage.get(n) || []).map((l) => `<div class="ln" style="${bxStyle([l[1], l[2], l[3], l[4]], pg, 0)}"></div>`).join('');
  const blocks = d.blocksByPage.get(n) || [];
  h += blocks.map((block) => blockOverlay(block, pg)).join('');
  const selected = d.idx.get(S.sel);
  if (selected?.p === n && selected.b && !blocks.includes(selected)) {
    h += blockOverlay(selected, pg, true);
  }
  ov.innerHTML = h;
  ov.dataset.active = 'true';
  ov.classList.toggle('hide-blocks', !S.ov.blocks);
  ov.classList.toggle('lowmode', S.lowOnly);
}
function blockOverlay(node, page, temporary = false) {
  return `<div class="bx${node.c < S.thr ? ' low' : ''}${S.sel === node.id ? ' sel' : ''}"${temporary ? ' data-tmp="1"' : ''} data-id="${esc(node.id)}" data-l="${esc(kname(node.k))} · ${node.c.toFixed(2)}" style="--k:${kcol(node.k)};${bxStyle(node.b, page)}"></div>`;
}
function scrollToNode(n, smooth = true) {
  const src = $('#src'); if (!src || !n || !n.b || !n.p || S.mode === 'out') return;
  const pe = $(`.page[data-p="${n.p}"]`); if (!pe) return;
  const pg = S.doc.pages.get(n.p);
  const y = pe.offsetTop + (n.b[1] / pg.h) * pe.offsetHeight - src.clientHeight * 0.28;
  const x = pe.offsetLeft + (n.b[0] / pg.w) * pe.offsetWidth - 40;
  src.scrollTo({ top: Math.max(0, y), left: pe.offsetWidth > src.clientWidth ? Math.max(0, x) : 0, behavior: smooth ? 'smooth' : 'auto' });
}
function scrollToPage(p) {
  pageLayout?.scrollToPage(p);
  const pe = $(`.page[data-p="${p}"]`); const src = $('#src');
  if (pe && src && S.mode === 'out' && !pageLayout) setMode('split');
  if (pe && src && S.mode !== 'out') src.scrollTo({ top: pe.offsetTop - 26, behavior: 'smooth' });
  S.curPage = p;
}

/* ---------- output tabs */
function renderOutTabs() {
  const d = S.doc; const el = $('#otabs'); if (!el) return;
  const p = d.payload;
  const t = (id, label, ic, extra = '') => `<button class="tab ${S.tab === id ? 'on' : ''}" data-act="tab" data-tab="${id}">${icon(ic, 's')}${label}${extra}</button>`;
  let tools = '';
  if (S.tab === 'markdown') tools = `<button class="ib ${S.wrap ? 'on' : ''}" data-act="wrap" data-tip="Wrap lines">${icon('wrap', 's')}</button><button class="ib" data-act="copy" data-what="md" data-tip="Copy Markdown">${icon('copy', 's')}</button>`;
  else if (S.tab === 'preview') tools = `<button class="ib" data-act="copy" data-what="html" data-tip="Copy HTML">${icon('copy', 's')}</button>`;
  else if (S.tab === 'structure') tools = `<button class="ib" data-act="treeall" data-v="1" data-tip="Expand all">${icon('plus', 's')}</button><button class="ib" data-act="treeall" data-v="0" data-tip="Collapse all">${icon('minus', 's')}</button>`;
  el.innerHTML = t('preview', 'Preview', 'eye') + t('page-layout', 'Page layout', 'doc') + t('markdown', 'Markdown', 'code') + t('structure', 'Structure', 'tree', p ? `<i>${d.flat.length}</i>` : '') + t('report', 'Report', 'chart', p && p.report.warnings.length ? `<i>${p.report.warnings.length}</i>` : '') + '<span class="sp"></span>' + (p ? tools : '');
}
function renderOut() {
  const d = S.doc; const ob = $('#obody'); if (!ob) return;
  stopPageLayout();
  if (!d.payload) { ob.innerHTML = ''; return; }
  const p = d.payload;
  if (p.report.encrypted && S.tab !== 'report') { ob.innerHTML = `<div class="empty" style="padding-top:80px">${icon('lock')}<h3 style="margin:10px 0 6px;color:var(--ink)">This PDF is encrypted</h3>Open the report for details.</div>`; return; }
  if (S.tab === 'preview') renderPreview(ob);
  else if (S.tab === 'page-layout') renderPageLayout(ob);
  else if (S.tab === 'markdown') renderMarkdown(ob);
  else if (S.tab === 'structure') renderTree(ob);
  else renderReport(ob);
}

/* ---------- preview (CocoaPDF HTML inside a shadow root) */

function buildPreview(d) {
  const host = document.createElement('div');
  const root = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = previewStyles(d.payload.previewCSS);
  root.append(style, previewContent(d.payload.html, d.payload.assets));

  const resolve = (t) => { let el = t && t.closest ? t.closest('[data-cocoapdf-node]') : null; while (el && !d.idx.has(el.dataset.cocoapdfNode)) el = el.parentElement && el.parentElement.closest('[data-cocoapdf-node]'); return el; };
  root.addEventListener('mouseover', (e) => { const el = resolve(e.target); hover(el ? el.dataset.cocoapdfNode : null, 'preview'); });
  root.addEventListener('mouseleave', () => hover(null, 'preview'), true);
  root.addEventListener('click', (e) => {
    const a = e.target.closest && e.target.closest('a');
    if (a) {
      e.preventDefault();
      const href = a.getAttribute('href') || '';
      if (href.startsWith('#')) {
        const anchor = href.slice(1);
        const target = root.getElementById(anchor) || root.querySelector(`[name="${CSS.escape(anchor)}"]`);
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
      }
    }
    const el = resolve(e.target); if (el) select(el.dataset.cocoapdfNode, 'preview');
  });
  d.preview = { host, root };
}
function renderPreview(ob) {
  const d = S.doc; if (!d.preview) buildPreview(d);
  ob.innerHTML = '<div class="paperwrap"><p class="semantic-preview-note">Reflowed HTML preview. See Page layout for the original appearance.</p><div class="paper" id="paper"></div></div>';
  $('#paper').appendChild(d.preview.host);
  if (S.sel) markPreview(S.sel, true);
}
function renderPageLayout(ob) {
  const d = S.doc;
  if (!d.pdf || !d.payload.pages.length) {
    ob.innerHTML = '<div class="empty">No source pages could be displayed.</div>';
    return;
  }
  pageLayout = mountPageLayout(ob, sourceFor(d), d.payload.pages);
  sizePageLayout();
  if (S.sel) pageLayout.select(d.idx.get(S.sel), { scrollTo: true });
}
function previewEl(id) { const d = S.doc; return d.preview && d.preview.root.querySelector(`[data-cocoapdf-node="${CSS.escape(id)}"]`); }
function markPreview(id, scroll) {
  const d = S.doc;
  if (pageLayout) {
    pageLayout.select(d.idx.get(id), { scrollTo: scroll });
    return;
  }
  if (!d.preview) return;
  d.preview.root.querySelectorAll('.c-sel').forEach((e) => e.classList.remove('c-sel'));
  let n = d.idx.get(id); let el = null;
  while (n && !(el = previewEl(n.id))) n = n.parent;
  if (el) { el.classList.add('c-sel'); if (scroll) el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
}

/* ---------- markdown */
function hlLine(s, st) {
  let e = esc(s);
  if (/^\s*(```|~~~)/.test(s)) { st.f = !st.f; return `<span class="fe">${e}</span>`; }
  if (st.f) return `<span class="cd">${e}</span>`;
  if (/^#{1,6}\s/.test(s)) return `<span class="hd">${e}</span>`;
  if (/^\s*&lt;!--/.test(e)) return `<span class="cm">${e}</span>`;
  e = e.replace(/&lt;\/?[a-zA-Z][\s\S]*?&gt;/g, (m) => `<span class="tg">${m}</span>`);
  e = e.replace(/`[^`]+`/g, (m) => `<span class="cd">${m}</span>`);
  e = e.replace(/\*\*[^*]+\*\*/g, (m) => `<span class="st">${m}</span>`);
  e = e.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?![*\w])/g, '$1<span class="em">*$2*</span>');
  e = e.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, '<span class="lk">[$1]($2)</span>');
  e = e.replace(/^(\s*)([-*+]|\d+[.)])(\s)/, '$1<span class="lm">$2</span>$3');
  e = e.replace(/^(\s*)(&gt;)/, '$1<span class="lm">$2</span>');
  if (/^\s*\|/.test(s)) e = e.replace(/\|/g, '<span class="pp">|</span>');
  return e;
}
function renderMarkdown(ob) {
  const d = S.doc;
  if (!d.md) { const st = {}; const lines = d.payload.markdown.split('\n'); d.mdLines = lines; d.md = lines.map((l) => `<div class="r"><span>${hlLine(l, st) || ' '}</span></div>`).join(''); }
  ob.innerHTML = d.payload.markdown.trim() ? `<div class="md ${S.wrap ? 'wrap' : ''}" id="md">${d.md}</div>` : '<div class="empty">No Markdown was produced for this document.</div>';
  if (S.sel) markMd(S.sel, false);
}
const plainKey = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/[*_`#>|\[\]()~\\]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
function markMd(id, smooth) {
  const d = S.doc; const md = $('#md'); if (!md) return;
  md.querySelectorAll('.hit').forEach((e) => e.classList.remove('hit'));
  const n = d.idx.get(id); if (!n || !n.t) return;
  if (!d.mdPlain) d.mdPlain = d.mdLines.map(plainKey);
  const words = plainKey(n.t).split(' ').filter(Boolean);
  let idx = -1;
  for (const k of [6, 4, 2]) { const key = words.slice(0, k).join(' '); if (key.length < 4) continue; idx = d.mdPlain.findIndex((l) => l.includes(key)); if (idx >= 0) break; }
  if (idx < 0) return;
  const row = md.children[idx]; row.classList.add('hit'); row.scrollIntoView({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
}

/* ---------- structure tree */
function renderTree(ob) {
  const d = S.doc; const q = S.filter.trim().toLowerCase();
  let rows = [];
  if (q || S.treeLow) {
    const keep = new Set();
    d.flat.forEach((n) => {
      const hit = (!q || (n.t || '').toLowerCase().includes(q) || kname(n.k).toLowerCase().includes(q) || n.id === q) && (!S.treeLow || (n.c < S.thr && n.b));
      if (hit) { let x = n; while (x) { keep.add(x.id); x = x.parent; } }
    });
    rows = d.flat.filter((n) => keep.has(n.id));
  } else {
    const add = (n) => { rows.push(n); if (d.open.has(n.id)) (n.ch || []).forEach(add); };
    d.payload.nodes.forEach(add);
  }
  const forceOpen = !!(q || S.treeLow);
  ob.innerHTML = `<div class="filters"><input class="inp" id="treeQ" placeholder="Filter by text or kind" value="${esc(S.filter)}" style="flex:1;min-width:140px" aria-label="Filter nodes"><label class="chk"><input type="checkbox" id="treeLow" ${S.treeLow ? 'checked' : ''}>Below ${S.thr.toFixed(2)}</label></div>
  <div class="tree" id="tree" role="tree">${rows.length ? rows.map((n) => {
    const kids = n.ch && n.ch.length; const open = forceOpen || d.open.has(n.id);
    return `<div class="tr ${open && kids ? 'open' : ''} ${S.sel === n.id ? 'sel' : ''}" role="treeitem" data-id="${n.id}" style="--d:${n.depth};--k:${kcol(n.k)}"><button class="cv" data-act="twist" data-id="${n.id}" tabindex="-1" aria-label="Expand">${kids ? icon('chev', 's') : ''}</button><span class="kd">${esc(kname(n.k))}</span><span class="tx">${esc(n.t || (n.k === 'anchor' ? '#' + ((n.a && n.a.name) || '') : ''))}</span><span>${n.w && n.w.length ? `<span class="badge red" title="${esc(n.w.join(', '))}">${n.w.length}</span>` : ''}</span><span class="cf ${confCls(n.c, S.thr)}"><b><i style="width:${n.c * 100}%"></i></b>${n.c.toFixed(2)}</span></div>`;
  }).join('') : '<div class="empty">No nodes match this filter.</div>'}</div>`;
  const qi = $('#treeQ'); qi.addEventListener('input', () => { S.filter = qi.value; const pos = qi.selectionStart; renderTree(ob); const n = $('#treeQ'); n.focus(); n.setSelectionRange(pos, pos); });
  $('#treeLow').addEventListener('change', (e) => { S.treeLow = e.target.checked; renderTree(ob); });
}

/* ---------- report */
const STAGE_LABEL = { parse: 'Read objects', interpret: 'Interpret pages', clean: 'Clean glyphs', lines: 'Build lines', figures: 'Vector figures', layout: 'Classify blocks', tags: 'Tag structure', regions: 'Regions', graph: 'Semantic graph', reconcile: 'Reconcile tags', render: 'Render outputs' };
function renderReport(ob) {
  const d = S.doc; const p = d.payload; const r = p.report;
  const groups = Object.create(null);
  r.warnings.forEach((warning) => { (groups[warning.code] ??= []).push(warning); });
  const tm = Object.entries(p.timings).filter(([k]) => STAGE_LABEL[k]); const tmax = Math.max(...tm.map((x) => x[1]), 0.001);
  const bins = new Array(10).fill(0); d.flat.forEach((n) => { if (n.k === 'anchor') return; const i = clamp(Math.floor((n.c - 0.5) / 0.05), 0, 9); bins[i]++; });
  const bmax = Math.max(...bins, 1);
  ob.innerHTML = `<div class="rep">
  <div class="stats">
    <div class="stat"><b>${d.pageN}</b><span>page${d.pageN === 1 ? '' : 's'} processed</span></div>
    <div class="stat"><b>${r.chars.toLocaleString()}</b><span>glyphs</span></div>
    <div class="stat"><b>${d.flat.length}</b><span>semantic nodes</span></div>
    <div class="stat"><b>${(r.segments + r.fills).toLocaleString()}</b><span>rules and fills</span></div>
    <div class="stat"><b>${r.images}</b><span>images</span></div>
    <div class="stat"><b>${fmtS(p.total)}</b><span>conversion time</span></div>
  </div>
  <div class="sec"><h4>Warnings <span class="muted">${r.warnings.length}</span></h4>${Object.keys(groups).length ? `<div class="wl">${Object.entries(groups).map(([c, ws]) => { const [sv, ex] = winfo(c); const pages = [...new Set(ws.map((w) => w.page).filter(Boolean))]; return `<details class="wi"><summary><span class="sev sv-${sv}">${icon(sv === 'sec' ? 'shield' : sv === 'app' ? 'alert' : 'info', 's')}</span><span><span class="code">${esc(c)}</span> <span class="muted">× ${ws.length}${pages.length ? ' · page ' + pages.join(', ') : ''}</span><div class="ex">${esc(ex)}</div></span>${icon('chevd', 's')}</summary><ul>${ws.slice(0, 30).map((w) => `<li>${w.page ? `<b>Page ${w.page}</b> · ` : ''}${esc(w.detail || '—')}</li>`).join('')}</ul></details>`; }).join('')}</div>` : '<div class="note">' + icon('check', 's') + 'No warnings. Every decision was backed by direct evidence.</div>'}</div>
  <div class="two" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:22px">
    <div class="sec"><h4>Pipeline time</h4><div class="bars">${tm.map(([k, v]) => `<div class="barr"><span>${STAGE_LABEL[k]}</span><i class="${k === 'interpret' || k === 'clean' ? 'b' : ''}" style="width:${v / tmax * 100}%"></i><em>${fmtS(v)}</em></div>`).join('')}</div></div>
    <div class="sec"><h4>Confidence <span class="muted">nodes per band, review below ${S.thr.toFixed(2)}</span></h4><div class="hist">${bins.map((b, i) => `<div class="${0.5 + i * 0.05 < S.thr ? 'low' : ''}" style="height:${b / bmax * 100}%" title="${(0.5 + i * 0.05).toFixed(2)}–${(0.55 + i * 0.05).toFixed(2)}: ${b}"></div>`).join('')}</div><div class="histx"><span>.50</span><span></span><span>.60</span><span></span><span>.70</span><span></span><span>.80</span><span></span><span>.90</span><span>1.0</span></div></div>
  </div>
  <div class="two" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:22px">
    <div class="sec"><h4>Pages</h4><div class="modes">${(r.mode_per_page || []).map((m, i) => `<span class="${m}" title="Page ${i + 1}: ${m.replace('_', ' ')}">${i + 1}</span>`).join('')}</div><p class="muted" style="font-size:12px;margin:8px 0 0">Geometric pages were read from the text layer; degraded pages hit a limit or have no text.</p></div>
    <div class="sec"><h4>Document</h4><dl class="kv">
      <dt>Title</dt><dd>${esc(p.meta.title || '—')}</dd><dt>Producer</dt><dd>${esc(p.meta.producer || '—')}</dd>
      <dt>Structure</dt><dd>${p.meta.tagged ? `Tagged PDF · ${p.meta.bindings} tag bindings, ${p.meta.conflicts} set aside` : 'Untagged, reconstructed from geometry'}</dd>
      <dt>Outline</dt><dd>${p.meta.outline ? 'Bookmarks present' : 'None'}</dd><dt>Parser</dt><dd>${r.parser_mode === 'xref' ? 'Cross-reference table' : 'Recovered by scanning'}</dd>
      <dt>Markdown</dt><dd>${esc(human(r.markdown_projection))}</dd><dt>Graph</dt><dd>${r.semantic_valid ? '<span class="badge green">Valid</span>' : '<span class="badge red">Invalid</span>'}</dd>
      <dt>Active content</dt><dd>${(r.active_content || []).length ? r.active_content.map((a) => esc(a.path)).join(', ') : 'None found'}</dd>
    </dl></div>
  </div>
  <div class="sec"><h4>Node kinds</h4><div class="chips">${(r.semantic_kinds || []).map((k) => `<span class="kd badge grey" style="--k:${kcol(k)}">${esc(kname(k))}</span>`).join('')}</div></div>
  </div>`;
}

/* ------------------------------------------------------------------ inspector */
function renderInsp() {
  const el = $('#insp'); const d = S.doc;
  if (S.view !== 'doc' || !d) { el.innerHTML = ''; return; }
  const n = S.sel && d.idx && d.idx.get(S.sel);
  const head = `<div class="ph"><h3>${n ? 'Inspector' : 'Review'}</h3>${n ? `<button class="ib" data-act="clearsel" data-tip="Clear selection (Esc)">${icon('x', 's')}</button>` : ''}<button class="ib" data-act="toggleInsp" data-tip="Hide inspector (I)">${icon('sideR', 's')}</button></div>`;
  if (!d.payload) { el.innerHTML = head + '<div class="empty">Details appear once conversion finishes.</div>'; return; }
  el.innerHTML = head + `<div class="scr"><div class="ins">${n ? nodeInsp(d, n) : docInsp(d)}</div></div>`;
}
function docInsp(d) {
  const p = d.payload;
  const low = new Set(d.low);
  const queue = [...d.low, ...d.warned.filter((node) => !low.has(node))].slice(0, 40);
  return `<div class="mini"><div><b>${d.top.length}</b><span>blocks on ${pagesLabel(d.pageN)}</span></div><div><b>${d.low.length}</b><span>below ${S.thr.toFixed(2)}</span></div><div><b>${p.report.warnings.length}</b><span>warnings</span></div><div><b>${(d.kinds.has('table') ? d.flat.filter((x) => x.k === 'table').length : 0)}</b><span>tables</span></div></div>
  <div><h5>Needs a look</h5>${queue.length ? `<div class="rq">${queue.map((x) => `<button data-act="sel" data-id="${x.id}"><span class="kd" style="--k:${kcol(x.k)}"></span><span class="tx">${esc(x.t || kname(x.k))}</span><span class="cf ${confCls(x.c, S.thr)}">${x.w && x.w.length ? icon('alert', 's') : ''}${x.c.toFixed(2)}</span></button>`).join('')}</div>` : `<div class="note">${icon('check', 's')}Every block is above the review threshold.</div>`}</div>
  <div><h5>Overlay colours</h5><div class="legend" style="margin:0">${['heading', 'paragraph', 'list', 'table', 'figure', 'code_block', 'quote', 'callout', 'toc', 'form'].filter((k) => d.kinds.has(k)).map((k) => `<span class="kd" style="--k:${kcol(k)}">${kname(k)}</span>`).join('')}</div></div>
  <p class="muted" style="font-size:12.5px;margin:0">Click any block on the page, in the preview or in the structure tree to see the evidence behind it.</p>`;
}
function nodeInsp(d, n) {
  const pg = n.p && d.payload.pages.find((x) => x.n === n.p);
  const cc = confCls(n.c, S.thr);
  const attrs = Object.entries(n.a || {}).filter(([k]) => k !== 'src');
  const kids = n.ch ? n.ch.length : 0;
  const crumbs = []; let x = n.parent; while (x) { crumbs.unshift(x); x = x.parent; }
  return `<div class="hd2"><span class="kd" style="--k:${kcol(n.k)}">${esc(kname(n.k))}</span>${n.a && n.a.level ? `<span class="badge grey">Level ${n.a.level}</span>` : ''}<code>${esc(n.id)}</code></div>
  ${crumbs.length ? `<div class="muted" style="font-size:12px;margin-top:-10px">${crumbs.map((c) => `<button data-act="sel" data-id="${c.id}" style="color:var(--blue)">${esc(kname(c.k))}</button>`).join(' › ')}</div>` : ''}
  ${n.t ? `<div class="excerpt" data-act="expand" title="Click to expand">${esc(n.t)}</div>` : ''}
  <div class="gauge"><h5 style="margin:0">Confidence</h5><div class="row"><b>${n.c.toFixed(2)}</b><span class="muted">${cc === 'low' ? 'Below your review threshold' : cc === 'mid' ? 'Close to the threshold' : 'Strong evidence'}</span></div><div class="trk"><i class="${cc}" style="width:${n.c * 100}%"></i><em style="left:${S.thr * 100}%" title="Threshold ${S.thr}"></em></div></div>
  ${n.w && n.w.length ? `<div><h5>Warnings</h5><div class="ev">${n.w.map((w) => `<div class="wbox"><b>${esc(w)}</b>${esc(winfo(w)[1])}</div>`).join('')}</div></div>` : ''}
  <div><h5>Evidence</h5><div class="ev">${(n.e || []).map((e) => `<div><b>${esc(human(e[0]))}</b><span class="num">${e[1].toFixed(2)}</span>${e[2] ? `<span>${esc(e[2])}</span>` : ''}</div>`).join('') || '<div><span>No evidence recorded</span></div>'}</div></div>
  <div><h5>Provenance</h5><dl class="kv">
    <dt>Page</dt><dd>${n.ps && n.ps.length > 1 ? n.ps.join(', ') : n.p || '—'}</dd>
    <dt>Box</dt><dd class="num">${n.b ? n.b.map((v) => v.toFixed(0)).join(', ') + ' pt' : '—'}</dd>
    ${n.b && pg ? `<dt>Size</dt><dd class="num">${(n.b[2] - n.b[0]).toFixed(0)} × ${(n.b[3] - n.b[1]).toFixed(0)} pt</dd>` : ''}
    <dt>Glyphs</dt><dd class="num">${n.g.toLocaleString()}</dd><dt>MCIDs</dt><dd class="num">${n.m || '—'}</dd>
    <dt>Regions</dt><dd>${n.r && n.r.length ? n.r.map((r) => `<span class="badge grey">${esc(r)}</span>`).join(' ') : '—'}</dd>
    ${kids ? `<dt>Children</dt><dd>${kids} ${kids === 1 ? 'node' : 'nodes'}</dd>` : ''}
  </dl></div>
  ${attrs.length ? `<div><h5>Attributes</h5><dl class="kv">${attrs.map(([k, v]) => `<dt>${esc(human(k))}</dt><dd>${esc(Array.isArray(v) ? v.join(', ') : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : v)}</dd>`).join('')}</dl></div>` : ''}
  <div class="acts2"><button class="btn" data-act="reveal">${icon('target', 's')}Reveal</button><button class="btn" data-act="copy" data-what="text">${icon('copy', 's')}Copy text</button><button class="btn" data-act="copy" data-what="node">${icon('tree', 's')}Copy JSON</button></div>`;
}

/* ------------------------------------------------------------------ selection + hover sync */
function select(id, from) {
  const d = S.doc; if (!d || !d.idx || !d.idx.has(id)) return;
  S.sel = id; markSel(id, from); renderInsp();
  $$('#side .ol button').forEach((b) => b.classList.toggle('on', b.dataset.id === id));
}
function markSel(id, from) {
  const d = S.doc; const n = d.idx.get(id);
  if (!n) return;
  $$('.bx.sel').forEach((e) => { e.classList.remove('sel'); if (e.dataset.tmp) e.remove(); });
  let bx = $(`.bx[data-id="${CSS.escape(id)}"]`);
  if (!bx && n && n.b && n.p) {
    const ov = $(`.ov[data-p="${n.p}"]`); const pg = d.pages.get(n.p);
    if (ov && pg && ov.dataset.active) { ov.insertAdjacentHTML('beforeend', blockOverlay(n, pg, true)); bx = ov.lastElementChild; }
  }
  if (bx) { bx.classList.add('sel'); if (from !== 'init') { bx.classList.remove('flash'); void bx.offsetWidth; bx.classList.add('flash'); } }
  if (from !== 'page' && from !== 'init') scrollToNode(n);
  if (from !== 'preview') markPreview(id, from !== 'init');
  else markPreview(id, false);
  if (S.tab === 'markdown') markMd(id, true);
  if (S.tab === 'structure') {
    let x = n.parent; let changed = false; while (x) { if (!d.open.has(x.id)) { d.open.add(x.id); changed = true; } x = x.parent; }
    if (changed && from !== 'tree') renderTree($('#obody'));
    $$('.tr.sel').forEach((e) => e.classList.remove('sel'));
    const row = $(`.tr[data-id="${CSS.escape(id)}"]`); if (row) { row.classList.add('sel'); if (from !== 'tree') row.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
  }
}
function clearSel() { S.sel = null; pageLayout?.select(null); $$('.bx.sel').forEach((e) => { e.classList.remove('sel'); if (e.dataset.tmp) e.remove(); }); const d = S.doc; if (d && d.preview) d.preview.root.querySelectorAll('.c-sel').forEach((e) => e.classList.remove('c-sel')); $$('.tr.sel,.md .hit').forEach((e) => e.classList.remove('sel', 'hit')); renderInsp(); }
function hover(id, from) {
  if (S.hov === id) return; S.hov = id; const d = S.doc;
  $$('.bx.hov').forEach((e) => e.classList.remove('hov')); $$('.tr.hov').forEach((e) => e.classList.remove('hov'));
  if (d && d.preview) d.preview.root.querySelectorAll('.c-hov').forEach((e) => e.classList.remove('c-hov'));
  if (!id || !d?.idx) return;
  let n = d.idx.get(id); let b = null; while (n && !(b = $(`.bx[data-id="${CSS.escape(n.id)}"]`))) n = n.parent;
  if (b && from !== 'page') b.classList.add('hov');
  if (from !== 'preview') { const el = previewEl(id); if (el) el.classList.add('c-hov'); }
  if (from !== 'tree') { const r = $(`.tr[data-id="${CSS.escape(id)}"]`); if (r) r.classList.add('hov'); }
}
function stepSel(dir) {
  const d = S.doc; if (!d?.top?.length) return;
  const i = d.top.findIndex((x) => x.id === S.sel);
  const j = i < 0 ? (dir > 0 ? 0 : d.top.length - 1) : clamp(i + dir, 0, d.top.length - 1);
  select(d.top[j].id, 'key');
}

/* ------------------------------------------------------------------ progress */
const STEPS = [
  { id: 'engine', label: 'Start the local engine' },
  { id: 'parse', label: 'Read PDF objects', st: ['parse'] },
  { id: 'interpret', label: 'Interpret pages', st: ['interpret'] },
  { id: 'layout', label: 'Analyze layout', st: ['clean', 'lines', 'figures', 'layout'] },
  { id: 'graph', label: 'Build the semantic graph', st: ['tags', 'regions', 'graph', 'reconcile'] },
  { id: 'render', label: 'Render Markdown, HTML and JSON', st: ['render', 'done'] },
];
const stepOf = (stage) => { const s = STEPS.find((x) => x.st && x.st.includes(stage)); return s ? s.id : 'parse'; };
function renderProgress(d) {
  const mount = $('#progMount'); if (!mount) return;
  const pr = d.prog || {};
  if (!d.converting) { mount.innerHTML = ''; return; }
  const cur = pr.step || 'engine'; const ci = STEPS.findIndex((s) => s.id === cur);
  const pct = pr.pct || 0;
  if (pr.error) {
    const eng = Engine.state === 'error';
    mount.innerHTML = `<div class="prog"><div class="pcard" role="alertdialog" aria-label="Conversion failed"><h3 style="display:flex;align-items:center;gap:8px">${icon('alert')}${eng ? 'The local engine could not start' : `Couldn't convert ${esc(d.name)}`}</h3><p style="margin:10px 0 6px;line-height:1.55;color:var(--ink2)">${eng ? 'Check that CocoaPDF’s local Python runtime is available, then try again.' : 'CocoaPDF stopped on this file. Nothing was uploaded.'}</p><p class="mono muted" style="font-size:11.5px;margin:0 0 16px;overflow-wrap:anywhere">${esc(pr.error)}</p><div style="display:flex;justify-content:flex-end;gap:8px"><button class="btn" data-act="progclose">Close</button><button class="btn pri" data-act="retry">${icon('redo', 's')}Try again</button></div></div></div>`;
    return;
  }
  mount.innerHTML = `<div class="prog"><div class="pcard" role="status" aria-live="polite"><h3>Converting ${esc(d.name)}</h3><div class="sub">${d.size ? fmtBytes(d.size) + ' · ' : ''}runs on this computer</div>
  <ol class="steps">${STEPS.map((s, i) => { const st = i < ci ? 'done' : i === ci ? 'act' : ''; const t = pr.times && pr.times[s.id]; const extra = s.id === cur && pr.page ? `page ${pr.page} of ${pr.pages}` : t != null ? fmtS(t) : s.id === 'engine' && Engine.state === 'ready' && i < ci ? 'ready' : ''; return `<li class="${st}"><span class="st">${st === 'done' ? icon('check', 's') : ''}</span><span>${s.label}${s.id === 'engine' && cur === 'engine' ? '<br><span class="muted" style="font-size:12px">Starts a local conversion process</span>' : ''}</span><em>${extra}</em></li>`; }).join('')}</ol>
  <div class="pbar"><i style="width:${pct}%"></i></div><div class="pfoot"><span class="num">${pr.elapsed != null ? fmtS(pr.elapsed) : ''}</span><button class="btn ghost" data-act="cancel">${icon('stop', 's')}Cancel</button></div></div></div>`;
}
function progPct(step, page, pages) {
  page = Math.min(page || 0, pages || 0);
  const base = { engine: 0, parse: 12, interpret: 16, layout: 50, graph: 82, render: 92 }[step] || 0;
  if (step === 'interpret' && pages) return base + 30 * page / pages;
  if (step === 'layout' && pages && page) return base + 12 + 20 * page / pages;
  return base;
}

/* ------------------------------------------------------------------ conversion flows */

function optsOf(options, imageMode = 'reference') {
  return {
    image_markup: options.image_markup,
    heading_levels: options.heading_levels,
    page_breaks: Boolean(options.page_breaks),
    html_underline: options.html_underline !== false,
    pages: (options.pages || '').trim(),
    image_mode: imageMode,
  };
}

async function runConversion(d, opts) {
  if (d.jobId != null) return;
  const id = ++Engine.sequence;
  d.jobId = id;
  d.converting = true;
  d.prog = { step: Engine.state === 'ready' ? 'parse' : 'engine', pct: Engine.state === 'ready' ? 12 : 3, times: {} };
  const started = performance.now();
  let stepStart = started;
  let lastUpdate = 0;
  let current = d.prog.step;
  const update = () => {
    if (S.doc === d && S.view === 'doc') renderProgress(d);
  };
  const elapsed = setInterval(() => {
    if (d.jobId !== id) return;
    d.prog.elapsed = (performance.now() - started) / 1000;
    if (S.doc === d) {
      const timer = $('.pfoot .num');
      if (timer) timer.textContent = fmtS(d.prog.elapsed);
    }
  }, 200);
  update();
  renderDocumentTabs();
  try {
    await Engine.load();
    if (d.jobId !== id) return;
    const payload = await Engine.convert(id, d.pdf, opts, (event) => {
      if (d.jobId !== id) return;
      const now = performance.now();
      const step = stepOf(event.stage);
      const changed = step !== current;
      if (changed) {
        d.prog.times[current] = (now - stepStart) / 1000;
        stepStart = now;
        current = step;
      }
      d.prog.step = step;
      d.prog.page = (step === 'interpret' || step === 'layout') ? event.page : null;
      d.prog.pages = event.pages;
      d.prog.pct = Math.max(d.prog.pct, progPct(step, event.page, event.pages));
      if (changed || now - lastUpdate >= 70) {
        lastUpdate = now;
        update();
      }
    });
    if (d.jobId !== id) return;
    d.payload = payload;
    d.opts = opts;
    indexDoc(d);
    d.converting = false;
    d.prog = null;
    if (S.doc === d && S.view === 'doc') renderAll();
    else renderDocumentTabs();
    toast(`Converted ${d.name} in ${fmtS(payload.total)}`);
  } catch (error) {
    if (d.jobId !== id) return;
    d.prog = { error: String(error.message || error) };
    update();
    renderDocumentTabs();
  } finally {
    clearInterval(elapsed);
    if (d.jobId === id) d.jobId = null;
  }
}

function openBytes(name, bytes, sample = null) {
  const d = makeDoc({ name, size: bytes.length, pdf: bytes, sample });
  S.docs.unshift(d);
  openDoc(d.id);
  void runConversion(d, optsOf(S.defaults));
}

async function readPdf(file) {
  if (!file.size) throw new Error('The selected PDF is empty.');
  if (file.size > PDF_LIMIT) throw new Error('The PDF exceeds the 64 MiB file limit.');
  return new Uint8Array(await file.arrayBuffer());
}

async function openPdf(file) {
  try {
    const bytes = await readPdf(file);
    openBytes(file.name, bytes);
  } catch (error) {
    toast(String(error.message || error), 'alert');
  }
}

const loadingSamples = new Set();
async function openSample(key) {
  const sample = SAMPLES.find(([id]) => id === key);
  if (!sample || loadingSamples.has(key)) return;
  const existing = S.docs.find((doc) => doc.sample === key);
  if (existing) return openDoc(existing.id);
  loadingSamples.add(key);
  try {
    openBytes(sample[2], await desktop.sample(key), key);
  } catch (error) {
    toast(`Could not open the sample: ${error.message || error}`, 'alert');
  } finally {
    loadingSamples.delete(key);
  }
}

let jobSequence = 0;
function addToBatch(files) {
  for (const file of files) {
    S.jobs.push({
      id: ++jobSequence,
      file,
      name: file.name,
      status: 'queued',
      step: 'engine',
      opts: optsOf(S.defaults),
    });
  }
  go('batch');
  void pumpBatch();
}

let batchBusy = false;
async function pumpBatch() {
  if (batchBusy) return;
  const job = S.jobs.find((entry) => entry.status === 'queued');
  if (!job) return;
  batchBusy = true;
  job.status = 'running';
  refreshBatch();
  try {
    const bytes = await readPdf(job.file);
    if (job.status === 'cancelled') return;
    await Engine.load();
    if (job.status === 'cancelled') return;

    const d = makeDoc({ name: job.name, size: bytes.length, pdf: bytes });
    const id = job.convertId = ++Engine.sequence;
    job.step = 'parse';
    job.progressAt = 0;
    refreshBatch();
    const result = await Engine.convert(id, bytes, job.opts, (event) => {
      if (job.status !== 'running') return;
      const now = performance.now();
      const step = stepOf(event.stage);
      if (step === job.step && now - job.progressAt < 70) return;
      job.step = step;
      job.page = event.page;
      job.pages = event.pages;
      job.progressAt = now;
      refreshBatch();
    });
    if (job.status === 'cancelled') return;

    d.payload = result;
    d.opts = job.opts;
    indexDoc(d);
    S.docs.unshift(d);
    job.status = 'done';
    job.docId = d.id;
    job.time = result.total;
    job.pagesN = d.pageN;
    job.warn = result.report.warnings.length;
    job.low = d.low.length;
  } catch (error) {
    if (job.status !== 'cancelled') {
      job.status = 'error';
      job.err = String(error.message || error);
    }
  } finally {
    job.file = null;
    batchBusy = false;
    refreshBatch();
    void pumpBatch();
  }
}

function cancelBatch(id) {
  const job = S.jobs.find((entry) => entry.id === id);
  if (!job || !['queued', 'running'].includes(job.status)) return;
  job.status = 'cancelled';
  job.file = null;
  Engine.cancel(job.convertId);
  refreshBatch();
}

function refreshBatch() { if (S.view === 'batch') { const el = $('#jobs'); if (el) el.outerHTML = jobsHTML(); else renderMain(); } }

/* ------------------------------------------------------------------ other views */
const ILL = `<svg viewBox="0 0 420 300" role="img" aria-label="A PDF page becomes Markdown, HTML and JSON">
<defs><linearGradient id="ig" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="#FFFDF7"/><stop offset="1" stop-color="#F4EADB"/></linearGradient></defs>
<rect x="34" y="40" width="150" height="196" rx="8" fill="url(#ig)" stroke="#D7C4A3" stroke-width="2"/>
<rect x="34" y="40" width="18" height="196" rx="6" fill="#D63A2B"/>
<rect x="68" y="62" width="88" height="10" rx="4" fill="#8A4F32"/><rect x="68" y="84" width="100" height="6" rx="3" fill="#C9B79C"/><rect x="68" y="98" width="94" height="6" rx="3" fill="#C9B79C"/><rect x="68" y="112" width="70" height="6" rx="3" fill="#C9B79C"/>
<rect x="68" y="132" width="100" height="46" rx="4" fill="none" stroke="#7A5BD0" stroke-width="2" stroke-dasharray="4 3"/><path d="M68 148h100M68 163h100M101 132v46M134 132v46" stroke="#B8A7E6" stroke-width="1.5"/>
<rect x="68" y="192" width="100" height="6" rx="3" fill="#C9B79C"/><rect x="68" y="206" width="76" height="6" rx="3" fill="#C9B79C"/>
<rect x="64" y="58" width="108" height="18" rx="4" fill="none" stroke="#A05C36" stroke-width="2"/>
<path d="M196 138h40" stroke="#8A4F32" stroke-width="2.5" stroke-linecap="round"/><path d="m228 130 9 8-9 8" fill="none" stroke="#8A4F32" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
<g font-family="JetBrains Mono,monospace" font-size="13" font-weight="600">
<rect x="252" y="40" width="140" height="58" rx="10" fill="#fff" stroke="#E2D8CA" stroke-width="2"/><text x="268" y="64" fill="#A05C36"># Heading</text><text x="268" y="84" fill="#7C766E">| a | b |</text>
<rect x="252" y="114" width="140" height="58" rx="10" fill="#fff" stroke="#E2D8CA" stroke-width="2"/><text x="268" y="138" fill="#2E6AE6">&lt;table&gt;</text><text x="268" y="158" fill="#7C766E">&lt;figure&gt;</text>
<rect x="252" y="188" width="140" height="58" rx="10" fill="#fff" stroke="#E2D8CA" stroke-width="2"/><text x="268" y="212" fill="#2E8A57">{"kind":</text><text x="268" y="232" fill="#7C766E"> "table"}</text></g></svg>`;
function seg(name, val, opts) { return `<div class="seg">${opts.map(([v, l]) => `<button class="${val === v ? 'on' : ''}" data-act="def" data-k="${name}" data-v="${v}">${l}</button>`).join('')}</div>`; }
function homeHTML() {
  const df = S.defaults;
  return `<div class="view"><div class="vh"><h1>New conversion</h1></div><div class="vb">
  <div class="drop" id="dropzone"><div><h2>Drop PDFs to convert</h2><p>CocoaPDF turns text-layer PDFs into Markdown, HTML and a semantic JSON graph. Everything runs on this computer.</p>
  <div class="row"><button class="btn pri lg" data-act="open">${icon('up')}Choose PDFs</button><span class="muted">or press <kbd>${MOD}</kbd> <kbd>O</kbd></span></div>
  <div class="defaults"><label>Image markup ${seg('image_markup', df.image_markup, [['markdown', 'Markdown'], ['auto', 'Auto'], ['html', 'HTML']])}</label><label>Headings ${seg('heading_levels', df.heading_levels, [['semantic', 'Semantic'], ['flat', 'Flat']])}</label></div></div>
  <div class="ill">${ILL}</div></div>
  <div class="promise"><div><b>${icon('shield', 's')}Private by design</b><span>Files stay on this computer. No OCR or AI.</span></div><div><b>${icon('target', 's')}Every block is explainable</b><span>Each heading, table and figure carries its evidence, confidence and source glyphs.</span></div><div><b>${icon('lock', 's')}Safe output</b><span>PDF scripts never run, unsafe links are dropped and password fields are redacted.</span></div></div>
  <section class="recent"><h3>Try a sample</h3><div class="samples">${SAMPLES.map(([id, title]) => `<button class="btn" data-act="sample" data-sample="${id}">${icon('doc', 's')}${title}${icon('chev', 's')}</button>`).join('')}</div></section>
  ${S.docs.some((d) => d.payload) ? `<div class="recent"><h3>Recent</h3><div class="lst">${S.docs.filter((d) => d.payload).slice(0, 6).map(docRow).join('')}</div></div>` : ''}</div></div>`;
}
function docRow(d) {
  return `<button class="lr" data-act="opendoc" data-id="${d.id}"><div class="th">${icon('doc')}</div><div><b>${esc(d.title)}</b><span>${esc(d.name)}${d.sample ? ' · sample' : ''}</span></div><span class="num muted">${d.pageN} pp</span><span>${d.payload.report.warnings.length ? `<span class="badge red">${d.payload.report.warnings.length} warnings</span>` : '<span class="badge green">Clean</span>'}</span>${icon('chev', 's')}</button>`;
}
function libraryHTML() {
  const q = (S.libQ || '').toLowerCase(); const f = S.libF || 'all';
  const docs = S.docs.filter((d) => d.payload).filter((d) => !q || (d.title + ' ' + d.name).toLowerCase().includes(q)).filter((d) => f === 'all' || (f === 'tagged' && d.payload.meta.tagged) || (f === 'forms' && d.kinds.has('form_field')) || (f === 'review' && (d.low.length || d.payload.report.warnings.length)));
  const fb = (v, l) => `<button class="${f === v ? 'on' : ''}" data-act="libf" data-v="${v}">${l}</button>`;
  return `<div class="view"><div class="vh"><h1>Library</h1><input class="inp" id="libQ" placeholder="Search documents" value="${esc(S.libQ || '')}" style="width:min(280px,100%)" aria-label="Search documents"><div class="seg">${fb('all', 'All')}${fb('tagged', 'Tagged')}${fb('forms', 'Forms')}${fb('review', 'Needs review')}</div></div><div class="vb">
  ${docs.length ? `<div class="grid">${docs.map((d) => `<button class="card" data-act="opendoc" data-id="${d.id}"><div class="cv2">${icon('doc')}</div><div class="cb"><b>${esc(d.title)}</b><span class="m">${esc(d.name)} · ${pagesLabel(d.pageN)}</span><div class="chips">${d.sample ? '<span class="badge">Sample</span>' : ''}${d.payload.meta.tagged ? '<span class="badge blue">Tagged</span>' : ''}${d.kinds.has('form_field') ? '<span class="badge grey">Form</span>' : ''}${d.payload.report.warnings.length ? `<span class="badge red">${d.payload.report.warnings.length} warnings</span>` : ''}</div></div></button>`).join('')}</div>` : '<div class="empty">No documents match.</div>'}</div></div>`;
}
function jobsHTML() {
  const jobs = S.jobs;
  if (!jobs.length) return '<div class="jobs empty" id="jobs">Add PDFs to start a batch.</div>';
  const order = ['parse', 'interpret', 'layout', 'graph', 'render'];
  const pipe = (j) => `<span class="pipe" aria-label="${j.status}">${order.map((o, i) => { const ci = order.indexOf(j.step); const cls = j.status === 'done' ? 'd' : j.status === 'error' ? 'x' : j.status === 'running' ? (i < ci ? 'd' : i === ci ? 'a' : '') : ''; return `<i class="${cls}" title="${STEPS.find((s) => s.id === o).label}"></i>`; }).join('')}</span>`;
  return `<div class="jobs" id="jobs"><table class="stack"><thead><tr><th>Document</th><th>Pipeline</th><th>Status</th><th>Pages</th><th>Review</th><th>Time</th><th></th></tr></thead><tbody>${jobs.map((j) => `<tr><td><b>${esc(j.name)}</b>${j.sample ? ' <span class="badge">Sample</span>' : ''}</td><td>${pipe(j)}</td><td>${j.status === 'done' ? '<span class="badge green">Done</span>' : j.status === 'running' ? `<span class="badge">${j.step === 'engine' ? 'Starting engine' : STEPS.find((s) => s.id === j.step).label}${j.page ? ` · ${j.page}/${j.pages}` : ''}</span>` : j.status === 'error' ? `<span class="badge red" title="${esc(j.err)}">Failed</span>` : j.status === 'cancelled' ? '<span class="badge grey">Cancelled</span>' : '<span class="badge grey">Queued</span>'}</td><td class="num">${j.pagesN || '—'}</td><td class="num">${j.status === 'done' ? `${j.warn} warnings · ${j.low} low` : '—'}</td><td class="num">${j.time ? fmtS(j.time) : '—'}</td><td>${j.docId ? `<button class="btn" data-act="opendoc" data-id="${j.docId}">Open</button>` : ['queued', 'running'].includes(j.status) ? `<button class="btn" data-act="cancel-job" data-id="${j.id}">Cancel</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`;
}
function batchHTML() {
  return `<div class="view"><div class="vh"><h1>Batch</h1><button class="btn" data-act="exportall">${icon('zip', 's')}Export all as .zip</button><button class="btn pri" data-act="open" data-batch="1">${icon('plus', 's')}Add PDFs</button></div><div class="vb">
  <p class="muted" style="margin:0 0 14px">Files convert one after another in local processes with the default options from Settings. Drop several PDFs anywhere in this view to queue them.</p>${jobsHTML()}</div></div>`;
}
const SHORTCUTS = [[[MOD, 'K'], 'Command palette'], [[MOD, 'O'], 'Open PDF'], [[MOD, 'E'], 'Export'], [['1–5'], 'Preview, Markdown, Structure, Report, Page layout'], [['Ctrl', 'Tab'], 'Next document tab'], [[MOD, 'W'], 'Close current document tab'], [['J', 'K'], 'Next and previous block'], [['[', ']'], 'Previous and next page'], [['B'], 'Toggle block overlay'], [['R'], 'Toggle regions'], [['L'], 'Toggle line trace'], [['F'], 'Flag low-confidence blocks'], [['+', '−'], 'Zoom'], [['0'], 'Fit width'], [['S'], 'Toggle sidebar'], [['I'], 'Toggle inspector'], [['Esc'], 'Clear selection or close'], [['?'], 'Show shortcuts']];
const shortcutsHTML = () => `<div class="shortcuts">${SHORTCUTS.map(([k, l]) => `<div>${l}<span>${k.map((x) => `<kbd>${x}</kbd>`).join('')}</span></div>`).join('')}</div>`;
function sw(on, act, extra = '') { return `<button class="sw ${on ? 'on' : ''}" role="switch" aria-checked="${!!on}" data-act="${act}" ${extra}></button>`; }

function engineSettingsHTML() {
  const state = Engine.state;
  const message = {
    ready: `Python ${Engine.py} with CocoaPDF ${Engine.ver}`,
    loading: 'Checking the local Python runtime…',
    error: Engine.err,
    idle: 'The local engine starts when you open a PDF.',
  }[state];
  const action = state === 'idle' || state === 'error'
    ? `<button class="btn" data-act="engine">${icon('cpu', 's')}${state === 'error' ? 'Try again' : 'Check engine'}</button>`
    : '';
  return `<div class="srow"><div><b>Status</b><span>${esc(message)}</span></div>${action}</div>
  <div class="srow"><div><b>Runtime</b><span>Native Python process</span></div><span class="badge grey">Offline</span></div>`;
}

function settingsHTML() {
  const df = S.defaults;
  const navb = (id, l) => `<button class="${S.setTab === id ? 'on' : ''}" data-act="setnav" data-id="${id}">${l}</button>`;
  return `<div class="view" id="setView"><div class="vh"><h1>Settings</h1></div><div class="vb"><div class="set"><nav>${navb('appearance', 'Appearance')}${navb('conversion', 'Conversion')}${navb('review', 'Review')}${navb('engine', 'Engine')}${navb('privacy', 'Privacy and safety')}${navb('keys', 'Shortcuts')}${navb('about', 'About')}</nav><div>
  <section class="sgroup" id="s-appearance"><h3>Appearance</h3><div class="srow"><div><b>Theme</b><span>Follow the system, or pin light or dark.</span></div><div class="seg">${[['system', 'System', 'monitor'], ['light', 'Light', 'sun'], ['dark', 'Dark', 'moon']].map(([v, l, i]) => `<button class="${S.theme === v ? 'on' : ''}" data-act="theme" data-v="${v}">${icon(i, 's')}${l}</button>`).join('')}</div></div></section>
  <section class="sgroup" id="s-conversion"><h3>Conversion defaults</h3><p class="d">Used for new conversions and batch jobs. Each maps to a CocoaPDF command-line flag.</p>
    <div class="srow"><div><b>Image markup</b><span class="mono">--image-markup</span></div><select class="sel2" data-def="image_markup"><option value="markdown"${df.image_markup === 'markdown' ? ' selected' : ''}>Markdown</option><option value="auto"${df.image_markup === 'auto' ? ' selected' : ''}>Auto (keep size and alignment)</option><option value="html"${df.image_markup === 'html' ? ' selected' : ''}>HTML</option></select></div>
    <div class="srow"><div><b>Heading levels</b><span class="mono">--heading-levels</span></div><select class="sel2" data-def="heading_levels"><option value="semantic"${df.heading_levels === 'semantic' ? ' selected' : ''}>Semantic hierarchy</option><option value="flat"${df.heading_levels === 'flat' ? ' selected' : ''}>Flat, all level one</option></select></div>
    <div class="srow"><div><b>Page break markers</b><span class="mono">--page-breaks</span></div>${sw(df.page_breaks, 'deftog', 'data-k="page_breaks"')}</div>
    <div class="srow"><div><b>Underline in HTML</b><span class="mono">--html-underline</span></div>${sw(df.html_underline, 'deftog', 'data-k="html_underline"')}</div>
    <div class="srow"><div><b>Images on export</b><span class="mono">--image-mode</span></div>${seg('image_mode', df.image_mode, [['reference', 'Assets folder'], ['embed', 'Embed']])}</div></section>
  <section class="sgroup" id="s-review"><h3>Review</h3><div class="srow"><div><b>Confidence threshold</b><span>Blocks below this value are flagged for review. Same as <span class="mono">--min-confidence</span>.</span></div><div style="display:flex;align-items:center;gap:10px"><input type="range" min="0.5" max="1" step="0.01" value="${S.thr}" data-act="thr" style="accent-color:var(--acc);width:150px" aria-label="Confidence threshold"><b class="num" id="thrv">${S.thr.toFixed(2)}</b></div></div>
    <div class="srow"><div><b>Show block overlay</b><span>Outline every detected block on the page.</span></div>${sw(S.ov.blocks, 'ovtog', 'data-o="blocks"')}</div><div class="srow"><div><b>Show regions</b><span>Header, body, column and footnote zones, as in <span class="mono">cocoapdf overlay</span>.</span></div>${sw(S.ov.regions, 'ovtog', 'data-o="regions"')}</div></section>
  <section class="sgroup" id="s-engine"><h3>Engine</h3><p class="d">CocoaPDF converts each PDF in a local Python process.</p><div id="setEngine">${engineSettingsHTML()}</div></section>
  <section class="sgroup" id="s-privacy"><h3>Privacy and safety</h3>${[['No OCR, no AI', 'Text comes only from the PDF\'s own text layer. Scanned pages stay images.'], ['Nothing is uploaded', 'Conversion and source-page rendering happen on this computer.'], ['Scripts never run', 'PDF JavaScript, launch and form actions are reported and ignored.'], ['Inert output', 'HTML ships with a strict Content-Security-Policy; javascript:, file: and data: links are dropped.'], ['Encrypted files are refused', 'CocoaPDF does not guess at encrypted content.'], ['Password fields are redacted', 'Form values marked as passwords export as [redacted].']].map(([a, b]) => `<div class="srow"><div><b>${a}</b><span>${b}</span></div>${icon('check', 's')}</div>`).join('')}</section>
  <section class="sgroup" id="s-keys"><h3>Shortcuts</h3><div style="padding:12px 18px 16px">${shortcutsHTML()}</div></section>
  <section class="sgroup" id="s-about"><h3>About</h3><div class="srow"><div><b>CocoaPDF ${esc(Engine.ver || '0.1.0')}</b><span>Deterministic PDF to Markdown, HTML and JSON. MIT licensed.</span></div><span class="badge">Desktop</span></div></section>
  </div></div></div></div>`;
}

/* ------------------------------------------------------------------ export */
function exportModal() {
  const d = S.doc; if (S.view === 'editor' || !d?.payload || S.exporting) return;
  const st = S.exp = {
    ...d.opts,
    formats: [...S.defaults.formats],
    image_mode: S.defaults.image_mode,
    ...(S.exp?.doc === d.id ? S.exp : {}),
    doc: d.id,
  };
  const changed = () => JSON.stringify(optsOf(st, st.image_mode)) !== JSON.stringify(d.opts);
  const fmt = (id, ext, title, sub) => `<button class="fmt ${st.formats.includes(id) ? 'on' : ''}" data-act="fmt" data-f="${id}" aria-pressed="${st.formats.includes(id)}"><span class="ck">${icon('check', 's')}</span><b>${title}</b><span>${ext} · ${sub}</span></button>`;
  const assets = Object.keys(d.payload.assets);
  const files = st.formats.length + (st.image_mode === 'reference' && (st.formats.includes('md') || st.formats.includes('html')) ? assets.length : 0);
  const zipped = files > 1;
  const base = safeDocumentName(d.name);
  const cmd = buildCmd(d, st);
  openModal(`<div class="mh"><h2>Export</h2><button class="ib" data-act="closemodal" aria-label="Close">${icon('x')}</button></div>
  <div class="mb"><div class="muted" style="margin-top:-12px">${esc(d.title)} · ${pagesLabel(d.pageN)}</div>
  <div class="fmts">${fmt('md', '.md', 'Markdown', 'GitHub-flavoured')}${fmt('html', '.html', 'HTML', 'standalone, CSP-locked')}${fmt('json', '.json', 'Semantic JSON', 'typed graph')}${fmt('report', '.report.json', 'Report', 'warnings and regions')}</div>
  <div class="opts">
    <label class="f">Images<div class="seg">${[['reference', 'Assets folder'], ['embed', 'Embed in file']].map(([v, l]) => `<button class="${st.image_mode === v ? 'on' : ''}" data-act="expset" data-k="image_mode" data-v="${v}">${l}</button>`).join('')}</div><span class="hint" title="${esc(assets.join(', '))}">${assets.length ? `${assets.length} image asset${assets.length === 1 ? '' : 's'}` : 'No image assets in this document'}</span></label>
    <label class="f">Image markup<select class="sel2" data-exp="image_markup"><option value="markdown"${st.image_markup === 'markdown' ? ' selected' : ''}>Markdown</option><option value="auto"${st.image_markup === 'auto' ? ' selected' : ''}>Auto</option><option value="html"${st.image_markup === 'html' ? ' selected' : ''}>HTML</option></select></label>
    <label class="f">Headings<select class="sel2" data-exp="heading_levels"><option value="semantic"${st.heading_levels === 'semantic' ? ' selected' : ''}>Semantic</option><option value="flat"${st.heading_levels === 'flat' ? ' selected' : ''}>Flat</option></select></label>
    <label class="f">Pages<input class="inp" data-exp="pages" placeholder="All, or 1,3-5" value="${esc(st.pages || '')}"></label>
    <label class="f" style="grid-template-columns:auto 1fr;align-items:center;gap:10px">${sw(st.page_breaks, 'exptog', 'data-k="page_breaks"')}Page break markers</label>
    <label class="f" style="grid-template-columns:auto 1fr;align-items:center;gap:10px">${sw(st.html_underline, 'exptog', 'data-k="html_underline"')}Underline in HTML</label>
  </div>
  ${changed() || st.formats.includes('json') || st.formats.includes('report') ? `<div class="note">${icon('info', 's')}<span>${changed() ? 'These options change the conversion, so CocoaPDF will run again on this computer before exporting.' : 'The full semantic graph and report come straight from the engine, which runs once on this computer.'}${Engine.state !== 'ready' ? ' The engine starts first.' : ''}</span></div>` : ''}
  <div><div class="muted" style="font-size:12px;margin-bottom:6px">Run the conversion from a POSIX shell</div><div class="cmd"><code id="cmdline">${esc(cmd)}</code><button class="btn" data-act="copycmd">Copy</button></div></div></div>
  <div class="mf"><span class="muted">${st.formats.length ? (zipped ? `${files} files in ${esc(base)}-cocoapdf.zip` : 'One file') : 'Choose at least one format'}</span><span class="sp"></span><button class="btn" data-act="closemodal">Cancel</button><button class="btn pri" data-act="doexport" ${st.formats.length ? '' : 'disabled'}>${icon('down', 's')}${changed() ? 'Reconvert and export' : 'Export'}</button></div>`, 'export');
}
function buildCmd(d, st) {
  const base = safeDocumentName(d.name);
  const q = (value) => /^[a-z0-9_./-]+$/i.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";
  const f = st.formats.filter((x) => x !== 'report');
  let fmt = f.length > 1 ? 'both' : f[0] === 'html' ? 'html' : f[0] === 'json' ? 'json' : 'md';
  const out = fmt === 'both' ? base : `${base}.${fmt === 'json' ? 'json' : fmt === 'html' ? 'html' : 'md'}`;
  const parts = ['cocoapdf', q(d.name.startsWith('-') ? './' + d.name : d.name)];
  if (f.length) { if (fmt !== 'md') parts.push('--format', fmt); parts.push('-o', q(out)); }
  if (st.image_mode === 'embed') parts.push('--image-mode', 'embed'); else parts.push('--assets', 'assets');
  if (st.image_markup !== 'markdown') parts.push('--image-markup', st.image_markup);
  if (st.heading_levels === 'flat') parts.push('--heading-levels', 'flat');
  if ((st.pages || '').trim()) parts.push('--pages', q(st.pages.trim()));
  if (st.page_breaks) parts.push('--page-breaks');
  if (st.html_underline === false) parts.push('--no-html-underline');
  if (st.formats.includes('report')) parts.push('--report', q(base + '.report.json'));
  return parts.join(' ');
}

async function saveFiles(files, zipName) {
  if (files.length === 1 && zipName == null) {
    return await desktop.save(files[0].name, files[0].data);
  }
  return await desktop.save(zipName, await zipFiles(files));
}

async function withExport(action) {
  if (S.exporting) return;
  S.exporting = true;
  renderTop();
  try {
    await action();
  } catch (error) {
    toast(`Export failed: ${error.message || error}`, 'alert');
  } finally {
    S.exporting = false;
    renderTop();
  }
}

async function doExport() {
  const d = S.doc;
  const st = S.exp;
  if (!d || !st?.formats.length || st.doc !== d.id || S.exporting) return;
  closeModal();
  await withExport(async () => {
    const options = optsOf(st, st.image_mode);
    let payload = d.payload;
    if (JSON.stringify(options) !== JSON.stringify(d.opts)) {
      toast('Preparing the export…', 'info');
      await Engine.load();
      if (!S.tabs.ids.includes(d.id)) return;
      const id = d.exportId = ++Engine.sequence;
      try {
        payload = await Engine.convert(id, d.pdf, options);
      } catch (error) {
        if (d.exportId === id) throw error;
        return;
      } finally {
        if (d.exportId === id) d.exportId = null;
      }
      if (!S.tabs.ids.includes(d.id)) return;
    }
    const base = safeDocumentName(d.name);
    const files = buildExport(payload, base, st);
    const zipName = files.length > 1 ? `${base}-cocoapdf.zip` : null;
    const saved = await saveFiles(
      zipName ? files.map((file) => ({ ...file, name: `${base}/${file.name}` })) : files,
      zipName,
    );
    if (!saved) return;
    S.defaults.formats = [...st.formats];
    S.defaults.image_mode = st.image_mode;
    store.set('defaults', S.defaults);
    toast(`Saved ${zipName || files[0].name}`);
  });
}

async function exportAll() {
  const documents = S.jobs
    .filter((job) => job.status === 'done')
    .map((job) => S.docs.find((doc) => doc.id === job.docId))
    .filter(Boolean);
  if (!documents.length) {
    toast('Convert at least one batch document before exporting.', 'info');
    return;
  }
  await withExport(async () => {
    const directories = new Set();
    const files = [];
    for (const d of documents) {
      const base = safeDocumentName(d.name);
      let directory = base;
      for (let index = 2; directories.has(directory.toLowerCase()); index++) {
        directory = `${base}-${index}`;
      }
      directories.add(directory.toLowerCase());
      const entries = buildExport(d.payload, base, { formats: ['md', 'html'], image_mode: 'reference' });
      for (const entry of entries) {
        files.push({ ...entry, name: `${directory}/${entry.name}` });
      }
    }
    if (await saveFiles(files, 'cocoapdf-batch.zip')) {
      toast(`Saved cocoapdf-batch.zip with ${documents.length} documents`);
    }
  });
}

/* ------------------------------------------------------------------ modal, palette, popover, toast */
let modalKind = null; let lastFocus = null;
function openModal(html, kind) {
  const ex = $('#scrim');
  if (ex && modalKind === kind) { ex.firstElementChild.innerHTML = html; return; }
  closeModal(); lastFocus = document.activeElement; modalKind = kind;
  document.body.insertAdjacentHTML('beforeend', `<div class="scrim" id="scrim"><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`);
  const f = $('#scrim .fmt, #scrim .shortcuts, #scrim button'); if (f && f.focus) f.focus();
}
function closeModal() { const s = $('#scrim'); if (s) s.remove(); modalKind = null; if (lastFocus && lastFocus.focus) lastFocus.focus(); }
function toast(msg, ic = 'check') { const t = document.createElement('div'); t.className = 'toast'; t.innerHTML = icon(ic, 's') + `<span>${esc(msg)}</span>`; $('#toasts').appendChild(t); setTimeout(() => t.remove(), 3600); }
function closePop() { const p = $('#pop'); if (p) p.remove(); const b = $('#thrBtn'); if (b) b.classList.remove('notip'); }
function thrPop() {
  const ex = $('#pop'); if (ex) return closePop();
  const b = $('#thrBtn'); b.classList.add('notip'); const r = b.getBoundingClientRect(); const d = S.doc;
  document.body.insertAdjacentHTML('beforeend', `<div class="pop" id="pop" style="top:${r.bottom + 8}px;left:${clamp(r.left - 110, 8, window.innerWidth - 270)}px"><h5>Review threshold</h5><div style="display:flex;align-items:center;gap:10px"><input type="range" min="0.5" max="1" step="0.01" value="${S.thr}" data-act="thr" aria-label="Confidence threshold"><b class="num" id="thrv">${S.thr.toFixed(2)}</b></div><p class="muted" style="font-size:12px;margin:6px 0 10px" id="thrn">${d.low.length} blocks below the threshold</p><label class="chk"><input type="checkbox" id="lowOnly" ${S.lowOnly ? 'checked' : ''}>Dim blocks above the threshold</label><div class="legend">${['heading', 'paragraph', 'list', 'table', 'figure', 'code_block', 'callout', 'toc'].map((k) => `<span class="kd" style="--k:${kcol(k)}">${kname(k)}</span>`).join('')}</div></div>`);
  $('#lowOnly').addEventListener('change', (e) => { S.lowOnly = e.target.checked; repaintOverlays(); $('#thrBtn').classList.toggle('on', S.lowOnly); });
}
function repaintOverlays() {
  $$('.ov[data-active]').forEach((element) => paintOverlay(Number(element.dataset.p)));
  if (S.sel) markSel(S.sel, 'init');
}
let palItems = []; let palIdx = 0;
function commands() {
  const d = S.doc; const c = [];
  const add = (t, g, ic, run, k = '') => c.push({ t, g, ic, run, k });
  add('Open PDF…', 'Action', 'up', () => $('[data-act=open]').click(), MOD + ' O');
  if (d?.payload) {
    if (S.view !== 'editor') add('Export…', 'Action', 'down', exportModal, MOD + ' E');
    add('Edit PDF (experimental)', 'Go to', 'doc', () => go('editor'));
  }
  add('New conversion', 'Action', 'plus', () => go('home'));
  add(Engine.state === 'ready' ? 'Engine is ready' : 'Start the local engine', 'Action', 'cpu', () => Engine.load().catch(() => {}));
  if (d && d.payload) {
    [['preview', 'Preview', '1'], ['markdown', 'Markdown', '2'], ['structure', 'Structure', '3'], ['report', 'Report', '4'], ['page-layout', 'Page layout', '5']].forEach(([t, l, k]) => add('Show ' + l, 'View', 'eye', () => { go('doc'); setTab(t); }, k));
    add('Toggle block overlay', 'View', 'blocks', () => toggleOv('blocks'), 'B'); add('Toggle regions', 'View', 'regions', () => toggleOv('regions'), 'R'); add('Toggle line trace', 'View', 'lines', () => toggleOv('lines'), 'L');
    add('Source only', 'View', 'doc', () => setMode('src')); add('Side by side', 'View', 'split', () => setMode('split')); add('Output only', 'View', 'code', () => setMode('out'));
    add('Zoom to fit', 'View', 'search', () => setZoom('fit'), '0');
    d.heads.forEach((h) => add(h.t || 'Untitled heading', 'Heading · page ' + h.p, 'hash', () => { go('doc'); select(h.id, 'pal'); }));
    d.payload.pages.forEach((pg) => add('Go to page ' + pg.n, 'Page', 'doc', () => { go('doc'); setMode(S.mode === 'out' ? 'split' : S.mode); scrollToPage(pg.n); }));
  }
  S.docs.filter((x) => x.payload && x !== d).forEach((x) => add('Open ' + x.title, 'Document', 'doc', () => openDoc(x.id)));
  add('Library', 'Go to', 'lib', () => go('library')); add('Batch', 'Go to', 'batch', () => go('batch')); add('Settings', 'Go to', 'set', () => go('settings')); add('Keyboard shortcuts', 'Help', 'keys', shortcutsModal, '?');
  [['system', 'monitor'], ['light', 'sun'], ['dark', 'moon']].forEach(([t, i]) => add('Theme: ' + t[0].toUpperCase() + t.slice(1), 'Appearance', i, () => setTheme(t)));
  return c;
}
function score(q, s) { s = s.toLowerCase(); if (!q) return 1; const i = s.indexOf(q); if (i >= 0) return 100 - i; let j = 0; for (const ch of s) if (ch === q[j]) j++; return j === q.length ? 10 : 0; }
function openPalette(prefill = '') {
  closePop();
  if ($('#pscrim')) return;
  lastFocus = document.activeElement;
  document.body.insertAdjacentHTML('beforeend', `<div class="scrim" id="pscrim"><div class="pal" role="dialog" aria-label="Command palette"><div class="pi">${icon('search')}<input id="palq" placeholder="Search headings, pages, documents and commands" autocomplete="off" value="${esc(prefill)}"></div><ul id="pall" role="listbox"></ul><div class="pf"><span><kbd>↑</kbd> <kbd>↓</kbd> move</span><span><kbd>↵</kbd> run</span><span><kbd>Esc</kbd> close</span></div></div></div>`);
  const inp = $('#palq'); inp.focus(); inp.select();
  const all = commands();
  const draw = () => {
    const q = inp.value.trim().toLowerCase();
    const num = /^(?:p|page)?\s*(\d+)$/.exec(q);
    palItems = all.map((c) => ({ c, s: Math.max(score(q, c.t), score(q, c.g) * 0.5) })).filter((x) => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 60).map((x) => x.c);
    if (num) { const pc = palItems.find((c) => c.t === 'Go to page ' + num[1]); if (pc) palItems = [pc, ...palItems.filter((c) => c !== pc)]; }
    palIdx = 0; paint();
  };
  const paint = () => { $('#pall').innerHTML = palItems.length ? palItems.map((c, i) => `<li class="${i === palIdx ? 'on' : ''}" data-i="${i}" role="option" aria-selected="${i === palIdx}">${icon(c.ic, 's')}<span class="t">${esc(c.t)}</span><span class="g">${esc(c.g)}${c.k ? ` <kbd>${esc(c.k)}</kbd>` : ''}</span></li>`).join('') : '<li>No matches</li>'; const on = $('#pall li.on'); if (on) on.scrollIntoView({ block: 'nearest' }); };
  inp.addEventListener('input', draw);
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { palIdx = Math.min(palItems.length - 1, palIdx + 1); paint(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { palIdx = Math.max(0, palIdx - 1); paint(); e.preventDefault(); }
    else if (e.key === 'Enter') { const c = palItems[palIdx]; closePalette(); if (c) c.run(); e.preventDefault(); }
    else if (e.key === 'Escape') { closePalette(); e.preventDefault(); }
  });
  $('#pall').addEventListener('click', (e) => { const li = e.target.closest('li[data-i]'); if (!li) return; const c = palItems[+li.dataset.i]; closePalette(); c.run(); });
  $('#pscrim').addEventListener('mousedown', (e) => { if (e.target.id === 'pscrim') closePalette(); });
  draw();
}
function closePalette() { const p = $('#pscrim'); if (p) p.remove(); if (lastFocus && lastFocus.focus) lastFocus.focus(); }
function shortcutsModal() { openModal(`<div class="mh"><h2>Keyboard shortcuts</h2><button class="ib" data-act="closemodal" aria-label="Close">${icon('x')}</button></div><div class="mb" style="padding-bottom:22px">${shortcutsHTML()}</div>`, 'keys'); }

/* ------------------------------------------------------------------ actions */

function go(view) {
  closePop();
  const next = view === 'doc' && !S.doc ? 'home' : view;
  if (next === S.view) return;
  rememberReview();
  S.view = next;
  if (next !== 'doc') releaseSource();
  renderAll();
}

function restoreReview(doc) {
  const defaults = {
    mode: store.get('mode', window.innerWidth < 760 ? 'out' : 'split'),
    tab: store.get('tab', 'preview'),
    sideTab: 'outline',
    zoom: 'fit',
    curPage: doc?.payload?.pages[0]?.n || 1,
    sel: null,
    filter: '',
    treeLow: false,
    lowOnly: false,
  };
  S.doc = doc;
  S.hov = null;
  Object.assign(S, doc?.review || defaults);
}

function openDoc(id, { focus = false } = {}) {
  const d = S.docs.find((doc) => doc.id === id);
  if (!d) return;
  if (S.doc !== d || S.view !== 'doc') {
    rememberReview();
    closePop();
    releaseSource();
    S.tabs.open(id);
    restoreReview(d);
    S.view = 'doc';
    renderAll();
  }
  if (focus) focusDocumentTab();
  else document.getElementById(`doc-tab-${id}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function closeDocumentTab(id, { focus = false } = {}) {
  if (!S.tabs.ids.includes(id)) return;
  const doc = S.docs.find((d) => d.id === id);
  const active = S.tabs.activeId === id;
  rememberReview();
  closePop();
  S.tabs.close(id);

  Engine.cancel(doc.jobId);
  Engine.cancel(doc.exportId);
  doc.jobId = null;
  doc.exportId = null;
  doc.converting = false;
  doc.prog = null;
  // Keep completed conversions in the session library and Batch. Discard the
  // prepared review DOM, and remove incomplete documents entirely.
  doc.preview = null;
  doc.md = null;
  doc.mdLines = null;
  doc.mdPlain = null;
  if (!doc.payload) {
    S.docs = S.docs.filter((entry) => entry !== doc);
    doc.pdf = null;
  }

  if (active) {
    releaseSource();
    mountedReview = null;
    const next = S.docs.find((entry) => entry.id === S.tabs.activeId) || null;
    restoreReview(next);
    if (S.view === 'doc' || S.view === 'editor') S.view = next ? 'doc' : 'home';
    renderAll();
  } else {
    renderDocumentTabs();
  }
  if (focus) focusDocumentTab();
}

function setTab(t) {
  if (S.mode === 'src') setMode('split');
  S.tab = t;
  store.set('tab', t);
  renderOutTabs();
  renderOut();
}

function setMode(mode) {
  const sp = $('#split');
  if (!sp || S.mode === mode) return;
  const before = sourceViewportAnchor();
  if (before) S.doc.sourceAnchor = before;
  S.mode = mode;
  store.set('mode', mode);
  sp.className = 'split ' + (mode === 'src' ? 'only-src' : mode === 'out' ? 'only-out' : '');
  $$('[data-act=mode]').forEach((button) => button.classList.toggle('on', button.dataset.m === mode));
  sizePages(S.doc.sourceAnchor);
  sizePageLayout();
}

function toggleOv(o) { S.ov[o] = !S.ov[o]; store.set('ov', S.ov); $$(`[data-act=ov][data-o=${o}]`).forEach((b) => b.classList.toggle('on', S.ov[o])); repaintOverlays(); }

function setZoom(direction) {
  const page = currentSourcePage();
  if (!page) return;
  const src = $('#src');
  const host = $('#pages');
  const before = sourceViewportAnchor();
  const fit = src?.clientWidth && host
    ? sourceFitWidth(src, host) / pageNaturalWidth(page.w) * 100
    : pageLayoutFitPercent() ?? 100;
  const next = zoomStep(S.zoom, direction, fit);
  if (next === S.zoom) return;
  S.zoom = next;
  sizePages(before);
  sizePageLayout();
}

function setTheme(t) { S.theme = t; store.set('theme', t); applyTheme(); if (S.view === 'settings') renderMain(); }
function setupGutter() {
  const g = $('#gut'); const sp = $('#split'); if (!g) return;
  g.addEventListener('pointerdown', (e) => {
    g.setPointerCapture(e.pointerId); g.classList.add('drag');
    const r = sp.getBoundingClientRect();
    const mv = (ev) => { S.split = clamp((ev.clientX - r.left) / r.width * 100, 22, 78); sp.style.setProperty('--split', S.split + '%'); if (S.zoom === 'fit') sizePages(); };
    const up = () => { g.classList.remove('drag'); g.removeEventListener('pointermove', mv); g.removeEventListener('pointerup', up); store.set('split', S.split); };
    g.addEventListener('pointermove', mv); g.addEventListener('pointerup', up);
  });
  g.addEventListener('dblclick', () => { S.split = 47; sp.style.setProperty('--split', '47%'); store.set('split', 47); sizePages(); });
}

async function copy(text, what) {
  try {
    if (desktop?.copy) await desktop.copy(text);
    else await navigator.clipboard.writeText(text);
    toast(`Copied ${what}`);
  } catch {
    toast('Copy is unavailable. Select the text instead.', 'alert');
  }
}



document.addEventListener('click', (e) => {
  const pop = $('#pop'); if (pop && !pop.contains(e.target) && !e.target.closest('#thrBtn')) closePop();
  const scrim = $('#scrim'); if (scrim && e.target === scrim) { closeModal(); return; }
  const bx = e.target.closest('.bx'); if (bx) { select(bx.dataset.id, 'page'); return; }
  const tr = e.target.closest('.tr'); if (tr && !e.target.closest('.cv')) { select(tr.dataset.id, 'tree'); return; }
  const t = e.target.closest('[data-act]'); if (!t) return;
  const a = t.dataset.act; const d = S.doc;
  switch (a) {
    case 'open': S.batchPick = !!t.dataset.batch || S.view === 'batch'; $('#file').click(); break;
    case 'export': exportModal(); break;
    case 'view': go(t.dataset.view); break;
    case 'home': go('home'); break;
    case 'sample': void openSample(t.dataset.sample); break;
    case 'engine': if (Engine.state === 'ready') go('settings'); else Engine.load().catch(() => {}); break;
    case 'toggleSide': S.side = !S.side; store.set('side', S.side); renderAll(); break;
    case 'toggleInsp': S.insp = !S.insp; store.set('insp', S.insp); renderAll(); break;
    case 'sidetab': S.sideTab = t.dataset.t; renderSide(); break;
    case 'sel': go('doc'); select(t.dataset.id, 'side'); break;
    case 'page': scrollToPage(+t.dataset.p); $$('.thumb').forEach((x) => x.classList.toggle('on', x === t)); break;
    case 'mode': setMode(t.dataset.m); break;
    case 'ov': toggleOv(t.dataset.o); break;
    case 'ovtog': toggleOv(t.dataset.o); t.classList.toggle('on', S.ov[t.dataset.o]); break;
    case 'thrpop': thrPop(); break;
    case 'zoom': setZoom(t.dataset.z === 'fit' ? 'fit' : +t.dataset.z); break;
    case 'tab': if (S.view !== 'doc') go('doc'); setTab(t.dataset.tab); break;
    case 'wrap': S.wrap = !S.wrap; store.set('wrap', S.wrap); renderOutTabs(); const md = $('#md'); if (md) md.classList.toggle('wrap', S.wrap); break;
    case 'twist': { const id = t.dataset.id; if (d.open.has(id)) d.open.delete(id); else d.open.add(id); renderTree($('#obody')); break; }
    case 'treeall': if (t.dataset.v === '1') d.flat.forEach((n) => n.ch && d.open.add(n.id)); else d.open.clear(); renderTree($('#obody')); break;
    case 'clearsel': clearSel(); break;
    case 'reveal': { const n = d.idx.get(S.sel); if (S.mode === 'out') setMode('split'); setTimeout(() => { markSel(S.sel, 'reveal'); scrollToNode(n); }, 50); break; }
    case 'expand': t.classList.toggle('full'); break;
    case 'copy': {
      const w = t.dataset.what; const n = S.sel && d.idx.get(S.sel);
      if (w === 'md') copy(d.payload.markdown, 'Markdown'); else if (w === 'html') copy(d.payload.html, 'HTML');
      else if (w === 'text' && n) copy(n.t || '', 'text'); else if (w === 'node' && n) copy(JSON.stringify(n, (k, v) => (k === 'parent' || k === 'depth' ? undefined : v), 2), 'node JSON');
      break;
    }
    case 'closemodal': closeModal(); break;
    case 'fmt': { const f = t.dataset.f; const i = S.exp.formats.indexOf(f); if (i >= 0) S.exp.formats.splice(i, 1); else S.exp.formats.push(f); exportModal(); break; }
    case 'expset': S.exp[t.dataset.k] = t.dataset.v; exportModal(); break;
    case 'exptog': S.exp[t.dataset.k] = !S.exp[t.dataset.k]; exportModal(); break;
    case 'copycmd': copy($('#cmdline').textContent, 'command'); break;
    case 'doexport': doExport(); break;
    case 'exportall': exportAll(); break;
    case 'opendoc': openDoc(t.dataset.id, { focus: true }); break;
    case 'doc-tab': openDoc(t.dataset.id, { focus: true }); break;
    case 'close-doc': closeDocumentTab(t.dataset.id, { focus: true }); break;
    case 'new-doc-tab': S.batchPick = false; $('#file').click(); break;
    case 'palette': openPalette(); break;
    case 'keys': shortcutsModal(); break;
    case 'libf': S.libF = t.dataset.v; renderMain(); break;
    case 'def': S.defaults[t.dataset.k] = t.dataset.v; store.set('defaults', S.defaults); renderMain(); break;
    case 'deftog': S.defaults[t.dataset.k] = !S.defaults[t.dataset.k]; store.set('defaults', S.defaults); t.classList.toggle('on'); t.setAttribute('aria-checked', S.defaults[t.dataset.k]); break;
    case 'theme': setTheme(t.dataset.v); break;
    case 'setnav': S.setTab = t.dataset.id; $$('.set nav button').forEach((b) => b.classList.toggle('on', b === t)); { const s = $('#s-' + t.dataset.id); if (s) s.scrollIntoView({ behavior: 'smooth', block: 'start' }); } break;

    case 'cancel': if (d) { closeDocumentTab(d.id, { focus: true }); toast('Conversion cancelled', 'info'); } break;
    case 'cancel-job': cancelBatch(Number(t.dataset.id)); break;
    case 'progclose': if (d) closeDocumentTab(d.id, { focus: true }); break;
    case 'retry': if (d) void runConversion(d, d.opts || optsOf(S.defaults)); break;

  }
});
document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.act === 'thr') {
    S.thr = +t.value; store.set('thr', S.thr); refreshLow(); const v = $('#thrv'); if (v) v.textContent = S.thr.toFixed(2);
    const n = $('#thrn'); if (n && S.doc) n.textContent = `${S.doc.low.length} blocks below the threshold`;
    clearTimeout(t._t); t._t = setTimeout(() => { if (S.view === 'doc' && S.doc && S.doc.payload) { repaintOverlays(); renderInsp(); if (S.tab !== 'preview' && S.tab !== 'markdown') renderOut(); } }, 60);
  }
  if (t.id === 'libQ') { S.libQ = t.value; const pos = t.selectionStart; renderMain(); const n = $('#libQ'); n.focus(); n.setSelectionRange(pos, pos); }
  if (t.dataset.exp === 'pages') { S.exp.pages = t.value; const c = $('#cmdline'); if (c) c.textContent = buildCmd(S.doc, S.exp); }
});
document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.def) { S.defaults[t.dataset.def] = t.value; store.set('defaults', S.defaults); }
  if (t.dataset.exp && t.tagName === 'SELECT') { S.exp[t.dataset.exp] = t.value; exportModal(); }
  if (t.dataset.exp === 'pages') exportModal();
});
document.addEventListener('mouseover', (e) => {
  const bx = e.target.closest && e.target.closest('.bx'); if (bx) { hover(bx.dataset.id, 'page'); return; }
  const tr = e.target.closest && e.target.closest('.tr'); if (tr) { hover(tr.dataset.id, 'tree'); return; }
  if (S.hov && !e.target.closest('.paper')) hover(null, 'none');
});
$('#file').addEventListener('change', (e) => {
  const files = [...e.target.files].filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf'); e.target.value = '';
  if (!files.length) return;
  if (files.length > 1 || S.batchPick) addToBatch(files); else openPdf(files[0]);
});
let dragN = 0;
window.addEventListener('dragenter', (e) => { if (![...(e.dataTransfer && e.dataTransfer.types || [])].includes('Files')) return; dragN++; $('#dropov').classList.add('on'); e.preventDefault(); });
window.addEventListener('dragover', (e) => { e.preventDefault(); });
window.addEventListener('dragleave', () => { dragN = Math.max(0, dragN - 1); if (!dragN) $('#dropov').classList.remove('on'); });
window.addEventListener('drop', (e) => {
  e.preventDefault(); dragN = 0; $('#dropov').classList.remove('on');
  const files = [...(e.dataTransfer && e.dataTransfer.files || [])].filter((f) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf');
  if (!files.length) { toast('Drop PDF files to convert them', 'info'); return; }
  if (files.length > 1 || S.view === 'batch') addToBatch(files); else openPdf(files[0]);
});
document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) || document.activeElement.isContentEditable;
  const mod = e.metaKey || e.ctrlKey; const k = e.key;
  const inModal = Boolean($('#scrim') || $('#pscrim'));
  const focusedTab = e.target.closest?.('[data-act="doc-tab"]');
  const currentTab = S.tabs.activeId;
  if (!inModal && currentTab && e.ctrlKey && k === 'Tab') {
    e.preventDefault();
    openDoc(S.tabs.relative(currentTab, e.shiftKey ? -1 : 1), { focus: true });
    return;
  }
  if (!inModal && currentTab && mod && !e.shiftKey && k.toLowerCase() === 'w') {
    e.preventDefault();
    closeDocumentTab(currentTab, { focus: true });
    return;
  }
  if (!inModal && focusedTab && !mod && !e.altKey) {
    const id = focusedTab.dataset.id;
    const ids = S.tabs.ids;
    const destination = {
      ArrowLeft: S.tabs.relative(id, -1),
      ArrowRight: S.tabs.relative(id, 1),
      Home: ids[0],
      End: ids.at(-1),
    }[k];
    if (destination) {
      e.preventDefault();
      openDoc(destination, { focus: true });
      return;
    }
    if (k === 'Delete') {
      e.preventDefault();
      closeDocumentTab(id, { focus: true });
      return;
    }
  }
  if (mod && k.toLowerCase() === 'k') { e.preventDefault(); $('#pscrim') ? closePalette() : openPalette(); return; }
  if (mod && k.toLowerCase() === 'o') { e.preventDefault(); $('[data-act=open]').click(); return; }
  if (mod && k.toLowerCase() === 'e') { e.preventDefault(); exportModal(); return; }
  if (k === 'Escape') { if ($('#pop')) return closePop(); if ($('#scrim')) return closeModal(); if (S.sel) return clearSel(); }
  if (typing || mod || e.altKey || $('#scrim') || $('#pscrim')) return;
  const inDoc = S.view === 'doc' && S.doc && S.doc.payload;
  if (k === '?') { shortcutsModal(); return; }
  if (!inDoc) return;
  const map = { '1': 'preview', '2': 'markdown', '3': 'structure', '4': 'report', '5': 'page-layout' };
  if (map[k]) setTab(map[k]);
  else if (k === 'j' || k === 'ArrowDown' && e.shiftKey) stepSel(1);
  else if (k === 'k') stepSel(-1);
  else if (k === 'b') toggleOv('blocks');
  else if (k === 'r') toggleOv('regions');
  else if (k === 'l') toggleOv('lines');
  else if (k === 'f') { S.lowOnly = !S.lowOnly; repaintOverlays(); const b = $('#thrBtn'); if (b) b.classList.toggle('on', S.lowOnly); toast(S.lowOnly ? `Showing ${S.doc.low.length} blocks below ${S.thr.toFixed(2)}` : 'Showing all blocks', 'flag'); }
  else if (k === '+' || k === '=') setZoom(1);
  else if (k === '-') setZoom(-1);
  else if (k === '0') setZoom('fit');
  else if (k === 's') { S.side = !S.side; store.set('side', S.side); renderAll(); }
  else if (k === 'i') { S.insp = !S.insp; store.set('insp', S.insp); renderAll(); }
  else if (k === '[' || k === ']') { const cur = S.curPage || 1; scrollToPage(clamp(cur + (k === ']' ? 1 : -1), 1, S.doc.pageN)); }
  else return;
  e.preventDefault();
});

document.addEventListener('scroll', (event) => {
  if (event.target.id === 'src') S.curPage = sourceViewportAnchor()?.page ?? S.curPage;
}, true);
window.addEventListener('resize', closePop);

window.addEventListener('beforeunload', (event) => {
  if (S.docs.some(hasUnsavedPdfEdits)) {
    event.preventDefault();
    event.returnValue = '';
  }
});
window.addEventListener('pagehide', () => { stopPdfEditor?.(); releaseSource(); stopProgress?.(); });

/* ------------------------------------------------------------------ boot */
$$('[data-ic]').forEach((el) => { el.outerHTML = icon(el.dataset.ic, el.dataset.cls || ''); });
$('#kmod').textContent = isMac ? '⌘K' : 'Ctrl K';
renderAll();
