const FIT_WIDTH = 1300;
const PAGE_PADDING = 24;
const POINT_TO_PIXEL = 4 / 3;

export function layoutBounds(bounds, evidencePage, displayPage) {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
      || ![evidencePage, displayPage].every((page) => (
        page && Number.isFinite(page.w) && Number.isFinite(page.h) && page.w > 0 && page.h > 0
      ))
      || Math.abs(evidencePage.w - displayPage.w) > 0.5
      || Math.abs(evidencePage.h - displayPage.h) > 0.5) return null;
  const [left, top, right, bottom] = bounds.map((size, axis) => (
    Math.min(1, Math.max(0, size / (axis % 2 ? displayPage.h : displayPage.w)))
  ));
  if (right <= left || bottom <= top) return null;
  return { left, top, width: right - left, height: bottom - top };
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function mountPageLayout(scroll, source, pages) {
  const stack = element('div', 'layout-preview');
  const description = element(
    'p', 'layout-preview-note',
    'Original PDF page appearance. Markdown and HTML exports use the semantic document.',
  );
  const sheets = element('div', 'layout-preview-pages');
  stack.append(description, sheets);
  scroll.replaceChildren(stack);
  const records = new Map();
  let closed = false;
  let selected = null;

  function setDimensions(record, page) {
    record.frame.style.aspectRatio = `${page.w} / ${page.h}`;
    record.frame.style.setProperty('--layout-page-width', `${page.w * POINT_TO_PIXEL}px`);
  }

  function drawSelection(record) {
    const bounds = !record.unavailable && selected?.p === record.page.n
      ? layoutBounds(selected.b, record.page, record.displayPage)
      : null;
    record.marker.hidden = !bounds;
    if (bounds) {
      for (const [key, value] of Object.entries(bounds)) {
        record.marker.style[key] = `${value * 100}%`;
      }
    }
  }

  function measure(record) {
    record.measurement ??= source.pageSize(record.page.n).then((actual) => {
      if (closed) return;
      record.displayPage = actual;
      setDimensions(record, actual);
      drawSelection(record);
    }).catch(() => {
      // The canvas renderer supplies the accessible error state if this
      // viewport can't be read.
    });
  }

  const entries = [];
  for (const page of pages) {
    const frame = element('div', 'layout-preview-sheet');
    frame.dataset.page = String(page.n);
    const raster = element('div', 'layout-preview-raster');
    const label = element('span', 'layout-preview-label', `Page ${page.n}`);
    const marker = element('div', 'layout-preview-marker');
    marker.hidden = true;
    marker.setAttribute('aria-hidden', 'true');
    frame.append(raster, marker, label);
    const record = { page, frame, marker };
    records.set(page.n, record);
    setDimensions(record, page);
    sheets.append(frame);
    entries.push({
      number: page.n,
      element: raster,
      width: () => frame.clientWidth,
      onStart: () => measure(record),
      onError: () => {
        record.unavailable = true;
        drawSelection(record);
        raster.replaceChildren(element('p', 'layout-preview-error', 'This PDF page could not be displayed.'));
      },
    });
  }
  const stop = source.observe(scroll, entries);

  function reveal(record, offset, smooth) {
    const sheet = record.frame.getBoundingClientRect();
    const viewport = scroll.getBoundingClientRect();
    scroll.scrollTo({
      top: Math.max(0, scroll.scrollTop + sheet.top - viewport.top + offset),
      behavior: smooth ? 'smooth' : 'auto',
    });
  }

  return {
    destroy() {
      closed = true;
      stop();
    },
    setZoom(zoom) {
      stack.classList.toggle('layout-preview-zoomed', zoom !== 'fit');
      stack.style.setProperty('--layout-zoom', String(zoom === 'fit' ? 1 : zoom / 100));
    },
    fitPercent() {
      const page = records.values().next().value;
      return page ? Math.round(
        Math.min(FIT_WIDTH, Math.max(0, scroll.clientWidth - 2 * PAGE_PADDING))
        / ((page.displayPage || page.page).w * POINT_TO_PIXEL) * 100,
      ) : null;
    },
    select(node, { scrollTo = false } = {}) {
      const previous = selected ? records.get(selected.p) : null;
      selected = node;
      const record = node ? records.get(node.p) : null;
      if (previous && previous !== record) drawSelection(previous);
      if (!record) return;
      drawSelection(record);
      if (scrollTo) {
        const bounds = layoutBounds(node.b, record.page, record.displayPage || record.page);
        const focus = bounds ? (bounds.top + bounds.height / 2) * record.frame.clientHeight : 0;
        reveal(record, focus - scroll.clientHeight * 0.35, true);
      }
    },
    scrollToPage(page, smooth = true) {
      const record = records.get(page);
      if (record) reveal(record, -PAGE_PADDING, smooth);
    },
  };
}
