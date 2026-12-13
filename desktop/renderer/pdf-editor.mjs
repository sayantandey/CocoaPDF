import { safeDocumentName } from './export.mjs';
import { PdfSource } from './pdf-source.mjs';
import { DEFAULT_TEXT_SIZE, isOriginalDraft, originalPages, revisePages } from './pdf-edit-model.mjs';

const sessions = new WeakMap();
const WORKER_TIMEOUT = 30_000;
const MAX_UNDO = 40;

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

  const settle = (value, error) => {
    if (!pending) return;
    const { resolve, reject, timer } = pending;
    pending = null;
    clearTimeout(timer);
    if (error) reject(new Error(error));
    else resolve(value);
  };
  const close = (message = 'The PDF editor was closed.') => {
    if (closed) return;
    closed = true;
    worker.terminate();
    settle(null, message);
  };
  worker.onmessage = ({ data }) => {
    if (pending?.id === data.id) settle(data, data.error);
  };
  worker.onerror = () => close('The PDF editor could not start. Reopen this view to try again.');
  worker.onmessageerror = () => close('The PDF editor could not read its response. Reopen this view to try again.');

  return {
    request(type, fields, transfers = []) {
      if (closed || pending) return Promise.reject(new Error('The PDF editor is unavailable. Reopen this view to try again.'));
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => close('This PDF edit took too long. Reopen the editor to try again.'), WORKER_TIMEOUT);
        pending = { id, resolve, reject, timer };
        try {
          worker.postMessage({ id, type, ...fields }, transfers);
        } catch {
          close('The PDF editor could not receive this file. Reopen this view to try again.');
        }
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
    <div class="pdf-edit-tools">
      <div class="pdf-edit-section-title"><h3>Selected page</h3><span class="num pdf-edit-position"></span></div>
      <div class="pdf-edit-buttons">
        <button class="btn" type="button" data-pdf-edit-action="move-up">Move up</button>
        <button class="btn" type="button" data-pdf-edit-action="move-down">Move down</button>
        <button class="btn" type="button" data-pdf-edit-action="rotate-left" title="Rotate 90 degrees left">↶ Rotate left</button>
        <button class="btn" type="button" data-pdf-edit-action="rotate-right" title="Rotate 90 degrees right">↷ Rotate right</button>
        <button class="btn pdf-edit-remove" type="button" data-pdf-edit-action="remove">Remove page</button>
      </div>
    </div>
    <div class="pdf-edit-tools">
      <div class="pdf-edit-section-title"><h3>Add text</h3></div>
      <label class="pdf-edit-field">Text label
        <input class="inp" type="text" data-pdf-edit-label maxlength="160" placeholder="Type a short note">
      </label>
      <label class="pdf-edit-field pdf-edit-size">Font size
        <select class="inp" data-pdf-edit-size>
          <option value="10">10 pt</option><option value="14" selected>14 pt</option>
          <option value="18">18 pt</option><option value="24">24 pt</option>
          <option value="32">32 pt</option>
        </select>
      </label>
      <div class="pdf-edit-buttons">
        <button type="button" class="btn" data-pdf-edit-action="begin-label" aria-pressed="false">Place on page</button>
        <button type="button" class="btn" data-pdf-edit-action="center-label">Place at center</button>
      </div>
      <p class="pdf-edit-tip">Use characters supported by Helvetica.</p>
    </div>
  </aside>`;
}

export function mountPdfEditor(container, { document: item, save, notify = () => {} }) {
  const el = container.ownerDocument;
  const root = el.createElement('section');
  root.className = 'pdf-editor';
  root.setAttribute('aria-label', 'Experimental PDF editor');
  root.innerHTML = `${headerMarkup()}
    <div class="pdf-edit-desk">${sidebarMarkup()}
      <div class="pdf-edit-preview">
        <p class="pdf-edit-status" role="status" aria-live="polite"></p>
        <div class="pdf-edit-stage" tabindex="0" aria-label="Editable page preview"></div>
      </div>
    </div>
    <details class="pdf-edit-details">
      <summary>About edited PDFs</summary>
      <p>Save creates an edited copy. Review and conversion still use the original file. Reopen the saved PDF to convert your changes.</p>
      <p>Removed pages remain recoverable in the saved PDF. Check bookmarks, page numbers, forms and accessibility after rearranging pages. Never use page removal or text overlays to redact information.</p>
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

  function announce(message, error = false) {
    status.textContent = message;
    status.classList.toggle('pdf-edit-error', error);
  }

  function clearViewer() {
    previewRequest++;
    stopObserving?.();
    stopObserving = undefined;
    if (viewer) void viewer.destroy().catch(() => {});
    viewer = null;
    rendered = false;
  }

  function syncControls() {
    const index = state?.pages.findIndex((page) => page.source === state.active) ?? -1;
    const count = state?.pages.length ?? 0;
    const locked = busy || index < 0;
    const blocked = {
      'move-up': index <= 0,
      'move-down': index >= count - 1,
      'remove': count <= 1,
      'undo': !state?.undo.length,
      'reset': !state || isOriginalDraft(state.pages, state.count),
      'save': !state || isOriginalDraft(state.pages, state.count) || !previewBytes,
      'begin-label': !input.value.trim() || !rendered,
      'center-label': !input.value.trim() || !rendered,
    };
    for (const [key, button] of controls) button.disabled = locked || Boolean(blocked[key]);
    controls.get('begin-label').setAttribute('aria-pressed', String(placing));
    input.disabled = locked;
    size.disabled = locked;
    stage.classList.toggle('pdf-edit-placing', placing);
    query('[data-pdf-edit-count]').textContent = count ? String(count) : '';
    query('.pdf-edit-position').textContent = index < 0 ? '' : `Page ${index + 1} of ${count}`;
    if (state) renderPageList();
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
    stage.replaceChildren();
    syncControls();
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
      sheet.append(paper);
      stage.append(sheet);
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
        state = { pages, count: details.count, active: pages[0].source, undo: [], saved: draftKey(pages) };
        sessions.set(item, state);
      }
      let output = item.pdf;
      if (!isOriginalDraft(state.pages, state.count)) {
        output = (await client.request('edit', { draft: state.pages })).bytes;
      }
      if (!alive) return;
      startPreview(output);
      announce(hasUnsavedPdfEdits(item) ? 'Unsaved edits' : 'Select a page to edit.');
    } catch (error) {
      if (alive) announce(error.message, true);
    } finally {
      if (alive) {
        busy = !previewBytes;
        syncControls();
      }
    }
  }

  async function changePages(next, select, undo = false) {
    if (next === state.pages) return;
    busy = true;
    placing = false;
    syncControls();
    announce('Applying edit…');
    try {
      const { bytes } = await client.request('edit', { draft: next });
      if (!alive) return;
      if (undo) state.undo.pop();
      else {
        if (state.undo.length >= MAX_UNDO) state.undo.shift();
        state.undo.push({ pages: state.pages, active: state.active });
      }
      state.pages = next;
      state.active = select;
      startPreview(bytes);
      announce(hasUnsavedPdfEdits(item) ? 'Unsaved edits' : 'Edits match the saved version.');
    } catch (error) {
      if (alive) announce(error.message, true);
    } finally {
      if (alive) {
        busy = false;
        syncControls();
      }
    }
  }

  function place(x, y) {
    const label = { text: input.value, size: Number(size.value) || DEFAULT_TEXT_SIZE, x, y };
    const next = revisePages(state.pages, state.active, { kind: 'label', label });
    return changePages(next, state.active);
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

  const click = async (event) => {
    if (busy || !state) return;
    const pageButton = event.target.closest('[data-pdf-edit-page]');
    if (pageButton) {
      state.active = Number(pageButton.dataset.pdfEditPage);
      placing = false;
      stage.scrollTop = 0;
      void renderPage();
      return;
    }
    try {
      if (placing && event.target.closest('.pdf-edit-paper canvas')) {
        const bounds = event.target.getBoundingClientRect();
        await place((event.clientX - bounds.left) / bounds.width, (event.clientY - bounds.top) / bounds.height);
        return;
      }
      const button = event.target.closest('[data-pdf-edit-action]');
      if (!button || button.disabled) return;
      const action = button.dataset.pdfEditAction;
      if (action === 'save') return await savePdf();
      if (action === 'undo') {
        const previous = state.undo.at(-1);
        return await changePages(previous.pages, previous.active, true);
      }
      if (action === 'reset') {
        const first = originalPages(state.count);
        return await changePages(first, state.active);
      }
      if (action === 'begin-label') {
        placing = !placing;
        announce(placing ? 'Click where the text should begin. Press Escape to cancel placement.' : 'Text placement cancelled.');
        syncControls();
        return;
      }
      if (action === 'center-label') return await place(0.5, 0.5);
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
  input.addEventListener('input', syncControls);
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && placing) {
      placing = false;
      announce('Text placement cancelled.');
      syncControls();
      event.stopPropagation();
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
