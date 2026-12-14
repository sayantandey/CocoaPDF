import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeRangeEdit, replacementFitsRange, setRangeFallback, snapTextRange, spanAt, styleKey } from '../renderer/pdf-editor-precision.mjs';

test('precision selection expands partial UTF-16 selections to complete glyph clusters', () => {
  const glyphs = [
    { start: 0, end: 1 },
    { start: 1, end: 3 },
    { start: 3, end: 5 },
    { start: 5, end: 6 },
  ];
  assert.deepEqual(snapTextRange(glyphs, 2, 4), { start: 1, end: 5 });
  assert.deepEqual(snapTextRange(glyphs, 3, 5), { start: 3, end: 5 });
  assert.equal(snapTextRange(glyphs, 2, 2), null);
  assert.equal(snapTextRange([], 0, 1), null);
});

test('partial replacement must preserve the original prefix and suffix without overlap', () => {
  const style = { start: 2, end: 5 };
  assert.equal(replacementFitsRange('ABoldYZ', 'ABreplacementYZ', style), true);
  assert.equal(replacementFitsRange('ABoldYZ', 'ABYZ', style), true);
  assert.equal(replacementFitsRange('ABoldYZ', 'XBnewYZ', style), false);
  assert.equal(replacementFitsRange('ABoldYZ', 'ABnewYY', style), false);
  assert.equal(replacementFitsRange('AAoldAA', 'AA', style), false);
});

test('format state comparison does not depend on field insertion order', () => {
  assert.equal(styleKey({ size: 12, dx: 3 }), styleKey({ dx: 3, size: 12 }));
  assert.notEqual(styleKey({ size: 12, dx: 3 }), styleKey({ dx: 3.25, size: 12 }));
});

test('separate range edits retain earlier formatting and map through changed text lengths', () => {
  const first = mergeRangeEdit({
    id: '0:1', original: 'One Two Three', text: 'First Two Three', style: { start: 0, end: 3, size: 19 },
  });
  const second = mergeRangeEdit({
    id: first.id, original: first.original, text: 'First Two Last', style: { start: 8, end: 13, color: '#123456' },
  }, first);
  assert.deepEqual(second.spans, [
    { style: first.style, text: 'First' },
    { style: { start: 8, end: 13, color: '#123456' }, text: 'Last' },
  ]);
  const earlier = mergeRangeEdit({
    id: second.id, original: second.original, text: 'Single Two Last', style: { start: 0, end: 3, size: 21 },
  }, second);
  assert.equal(spanAt(earlier, second.style).text, 'Last');
  assert.equal(spanAt(earlier, first.style).text, 'Single');
  assert.deepEqual(setRangeFallback(earlier, earlier.style, 'font-id').spans, [
    { style: earlier.style, text: 'Single', fontId: 'font-id' },
    { style: second.style, text: 'Last' },
  ]);
});

test('overlapping ranges and unselected changes are refused before updating the draft', () => {
  const previous = { id: '0:1', original: 'One Two', text: 'First Two', style: { start: 0, end: 3 } };
  assert.throws(() => mergeRangeEdit({
    id: previous.id, original: previous.original, text: 'First Two', style: { start: 2, end: 6, size: 18 },
  }, previous), /overlaps/);
  assert.throws(() => mergeRangeEdit({
    id: previous.id, original: previous.original, text: 'One Second', style: { start: 4, end: 7, size: 18 },
  }, previous), /outside the selected range/);
});

test('clearing an individual range collapses the draft to the remaining range', () => {
  const original = 'One Two';
  const id = '0:1';
  const first = mergeRangeEdit({ id, original, text: original, style: { start: 0, end: 3, size: 19 } });
  const second = mergeRangeEdit({ id, original, text: original, style: { start: 4, end: 7, color: '#123456' } }, first);
  const result = mergeRangeEdit({ id, original, text: original, style: { start: 4, end: 7 } }, second);
  assert.deepEqual(result, first);
});
