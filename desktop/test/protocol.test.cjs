'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { ENTRY_URL, resolveResource, resourceHandler } = require('../app-protocol.cjs');

const directories = {
  renderer: path.resolve('renderer'),
  pdfjs: path.resolve('pdfjs'),
  dompurify: path.resolve('purify'),
  pdfLib: path.resolve('pdf-editing-library'),
};
const origin = 'cocoapdf://desktop';

test('local renderer and approved PDF viewer files resolve to their own roots', () => {
  assert.deepEqual(resolveResource(ENTRY_URL, directories), {
    file: path.join(directories.renderer, 'index.html'),
    contentType: 'text/html; charset=utf-8',
  });
  assert.deepEqual(resolveResource(origin + '/vendor/pdfjs/wasm/openjpeg.wasm', directories), {
    file: path.join(directories.pdfjs, 'wasm', 'openjpeg.wasm'),
    contentType: 'application/wasm',
  });
  assert.equal(resolveResource(origin + '/vendor/dompurify/purify.es.mjs', directories).file,
    path.join(directories.dompurify, 'purify.es.mjs'));
  assert.deepEqual(resolveResource(origin + '/vendor/pdf-lib/pdf-lib.esm.min.mjs', directories), {
    file: path.join(directories.pdfLib, 'pdf-lib.esm.min.js'),
    contentType: 'text/javascript; charset=utf-8',
  });
});

test('the scheme exposes neither local files nor unrestricted vendor files', () => {
  for (const url of [
    'file:///etc/passwd',
    'https://example.invalid/index.html',
    'cocoapdf://elsewhere/index.html',
    'cocoapdf://desktop:1234/index.html',
    origin + '/vendor/pdfjs/package.json',
    origin + '/vendor/pdfjs/build/%2fnot-app.mjs',
    origin + '/vendor/dompurify/other.mjs',
    origin + '/vendor/pdf-lib/pdf-lib.js',
    origin + '/index.html?file=/tmp/demo.pdf',
  ]) {
    assert.equal(resolveResource(url, directories), null, url);
  }
});

test('the actual entry response delivers restrictive offline headers', async () => {
  const handle = resourceHandler({ ...directories, renderer: path.resolve(__dirname, '../renderer') });
  const response = await handle(new Request(ENTRY_URL));
  assert.equal(response.status, 200);
  const policy = response.headers.get('content-security-policy');
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /connect-src 'self'/);
  assert.match(policy, /form-action 'none'/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(await response.text(), /CocoaPDF/);
  assert.equal((await handle(new Request(ENTRY_URL, { method: 'POST' }))).status, 405);
});
