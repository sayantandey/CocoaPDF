const toolIcons = {
  text: '<path d="M4 6h16M12 6v13m-4 0h8"/>',
  label: '<path d="M4 6h9m-4 0v12m-3 0h6m5-10v8m-4-4h8"/>',
  draw: '<path d="m14 5 5 5-9 9H5v-5zM12 7l5 5"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m21 16-5-5-7 7"/>',
  fields: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M6 9l2 2 3-4m2 2h5M6 15h12"/>',
  pages: '<path d="M9 3h7l4 4v11H9zM16 3v5h4M5 7H4v14h12"/>',
};

export function editorToolbar() {
  const modes = [['text', 'Text'], ['label', 'Add text'], ['draw', 'Draw'], ['image', 'Images'], ['fields', 'Forms'], ['pages', 'Pages']];
  return `<div class="pdf-tool-row">
    <div class="pdf-tool-group" role="group" aria-label="Editing tools">
      ${modes.map(([mode, label]) => `<button type="button" class="pdf-tool-mode" data-edit-mode="${mode}" aria-pressed="${mode === 'text'}">
        <svg viewBox="0 0 24 24" aria-hidden="true">${toolIcons[mode]}</svg><span>${label}</span>
      </button>`).join('')}
    </div>
    <div class="pdf-tool-group pdf-tool-zoom" role="group" aria-label="Editor zoom">
      <button class="pdf-tool-mode" type="button" data-tool-action="out" aria-label="Zoom out" title="Zoom out">−</button>
      <button class="pdf-tool-mode" type="button" data-tool-action="fit" aria-label="Fit edited page" title="Fit edited page">Fit</button>
      <button class="pdf-tool-mode" type="button" data-tool-action="in" aria-label="Zoom in" title="Zoom in">+</button>
    </div>
  </div>`;
}

const numberField = (label, property, value, min, max) => `<label class="pdf-edit-field">${label}
  <input class="inp num" type="number" data-property="${property}" value="${value}" min="${min}" max="${max}" step="any" inputmode="decimal">
</label>`;
const fileField = (label, property) => `<label class="pdf-edit-field">${label}
  <input class="pdf-tool-upload" type="file" data-property="${property}" accept="image/png,image/jpeg,.png,.jpg,.jpeg">
</label>`;

export function labelPanel() {
  return `<section class="pdf-edit-tools pdf-tool-panel" data-panel="label" aria-label="Add text labels" hidden>
    <div class="pdf-edit-section-title"><h3>Add text</h3></div>
    <label class="pdf-edit-field">Text label to edit
      <select class="inp" data-property="labels"><option value="">New label</option></select>
    </label>
    <label class="pdf-edit-field">Label text
      <textarea class="inp" data-pdf-edit-label maxlength="2048" rows="3" dir="auto" spellcheck="false" placeholder="Enter a note"></textarea>
    </label>
    <label class="pdf-edit-field">Font
      <select class="inp" data-property="label-font"><option value="">Automatic</option></select>
    </label>
    <div class="pdf-tool-fields">
      <label class="pdf-edit-field">Font size (pt)
        <input class="inp num" type="number" data-pdf-edit-size value="14" min="4" max="200" step="any" inputmode="decimal">
      </label>
      ${numberField('Line spacing', 'leading', 1.3, 1, 3)}
      <label class="pdf-edit-field">Text color
        <input type="color" data-property="label-color" value="#1a2942">
      </label>
      <label class="pdf-edit-field">Alignment
        <select class="inp" data-property="align">
          <option value="left">Left</option><option value="center">Center</option><option value="right">Right</option>
        </select>
      </label>
    </div>
    <div class="pdf-edit-buttons">
      <button class="btn" type="button" data-pdf-edit-action="begin-label" aria-pressed="false">Place on page</button>
      <button class="btn" type="button" data-pdf-edit-action="center-label">Place at center</button>
    </div>
    <div class="pdf-tool-selection" data-existing-label hidden>
      <div class="pdf-tool-fields">
        ${numberField('X (%)', 'label-x', 50, 0, 100)}
        ${numberField('Y (%)', 'label-y', 50, 0, 100)}
      </div>
      <div class="pdf-edit-buttons">
        <button class="btn" type="button" data-tool-action="update-label">Update label</button>
        <button class="btn" type="button" data-tool-action="remove-label">Remove</button>
      </div>
    </div>
  </section>`;
}

