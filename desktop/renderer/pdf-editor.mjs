import { safeDocumentName } from './export.mjs';
import { editorToolbar, labelPanel, graphicsPanels } from './pdf-editor-panels.mjs';
import { mountEditorTools, referencedImages } from './pdf-editor-tools.mjs';
import { PdfSource } from './pdf-source.mjs';
import { isOriginalDraft, MAX_REPLACEMENT_CHARACTERS, originalPages, revisePages } from './pdf-edit-model.mjs';
import { collectEditFonts, resolveFallbackFont } from './pdf-editor-fonts.mjs';
import {
  editedSpans, mergeRangeEdit, precisionMarkup, rangeEditContext, sameRange, setRangeFallback,
  snapTextRange, spanAt, styleKey,
} from './pdf-editor-precision.mjs';

const sessions = new WeakMap();
const WORKER_TIMEOUT = 30_000;
const MAX_UNDO = 40;
const TEXT_PAGE_CACHE = 12;
const ORIGINAL_ONLY = '~original';
const METRIC_FAMILIES = {
  helvetica: 'liberationsans',
  arial: 'liberationsans',
  arialmt: 'liberationsans',
  liberationsans: 'liberationsans',
  times: 'liberationserif',
  timesroman: 'liberationserif',
  timesnewroman: 'liberationserif',
  timesnewromanpsmt: 'liberationserif',
  liberationserif: 'liberationserif',
  courier: 'liberationmono',
  couriernew: 'liberationmono',
  couriernewpsmt: 'liberationmono',
  liberationmono: 'liberationmono',
};
const normalizeFont = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const SCRIPT_FONTS = [
  { pattern: /\p{Script=Arabic}/u, family: 'notosansarabic', label: 'Arabic shaping' },
  { pattern: /\p{Script=Devanagari}/u, family: 'notosansdevanagari', label: 'Devanagari shaping' },
];

function rankedFonts(run, fonts, scripts) {
  const family = normalizeFont(run?.fontFamily || run?.fontName);
  const style = normalizeFont(run?.fontStyle);
  const metric = Object.hasOwn(METRIC_FAMILIES, family) ? METRIC_FAMILIES[family] : null;
  const italic = run?.fontItalic ?? /italic|oblique/.test(style);
  const weight = run?.fontWeight ?? (/bold/.test(style) ? 700 : 400);
  return fonts.map((font) => {
    const candidate = normalizeFont(font.family);
    const script = scripts.find((entry) => entry.family === candidate);
    let match = 3;
    if (candidate === family) match = 0;
    else if (metric && candidate === metric) match = 1;
    else if (metric && METRIC_FAMILIES[candidate] === metric) match = 2;
    const styleDifference = normalizeFont(font.style) === style
      ? 0 : 1 + (italic === font.italic ? 0 : 1) + Math.abs(weight - font.weight) / 1000;
    return { font, match, styleDifference, script };
  }).sort((a, b) => (
    Number(Boolean(b.script)) - Number(Boolean(a.script))
      || a.match - b.match || a.styleDifference - b.styleDifference
      || a.font.family.localeCompare(b.font.family) || a.font.style.localeCompare(b.font.style)
  ));
}

function replacementLength(text) {
  let count = 0;
  for (const character of text) {
    count++;
    if (count > MAX_REPLACEMENT_CHARACTERS) break;
  }
  return count;
}

function fitKey(page, id) {
  return `${page}:${id}`;
}

function fitResults(fits = []) {
  return new Map(fits.map((fit) => [fitKey(fit.page, fit.id), fit]));
}

function draftKey(pages) {
  return JSON.stringify(pages);
}

export function hasUnsavedPdfEdits(item) {
  const state = sessions.get(item);
  return Boolean(state && !isOriginalDraft(state.pages, state.count) && draftKey(state.pages) !== state.saved);
}

function workerClient() {
  const worker = new Worker(new URL('./pdf-editor-worker.mjs', import.meta.url), { type: 'module' });
  let sequence = 0;
  let pending = null;
  let closed = false;
  const queue = [];

  const settle = (value, message, code, missing) => {
    if (!pending) return;
    const { resolve, reject, timer } = pending;
    pending = null;
    clearTimeout(timer);
    if (message) reject(Object.assign(new Error(message), { code, missing }));
    else resolve(value);
    pump();
  };
  const close = (message = 'The PDF editor was closed.') => {
    if (closed) return;
    closed = true;
    worker.terminate();
    settle(null, message);
    for (const request of queue.splice(0)) request.reject(new Error(message));
  };
  const pump = () => {
    if (closed || pending || !queue.length) return;
    const { type, fields, transfers, resolve, reject } = queue.shift();
    const id = ++sequence;
    const timer = setTimeout(() => close('This PDF edit took too long. Reopen the editor to try again.'), WORKER_TIMEOUT);
    pending = { id, resolve, reject, timer };
    try {
      worker.postMessage({ id, type, ...fields }, transfers);
    } catch {
      close('The PDF editor could not receive this file. Reopen this view to try again.');
    }
  };
  worker.onmessage = ({ data }) => {
    if (pending?.id === data.id) settle(data, data.error, data.code, data.missing);
  };
  worker.onerror = () => close('The PDF editor could not start. Reopen this view to try again.');
  worker.onmessageerror = () => close('The PDF editor could not read its response. Reopen this view to try again.');

  return {
    request(type, fields, transfers = []) {
      if (closed) return Promise.reject(new Error('The PDF editor is unavailable. Reopen this view to try again.'));
      return new Promise((resolve, reject) => {
        queue.push({ type, fields, transfers, resolve, reject });
        pump();
      });
    },
    close,
  };
}

