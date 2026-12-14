import { MAX_VISUAL_IMAGE_BYTES, visualImageInfo } from './pdf-visual-edit.mjs';
import { resolveFallbackFont } from './pdf-editor-fonts.mjs';

const shapes = {
  highlight: 'Highlight', rect: 'Rectangle', ellipse: 'Ellipse', line: 'Line',
  arrow: 'Arrow', ink: 'Freehand', image: 'Image',
};

// Keep binary data out of snapshots and undo keys. The worker receives only
// assets referenced by the exact revision it will serialize.
export function referencedImages(draft, assets) {
  const images = new Map();
  for (const page of draft) {
    for (const entry of [...(page.visuals ?? []), ...(page.imageEdits ?? [])]) {
      if (entry.imageId) {
        const bytes = assets?.get(entry.imageId);
        if (!bytes) throw new Error('An image is missing from this editing session.');
        images.set(entry.imageId, bytes);
      }
    }
  }
  return images;
}

function selectedIndex(select) {
  return select.value === '' ? undefined : Number(select.value);
}

export function graphicBox(kind, [x, y], [endX, endY]) {
  if (kind === 'line' || kind === 'arrow') return { x, y, width: endX - x, height: endY - y };
  return { x: Math.min(x, endX), y: Math.min(y, endY), width: Math.abs(endX - x), height: Math.abs(endY - y) };
}

const round = (percent) => Number(percent.toFixed(5));
const coordinate = (n) => Math.max(0, Math.min(1, n));

