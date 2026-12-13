const STANDARD_PAGE_SCALE = 4 / 3;
const ZOOM_STEPS = [25, 33, 50, 67, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300];

export function pageNaturalWidth(points) {
  return points * STANDARD_PAGE_SCALE;
}

export function fitPageWidth(availableWidth, horizontalPadding) {
  return Math.min(1300, Math.max(1, availableWidth - horizontalPadding));
}

export function zoomStep(zoom, direction, fittedPercent) {
  if (direction === 'fit') return 'fit';
  const from = zoom === 'fit' ? fittedPercent : zoom;
  const next = direction > 0
    ? ZOOM_STEPS.find((step) => step > from + 0.01)
    : ZOOM_STEPS.findLast((step) => step < from - 0.01);
  return next ?? zoom;
}

export function pageAnchor(page, x, y) {
  return {
    page: page.number,
    x: Math.min(1, Math.max(0, (x - page.left) / page.width)),
    y: Math.min(1, Math.max(0, (y - page.top) / page.height)),
  };
}

export function scrollForAnchor(page, anchor, viewport) {
  return {
    left: page.left + anchor.x * page.width - viewport.width / 2,
    top: page.top + anchor.y * page.height - viewport.height / 2,
  };
}

export class DocumentTabs {
  #ids = [];
  #activeId = null;

  get ids() {
    return [...this.#ids];
  }

  get activeId() {
    return this.#activeId;
  }

  open(id) {
    if (!this.#ids.includes(id)) this.#ids.push(id);
    this.#activeId = id;
  }

  close(id) {
    const index = this.#ids.indexOf(id);
    if (index < 0) return;
    this.#ids.splice(index, 1);
    if (this.#activeId === id) {
      this.#activeId = this.#ids[index] ?? this.#ids[index - 1] ?? null;
    }
  }

  relative(id, direction) {
    if (!this.#ids.length) return null;
    const index = this.#ids.indexOf(id);
    if (index < 0) return this.#activeId;
    return this.#ids[(index + direction + this.#ids.length) % this.#ids.length];
  }
}
