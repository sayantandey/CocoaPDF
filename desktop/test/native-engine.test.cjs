'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { engineCommand, runEngine, validatedPDF, MAX_PDF_BYTES } = require('../native-engine.cjs');

const repository = path.resolve(__dirname, '../..');
const command = engineCommand({ packaged: false, repository });

test('native runner probes and converts the exact tagged fixture with per-job output', async () => {
  const probe = await runEngine(command);
  assert.match(probe.py, /^3\./);
  const project = path.join(repository, 'examples/cases/tagged_semantics');
  const file = await readFile(path.join(project, 'input.pdf'));
  const expected = await readFile(path.join(project, 'full/output.md'), 'utf8');
  const events = [];
  const result = await runEngine(command, {
    pdf: validatedPDF(file),
    options: { heading_levels: 'semantic', image_markup: 'auto' },
    progress: (event) => events.push(event.stage),
  });
  assert.equal(result.markdown, expected);
  assert.ok(JSON.parse(result.semanticJSON).children.length > 0);
  assert.equal(JSON.parse(result.reportJSON).tool, result.report.tool);
  assert.ok(events.includes('interpret'));
});

test('native runner surfaces invalid PDFs and honours cancellations', async () => {
  await assert.rejects(runEngine(command, { pdf: Buffer.from('not a PDF') }), /PDF/i);
  const controller = new AbortController();
  const ongoing = runEngine({
    file: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 60_000)'],
    env: process.env,
  }, { pdf: Buffer.from('placeholder'), signal: controller.signal });
  controller.abort();
  await assert.rejects(ongoing, /cancelled/i);
  assert.throws(() => validatedPDF(new Uint8Array(0)), /64 MiB/);
  assert.throws(() => validatedPDF(new Uint8Array(MAX_PDF_BYTES + 1)), /64 MiB/);
  assert.throws(() => validatedPDF('file.pdf'), /Choose a PDF/);
});
