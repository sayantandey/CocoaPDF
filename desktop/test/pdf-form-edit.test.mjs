import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as lib from '@cantoo/pdf-lib';
import { applyPageFields, inspectPageFields, normalizeFieldEdit, PdfFieldError } from '../renderer/pdf-form-edit.mjs';
import { inspectEditablePageText, originalPages, revisePages, writeEditedPdf } from '../renderer/pdf-edit-model.mjs';
import { assertLocalizedRasterEdit, snapshots, viewportBounds } from '../test-support/pdf-fidelity.mjs';

const key = lib.PDFName.of;
const load = (bytes) => lib.PDFDocument.load(bytes, {
  forIncrementalUpdate: true, preserveXFA: true, updateMetadata: false, throwOnInvalidObject: true,
});
const save = (doc) => doc.save({ updateFieldAppearances: false });
const sample = new URL('../../examples/cases/scope_and_adversarial/input.pdf', import.meta.url);

async function fixture() {
  const doc = await lib.PDFDocument.create();
  const page = doc.addPage([300, 200]);
  const other = doc.addPage([300, 200]);
  const form = doc.getForm();
  const field = form.createTextField('Contact');
  field.setText('Original');
  field.setMaxLength(20);
  field.addToPage(page, { x: 30, y: 100, width: 140, height: 24 });
  const box = form.createCheckBox('Confirmed');
  box.addToPage(page, { x: 30, y: 42, width: 18, height: 18 });
  const shared = form.createTextField('Repeated');
  shared.addToPage(page, { x: 30, y: 10, width: 110, height: 18 });
  shared.addToPage(other, { x: 30, y: 10, width: 110, height: 18 });
  return doc.save();
}

test('both real form widgets persist edits while page geometry, annotation references and other fields remain intact', async () => {
  const original = new Uint8Array(await readFile(sample));
  const before = await snapshots(original, 1);
  for (const i of [0, 1]) {
    const doc = await load(original);
    const page = doc.getPage(i);
    const { fields: [field] } = await inspectEditablePageText(lib, original, i + 1);
    assert.equal(field.value, i === 0 ? 'Alpha' : 'Beta');
    const sibling = doc.getPage(1 - i).node.Annots().lookup(0).toString();
    const annotations = page.node.get(key('Annots')).toString();
    const contents = page.node.get(key('Contents')).toString();
    const value = 'Café (45)';
    const change = { kind: 'field', original: field.value, field: { id: field.id, value } };
    const draft = revisePages(originalPages(2), i + 1, change);
    const result = await writeEditedPdf(lib, original, draft);
    const restored = revisePages(draft, i + 1, { ...change, field: { id: field.id, value: field.value } });
    assert.deepEqual(restored, originalPages(2));
    assert.deepEqual(result.subarray(0, original.length), original);
    const reopened = await load(result);
    const updated = reopened.getPage(i);
    assert.deepEqual(inspectPageFields(lib, reopened, updated), [{ ...field, value }]);
    assert.equal(updated.node.get(key('Annots')).toString(), annotations);
    assert.equal(updated.node.get(key('Contents')).toString(), contents);
    assert.equal(reopened.getPage(1 - i).node.Annots().lookup(0).toString(), sibling);
    const widget = updated.node.Annots().lookup(0);
    assert.ok(widget.lookup(key('AP')).lookup(key('N')) instanceof lib.PDFRawStream);
    assert.match(widget.lookup(key('DA')).decodeText(), /\/F1 [\d.]+ Tf/);
    const after = await snapshots(result, 1);
    assertLocalizedRasterEdit(before[i], after[i], viewportBounds(before[i].viewport, field.bounds));
    assert.ok(before[1 - i].pixels.equals(after[1 - i].pixels));
  }
});

