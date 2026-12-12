import assert from 'node:assert/strict';
import test from 'node:test';
import { buildExport } from '../renderer/export.mjs';

test('exports the semantic and report JSON belonging to the selected conversion', () => {
  const options = { formats: ['json', 'report'], image_mode: 'reference' };
  const first = buildExport({ semanticJSON: '{"id":"one"}', reportJSON: '{"pages":1}' }, 'one', options);
  const second = buildExport({ semanticJSON: '{"id":"two"}', reportJSON: '{"pages":2}' }, 'two', options);

  const decoded = (files) => files.map(({ name, data }) => [name, new TextDecoder().decode(data)]);
  assert.deepEqual(decoded(first), [['one.json', '{"id":"one"}'], ['one.report.json', '{"pages":1}']]);
  assert.deepEqual(decoded(second), [['two.json', '{"id":"two"}'], ['two.report.json', '{"pages":2}']]);
});

test('keeps embedded HTML standalone and preserves the engine source', () => {
  const html = '<img src="data:image/png;base64,AP8Q" alt="Chart">';
  const payload = { html, assets: { 'img-01579b82d0d27e32.png': 'AP8Q' } };
  const files = buildExport(payload, 'figure', { formats: ['html'], image_mode: 'embed' });
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'figure.html');
  assert.equal(new TextDecoder().decode(files[0].data), html);
});

test('rejects foreign assets instead of writing outside the asset directory', () => {
  assert.throws(() => buildExport({
    markdown: '',
    assets: { '../foreign.png': 'AP8Q' },
  }, 'one', { formats: ['md'], image_mode: 'reference' }), /invalid asset name/);
});
