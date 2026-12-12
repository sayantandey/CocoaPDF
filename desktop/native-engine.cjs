'use strict';

const { spawn } = require('node:child_process');
const { existsSync } = require('node:fs');
const path = require('node:path');

const MAX_PDF_BYTES = 64 * 1024 * 1024;
const MAX_ENGINE_OUTPUT = 192 * 1024 * 1024;
const ENGINE_TIMEOUT = 5 * 60 * 1000;

function engineCommand({ packaged, resources, repository, platform = process.platform }) {
  if (packaged) {
    const filename = platform === 'win32' ? 'cocoapdf-engine.exe' : 'cocoapdf-engine';
    return { file: path.join(resources, 'engine', filename), args: [], env: process.env };
  }
  const virtualPython = platform === 'win32'
    ? path.join(repository, '.venv', 'Scripts', 'python.exe')
    : path.join(repository, '.venv', 'bin', 'python');
  const file = process.env.COCOAPDF_DESKTOP_PYTHON
    || (existsSync(virtualPython) ? virtualPython : platform === 'win32' ? 'python' : 'python3');
  return {
    file,
    args: ['-B', '-m', 'cocoapdf.desktop_engine'],
    env: { ...process.env, PYTHONPATH: path.join(repository, 'src'), PYTHONUTF8: '1' },
  };
}

function validatedPDF(data) {
  if (!(data instanceof Uint8Array)) throw new TypeError('Choose a PDF file to convert.');
  if (!data.byteLength || data.byteLength > MAX_PDF_BYTES) {
    throw new RangeError('The PDF must be between 1 byte and 64 MiB.');
  }
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function runEngine(command, { pdf, options = {}, signal, progress = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Conversion cancelled.'));
      return;
    }
    const isProbe = pdf === undefined;
    const child = spawn(command.file, [...command.args, ...(isProbe ? ['--probe'] : [])], {
      env: command.env,
      windowsHide: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let settled = false;
    let answer;
    let engineError;
    let stderr = '';
    let outputLength = 0;
    let recordParts = [];
    const timeout = setTimeout(() => stop(new Error('The CocoaPDF engine took too long to respond.')), isProbe ? 15_000 : ENGINE_TIMEOUT);
    const cancel = () => stop(new Error('Conversion cancelled.'));

    function complete(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancel);
      if (error) reject(error);
      else resolve(answer);
    }

    function stop(error) {
      complete(error);
      child.kill();
    }

    function parseRecord(parts) {
      const line = Buffer.concat(parts).toString('utf8').trim();
      if (!line) return;
      const message = JSON.parse(line);
      if (message.type === 'progress' && !isProbe) progress(message);
      else if (message.type === 'error' && typeof message.message === 'string') engineError = message.message;
      else if (isProbe && message.type === 'ready' && typeof message.py === 'string' && typeof message.ver === 'string') {
        answer = { py: message.py, ver: message.ver };
      } else if (!isProbe && message.type === 'result' && message.payload && typeof message.payload === 'object') {
        answer = message.payload;
      } else {
        throw new Error('Unexpected engine response.');
      }
    }

    signal?.addEventListener('abort', cancel, { once: true });
    child.on('error', (error) => complete(new Error('Could not start the CocoaPDF engine: ' + error.message)));
    // The child can reject an invalid request and close stdin before reading the PDF.
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      outputLength += chunk.length;
      if (outputLength > MAX_ENGINE_OUTPUT) {
        stop(new Error('The conversion exceeded the desktop output limit.'));
        return;
      }
      try {
        let start = 0;
        for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
          recordParts.push(chunk.subarray(start, end));
          parseRecord(recordParts);
          recordParts = [];
          start = end + 1;
        }
        if (start < chunk.length) recordParts.push(chunk.subarray(start));
      } catch (error) {
        stop(new Error('The CocoaPDF engine returned an invalid response.', { cause: error }));
      }
    });
    child.on('close', (code) => {
      if (settled) return;
      try {
        if (recordParts.length) parseRecord(recordParts);
      } catch (error) {
        complete(new Error('The CocoaPDF engine returned an invalid response.', { cause: error }));
        return;
      }
      const detail = engineError || stderr.trim() || 'The CocoaPDF engine did not return a result.';
      complete(engineError || code !== 0 || answer === undefined ? new Error(detail) : null);
    });
    if (!isProbe) child.stdin.write(JSON.stringify(options) + '\n', 'utf8');
    child.stdin.end(pdf);
  });
}

module.exports = { engineCommand, runEngine, validatedPDF, MAX_PDF_BYTES };
