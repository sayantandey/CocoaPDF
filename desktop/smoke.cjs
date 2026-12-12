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
  const hasSourceInk = () => {
    const canvas = find('#pages .page .pimg canvas');
    if (!canvas?.width || !canvas.height) return false;
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index + 3] > 128 && pixels[index] < 175 && pixels[index + 1] < 175 && pixels[index + 2] < 175) {
        return true;
      }
    }
    return false;
  };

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
  console.log('Desktop smoke passed: local PDF render, conversion, review and export controls', versions);
}

module.exports = { smokeTest };