export function graphicsPanels() {
  return `<section class="pdf-edit-tools pdf-tool-panel" data-panel="draw" aria-label="Draw and highlight" hidden>
    <div class="pdf-edit-section-title"><h3>Draw and highlight</h3></div>
    <label class="pdf-edit-field">Object to edit
      <select class="inp" data-property="visuals"><option value="">New object</option></select>
    </label>
    <label class="pdf-edit-field">Tool
      <select class="inp" data-property="kind">
        <option value="highlight">Highlight</option><option value="rect">Rectangle</option>
        <option value="ellipse">Ellipse</option><option value="line">Line</option>
        <option value="arrow">Arrow</option><option value="ink">Freehand</option><option value="image">Image</option>
      </select>
    </label>
    <div data-import hidden>${fileField('PNG or JPEG', 'image-file')}</div>
    <div class="pdf-tool-fields">
      <label class="pdf-edit-field">Color
        <input type="color" data-property="color" value="#ffd43b">
      </label>
      ${numberField('Stroke (pt)', 'stroke', 2, 0, 32)}
      ${numberField('Opacity (%)', 'opacity', 30, 1, 100)}
      <label class="chk pdf-tool-fill"><input type="checkbox" data-property="fill"> Fill shape</label>
    </div>
    <p class="pdf-edit-tip" data-draw-help>Drag on the page to draw. Press Escape to cancel.</p>
    <div class="pdf-tool-selection" data-visual-geometry>
      <div class="pdf-tool-fields">
        ${numberField('X (%)', 'x', 20, 0, 100)}
        ${numberField('Y (%)', 'y', 20, 0, 100)}
        ${numberField('Width (%)', 'width', 30, -100, 100)}
        ${numberField('Height (%)', 'height', 5, -100, 100)}
      </div>
    </div>
    <div class="pdf-edit-buttons">
      <button class="btn" type="button" data-tool-action="apply-visual">Insert</button>
      <button class="btn" type="button" data-tool-action="remove-visual">Remove</button>
    </div>
  </section>
  <section class="pdf-edit-tools pdf-tool-panel" data-panel="fields" aria-label="Fill PDF forms" hidden>
    <div class="pdf-edit-section-title"><h3>Fill form</h3></div>
    <label class="pdf-edit-field">Field on this page
      <select class="inp" data-property="field"></select>
    </label>
    <div data-field-edit hidden>
      <label class="pdf-edit-field">Value
        <input class="inp" autocomplete="off" spellcheck="false" data-property="field-text">
      </label>
      <label class="chk pdf-tool-fill"><input type="checkbox" data-property="field-check"> Checked</label>
      <div class="pdf-edit-buttons">
        <button class="btn" type="button" data-tool-action="field-apply">Update field</button>
        <button class="btn" type="button" data-tool-action="field-restore">Restore</button>
      </div>
    </div>
    <p class="pdf-edit-tip">Select an outlined field on the page or use the list. Only supported single-line fields and checkboxes are shown.</p>
  </section>
  <section class="pdf-edit-tools pdf-tool-panel" data-panel="image" aria-label="Edit page images" hidden>
    <div class="pdf-edit-section-title"><h3>Images</h3></div>
    <label class="pdf-edit-field">Image on this page
      <select class="inp" data-property="image"><option value="">Choose an image</option></select>
    </label>
    <button class="btn" type="button" data-tool-action="insert-image">Insert image</button>
    <div class="pdf-tool-selection" data-image-edit hidden>
      <div class="pdf-tool-fields">
        ${numberField('Move X (pt)', 'dx', 0, -10000, 10000)}
        ${numberField('Move Y (pt)', 'dy', 0, -10000, 10000)}
        ${numberField('Scale (%)', 'scale', 100, 1, 1000)}
      </div>
      ${fileField('Replacement image', 'replace-file')}
      <div class="pdf-edit-buttons">
        <button class="btn" type="button" data-tool-action="update-image">Update image</button>
        <button class="btn" type="button" data-tool-action="remove-image">Remove</button>
        <button class="btn" type="button" data-tool-action="reset-image">Restore original</button>
      </div>
    </div>
  </section>`;
}