function headerMarkup() {
  return `<header class="pdf-edit-header">
    <div>
      <div class="pdf-edit-title"><h2>PDF editor</h2><span class="badge">Experimental</span></div>
      <p data-pdf-edit-name></p>
    </div>
    <div class="pdf-edit-actions">
      <button class="btn" type="button" data-pdf-edit-action="undo">Undo</button>
      <button class="btn" type="button" data-pdf-edit-action="redo">Redo</button>
      <button class="btn" type="button" data-pdf-edit-action="reset">Reset</button>
      <button class="btn pri" type="button" data-pdf-edit-action="save">Save edited PDF</button>
    </div>
  </header>`;
}

function sidebarMarkup() {
  return `<aside class="pdf-edit-sidebar" aria-label="Page and text tools">
    <div class="pdf-edit-pages">
      <div class="pdf-edit-section-title"><h3>Pages</h3><span class="num" data-pdf-edit-count></span></div>
      <ol class="pdf-edit-page-list" data-pdf-edit-pages aria-label="Page order"></ol>
    </div>
    <div class="pdf-edit-tools" data-panel="pages" hidden>
      <div class="pdf-edit-section-title"><h3>Selected page</h3><span class="num pdf-edit-position"></span></div>
      <div class="pdf-edit-buttons">
        <button class="btn" type="button" data-pdf-edit-action="move-up">Move up</button>
        <button class="btn" type="button" data-pdf-edit-action="move-down">Move down</button>
        <button class="btn" type="button" data-pdf-edit-action="rotate-left" title="Rotate 90 degrees left">↶ Rotate left</button>
        <button class="btn" type="button" data-pdf-edit-action="rotate-right" title="Rotate 90 degrees right">↷ Rotate right</button>
        <button class="btn pdf-edit-remove" type="button" data-pdf-edit-action="remove">Remove page</button>
      </div>
    </div>
    <section class="pdf-edit-tools pdf-edit-replace" data-panel="text" aria-label="Replace PDF text">
      <div class="pdf-edit-section-title"><h3>Replace text</h3></div>
      <p class="pdf-edit-tip" data-pdf-edit-text-status aria-live="polite">Reading editable text…</p>
      <label class="pdf-edit-field">Text on this page
        <select class="inp" data-pdf-edit-run-list></select>
      </label>
      <label class="pdf-edit-field">Replacement text
        <input class="inp" type="text" data-pdf-edit-replacement autocomplete="off" spellcheck="false" dir="auto"
          aria-describedby="pdf-edit-count-progress pdf-edit-fit">
      </label>
      <p class="pdf-edit-character-count num" id="pdf-edit-count-progress" data-pdf-edit-count-progress></p>
      <label class="pdf-edit-field">Font
        <select class="inp" data-pdf-edit-font></select>
      </label>
      <p class="pdf-edit-tip pdf-edit-fidelity" data-pdf-edit-fidelity aria-live="polite"></p>
      <p class="pdf-edit-fit" id="pdf-edit-fit" data-pdf-edit-fit role="status" aria-live="polite"></p>
      <p class="pdf-edit-tip">Replacement text fits in its original area unless you adjust its format or position.</p>
      ${precisionMarkup()}
      <button type="button" class="btn" data-pdf-edit-action="replace-text">Apply replacement</button>
    </section>
    ${labelPanel()}
    ${graphicsPanels()}
  </aside>`;
}

