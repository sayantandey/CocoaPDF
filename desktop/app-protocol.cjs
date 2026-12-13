'use strict';

const path = require('node:path');
const { readFile } = require('node:fs/promises');

const SCHEME = 'cocoapdf';
const ORIGIN = SCHEME + '://desktop';
const ENTRY_URL = ORIGIN + '/index.html';

const contentTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
  ['.otf', 'font/otf'],
  ['.wasm', 'application/wasm'],
  ['.bcmap', 'application/octet-stream'],
  ['.pfb', 'application/octet-stream'],
]);

const headers = {
  'Content-Security-Policy': [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data: blob:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const pdfjsAssets = new Set(['build', 'cmaps', 'standard_fonts', 'wasm', 'image_decoders', 'iccs']);

function resolveResource(url, directories) {
  let request;
  try {
    request = new URL(url);
  } catch {
    return null;
  }
  if (request.protocol !== SCHEME + ':' || request.host !== 'desktop' || request.username
      || request.password || request.search || request.hash) return null;
  const pathname = request.pathname === '/' ? '/index.html' : request.pathname;
  if (!/^\/[a-zA-Z0-9._/-]+$/.test(pathname)) return null;
  const segments = pathname.slice(1).split('/');
  if (segments.some((part) => !part || part === '.' || part === '..')) return null;
  const contentType = contentTypes.get(path.extname(segments.at(-1)));
  if (!contentType) return null;

  let file;
  if (segments[0] !== 'vendor') {
    file = path.join(directories.renderer, ...segments);
  } else if (segments[1] === 'pdfjs' && pdfjsAssets.has(segments[2]) && segments.length > 3) {
    file = path.join(directories.pdfjs, ...segments.slice(2));
  } else if (pathname === '/vendor/dompurify/purify.es.mjs') {
    file = path.join(directories.dompurify, 'purify.es.mjs');
  } else if (pathname === '/vendor/pdf-lib/pdf-lib.esm.min.mjs') {
    file = path.join(directories.pdfLib, 'pdf-lib.esm.min.js');
  } else if (pathname === '/vendor/fontkit/fontkit.mjs' && directories.fontkit) {
    return {
      file: path.join(directories.fontkit, 'fontkit.umd.min.js'),
      contentType,
      fontkitModule: true,
    };
  } else {
    return null;
  }
  return { file, contentType };
}

function resourceHandler(directories) {
  return async (request) => {
    if (request.method !== 'GET') return new Response(null, { status: 405, headers });
    const resource = resolveResource(request.url, directories);
    if (!resource) return new Response(null, { status: 404, headers });
    try {
      let body = await readFile(resource.file);
      // The standalone Fontkit build includes its dependencies. Expose only
      // that fixed asset as an ES module for the PDF editor's worker.
      if (resource.fontkitModule) body = Buffer.concat([body, Buffer.from('\nexport default fontkit;\n')]);
      return new Response(body, {
        headers: { ...headers, 'Content-Type': resource.contentType },
      });
    } catch {
      return new Response(null, { status: 404, headers });
    }
  };
}

module.exports = { ENTRY_URL, ORIGIN, SCHEME, resolveResource, resourceHandler };