export function mountEditorTools(root, { current, edit, announce, cancelPlacement, refresh }) {
  const find = (selector) => root.querySelector(selector);
  const prop = (name) => find(`[data-property="${name}"]`);
  const button = (name) => find(`[data-tool-action="${name}"]`);
  const num = (key) => prop(key).valueAsNumber;
  const input = find('[data-pdf-edit-label]');
  const size = find('[data-pdf-edit-size]');
  const stage = find('.pdf-edit-stage');
  let mode = 'text';
  let page;
  let catalog;
  let details;
  let zoom = 1;
  let activeStroke;
  let overlay;
  let imageLayer;
  let painting = 0;
  let currentSheet;
  let importing = false;
  let sheetWidth;
  const makeOption = (name, value) => new Option(name, value);
  const optionList = (key, title, entries) => {
    const field = prop(key);
    const value = field.value;
    field.replaceChildren(makeOption(title, ''), ...entries.map((item, i) => makeOption(item, String(i))));
    if (value && Number(value) < entries.length) field.value = value;
  };
  const visual = () => page?.visuals?.[selectedIndex(prop('visuals'))];
  const label = () => page?.labels?.[selectedIndex(prop('labels'))];
  const image = () => page?.imageEdits?.find(({ id }) => id === prop('image').value);

  function modeChange(next) {
    cancelPlacement();
    cancelStroke();
    mode = next;
    root.dataset.editing = mode;
    for (const entry of root.querySelectorAll('[data-panel]')) entry.hidden = entry.dataset.panel !== mode;
    for (const entry of root.querySelectorAll('[data-edit-mode]')) entry.setAttribute('aria-pressed', String(entry.dataset.editMode === mode));
    find('.pdf-edit-sidebar').scrollTop = 0;
    updateLayer();
    refresh();
  }

  function setZoom(value) {
    zoom = Math.max(0.5, Math.min(4, value));
    if (currentSheet) {
      const fit = Math.min(sheetWidth * 4 / 3, 960);
      currentSheet.style.width = zoom === 1 ? '' : Math.round(Math.min(fit, stage.clientWidth - 36) * zoom) + 'px';
    }
    button('fit').textContent = zoom === 1 ? 'Fit' : Math.round(100 * zoom) + '%';
    button('out').disabled = zoom <= 0.5;
    button('in').disabled = zoom >= 4;
  }

  const guarded = async (fn) => {
    try { await fn(); } catch (error) { announce(error.message, true); }
  };

  async function loadAsset(file) {
    if (!file || file.size > MAX_VISUAL_IMAGE_BYTES) throw new Error('Choose a PNG or JPEG up to 8 MiB.');
    const { state } = current();
    const bytes = new Uint8Array(await file.arrayBuffer());
    visualImageInfo(bytes);
    const imageId = crypto.randomUUID();
    const assets = state.assets ??= new Map();
    let total = bytes.length;
    for (const buffer of assets.values()) total += buffer.length;
    if (total > 32 * 1024 * 1024) throw new Error('The images in this session exceed 32 MiB. Save a copy and reopen it to add more.');
    assets.set(imageId, bytes);
    return imageId;
  }

  async function submit(factory) {
    if (importing || current().locked) return;
    importing = true;
    const original = page;
    try {
      const request = await factory();
      if (current().locked || original !== page) throw new Error('The page changed. Please try that edit again.');
      await edit(request);
    } finally {
      importing = false;
      const { state } = current();
      if (state?.assets) {
        const retained = new Set();
        for (const { pages } of [state, ...state.undo, ...(state.redo ?? [])]) {
          for (const id of referencedImages(pages, state.assets).keys()) retained.add(id);
        }
        for (const id of state.assets.keys()) if (!retained.has(id)) state.assets.delete(id);
      }
    }
  }

  async function place(x, y, index) {
    return submit(async () => {
      const text = input.value;
      const fontId = prop('label-font').value;
      const chars = [...new Set(text.normalize('NFC').replace(/\r?\n/g, ''))].join('');
      const needsFont = fontId || /[^\x20-\x7e]/u.test(chars);
      const font = needsFont && await resolveFallbackFont({
        text: chars, fontId, source: { fontFamily: 'Helvetica' }, fonts: catalog?.length ? catalog : undefined,
      });
      if (needsFont && !font) throw new Error('No available editable font covers all the characters in this text box.');
      return { kind: 'label', index, label: { text, multiline: true, x, y, size: size.valueAsNumber,
        color: prop('label-color').value, align: prop('align').value, leading: num('leading'), fontId: font?.id } };
    });
  }

  function patchLabel() {
    const previous = label();
    find('[data-existing-label]').hidden = !previous;
    if (!previous) return;
    input.value = previous.text;
    size.value = previous.size;
    for (const key of ['align', 'leading']) prop(key).value = previous[key];
    prop('label-font').value = previous.fontId || '';
    prop('label-color').value = previous.color;
    prop('label-x').value = round(100 * previous.x);
    prop('label-y').value = round(100 * previous.y);
  }

  function patchVisual(load = false) {
    const selected = visual();
    if (selected && load) {
      prop('kind').value = selected.kind;
      for (const key of ['x', 'y', 'width', 'height', 'opacity']) prop(key).value = round(selected[key] * 100);
      prop('color').value = selected.color;
      prop('fill').checked = Boolean(selected.fill);
      prop('stroke').value = selected.stroke;
    }
    const kind = prop('kind').value;
    const ink = kind === 'ink';
    prop('kind').disabled = Boolean(selected);
    prop('stroke').disabled = ['highlight', 'image'].includes(kind);
    prop('fill').disabled = !['rect', 'ellipse'].includes(kind);
    prop('color').disabled = kind === 'image';
    find('[data-import]').hidden = kind !== 'image';
    find('[data-visual-geometry]').hidden = ink && !selected;
    button('apply-visual').disabled = ink && !selected;
    prop('width').disabled = prop('height').disabled = ink;
    button('apply-visual').textContent = selected ? 'Update' : 'Insert';
    button('remove-visual').disabled = !selected;
    find('[data-draw-help]').textContent = selected
      ? 'Change the values or drag a new shape on the page to replace this one.'
      : 'Drag on the page to draw. Press Escape to cancel.';
  }

  function applyVisual(geometry) {
    return submit(async () => {
      const kind = prop('kind').value;
      const previous = visual();
      const next = { kind, color: prop('color').value, opacity: num('opacity') / 100,
        stroke: num('stroke'), fill: ['rect', 'ellipse'].includes(kind) && prop('fill').checked };
      if (kind === 'image') {
        const file = prop('image-file').files[0];
        next.imageId = file ? await loadAsset(file) : previous?.imageId;
      }
      if (geometry) {
        if (previous && previous.turn !== page.turn) throw new Error('Rotate back to the original view before redrawing this object.');
        Object.assign(next, geometry);
      } else if (kind === 'ink') {
        next.path = previous.path.map(([x, y]) => [x - previous.x + num('x') / 100, y - previous.y + num('y') / 100]);
      } else {
        for (const key of ['x', 'y', 'width', 'height']) next[key] = num(key) / 100;
      }
      return { kind: 'visual', index: selectedIndex(prop('visuals')), visual: next };
    });
  }

  function patchImage() {
    const entry = image();
    find('[data-image-edit]').hidden = !prop('image').value;
    for (const key of ['dx', 'dy', 'scale']) prop(key).value = entry?.[key] ?? (key === 'scale' ? 100 : 0);
    prop('replace-file').value = '';
    button('reset-image').disabled = !entry;
    button('remove-image').disabled = Boolean(entry?.remove);
    for (const target of imageLayer?.children ?? []) {
      target.setAttribute('aria-pressed', String(prop('image').value === target.dataset.image));
    }
  }

  const selectedField = () => details?.fields?.find((item) => item.id === prop('field').value);

  function patchField() {
    const field = selectedField();
    find('[data-field-edit]').hidden = !field;
    if (!field) return;
    const change = page.fields?.find((item) => item.id === field.id);
    const value = change?.value ?? field.value;
    button('field-restore').disabled = !change;
    const checkbox = field.kind === 'checkbox';
    prop('field-check').closest('label').hidden = !checkbox;
    prop('field-text').closest('label').hidden = checkbox;
    if (checkbox) prop('field-check').checked = value;
    else {
      prop('field-text').maxLength = field.maxLength ?? 1024;
      prop('field-text').value = value;
    }
    for (const target of imageLayer?.children ?? []) {
      target.setAttribute('aria-pressed', String(field.id === target.dataset.field));
    }
  }

  async function paintObjects() {
    const token = ++painting;
    const { viewer, state } = current();
    const fieldMode = mode === 'fields';
    const entries = fieldMode ? details?.fields : details?.images;
    imageLayer?.replaceChildren();
    if (!viewer || !imageLayer || !entries?.length || (!fieldMode && mode !== 'image')) return;
    const number = state.pages.indexOf(page) + 1;
    const boxes = await viewer.pageTextBounds(number, entries.map((item) => {
      const fit = state.fits?.get(`${page.source}:${item.id}`);
      return fit?.removed ? null : fit?.bounds ?? item.bounds;
    }));
    if (token !== painting || !imageLayer) return;
    boxes.forEach((box, index) => {
      if (!box) return;
      const [left, top, right, bottom] = box;
      const target = document.createElement('button');
      target.className = 'pdf-edit-target';
      target.type = 'button';
      target.setAttribute('aria-label', fieldMode ? entries[index].label : 'Select image ' + (index + 1));
      target.dataset[fieldMode ? 'field' : 'image'] = entries[index].id;
      Object.assign(target.style, { left: left * 100 + '%', top: top * 100 + '%',
        width: (right - left) * 100 + '%', height: (bottom - top) * 100 + '%' });
      imageLayer.append(target);
    });
    if (fieldMode) patchField();
    else patchImage();
  }

  function cancelStroke() {
    activeStroke = null;
    if (overlay) overlay.getContext('2d').clearRect(0, 0, overlay.width, overlay.height);
  }

  function updateLayer() {
    if (!overlay) return;
    overlay.hidden = mode !== 'draw';
    imageLayer.hidden = mode !== 'image' && mode !== 'fields';
    if (!imageLayer.hidden) void guarded(paintObjects);
  }

  function attach(sheet, w) {
    cancelStroke();
    currentSheet = sheet;
    sheetWidth = w;
    setZoom(zoom);
    overlay = document.createElement('canvas');
    overlay.className = 'pdf-draw-layer';
    overlay.setAttribute('aria-hidden', 'true');
    imageLayer = document.createElement('div');
    imageLayer.className = 'pdf-edit-targets pdf-image-layer';
    sheet.append(overlay, imageLayer);
    updateLayer();
  }

  function point(event) {
    const rect = overlay.getBoundingClientRect();
    return [coordinate((event.clientX - rect.left) / rect.width), coordinate((event.clientY - rect.top) / rect.height)];
  }

  function paintStroke(end) {
    const context = overlay.getContext('2d');
    const { width, height } = overlay;
    const { points, kind } = activeStroke;
    const { x, y, width: w, height: h } = graphicBox(kind, points[0], end);
    context.clearRect(0, 0, width, height);
    context.strokeStyle = context.fillStyle = prop('color').value;
    context.globalAlpha = num('opacity') / 100;
    context.lineWidth = Math.max(1, num('stroke') * width / sheetWidth);
    context.lineCap = context.lineJoin = 'round';
    context.beginPath();
    if (kind === 'ink') {
      for (const [px, py] of points) context.lineTo(px * width, py * height);
    } else if (kind === 'line' || kind === 'arrow') {
      context.moveTo(x * width, y * height);
      context.lineTo(end[0] * width, end[1] * height);
    } else if (kind === 'ellipse') {
      context.ellipse((x + w / 2) * width, (y + h / 2) * height, w * width / 2, h * height / 2, 0, 0, Math.PI * 2);
    } else context.rect(x * width, y * height, w * width, h * height);
    if (kind === 'highlight' || (['rect', 'ellipse'].includes(kind) && prop('fill').checked)) context.fill();
    if (kind !== 'highlight') context.stroke();
  }

  stage.addEventListener('pointerdown', (event) => {
    if (event.target !== overlay || current().locked || importing || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    const scale = Math.min(2, 2048 / Math.max(overlay.clientWidth, overlay.clientHeight));
    overlay.width = Math.ceil(overlay.clientWidth * scale);
    overlay.height = Math.ceil(overlay.clientHeight * scale);
    overlay.setPointerCapture(event.pointerId);
    activeStroke = { points: [point(event)], kind: prop('kind').value, pointerId: event.pointerId };
  });
  stage.addEventListener('pointermove', (event) => {
    if (activeStroke?.pointerId !== event.pointerId) return;
    const end = point(event);
    if (activeStroke.kind === 'ink') {
      const { points } = activeStroke;
      if (points.length >= 2047) activeStroke.points = points.filter((_, i) => i % 2 === 0);
      activeStroke.points.push(end);
    }
    paintStroke(end);
  });
  stage.addEventListener('pointerup', (event) => {
    if (activeStroke?.pointerId !== event.pointerId) return;
    const { points, kind } = activeStroke;
    const end = point(event);
    cancelStroke();
    if (points.length === 1 && Math.hypot(end[0] - points[0][0], end[1] - points[0][1]) < .001) return;
    void guarded(() => applyVisual(kind === 'ink' ? { path: [...points, end] } : graphicBox(kind, points[0], end)));
  });
  stage.addEventListener('pointercancel', cancelStroke);
  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && activeStroke) {
      event.stopPropagation();
      cancelStroke();
    }
  });
  root.addEventListener('change', ({ target }) => {
    const key = target.dataset.property;
    if (key === 'kind') {
      const highlight = target.value === 'highlight';
      prop('color').value = highlight ? '#ffd43b' : '#b84b29';
      prop('opacity').value = highlight ? 30 : 100;
      patchVisual();
    }
    if (key === 'labels') { patchLabel(); refresh(); }
    if (key === 'visuals') { prop('image-file').value = ''; patchVisual(true); }
    if (key === 'image') patchImage();
    if (key === 'field') patchField();
  });

  root.addEventListener('click', (event) => {
    if (current().locked) return;
    const next = event.target.closest('[data-edit-mode]')?.dataset.editMode;
    if (next) return modeChange(next);
    if (event.target.dataset.image) {
      prop('image').value = event.target.dataset.image;
      patchImage();
    }
    if (event.target.dataset.field) {
      prop('field').value = event.target.dataset.field;
      patchField();
      prop(selectedField()?.kind === 'checkbox' ? 'field-check' : 'field-text').focus();
    }
    const verb = event.target.closest('[data-tool-action]')?.dataset.toolAction;
    if (!verb) return;
    void guarded(async () => {
      if (verb === 'fit') return setZoom(1);
      if (verb === 'out' || verb === 'in') return setZoom(zoom + (verb === 'out' ? -.25 : .25));
      if (verb === 'insert-image') {
        modeChange('draw');
        prop('visuals').value = '';
        prop('kind').value = 'image';
        prop('kind').dispatchEvent(new Event('change', { bubbles: true }));
        prop('image-file').click();
      }
      if (verb === 'update-label') return place(num('label-x') / 100, num('label-y') / 100, selectedIndex(prop('labels')));
      if (verb === 'apply-visual') return applyVisual();
      if (verb === 'field-apply' || verb === 'field-restore') {
        const field = selectedField();
        if (!field) return;
        const value = verb === 'field-restore' ? field.value
          : field.kind === 'checkbox' ? prop('field-check').checked : prop('field-text').value;
        return edit({ kind: 'field', field: { id: field.id, value }, original: field.value });
      }
      if (verb === 'remove-label' || verb === 'remove-visual') {
        const collection = verb === 'remove-visual' ? 'visuals' : 'labels';
        return edit({ kind: 'remove-addition', collection, index: selectedIndex(prop(collection)) });
      }
      if (['update-image', 'reset-image', 'remove-image'].includes(verb)) {
        await submit(async () => {
          const entry = { id: prop('image').value };
          if (verb === 'remove-image') entry.remove = true;
          if (verb === 'update-image') {
            const file = prop('replace-file').files[0];
            Object.assign(entry, { dx: num('dx'), dy: num('dy'), scale: num('scale'),
              imageId: file ? await loadAsset(file) : image()?.imageId });
          }
          return { kind: 'edit-image', image: entry };
        });
      }
    });
  });

  function sync(active, textPage, fonts, busy) {
    if (catalog !== fonts) {
      catalog = fonts;
      const picker = prop('label-font');
      const before = picker.value;
      picker.replaceChildren(makeOption('Automatic', ''),
        ...catalog.map((face) => makeOption(face.family + ' ' + face.style, face.id)));
      picker.value = before;
    }
    if (page !== active || details !== textPage) {
      const switching = active?.source !== page?.source;
      page = active;
      details = textPage;
      if (switching) {
        prop('labels').value = prop('visuals').value = '';
        prop('image-file').value = '';
        cancelStroke();
      }
      optionList('labels', 'New text box', page?.labels.map(({ text }) => text.slice(0, 60)) ?? []);
      optionList('visuals', 'New graphic', page?.visuals?.map(({ kind }, i) => (i + 1) + ' · ' + shapes[kind]) ?? []);
      const picker = prop('image');
      const old = picker.value;
      const images = details?.images ?? [];
      picker.replaceChildren(...images.map(({ id, width, height }, i) =>
        makeOption(`Image ${i + 1} · ${width} × ${height}${page?.imageEdits?.some((item) => item.id === id && item.remove) ? ' · removed' : ''}`, id)));
      if (!images.length) picker.append(makeOption('No editable images', ''));
      else if (!switching && images.some((entry) => entry.id === old)) picker.value = old;
      const fields = details?.fields ?? [];
      const currentField = prop('field').value;
      prop('field').replaceChildren(...fields.map((item) => makeOption(item.label, item.id)));
      if (!fields.length) prop('field').append(makeOption('No editable form fields', ''));
      else if (!switching && fields.some((item) => item.id === currentField)) prop('field').value = currentField;
      patchLabel();
      patchVisual(true);
      patchImage();
      patchField();
      updateLayer();
    }
    for (const area of root.querySelectorAll('[data-panel="draw"],[data-panel="image"],[data-panel="label"],[data-panel="fields"],.pdf-tool-row')) {
      area.inert = busy;
    }
  }

  root.dataset.editing = mode;
  return { sync, attach, place, modeChange };
}