export function mountPdfEditor(container, { document: item, save, notify = () => {} }) {
  const el = container.ownerDocument;
  const root = el.createElement('section');
  root.className = 'pdf-editor';
  root.setAttribute('aria-label', 'Experimental PDF editor');
  root.innerHTML = `${headerMarkup()}
    ${editorToolbar()}
    <div class="pdf-edit-desk">${sidebarMarkup()}
      <div class="pdf-edit-preview">
        <p class="pdf-edit-status" role="status" aria-live="polite"></p>
        <div class="pdf-edit-stage" tabindex="0" aria-label="Editable page preview"></div>
      </div>
    </div>
    <details class="pdf-edit-details">
      <summary>About edited PDFs</summary>
      <p>Save creates an edited copy. Review and conversion still use the original file. Reopen the saved PDF to convert your changes.</p>
      <p>Removed pages and prior text may remain recoverable in the saved PDF. Page reordering can affect bookmarks, page numbering, forms and accessibility.</p>
    </details>`;
  container.replaceChildren(root);
  const query = (selector) => root.querySelector(selector);
  const controls = new Map([...root.querySelectorAll('[data-pdf-edit-action]')].map((button) => (
    [button.dataset.pdfEditAction, button]
  )));
  const stage = query('.pdf-edit-stage');
  const input = query('[data-pdf-edit-label]');
  const size = query('[data-pdf-edit-size]');
  const status = query('.pdf-edit-status');
  const pagesList = query('[data-pdf-edit-pages]');
  const textStatus = query('[data-pdf-edit-text-status]');
  const runList = query('[data-pdf-edit-run-list]');
  const replacementInput = query('[data-pdf-edit-replacement]');
  const characterCount = query('[data-pdf-edit-count-progress]');
  const fitFeedback = query('[data-pdf-edit-fit]');
  const fontSelect = query('[data-pdf-edit-font]');
  const fidelity = query('[data-pdf-edit-fidelity]');
  const precisionFields = query('[data-pdf-edit-precision]');
  const originalRange = query('[data-pdf-edit-original-range]');
  const rangeStatus = query('[data-pdf-edit-range]');
  const colorEnabled = query('[data-pdf-edit-color-enabled]');
  const styleInputs = new Map([...precisionFields.querySelectorAll('[data-pdf-edit-style]')].map((element) => (
    [element.dataset.pdfEditStyle, element]
  )));
  query('[data-pdf-edit-name]').textContent = item.name;
  let state = sessions.get(item);
  let client;
  let alive = true;
  let busy = true;
  let placing = false;
  let rendered = false;
  let stopObserving;
  let viewer;
  let previewBytes;
  let previewRequest = 0;
  let pageListKey = '';
  let runListDetails;
  let readingText = false;
  let fonts = [];
  let renderedFonts;
  let renderedFontRun;
  let renderedScripts;
  let textLayer;
  let paintRequest = 0;
  let fittingSelection = null;
  let moveText = false;
  let activeDrag = null;
  let draggedRun = null;
  const textPages = new Map();
  const fontCache = new Map();

  const tools = mountEditorTools(root, {
    current: () => ({ viewer, state, locked: busy || !alive || !rendered }),
    cancelPlacement: () => { placing = false; moveText = false; },
    refresh: syncControls,
    announce,
    edit: (request) => changePages(revisePages(state.pages, state.active, request), state.active),
  });

  function announce(message, error = false) {
    status.textContent = message;
    status.classList.toggle('pdf-edit-error', error);
  }

  function clearViewer() {
    previewRequest++;
    paintRequest++;
    stopObserving?.();
    stopObserving = undefined;
    if (viewer) void viewer.destroy().catch(() => {});
    viewer = null;
    rendered = false;
    textLayer = null;
  }

  function activeTextPage() {
    return textPages.get(state?.active);
  }

  function selectedRun() {
    const id = state?.textSelections?.get(state.active)?.id;
    return activeTextPage()?.runs.find((run) => run.id === id);
  }

  function currentReplacement(run) {
    return state.pages.find((page) => page.source === state.active)
      ?.replacements?.find((replacement) => replacement.id === run.id);
  }

  function selectionFor(run) {
    if (!run) return null;
    const change = currentReplacement(run);
    const appliedText = change?.text ?? run.text;
    const appliedFont = change?.fontId ?? '';
    const appliedStyle = styleKey(change?.style);
    const existing = state.textSelections.get(state.active);
    if (existing?.id === run.id && existing.appliedRun === change) {
      return existing;
    }
    const selection = {
      id: run.id, text: appliedText, fontId: appliedFont, style: { ...change?.style },
      appliedText, appliedFont, appliedStyle, appliedFontChoice: appliedFont, appliedRun: change,
    };
    state.textSelections.set(state.active, selection);
    return selection;
  }

  function option(value, label) {
    const choice = el.createElement('option');
    choice.value = value;
    choice.textContent = label;
    return choice;
  }

  function fontDescription(run) {
    return [run?.fontFamily || run?.fontName, run?.fontStyle].filter(Boolean).join(' ');
  }

  function renderFontOptions(run, text = '') {
    const original = fontDescription(run);
    const scripts = SCRIPT_FONTS.filter(({ pattern }) => pattern.test(text));
    const scriptKey = scripts.map(({ family }) => family).join(',');
    if (renderedFonts === fonts && renderedFontRun === run && renderedScripts === scriptKey) return;
    renderedFonts = fonts;
    renderedFontRun = run;
    renderedScripts = scriptKey;
    const defaultFont = option('', original ? `Automatic · ${original}` : 'Automatic fallback');
    const originalOnly = option(ORIGINAL_ONLY, 'Original font only');
    const groups = new Map();
    let closestMatchShown = false;
    for (const { font: entry, match, script } of rankedFonts(run, fonts, scripts)) {
      const closestMatch = run && !closestMatchShown && match < 3 && !script;
      if (closestMatch) closestMatchShown = true;
      const source = script?.label || (closestMatch ? 'Closest match'
        : entry.source === 'system' ? 'Installed fallback fonts' : 'Bundled fallback fonts');
      if (!groups.has(source)) {
        const group = el.createElement('optgroup');
        group.label = source;
        groups.set(source, group);
      }
      groups.get(source).append(option(entry.id, `${entry.family} ${entry.style}`.trim()));
    }
    fontSelect.replaceChildren(defaultFont, originalOnly, ...groups.values());
  }

  function renderTextControls() {
    const details = activeTextPage();
    if (runListDetails !== details || !runList.options.length) {
      runListDetails = details;
      const choices = [option('', 'Choose a text run')];
      for (const run of details?.runs || []) {
        const text = currentReplacement(run)?.text ?? run.text;
        const summary = text.length > 72 ? text.slice(0, 71) + '…' : text || '(removed text)';
        choices.push(option(run.id, run.editable === false ? summary + ' · read-only' : summary));
      }
      runList.replaceChildren(...choices);
    }
    textStatus.textContent = details?.message || (details?.runs.length
      ? 'Click text on the page or choose a run from the list.'
      : details ? 'This page has no text runs the editor can safely replace.' : 'Reading editable text…');
    const run = selectedRun();
    const selection = selectionFor(run);
    runList.value = run?.id || '';
    renderFontOptions(run, selection?.text);
    if (replacementInput.value !== (selection?.text ?? '')) replacementInput.value = selection?.text ?? '';
    fontSelect.value = selection?.fontId || '';
    renderPrecisionControls(run, selection);
    syncControls();
  }

  function updateTextSelection() {
    const run = selectedRun();
    const selection = selectionFor(run);
    if (selection) {
      if (selection.text !== replacementInput.value || selection.fontId !== fontSelect.value) {
        selection.failure = null;
      }
      selection.text = replacementInput.value;
      selection.fontId = fontSelect.value;
      renderFontOptions(run, selection.text);
      fontSelect.value = selection.fontId;
    }
    syncControls();
  }

  function activateRun(id, focusInput = false) {
    const run = activeTextPage()?.runs.find((candidate) => candidate.id === id);
    if (!run) state.textSelections.delete(state.active);
    else selectionFor(run);
    placing = false;
    moveText = false;
    renderTextControls();
    if (focusInput && !replacementInput.disabled) {
      replacementInput.focus();
      replacementInput.select();
    }
  }

  function renderPrecisionControls(run, selection) {
    const style = selection?.style || {};
    if (originalRange.value !== (run?.text || '')) originalRange.value = run?.text || '';
    for (const [name, element] of styleInputs) {
      if (name === 'fontOverride') element.checked = style.fontOverride === true;
      else if (name === 'color') element.value = style.color || run?.color || '#000000';
      else if (element.value !== String(style[name] ?? '')) element.value = style[name] ?? '';
    }
    colorEnabled.checked = Boolean(style.color);
    styleInputs.get('size').placeholder = String(run?.size ? Math.round(run.size * 100) / 100 : '');
  }

  function updatePrecision() {
    const run = selectedRun();
    const selection = selectionFor(run);
    if (!selection) return;
    const style = { start: selection.style.start, end: selection.style.end };
    selection.invalidStyle = false;
    for (const [name, element] of styleInputs) {
      if (name === 'fontOverride') {
        if (element.checked) style.fontOverride = true;
      } else if (name === 'color') {
        if (colorEnabled.checked) style.color = element.value;
      } else if (!element.validity.valid) selection.invalidStyle = true;
      else if (element.value !== '') {
        const defaultValue = { size: run.size, scale: 100 }[name] ?? 0;
        if (element.valueAsNumber !== defaultValue) style[name] = element.valueAsNumber;
      }
    }
    if (style.start === undefined) delete style.start;
    if (style.end === undefined) delete style.end;
    selection.style = style;
    selection.failure = null;
    syncControls();
  }

  function changeTextRange(useSelected) {
    const run = selectedRun();
    const selection = selectionFor(run);
    if (!selection) return;
    const previous = currentReplacement(run);
    let range;
    if (useSelected) {
      range = snapTextRange(run.glyphs, originalRange.selectionStart, originalRange.selectionEnd);
      if (!range) {
        announce('Highlight the original characters you want to edit.', true);
        originalRange.focus();
        return;
      }
      try {
        rangeEditContext(run.text, previous, range);
      } catch (error) {
        announce(error.message, true);
        return;
      }
      if (sameRange(selection.style, range)) return;
    }
    const span = range ? spanAt(previous, range) : null;
    selection.text = previous?.text ?? run.text;
    selection.style = { ...(span?.style || range) };
    selection.fontId = span?.fontId || '';
    selection.appliedFont = span?.fontId || '';
    selection.appliedFontChoice = selection.fontId;
    selection.appliedStyle = styleKey(selection.style);
    selection.invalidStyle = false;
    selection.clearAll = false;
    selection.failure = null;
    renderTextControls();
    void renderTextTargets();
  }

  function precisionError(run, selection) {
    if (!selection) return '';
    if (selection.invalidStyle) return 'Enter a number inside the shown formatting limits.';
    if (selection.style.start !== undefined) {
      try {
        mergeRangeEdit({ original: run.text, text: selection.text, style: selection.style }, currentReplacement(run));
      } catch (error) {
        return error.message;
      }
    }
    if (selection.style.fontOverride && (!selection.fontId || selection.fontId === ORIGINAL_ONLY)) {
      return 'Choose a font in the list to change the font for this range.';
    }
    return '';
  }

  async function loadPageText() {
    if (!client || !alive || !state || readingText || activeTextPage()) return;
    readingText = true;
    const page = state.active;
    let details;
    try {
      ({ details } = await client.request('page-text', { page }));
    } catch (error) {
      details = { runs: [], message: error.message };
    } finally {
      readingText = false;
    }
    if (!alive) return;
    if (textPages.size >= TEXT_PAGE_CACHE) textPages.delete(textPages.keys().next().value);
    textPages.set(page, details || { runs: [] });
    if (state.active === page) {
      renderTextControls();
      void renderTextTargets();
    } else {
      void loadPageText();
    }
  }

  async function renderTextTargets() {
    const layer = textLayer;
    const details = activeTextPage();
    if (!layer || !details?.runs.length || !viewer) return;
    const request = ++paintRequest;
    const number = state.pages.findIndex((page) => page.source === state.active) + 1;
    const runs = details.runs.filter((run) => Array.isArray(run.bounds) && run.bounds.length === 4);
    const selected = selectedRun();
    const style = selectionFor(selected)?.style;
    const selectedFit = selected && state.fits?.get(fitKey(state.active, selected.id));
    const scopedFit = selectedFit?.spans
      ? selectedFit.spans.find((span) => sameRange(span, style)) : selectedFit;
    const rectangles = runs.map((run) => {
      const fit = state.fits?.get(fitKey(state.active, run.id));
      return run === selected && style?.start !== undefined ? scopedFit?.bounds || run.bounds : fit?.bounds || run.bounds;
    });
    if (style?.start !== undefined && selected.glyphs && !scopedFit?.bounds) {
      const boxes = selected.glyphs
        .filter((glyph) => glyph.start >= style.start && glyph.end <= style.end)
        .map((glyph) => glyph.bounds)
        .filter((box) => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite));
      if (boxes.length) rectangles.push([
        Math.min(...boxes.map((box) => box[0])), Math.min(...boxes.map((box) => box[1])),
        Math.max(...boxes.map((box) => box[2])), Math.max(...boxes.map((box) => box[3])),
      ]);
    }
    try {
      const bounds = await viewer.pageTextBounds(number, rectangles);
      if (!alive || layer !== textLayer || request !== paintRequest) return;
      const targets = [];
      for (const [index, run] of runs.entries()) {
        const box = bounds[index];
        if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) continue;
        const [left, top, right, bottom] = box.map((point) => Math.max(0, Math.min(1, point)));
        if (right <= left || bottom <= top) continue;
        const hit = el.createElement('button');
        hit.type = 'button';
        hit.className = 'pdf-edit-target';
        hit.tabIndex = -1;
        hit.dataset.pdfEditRun = run.id;
        hit.title = run.text;
        hit.setAttribute('aria-label', `Select text: ${run.text}`);
        hit.style.left = `${left * 100}%`;
        hit.style.top = `${top * 100}%`;
        hit.style.width = `${(right - left) * 100}%`;
        hit.style.height = `${(bottom - top) * 100}%`;
        targets.push(hit);
      }
      if (bounds.length > runs.length && bounds.at(-1)) {
        const [left, top, right, bottom] = bounds.at(-1);
        const marker = el.createElement('span');
        marker.className = 'pdf-edit-range-marker';
        marker.style.left = `${left * 100}%`;
        marker.style.top = `${top * 100}%`;
        marker.style.width = `${(right - left) * 100}%`;
        marker.style.height = `${(bottom - top) * 100}%`;
        marker.setAttribute('aria-hidden', 'true');
        targets.push(marker);
      }
      layer.replaceChildren(...targets);
      syncControls();
    } catch {
      // Selection remains available through the keyboard-accessible list.
    }
  }

  function syncFitFeedback(run, selection, unchanged, overLimit, styleError) {
    let message = '';
    let fitState = '';
    if (selection && run.editable !== false) {
      if (styleError) {
        fitState = 'refused';
        message = styleError;
      } else if (overLimit) {
        fitState = 'limit';
        message = 'Shorten the replacement to check how it fits.';
      } else if (busy && fittingSelection === selection) {
        fitState = 'pending';
        message = 'Checking fit inside the original text area…';
      } else if (selection.failure) {
        fitState = 'refused';
        message = selection.failure;
      } else if (!unchanged) {
        fitState = 'draft';
        message = 'Apply to preview the fit. CocoaPDF scales the text only when it needs more room.';
      } else if (!selection.text) {
        fitState = 'removed';
        message = 'The preview removes the selected text.';
      } else {
        const fit = state.fits?.get(fitKey(state.active, run.id));
        const x = Math.round((fit?.scaleX ?? 1) * 100);
        const y = Math.round((fit?.scaleY ?? 1) * 100);
        const styled = Object.keys(currentReplacement(run)?.style || {}).length > 0;
        fitState = styled ? 'styled' : x < 100 || y < 100 ? 'scaled' : 'original';
        if (styled) message = 'Text formatting and position applied.';
        else if (fitState === 'scaled') message = `Auto-fit to ${x}% width and ${y}% height of the original glyphs.`;
        else message = 'The text fits at its original scale.';
        if (fit?.shaped) message += ' The preview uses script shaping.';
      }
    }
    fitFeedback.dataset.fitState = fitState;
    if (fitFeedback.textContent !== message) fitFeedback.textContent = message;
  }

  function syncControls() {
    const index = state?.pages.findIndex((page) => page.source === state.active) ?? -1;
    const count = state?.pages.length ?? 0;
    const locked = busy || index < 0;
    const run = selectedRun();
    const selection = selectionFor(run);
    const readonly = !run || run.editable === false;
    const length = replacementLength(selection?.text || '');
    const overLimit = length > MAX_REPLACEMENT_CHARACTERS;
    const styleError = precisionError(run, selection);
    const keyedStyle = styleKey(selection?.style);
    const styleChanged = selection && keyedStyle !== selection.appliedStyle
      && (Object.keys(selection.style).some((name) => name !== 'start' && name !== 'end')
        || Boolean(currentReplacement(run)?.style));
    const unchanged = !selection || (
      selection.text === selection.appliedText
      && !styleChanged
      && !selection.clearAll
      && (selection.text === run.text && !selection.style.fontOverride || selection.fontId === selection.appliedFontChoice)
    );
    const blocked = {
      'move-up': index <= 0,
      'move-down': index >= count - 1,
      'remove': count <= 1,
      'undo': !state?.undo.length,
      'redo': !state?.redo?.length,
      'reset': !state || isOriginalDraft(state.pages, state.count),
      'save': !state || isOriginalDraft(state.pages, state.count) || !previewBytes,
      'begin-label': !input.value.trim() || !rendered,
      'center-label': !input.value.trim() || !rendered,
      'replace-text': readonly || unchanged || overLimit || placing || Boolean(styleError),
      'select-range': readonly || !run?.glyphs?.length || placing,
      'whole-run': readonly || selection?.style.start === undefined || placing,
      'move-text': readonly || !rendered || placing,
      'clear-style': readonly || (keyedStyle === '[]' && !selection?.invalidStyle && !currentReplacement(run)?.style) || placing,
    };
    for (const [key, button] of controls) button.disabled = locked || Boolean(blocked[key]);
    controls.get('begin-label').setAttribute('aria-pressed', String(placing));
    input.disabled = locked;
    size.disabled = locked;
    runList.disabled = locked || !activeTextPage()?.runs.length || placing;
    replacementInput.disabled = locked || readonly || placing;
    fontSelect.disabled = locked || readonly || placing;
    precisionFields.disabled = locked || readonly || placing;
    styleInputs.get('color').disabled = !colorEnabled.checked;
    controls.get('move-text').setAttribute('aria-pressed', String(moveText));
    const span = selection?.style.start !== undefined
      ? run.text.slice(selection.style.start, selection.style.end)
      : null;
    const savedRanges = selection ? editedSpans(currentReplacement(run)).length : 0;
    const rangeMessage = !selection ? '' : span
      ? `Selected “${span.length > 32 ? span.slice(0, 31) + '…' : span}”`
      : 'Whole run selected.';
    rangeStatus.textContent = savedRanges > 1 ? `${rangeMessage} ${savedRanges} edited ranges.` : rangeMessage;
    replacementInput.setAttribute('aria-invalid', String(overLimit));
    characterCount.textContent = !selection ? '' : overLimit
      ? `Over the ${MAX_REPLACEMENT_CHARACTERS}-character limit`
      : `${length} / ${MAX_REPLACEMENT_CHARACTERS} characters`;
    characterCount.classList.toggle('pdf-edit-error', overLimit);
    const useFallback = fonts.find((entry) => entry.id === selection?.fontId);
    const automaticFont = !selection?.fontId && unchanged
      ? fonts.find(({ id }) => id === selection?.appliedFont)
      : null;
    fidelity.textContent = !run ? '' : readonly
      ? run.message || 'This text run cannot be safely replaced.'
      : automaticFont
        ? `Automatic fallback used ${automaticFont.family} ${automaticFont.style} where needed.`
      : useFallback
        ? (selection.style.fontOverride
          ? `Changes the selected range to ${useFallback.family} ${useFallback.style}.`
          : `Uses ${useFallback.family} ${useFallback.style} when the original font needs a fallback.`)
        : `Preserves the PDF font${fontDescription(run) ? ` (${fontDescription(run)})` : ''} when it supports the replacement glyphs and shaping.`;
    syncFitFeedback(run, selection, unchanged, overLimit, styleError);
    if (textLayer) {
      textLayer.hidden = !rendered || placing || locked;
      for (const hit of textLayer.querySelectorAll('[data-pdf-edit-run]')) {
        hit.setAttribute('aria-pressed', String(hit.dataset.pdfEditRun === run?.id));
      }
    }
    stage.classList.toggle('pdf-edit-placing', placing);
    stage.classList.toggle('pdf-edit-moving', moveText);
    query('[data-pdf-edit-count]').textContent = count ? String(count) : '';
    query('.pdf-edit-position').textContent = index < 0 ? '' : `Page ${index + 1} of ${count}`;
    if (state) renderPageList();
    tools.sync(state?.pages[index], activeTextPage(), fonts, locked);
  }

  function renderPageList() {
    const key = state.pages.map((page) => page.source).join(',');
    if (key !== pageListKey) {
      pageListKey = key;
      const rows = state.pages.map(({ source }, index) => {
        const li = el.createElement('li');
        const button = el.createElement('button');
        button.className = 'pdf-edit-page';
        button.type = 'button';
        button.dataset.pdfEditPage = String(source);
        const number = el.createElement('span');
        number.className = 'pdf-edit-page-number num';
        number.textContent = String(index + 1);
        const label = el.createElement('span');
        label.textContent = `Original page ${source}`;
        button.append(number, label);
        li.append(button);
        return li;
      });
      pagesList.replaceChildren(...rows);
    }
    for (const button of pagesList.querySelectorAll('button')) {
      button.setAttribute('aria-current', Number(button.dataset.pdfEditPage) === state.active ? 'page' : 'false');
      button.disabled = busy;
    }
  }

  async function renderPage() {
    if (!viewer || !state?.pages.length) return;
    const request = ++previewRequest;
    const index = state.pages.findIndex((page) => page.source === state.active);
    stopObserving?.();
    stopObserving = undefined;
    rendered = false;
    textLayer = null;
    stage.replaceChildren();
    renderTextControls();
    void loadPageText();
    try {
      const number = index + 1;
      const { w, h } = await viewer.pageSize(number);
      if (!alive || request !== previewRequest) return;
      const sheet = el.createElement('div');
      sheet.className = 'pdf-edit-sheet';
      sheet.style.setProperty('--pdf-edit-aspect', String(w / h));
      sheet.style.setProperty('--pdf-edit-width', `${Math.min(w * 4 / 3, 960)}px`);
      const paper = el.createElement('div');
      paper.className = 'pdf-edit-paper';
      textLayer = el.createElement('div');
      textLayer.className = 'pdf-edit-targets';
      textLayer.hidden = true;
      sheet.append(paper, textLayer);
      stage.append(sheet);
      tools.attach(sheet, w);
      void renderTextTargets();
      const renderedPage = new MutationObserver(() => {
        if (!alive || request !== previewRequest) return;
        rendered = Boolean(paper.querySelector('canvas'));
        syncControls();
      });
      renderedPage.observe(paper, { childList: true });
      const unobserve = viewer.observe(stage, [{
        number,
        element: paper,
        width: () => paper.clientWidth,
        onError: () => {
          if (!alive || request !== previewRequest) return;
          announce('The edited page preview is unavailable.', true);
        },
      }]);
      stopObserving = () => {
        renderedPage.disconnect();
        unobserve();
      };
    } catch {
      if (alive && request === previewRequest) announce('The edited page preview is unavailable.', true);
    }
  }

  function startPreview(bytes) {
    clearViewer();
    previewBytes = bytes;
    viewer = new PdfSource(bytes);
    stage.scrollTop = 0;
    void renderPage();
  }

  async function initialize() {
    busy = true;
    syncControls();
    if (!(item.pdf instanceof Uint8Array)) {
      announce('Open a PDF in the conversion workspace to start editing.', true);
      return;
    }
    announce('Reading the original PDF…');
    try {
      client = workerClient();
      const bytes = item.pdf.slice();
      const { details } = await client.request('inspect', { bytes }, [bytes.buffer]);
      if (!alive) return;
      if (!state) {
        const pages = originalPages(details.count);
        state = { pages, count: details.count, active: pages[0].source, undo: [], redo: [], saved: draftKey(pages) };
        sessions.set(item, state);
      }
      state.textSelections ??= new Map();
      state.redo ??= [];
      let output = item.pdf;
      let fits;
      if (!isOriginalDraft(state.pages, state.count)) {
        ({ bytes: output, fits } = await applyDraft(state.pages));
      }
      if (!alive) return;
      state.fits = fitResults(fits);
      startPreview(output);
      announce(hasUnsavedPdfEdits(item) ? 'Unsaved edits' : 'Select a page to edit.');
      void loadFonts();
    } catch (error) {
      if (alive) {
        if (!previewBytes) textStatus.textContent = 'Text replacement is unavailable for this PDF.';
        announce(error.message, true);
      }
    } finally {
      if (alive) {
        busy = !previewBytes;
        syncControls();
      }
    }
  }

  async function applyDraft(draft) {
    const fonts = await collectEditFonts(draft, fontCache);
    if (!alive) throw new Error('The PDF editor was closed.');
    return client.request('edit', { draft, fonts, images: referencedImages(draft, state.assets) });
  }

  async function loadFonts() {
    try {
      const entries = await window.cocoaDesktop?.listFonts?.();
      if (alive && Array.isArray(entries)) {
        fonts = entries;
        renderTextControls();
      }
    } catch {
      // The original font can still be used when fallback discovery fails.
    }
  }

  function addHistory(stack, snapshot) {
    if (stack.length >= MAX_UNDO) stack.shift();
    stack.push(snapshot);
  }

  async function applyReplacementDraft(next, select, selection, replacement) {
    try {
      return { pages: next, result: await applyDraft(next) };
    } catch (error) {
      if (!alive || error.code !== 'FONT_REQUIRED' || !replacement || selection.fontId) throw error;
      const font = await resolveFallbackFont({
        text: error.missing || replacement.text,
        source: selectedRun(),
        fonts: fonts.length ? fonts : undefined,
      });
      if (!font || !alive) throw error;
      const retry = setRangeFallback(replacement, selection.style, font.id);
      const pages = revisePages(state.pages, select, { kind: 'replace-text', replacement: retry });
      return { pages, result: await applyDraft(pages) };
    }
  }

  async function changePages(next, select, { undo = false, redo = false, selection = null, replacement = null } = {}) {
    if (next === state.pages) return;
    busy = true;
    placing = false;
    moveText = false;
    fittingSelection = selection;
    if (selection) selection.failure = null;
    syncControls();
    announce('Applying edit…');
    try {
      const { pages, result: { bytes, fits } } = await applyReplacementDraft(next, select, selection, replacement);
      if (!alive) return;
      const previous = { pages: state.pages, active: state.active };
      if (undo) {
        state.undo.pop();
        addHistory(state.redo, previous);
      } else {
        if (redo) state.redo.pop();
        else state.redo.length = 0;
        addHistory(state.undo, previous);
      }
      state.pages = pages;
      state.active = select;
      state.fits = fitResults(fits);
      if (replacement) {
        const applied = pages.find((page) => page.source === select)?.replacements?.find(({ id }) => id === replacement.id);
        const range = selection.style.start === undefined ? null : { start: selection.style.start, end: selection.style.end };
        const scoped = range ? spanAt(applied, range) : applied;
        selection.appliedText = applied?.text ?? replacement.original;
        selection.appliedRun = applied;
        selection.appliedFont = scoped?.fontId ?? '';
        selection.appliedFontChoice = selection.fontId;
        selection.style = { ...(scoped?.style || range) };
        selection.appliedStyle = styleKey(selection.style);
        selection.clearAll = false;
      }
      runListDetails = null;
      startPreview(bytes);
      announce(hasUnsavedPdfEdits(item) ? 'Unsaved edits' : 'Edits match the saved version.');
    } catch (error) {
      if (alive) {
        const suggestion = error.code === 'FONT_REQUIRED' && fonts.length
          ? ' Choose a fallback font or use characters supported by the original font.'
          : '';
        if (selection && ['TEXT_TOO_WIDE', 'FONT_REQUIRED'].includes(error.code)) {
          selection.failure = error.message + suggestion;
        }
        announce(error.message + suggestion, true);
      }
    } finally {
      if (alive) {
        busy = false;
        fittingSelection = null;
        syncControls();
      }
    }
  }

  async function replaceSelectedText() {
    const run = selectedRun();
    if (!run || run.editable === false) return;
    const selection = selectionFor(run);
    if (replacementLength(selection.text) > MAX_REPLACEMENT_CHARACTERS || precisionError(run, selection)) return;
    const replacement = { id: run.id, original: run.text, text: selection.text };
    if (Object.keys(selection.style).length) replacement.style = { ...selection.style };
    if (selection.fontId && selection.fontId !== ORIGINAL_ONLY) replacement.fontId = selection.fontId;
    const merged = mergeRangeEdit(replacement, currentReplacement(run));
    const next = revisePages(state.pages, state.active, { kind: 'replace-text', replacement: merged });
    const active = el.activeElement;
    const restoreFocus = active === replacementInput || active === controls.get('replace-text');
    const { selectionStart, selectionEnd, selectionDirection } = replacementInput;
    await changePages(next, state.active, { selection, replacement: merged });
    if (alive && restoreFocus && !replacementInput.disabled && [el.body, active].includes(el.activeElement)) {
      replacementInput.focus({ preventScroll: true });
      replacementInput.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
    }
  }

  async function savePdf() {
    const savedDraft = draftKey(state.pages);
    busy = true;
    syncControls();
    try {
      const filename = safeDocumentName(item.name) + '-edited.pdf';
      if (await save(filename, previewBytes)) {
        state.saved = savedDraft;
        if (alive) {
          announce('Edited PDF saved.');
          notify(`Saved ${filename}`);
        }
      }
    } catch (error) {
      if (alive) announce(error.message, true);
    } finally {
      if (alive) {
        busy = false;
        syncControls();
      }
    }
  }

  function beginTextDrag(event) {
    if (busy || !moveText || placing || event.button !== 0) return;
    const target = event.target.closest('[data-pdf-edit-run]');
    const run = selectedRun();
    if (!target || target.dataset.pdfEditRun !== run?.id) return;
    const sheet = target.closest('.pdf-edit-sheet').getBoundingClientRect();
    target.setPointerCapture(event.pointerId);
    activeDrag = { target, run, sheet, pointer: event.pointerId, x: event.clientX, y: event.clientY };
    event.preventDefault();
  }

  function previewTextDrag(event) {
    if (activeDrag?.pointer !== event.pointerId) return;
    const { target, x, y } = activeDrag;
    target.style.transform = `translate(${event.clientX - x}px, ${event.clientY - y}px)`;
  }

  async function endTextDrag(event) {
    if (activeDrag?.pointer !== event.pointerId) return;
    const { target, run, sheet, x, y } = activeDrag;
    activeDrag = null;
    target.style.removeProperty('transform');
    if (event.type === 'pointercancel' || Math.hypot(event.clientX - x, event.clientY - y) < 3) return;
    draggedRun = run.id;
    setTimeout(() => { if (draggedRun === run.id) draggedRun = null; }, 0);
    const active = state.active;
    const number = state.pages.findIndex((page) => page.source === active) + 1;
    const request = previewRequest;
    try {
      const { dx, dy } = await viewer.pageMoveDelta(number, (event.clientX - x) / sheet.width, (event.clientY - y) / sheet.height);
      if (!alive || busy || state.active !== active || request !== previewRequest || selectedRun()?.id !== run.id) return;
      const selection = selectionFor(run);
      for (const [axis, delta] of [['dx', dx], ['dy', dy]]) {
        const offset = Math.round(((selection.style[axis] || 0) + delta) * 100) / 100;
        if (offset) selection.style[axis] = Math.min(10000, Math.max(-10000, offset));
        else delete selection.style[axis];
      }
      renderPrecisionControls(run, selection);
      syncControls();
      if (!controls.get('replace-text').disabled) await replaceSelectedText();
    } catch (error) {
      if (alive) announce(error.message, true);
    }
  }

  function restoreHistory(action) {
    const previous = state[action].at(-1);
    if (previous) return changePages(previous.pages, previous.active, { [action]: true });
  }

  const click = async (event) => {
    if (busy || !state) return;
    const target = event.target.closest('[data-pdf-edit-run]');
    if (target && !placing) {
      if (draggedRun === target.dataset.pdfEditRun) return;
      activateRun(target.dataset.pdfEditRun, true);
      return;
    }
    const pageButton = event.target.closest('[data-pdf-edit-page]');
    if (pageButton) {
      state.active = Number(pageButton.dataset.pdfEditPage);
      placing = false;
      moveText = false;
      stage.scrollTop = 0;
      void renderPage();
      return;
    }
    try {
      if (placing && event.target.closest('.pdf-edit-paper canvas')) {
        const bounds = event.target.getBoundingClientRect();
        await tools.place((event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height);
        return;
      }
      const button = event.target.closest('[data-pdf-edit-action]');
      if (!button || button.disabled) return;
      const action = button.dataset.pdfEditAction;
      if (action === 'save') return await savePdf();
      if (action === 'undo' || action === 'redo') return await restoreHistory(action);
      if (action === 'reset') {
        const first = originalPages(state.count);
        return await changePages(first, state.active);
      }
      if (action === 'begin-label') {
        placing = !placing;
        moveText = false;
        announce(placing ? 'Click where the text should begin. Press Escape to cancel placement.' : 'Text placement cancelled.');
        syncControls();
        return;
      }
      if (action === 'center-label') return await tools.place(0.5, 0.5);
      if (action === 'replace-text') return await replaceSelectedText();
      if (action === 'select-range' || action === 'whole-run') return changeTextRange(action === 'select-range');
      if (action === 'move-text') {
        moveText = !moveText;
        announce(moveText ? 'Drag the selected text to move it. Press Escape to cancel.' : 'Text movement cancelled.');
        syncControls();
        return;
      }
      if (action === 'clear-style') {
        const run = selectedRun();
        const selection = selectionFor(run);
        const { start, end } = selection.style;
        selection.style = start === undefined ? {} : { start, end };
        selection.clearAll = start === undefined && Boolean(currentReplacement(run)?.style);
        renderPrecisionControls(run, selection);
        updatePrecision();
        void renderTextTargets();
        return;
      }
      const edit = {
        'move-up': { kind: 'move', step: -1 },
        'move-down': { kind: 'move', step: 1 },
        'rotate-left': { kind: 'rotate', step: -90 },
        'rotate-right': { kind: 'rotate', step: 90 },
        'remove': { kind: 'remove' },
      }[action];
      if (!edit) return;
      const previous = state.pages.findIndex((page) => page.source === state.active);
      const next = revisePages(state.pages, state.active, edit);
      const select = action === 'remove' ? next[Math.min(previous, next.length - 1)].source : state.active;
      return await changePages(next, select);
    } catch (error) {
      announce(error.message, true);
    }
  };
  root.addEventListener('click', click);
  stage.addEventListener('pointerdown', beginTextDrag);
  stage.addEventListener('pointermove', previewTextDrag);
  stage.addEventListener('pointerup', endTextDrag);
  stage.addEventListener('pointercancel', endTextDrag);
  input.addEventListener('input', syncControls);
  runList.addEventListener('change', () => activateRun(runList.value));
  replacementInput.addEventListener('input', updateTextSelection);
  fontSelect.addEventListener('change', updateTextSelection);
  precisionFields.addEventListener('input', updatePrecision);
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing && event.target === replacementInput) {
      event.preventDefault();
      controls.get('replace-text').click();
    }
    if (event.key === 'Escape' && event.target === replacementInput && !runList.disabled) {
      event.stopPropagation();
      runList.focus();
    }
    if (event.key === 'Escape' && placing) {
      placing = false;
      announce('Text placement cancelled.');
      syncControls();
      event.stopPropagation();
    }
    if (event.key === 'Escape' && moveText) {
      moveText = false;
      announce('Text movement cancelled.');
      syncControls();
      event.stopPropagation();
    }
    const key = event.key.toLowerCase();
    if ((event.metaKey || event.ctrlKey) && !event.altKey && (key === 'z' || key === 'y')
        && !event.target.matches('input:not([readonly]), textarea, select, [contenteditable="true"]')) {
      const action = key === 'y' || event.shiftKey ? 'redo' : 'undo';
      event.preventDefault();
      event.stopPropagation();
      controls.get(action).click();
    }
  });
  void initialize();

  return () => {
    alive = false;
    client?.close();
    clearViewer();
    root.remove();
  };
}
