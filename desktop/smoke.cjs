'use strict';

const { writeFile } = require('node:fs/promises');

async function checkRenderer() {
  const find = (selector) => document.querySelector(selector);
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (predicate()) return;
      const error = find('[role="alertdialog"]');
      if (error) throw new Error(error.textContent.trim());
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    throw new Error('Timed out waiting for ' + label);
  };
  const choose = (selector) => {
    const button = find(selector);
    if (!button || button.disabled) throw new Error('Missing desktop control: ' + selector);
    button.click();
  };
  const hasInk = (canvas) => {
    if (!canvas?.width || !canvas.height) return false;
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index + 3] > 128 && pixels[index] < 175 && pixels[index + 1] < 175 && pixels[index + 2] < 175) {
        return true;
      }
    }
    return false;
  };
  const sourcePage = () => find('#pages .page');
  const sourceWidth = () => sourcePage()?.getBoundingClientRect().width || 0;
  const hasSourceInk = () => hasInk(find('#pages .page .pimg canvas'));

  if (typeof window.require !== 'undefined' || typeof window.process !== 'undefined') {
    throw new Error('Node integration is visible in the renderer.');
  }
  const probe = await window.cocoaDesktop.probe();
  if (!/^[0-9]+\.[0-9]+/.test(probe.py) || !/^[0-9]+\.[0-9]+/.test(probe.ver)) {
    throw new Error('The native Python engine probe returned invalid versions.');
  }
  const sampleButton = '[data-act="sample"][data-sample="tagged_semantics"]';
  await waitFor(() => find(sampleButton), 'the bundled sample control');
  choose(sampleButton);
  await waitFor(() => hasSourceInk() && !find('#progMount .prog'), 'visible source PDF and conversion');

  choose('[data-act="zoom"][data-z="fit"]');
  const fitted = sourceWidth();
  choose('[data-act="zoom"][data-z="1"]');
  await waitFor(() => sourceWidth() > fitted + 1, 'a wider PDF page after zooming in');
  const enlarged = sourceWidth();
  choose('[data-act="zoom"][data-z="-1"]');
  await waitFor(() => sourceWidth() < enlarged - 1, 'a narrower PDF page after zooming out');

  choose('[data-act="tab"][data-tab="page-layout"]');
  const layoutCanvas = () => find('#obody .layout-preview-sheet[data-page="1"] canvas');
  const sourceCanvas = () => find('#pages .page[data-p="1"] canvas');
  await waitFor(() => {
    const layout = layoutCanvas();
    const source = sourceCanvas();
    return layout && source && layout.width === source.width && layout.height === source.height
      && hasInk(layout) && layout.toDataURL() === source.toDataURL();
  }, 'the page layout drawing the same PDF pixels as the source');
  choose('[data-act="zoom"][data-z="fit"]');

  choose('[data-act="tab"][data-tab="markdown"]');
  await waitFor(() => find('#md')?.textContent.includes('Tagged Semantics Review'), 'the converted Markdown');
  choose('[data-act="tab"][data-tab="structure"]');
  await waitFor(() => find('#obody')?.textContent.includes('Tagged Semantics Review'), 'the semantic structure');
  choose('[data-act="tab"][data-tab="report"]');
  await waitFor(() => find('.rep'), 'the conversion report');
  choose('[data-act="tab"][data-tab="preview"]');
  await waitFor(() => find('#paper > div')?.shadowRoot?.textContent.includes('Tagged Semantics Review'), 'the inert HTML preview');
  choose('[data-act="export"]');
  await waitFor(() => find('[data-act="fmt"][data-f="json"]'), 'the export options');
  choose('[data-act="closemodal"]');

  choose('.rail [data-act="home"]');
  choose('[data-act="sample"][data-sample="scope_and_adversarial"]');
  const firstTab = '[data-act="doc-tab"][title="tagged-semantics.pdf"]';
  const secondTab = '[data-act="doc-tab"][title="forms-and-navigation.pdf"]';
  await waitFor(() => find(secondTab)?.getAttribute('aria-selected') === 'true'
    && !find('#progMount .prog') && hasSourceInk(), 'the second document in its own tab');
  const closeSecond = '[data-act="close-doc"][data-id="' + find(secondTab).dataset.id + '"]';
  choose(firstTab);
  await waitFor(() => find(firstTab)?.getAttribute('aria-selected') === 'true'
    && find('#paper > div')?.shadowRoot?.textContent.includes('Tagged Semantics Review'), 'switching back to the first document');
  choose(closeSecond);
  await waitFor(() => !find(secondTab) && find(firstTab)?.getAttribute('aria-selected') === 'true', 'closing only the second document tab');

  choose('[data-view="editor"]');
  const editedCanvas = () => find('.pdf-edit-paper canvas');
  const editorAction = (action) => '[data-pdf-edit-action="' + action + '"]';
  await waitFor(() => hasInk(editedCanvas()) && !find(editorAction('rotate-right'))?.disabled, 'the editable original PDF');
  const originalRaster = editedCanvas().toDataURL();
  const runs = find('[data-pdf-edit-run-list]');
  const heading = () => Array.from(runs.options).find((option) => option.text === 'Tagged Semantics Review');
  await waitFor(heading, 'editable text from the tagged PDF');
  runs.value = heading().value;
  runs.dispatchEvent(new Event('change', { bubbles: true }));
  const replacement = find('[data-pdf-edit-replacement]');
  const enterReplacement = (value) => {
    replacement.value = value;
    replacement.dispatchEvent(new Event('input', { bubbles: true }));
  };
  enterReplacement('Tagged Semantics Reviex');
  await waitFor(() => find(editorAction('replace-text'))?.disabled === false, 'an editable source character');
  choose(editorAction('replace-text'));
  await waitFor(() => hasInk(editedCanvas()) && editedCanvas().toDataURL() !== originalRaster
    && !find(editorAction('save'))?.disabled, 'a visible character replacement in the original PDF font');
  choose(editorAction('undo'));
  await waitFor(() => hasInk(editedCanvas()) && editedCanvas().toDataURL() === originalRaster
    && find(editorAction('save'))?.disabled, 'exact raster restoration after undoing a text edit');

  const fitFeedback = find('[data-pdf-edit-fit]');
  enterReplacement('Tagged Semantics Review with more detail');
  choose(editorAction('replace-text'));
  await waitFor(() => hasInk(editedCanvas()) && fitFeedback.dataset.fitState === 'scaled'
    && !find(editorAction('save'))?.disabled, 'a longer replacement fitted to the original text area');
  choose(editorAction('undo'));
  await waitFor(() => hasInk(editedCanvas()) && editedCanvas().toDataURL() === originalRaster
    && find(editorAction('save'))?.disabled, 'undoing a fitted replacement');

  const fontPicker = find('[data-pdf-edit-font]');
  const fallback = () => Array.from(fontPicker.options)
    .find((option) => option.value.startsWith('bundled:') && option.text === 'Liberation Sans Regular');
  await waitFor(fallback, 'an offline embeddable fallback font');
  enterReplacement('Ťagged Semantics Review');
  fontPicker.value = fallback().value;
  fontPicker.dispatchEvent(new Event('change', { bubbles: true }));
  await waitFor(() => find(editorAction('replace-text'))?.disabled === false, 'a replacement with a fallback face');
  choose(editorAction('replace-text'));
  await waitFor(() => hasInk(editedCanvas()) && editedCanvas().toDataURL() !== originalRaster
    && !find(editorAction('save'))?.disabled, 'an embedded fallback glyph rendered in the edited PDF');
  choose(editorAction('undo'));
  await waitFor(() => hasInk(editedCanvas()) && editedCanvas().toDataURL() === originalRaster
    && find(editorAction('save'))?.disabled, 'undoing the fallback font edit');

  enterReplacement('مرحبا بالعالم');
  const arabic = () => Array.from(fontPicker.options).find((option) =>
    option.value.startsWith('bundled:') && option.text === 'Noto Sans Arabic Regular');
  await waitFor(arabic, 'the bundled Arabic shaping font');
  fontPicker.value = arabic().value;
  fontPicker.dispatchEvent(new Event('change', { bubbles: true }));
  choose(editorAction('replace-text'));
  await waitFor(() => hasInk(editedCanvas()) && fitFeedback.textContent.includes('script shaping')
    && !find(editorAction('save'))?.disabled, 'contextual glyphs in an edited PDF');
  choose(editorAction('undo'));
  await waitFor(() => hasInk(editedCanvas()) && editedCanvas().toDataURL() === originalRaster
    && find(editorAction('save'))?.disabled, 'undoing a shaped replacement');

  const mode = (name) => '[data-edit-mode="' + name + '"]';
  const range = find('[data-pdf-edit-original-range]');
  range.setSelectionRange(0, 6);
  choose(editorAction('select-range'));
  const color = find('[data-pdf-edit-style="color"]');
  find('[data-pdf-edit-color-enabled]').click();
  color.value = '#91273c';
  color.dispatchEvent(new Event('input', { bubbles: true }));
  choose(editorAction('replace-text'));
  await waitFor(() => hasInk(editedCanvas()) && editedCanvas().toDataURL() !== originalRaster
    && !find(editorAction('save'))?.disabled, 'a formatted character range');
  choose(editorAction('undo'));
  await waitFor(() => hasInk(editedCanvas()) && editedCanvas().toDataURL() === originalRaster
    && find(editorAction('save'))?.disabled, 'undoing range formatting');

  choose(mode('draw'));
  await waitFor(() => !find('[data-panel="draw"]').hidden && !find('.pdf-draw-layer').hidden, 'a drawing surface');
  choose('[data-tool-action="apply-visual"]');
  const savedMarkup = () => hasInk(editedCanvas()) && editedCanvas().toDataURL() !== originalRaster
    && !find(editorAction('save'))?.disabled;
  await waitFor(savedMarkup, 'a highlight added to the PDF');
  choose(editorAction('undo'));
  await waitFor(() => hasInk(editedCanvas()) && editedCanvas().toDataURL() === originalRaster
    && !find(editorAction('redo'))?.disabled, 'undoing an inserted graphic');
  choose(editorAction('redo'));
  await waitFor(savedMarkup, 'redoing an inserted graphic');
  choose(editorAction('undo'));
  await waitFor(() => hasInk(editedCanvas()) && editedCanvas().toDataURL() === originalRaster
    && find(editorAction('save'))?.disabled, 'restoring the original unmarked page');
  choose(mode('pages'));
  choose(editorAction('rotate-right'));
  await waitFor(() => editedCanvas()?.width > editedCanvas()?.height
    && !find(editorAction('save'))?.disabled, 'a real rotated PDF revision');
  const beforeLabel = editedCanvas().toDataURL();
  choose(mode('label'));
  const label = find('[data-pdf-edit-label]');
  label.value = 'Desktop smoke label\nSecond line λ';
  label.dispatchEvent(new Event('input', { bubbles: true }));
  await waitFor(() => find(editorAction('center-label'))?.disabled === false, 'the editor to accept text');
  choose(editorAction('center-label'));
  await waitFor(() => hasInk(editedCanvas()) && editedCanvas()?.toDataURL() !== beforeLabel
    && !find(editorAction('save'))?.disabled, 'the added text in the edited PDF');
  choose(editorAction('reset'));
  await waitFor(() => editedCanvas()?.height > editedCanvas()?.width
    && find(editorAction('save'))?.disabled, 'resetting to the unmodified PDF');

  choose('[data-view="doc"]');
  await waitFor(() => hasSourceInk() && find('#pages .ov .bx'), 'the visible source and block overlays');
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return { python: probe.py, cocoapdf: probe.ver };
}

async function smokeTest(window) {
  const versions = await window.webContents.executeJavaScript('(' + checkRenderer.toString() + ')()');
  const imageFile = process.env.COCOAPDF_SMOKE_SCREENSHOT;
  if (imageFile) {
    const screenshot = await window.webContents.capturePage();
    if (screenshot.isEmpty()) throw new Error('The native window did not produce a screenshot.');
    await writeFile(imageFile, screenshot.toPNG());
  }
  console.log('Desktop smoke passed: conversion, tabs, precision text, font matching, drawing, undo, redo and page editing', versions);
}

module.exports = { smokeTest };
