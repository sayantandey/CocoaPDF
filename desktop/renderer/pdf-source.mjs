import { AnnotationMode, GlobalWorkerOptions, getDocument } from '/vendor/pdfjs/build/pdf.mjs';

const pdfjsBase = new URL('/vendor/pdfjs/', import.meta.url);
GlobalWorkerOptions.workerSrc = new URL('build/pdf.worker.min.mjs', pdfjsBase).href;

const MAX_RENDERERS = 2;
const MAX_MOUNTED_PAGES = 8;
const MAX_CANVAS_EDGE = 4096;
const MAX_CANVAS_PIXELS = 4_194_304;
const MAX_IMAGE_PIXELS = 16_777_216;

function pageViewport(page, scale = 1) {
  const viewport = page.getViewport({ scale });
  if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height)
      || viewport.width <= 0 || viewport.height <= 0) {
    throw new Error('The page has invalid dimensions.');
  }
  return viewport;
}

function targetWidth(entry) {
  const cssWidth = entry.width();
  if (!Number.isFinite(cssWidth) || cssWidth <= 0) return 0;
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2);
  return Math.min(MAX_CANVAS_EDGE, Math.ceil(cssWidth * pixelRatio / 64) * 64);
}

function removeCanvas(canvas) {
  canvas.remove();
  canvas.width = 0;
  canvas.height = 0;
}

export class PdfSource {
  #bytes;
  #loadingTask;
  #destroyed = false;
  #scopes = new Set();
  #queue = new Set();
  #running = 0;

  constructor(bytes) {
    this.#bytes = bytes;
  }

