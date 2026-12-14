const numericFields = [
  { key: 'size', label: 'Font size (pt)', min: 1, max: 600 },
  { key: 'tracking', label: 'Letter spacing (pt)', min: -100, max: 100 },
  { key: 'scale', label: 'Width (%)', min: 25, max: 400, placeholder: '100' },
  { key: 'angle', label: 'Rotation (°)', min: -360, max: 360, placeholder: '0' },
  { key: 'dx', label: 'Move X (pt)', min: -10000, max: 10000, placeholder: '0' },
  { key: 'dy', label: 'Move Y (pt)', min: -10000, max: 10000, placeholder: '0' },
];

export function precisionMarkup() {
  return `<details class="pdf-edit-precision">
    <summary>Text format and position</summary>
    <fieldset data-pdf-edit-precision>
      <label class="pdf-edit-field">Original characters
        <input class="inp" type="text" readonly dir="auto" data-pdf-edit-original-range>
      </label>
      <p class="pdf-edit-tip">Select original characters to limit the edit to that range.</p>
      <div class="pdf-edit-buttons">
        <button class="btn" type="button" data-pdf-edit-action="select-range">Use selection</button>
        <button class="btn" type="button" data-pdf-edit-action="whole-run">Whole run</button>
      </div>
      <p class="pdf-edit-tip" role="status" data-pdf-edit-range></p>
      <div class="pdf-edit-precision-fields">${numericFields.map(({ key, label, min, max, placeholder }) => `
        <label class="pdf-edit-field">${label}
          <input class="inp num" type="number" min="${min}" max="${max}" step="any"
            inputmode="decimal" data-pdf-edit-style="${key}" placeholder="${placeholder || ''}">
        </label>`).join('')}</div>
      <label class="pdf-edit-color">
        <input type="checkbox" data-pdf-edit-color-enabled>
        Text color
        <input type="color" value="#000000" data-pdf-edit-style="color" aria-label="Replacement text color">
      </label>
      <label class="chk pdf-edit-override">
        <input type="checkbox" data-pdf-edit-style="fontOverride"> Change to the chosen font
      </label>
      <p class="pdf-edit-tip">Positive X moves right, positive Y moves up, and positive rotation turns counterclockwise in the original page.</p>
      <div class="pdf-edit-buttons">
        <button class="btn" type="button" data-pdf-edit-action="move-text" aria-pressed="false">Drag on page</button>
        <button class="btn" type="button" data-pdf-edit-action="clear-style">Clear format</button>
      </div>
    </fieldset>
  </details>`;
}

export function styleKey(style) {
  return JSON.stringify(Object.entries(style || {}).sort(([a], [b]) => a.localeCompare(b)));
}

export function snapTextRange(glyphs, start, end) {
  if (!Array.isArray(glyphs) || start >= end) return null;
  const first = glyphs.find((glyph) => glyph.end > start);
  const last = glyphs.findLast((glyph) => glyph.start < end);
  if (!first || !last || first.start >= last.end) return null;
  return { start: first.start, end: last.end };
}

export function replacementFitsRange(original, text, style) {
  if (style?.start === undefined) return true;
  const prefix = original.slice(0, style.start);
  const suffix = original.slice(style.end);
  return text.length >= prefix.length + suffix.length && text.startsWith(prefix) && text.endsWith(suffix);
}

export function editedSpans(replacement) {
  if (replacement?.spans?.length) return replacement.spans;
  if (replacement?.style?.start === undefined) return [];
  const { original, text, style, fontId } = replacement;
  return [{
    style,
    text: text.slice(style.start, text.length - (original.length - style.end)),
    ...(fontId ? { fontId } : {}),
  }];
}

export function sameRange(left, right) {
  return left?.start !== undefined && left.start === right?.start && left.end === right.end;
}

export function spanAt(replacement, range) {
  return editedSpans(replacement).find(({ style }) => sameRange(style, range));
}

export function rangeEditContext(original, previous, range) {
  const spans = editedSpans(previous);
  if (previous && !spans.length && (previous.text !== original || previous.style)) {
    throw new Error('This run has a whole-run edit. Clear it before applying independent range edits.');
  }
  let start = range.start;
  let end = range.end;
  for (const span of spans) {
    const { style, text } = span;
    if (style.end <= range.start) {
      const delta = text.length - (style.end - style.start);
      start += delta;
      end += delta;
    } else if (sameRange(style, range)) {
      end += text.length - (style.end - style.start);
    } else if (style.start < range.end && style.end > range.start) {
      throw new Error('This selection overlaps an edited range. Select it exactly or choose a disjoint range.');
    }
  }
  const current = previous?.text ?? original;
  return { prefix: current.slice(0, start), suffix: current.slice(end), spans };
}

export function mergeRangeEdit(replacement, previous) {
  const { id, original, text, style, fontId } = replacement;
  if (style?.start === undefined) return replacement;
  const { prefix, suffix, spans } = rangeEditContext(original, previous, style);
  if (text.length < prefix.length + suffix.length || !text.startsWith(prefix) || !text.endsWith(suffix)) {
    throw new Error('Keep text outside the selected range unchanged, or choose Whole run.');
  }
  const value = text.slice(prefix.length, text.length - suffix.length);
  const hasFormat = Object.keys(style).some((field) => field !== 'start' && field !== 'end');
  const latest = hasFormat || value !== original.slice(style.start, style.end)
    ? { style, text: value, ...(fontId ? { fontId } : {}) }
    : null;
  const remaining = spans.filter((span) => !sameRange(span.style, style));
  if (latest) remaining.push(latest);
  remaining.sort((left, right) => left.style.start - right.style.start);
  const primary = latest || remaining.at(-1);
  return {
    id, original, text,
    ...(primary ? { style: primary.style } : {}),
    ...(primary?.fontId ? { fontId: primary.fontId } : {}),
    ...(remaining.length > 1 ? { spans: remaining } : {}),
  };
}

export function setRangeFallback(replacement, range, fontId) {
  return {
    ...replacement,
    fontId,
    ...(replacement.spans ? { spans: replacement.spans.map((span) => (
      sameRange(span.style, range) ? { ...span, fontId } : span
    )) } : {}),
  };
}