test('changes single-widget text and checkbox values and restores the checkbox using existing on/off appearances', async () => {
  const bytes = await fixture();
  const doc = await load(bytes);
  const page = doc.getPage(0);
  const [text, checkbox, ...others] = inspectPageFields(lib, doc, page);
  assert.deepEqual(others, [], 'a multi-page field is unavailable');
  assert.deepEqual([text.kind, text.value, text.maxLength], ['text', 'Original', 20]);
  assert.deepEqual([checkbox.kind, checkbox.value], ['checkbox', false]);
  const original = page.node.Annots().lookup(1).lookup(key('AP')).toString();
  await applyPageFields(lib, doc, page, [
    { id: text.id, value: 'A new field value' },
    { id: checkbox.id, value: true },
  ]);
  const changedBytes = await save(doc);
  const changed = await load(changedBytes);
  const updated = changed.getPage(0);
  assert.equal(changed.getForm().getTextField('Contact').getText(), 'A new field value');
  assert.ok(changed.getForm().getCheckBox('Confirmed').isChecked());
  assert.equal(updated.node.Annots().lookup(1).lookup(key('AP')).toString(), original);
  await applyPageFields(lib, changed, updated, [{ id: checkbox.id, value: false }]);
  const revertedBytes = await save(changed);
  const reverted = await load(revertedBytes);
  assert.ok(!reverted.getForm().getCheckBox('Confirmed').isChecked());
  const [before] = await snapshots(changedBytes);
  const [after] = await snapshots(revertedBytes);
  assertLocalizedRasterEdit(before, after, viewportBounds(before.viewport, checkbox.bounds));
});

test('refuses malformed, excessively wide, missing glyph and stale edits before changing widget dictionaries', async () => {
  const doc = await load(await fixture());
  const page = doc.getPage(0);
  const [text, checkbox] = inspectPageFields(lib, doc, page);
  const value = (entry) => [{ id: checkbox.id, value: true }, entry];
  for (const invalid of ['漢', 'a\nb', 'x'.repeat(21), true]) {
    await assert.rejects(applyPageFields(lib, doc, page, value({ id: text.id, value: invalid })), PdfFieldError);
  }
  await assert.rejects(applyPageFields(lib, doc, page, value({ id: checkbox.id, value: true })), PdfFieldError);
  await assert.rejects(applyPageFields(lib, doc, page, value({ id: 'field:333:0', value: 'Text' })), PdfFieldError);
  assert.deepEqual(inspectPageFields(lib, doc, page), [text, checkbox]);
  assert.throws(() => normalizeFieldEdit({ id: text.id, value: 'x'.repeat(1025) }), PdfFieldError);
  const widget = page.node.Annots().lookup(0);
  widget.set(key('Rect'), doc.context.obj([10, 20, 20, 35]));
  await assert.rejects(applyPageFields(lib, doc, page, [{ id: text.id, value: 'Too wide' }]), /fit legibly/);
});

test('read-only, password, signature, scripted, locked and XFA forms cannot be modified', async () => {
  const bytes = await fixture();
  for (const [owner, property, value] of [
    ['field', 'Ff', 1], ['field', 'Ff', 8192], ['field', 'FT', 'Sig'], ['field', 'AA', {}],
    ['widget', 'F', 128], ['widget', 'A', { S: 'JavaScript' }], ['form', 'XFA', []],
    ['form', 'NeedAppearances', true], ['form', 'CO', []], ['form', 'SigFlags', 3],
  ]) {
    const doc = await load(bytes);
    const page = doc.getPage(0);
    const [text] = inspectPageFields(lib, doc, page);
    const widget = page.node.Annots().lookup(0);
    const objects = { field: widget.lookup(key('Parent')), form: doc.catalog.lookup(key('AcroForm')), widget };
    objects[owner].set(key(property), doc.context.obj(value));
    assert.ok(!inspectPageFields(lib, doc, page).some((entry) => entry.id === text.id));
    await assert.rejects(applyPageFields(lib, doc, page, [{ id: text.id, value: 'Changed' }]), PdfFieldError);
  }
});