  async #document() {
    if (this.#destroyed) throw new Error('The PDF viewer has been closed.');
    if (!this.#loadingTask) {
      this.#loadingTask = getDocument({
        // PDF.js transfers this buffer to its worker. Keep the original bytes
        // in the owning document for conversion and export.
        data: this.#bytes.slice(),
        cMapUrl: new URL('cmaps/', pdfjsBase).href,
        cMapPacked: true,
        iccUrl: new URL('iccs/', pdfjsBase).href,
        standardFontDataUrl: new URL('standard_fonts/', pdfjsBase).href,
        wasmUrl: new URL('wasm/', pdfjsBase).href,
        useWorkerFetch: true,
        isEvalSupported: false,
        enableXfa: false,
        disableAutoFetch: true,
        disableStream: true,
        disableRange: true,
        maxImageSize: MAX_IMAGE_PIXELS,
        canvasMaxAreaInBytes: MAX_IMAGE_PIXELS * 4,
      });
      this.#bytes = null;
    }
    return this.#loadingTask.promise;
  }

  async pageCount() {
    const pdf = await this.#document();
    return pdf.numPages;
  }

  async pageSize(number) {
    const pdf = await this.#document();
    const page = await pdf.getPage(number);
    const { width, height } = pageViewport(page);
    return { n: number, w: width, h: height };
  }

  async pageTextBounds(number, rects) {
    const pdf = await this.#document();
    const viewport = pageViewport(await pdf.getPage(number));
    const unit = (point, length) => Math.max(0, Math.min(1, point / length));
    return rects.map((rect) => {
      if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) return null;
      const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]);
      const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]);
      const left = unit(Math.min(x1, x2), viewport.width);
      const top = unit(Math.min(y1, y2), viewport.height);
      const right = unit(Math.max(x1, x2), viewport.width);
      const bottom = unit(Math.max(y1, y2), viewport.height);
      return left < right && top < bottom ? [left, top, right, bottom] : null;
    });
  }

  async pageMoveDelta(number, normalizedDx, normalizedDy) {
    const pdf = await this.#document();
    const viewport = pageViewport(await pdf.getPage(number));
    const [x, y] = viewport.convertToPdfPoint(0, 0);
    const [toX, toY] = viewport.convertToPdfPoint(
      normalizedDx * viewport.width,
      normalizedDy * viewport.height,
    );
    return { dx: toX - x, dy: toY - y };
  }

  observe(root, entries) {
    if (this.#destroyed) return () => {};
    const records = new Map(Array.from(entries, (entry) => [
      entry.element,
      { entry, wanted: false, width: 0, renderedWidth: 0 },
    ]));
    const nearby = new Set();
    const mounted = new Set();
    let closed = false;
    let sizeTimer;
    let scrollFrame;

    const reconcile = () => {
      if (closed) return;
      const viewport = root.getBoundingClientRect();
      const center = (viewport.top + viewport.bottom) / 2;
      // A collapsed pane may still have edge intersections with fixed-width
      // pages. A zero-area scroll root has no canvases to keep mounted.
      const reachable = viewport.width > 0 && viewport.height > 0 ? nearby : [];
      const closest = Array.from(reachable, (record) => {
        const { top, bottom } = record.entry.element.getBoundingClientRect();
        return { record, distance: Math.max(top - center, center - bottom, 0) };
      }).sort((a, b) => a.distance - b.distance)
        .slice(0, MAX_MOUNTED_PAGES)
        .map(({ record }) => record);
      const wanted = new Set(closest);

      for (const record of mounted) {
        if (!wanted.has(record)) {
          resize.unobserve(record.entry.element);
          this.#release(record);
          mounted.delete(record);
        }
      }
      for (const record of closest) {
        if (!mounted.has(record)) {
          mounted.add(record);
          resize.observe(record.entry.element);
          record.entry.onStart?.();
        }
        record.wanted = true;
        this.#request(record);
      }
    };

    const resize = new ResizeObserver(() => {
      clearTimeout(sizeTimer);
      sizeTimer = setTimeout(reconcile, 100);
    });
    resize.observe(root);

    const observer = new IntersectionObserver((updates) => {
      for (const update of updates) {
        const record = records.get(update.target);
        if (update.isIntersecting) nearby.add(record);
        else nearby.delete(record);
      }
      reconcile();
    }, { root, rootMargin: '320px 0px' });

    const onScroll = () => {
      cancelAnimationFrame(scrollFrame);
      scrollFrame = requestAnimationFrame(reconcile);
    };
    root.addEventListener('scroll', onScroll, { passive: true });
    for (const element of records.keys()) observer.observe(element);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      observer.disconnect();
      resize.disconnect();
      clearTimeout(sizeTimer);
      cancelAnimationFrame(scrollFrame);
      root.removeEventListener('scroll', onScroll);
      for (const record of mounted) this.#release(record);
      this.#scopes.delete(cleanup);
    };
    this.#scopes.add(cleanup);
    return cleanup;
  }

  #request(record) {
    if (!record.wanted || record.failed) return;
    const width = targetWidth(record.entry);
    if (width !== record.width) {
      record.width = width;
      record.task?.cancel();
    }
    if (width && record.renderedWidth !== width && !record.running) {
      this.#queue.add(record);
      this.#pump();
    }
  }

  #release(record) {
    record.wanted = false;
    record.width = 0;
    record.task?.cancel();
    this.#queue.delete(record);
    if (record.canvas) {
      removeCanvas(record.canvas);
      record.canvas = null;
    }
    record.renderedWidth = 0;
    record.entry.onLeave?.();
  }

  #pump() {
    while (!this.#destroyed && this.#running < MAX_RENDERERS && this.#queue.size) {
      const record = this.#queue.values().next().value;
      this.#queue.delete(record);
      if (!record.wanted || !record.width) continue;
      record.running = true;
      this.#running++;
      void this.#render(record);
    }
  }

  async #render(record) {
    const width = record.width;
    const current = () => !this.#destroyed && record.wanted && record.width === width;
    let page;
    let canvas;
    try {
      const pdf = await this.#document();
      if (!current()) return;
      page = await pdf.getPage(record.entry.number);
      if (!current()) return;
      const { width: pageWidth, height: pageHeight } = pageViewport(page);
      const scale = Math.min(
        width / pageWidth,
        MAX_CANVAS_EDGE / pageHeight,
        Math.sqrt(MAX_CANVAS_PIXELS) / Math.sqrt(pageWidth) / Math.sqrt(pageHeight),
      );
      const viewport = pageViewport(page, scale);
      canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', `Page ${record.entry.number}`);
      // Paint annotation appearances into the canvas. There is deliberately
      // no annotation layer, link handler, form, or PDF scripting bridge.
      record.task = page.render({
        canvas,
        viewport,
        annotationMode: AnnotationMode.ENABLE,
        transform: [canvas.width / viewport.width, 0, 0, canvas.height / viewport.height, 0, 0],
      });
      await record.task.promise;
      if (!current()) return;
      if (record.canvas) removeCanvas(record.canvas);
      record.entry.element.replaceChildren(canvas);
      record.canvas = canvas;
      record.renderedWidth = width;
    } catch (error) {
      if (current() && error?.name !== 'RenderingCancelledException') {
        record.failed = true;
        record.entry.onError?.(error);
      }
    } finally {
      if (canvas && canvas !== record.canvas) removeCanvas(canvas);
      page?.cleanup();
      record.task = null;
      record.running = false;
      this.#running--;
      this.#request(record);
      this.#pump();
    }
  }

  async destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#bytes = null;
    for (const cleanup of this.#scopes) cleanup();
    await this.#loadingTask?.destroy();
  }
}
