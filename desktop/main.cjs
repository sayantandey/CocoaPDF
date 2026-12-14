'use strict';

const { app, BrowserWindow, clipboard, dialog, ipcMain, protocol, session } = require('electron');
const { readFile, rename, rm, writeFile } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { ENTRY_URL, SCHEME, resourceHandler } = require('./app-protocol.cjs');
const { engineCommand, runEngine, validatedPDF } = require('./native-engine.cjs');
const { createFontLibrary } = require('./font-library.cjs');
const { smokeTest } = require('./smoke.cjs');

const smoke = process.argv.includes('--desktop-smoke') || process.env.COCOAPDF_DESKTOP_SMOKE === '1';
const repository = path.resolve(__dirname, '..');
const maxExportBytes = 192 * 1024 * 1024;
const sampleNames = new Set(['strategic_corner_cases', 'tagged_semantics', 'scope_and_adversarial']);
const exportTypes = {
  md: 'Markdown',
  html: 'HTML',
  json: 'JSON',
  pdf: 'PDF document',
  zip: 'CocoaPDF archive',
};
const controllers = new Map();
let window;
let saving = false;

protocol.registerSchemesAsPrivileged([
  { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

function guardSender(event) {
  if (!window || window.isDestroyed() || event.sender !== window.webContents
      || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== ENTRY_URL) {
    throw new Error('The desktop request did not come from the CocoaPDF window.');
  }
}

function validID(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function conversionOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new Error('Invalid conversion options.');
  const allowed = {
    pages: (value) => typeof value === 'string' && value.length <= 1024,
    image_mode: (value) => ['reference', 'embed'].includes(value),
    image_markup: (value) => ['markdown', 'auto', 'html'].includes(value),
    heading_levels: (value) => ['semantic', 'flat'].includes(value),
    html_underline: (value) => typeof value === 'boolean',
    page_breaks: (value) => typeof value === 'boolean',
    keep_invisible: (value) => typeof value === 'boolean',
  };
  const entries = Object.entries(options);
  if (entries.some(([key, value]) => !Object.hasOwn(allowed, key) || !allowed[key](value))) {
    throw new Error('Invalid conversion options.');
  }
  return Object.fromEntries(entries);
}

async function saveExport(filename, bytes) {
  const extension = typeof filename === 'string' ? path.extname(filename).slice(1).toLowerCase() : '';
  if (!extension || !Object.hasOwn(exportTypes, extension) || filename.length > 240
      || /[<>:"/\\|?*\x00-\x1f]/.test(filename)
      || !(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > maxExportBytes) {
    throw new Error('The export is invalid or exceeds the desktop export limit.');
  }
  if (extension === 'pdf' && Buffer.from(bytes.subarray(0, 5)).toString('ascii') !== '%PDF-') {
    throw new Error('The edited file is not a PDF.');
  }
  if (saving) throw new Error('An export dialog is already open.');
  saving = true;
  try {
    const result = await dialog.showSaveDialog(window, {
      title: extension === 'pdf' ? 'Save edited PDF' : 'Save CocoaPDF export',
      defaultPath: path.join(app.getPath('downloads'), filename),
      filters: [{ name: exportTypes[extension], extensions: [extension] }],
      properties: ['createDirectory', 'showOverwriteConfirmation'],
    });
    if (result.canceled || !result.filePath) return false;
    const temporary = path.join(path.dirname(result.filePath), '.cocoapdf-' + randomUUID() + '.tmp');
    try {
      await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
      await rename(temporary, result.filePath);
    } finally {
      await rm(temporary, { force: true });
    }
    return true;
  } finally {
    saving = false;
  }
}

function registerBridge() {
  const command = engineCommand({ packaged: app.isPackaged, resources: process.resourcesPath, repository });
  const fonts = createFontLibrary({
    bundledDirectory: path.join(app.isPackaged ? process.resourcesPath : __dirname, 'fonts'),
  });
  let probePromise;
  ipcMain.handle('desktop:probe', (event) => {
    guardSender(event);
    probePromise ||= runEngine(command).catch((error) => {
      probePromise = undefined;
      throw error;
    });
    return probePromise;
  });
  ipcMain.handle('desktop:convert', async (event, id, bytes, options) => {
    guardSender(event);
    if (!validID(id) || controllers.has(id)) throw new Error('Invalid conversion request.');
    if (controllers.size >= 2) throw new Error('Two conversions are already running. Try again when one finishes.');
    const pdf = validatedPDF(bytes);
    const settings = conversionOptions(options);
    const controller = new AbortController();
    controllers.set(id, controller);
    try {
      return await runEngine(command, {
        pdf,
        options: settings,
        signal: controller.signal,
        progress(message) {
          if (!event.sender.isDestroyed()) event.sender.send('desktop:progress', id, message);
        },
      });
    } finally {
      controllers.delete(id);
    }
  });
  ipcMain.handle('desktop:cancel', (event, id) => {
    guardSender(event);
    if (!validID(id)) return false;
    const controller = controllers.get(id);
    controller?.abort();
    return controller !== undefined;
  });
  ipcMain.handle('desktop:sample', async (event, name) => {
    guardSender(event);
    if (!sampleNames.has(name)) throw new Error('Unknown CocoaPDF sample.');
    const file = app.isPackaged
      ? path.join(process.resourcesPath, 'samples', name + '.pdf')
      : path.join(repository, 'examples', 'cases', name, 'input.pdf');
    return new Uint8Array(await readFile(file));
  });
  ipcMain.handle('desktop:save', (event, filename, bytes) => {
    guardSender(event);
    return saveExport(filename, bytes);
  });
  ipcMain.handle('desktop:font-list', (event) => {
    guardSender(event);
    return fonts.listFonts();
  });
  ipcMain.handle('desktop:font-read', (event, id) => {
    guardSender(event);
    return fonts.readFont(id);
  });
  ipcMain.handle('desktop:font-coverage', (event, ids, text) => {
    guardSender(event);
    return fonts.findCoveringFont(ids, text);
  });
  ipcMain.handle('desktop:copy', (event, text) => {
    guardSender(event);
    if (typeof text !== 'string' || text.length > 16 * 1024 * 1024) {
      throw new Error('The selection is too large for the clipboard.');
    }
    clipboard.writeText(text);
    return true;
  });
}

async function createWindow() {
  window = new BrowserWindow({
    title: 'CocoaPDF',
    width: 1440,
    height: 920,
    minWidth: 700,
    minHeight: 520,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#F5F3F0',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-redirect', (event) => event.preventDefault());
  contents.on('will-attach-webview', (event) => event.preventDefault());
  contents.on('will-prevent-unload', (event) => {
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning',
      title: 'Unsaved PDF edits',
      message: 'Close CocoaPDF and discard unsaved PDF edits?',
      buttons: ['Keep editing', 'Discard edits'],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice === 1) event.preventDefault();
  });
  window.on('closed', () => {
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
    window = undefined;
  });
  await window.loadURL(ENTRY_URL);
  if (!smoke) window.show();
  else {
    await smokeTest(window);
    app.exit(0);
  }
}

function fatal(error) {
  console.error(error);
  if (!smoke) dialog.showErrorBox('CocoaPDF could not start', error.message);
  app.exit(1);
}

app.whenReady().then(async () => {
  const appSession = session.defaultSession;
  appSession.protocol.handle(SCHEME, resourceHandler({
    renderer: path.join(__dirname, 'renderer'),
    pdfjs: path.dirname(require.resolve('pdfjs-dist/package.json')),
    dompurify: path.dirname(require.resolve('dompurify')),
    pdfLib: path.join(__dirname, 'node_modules', '@cantoo', 'pdf-lib', 'dist'),
    fontkit: path.join(__dirname, 'node_modules', '@cantoo', 'fontkit', 'dist'),
  }));
  appSession.webRequest.onBeforeRequest({
    urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'file://*/*'],
  }, (_details, done) => done({ cancel: true }));
  appSession.setPermissionRequestHandler((_contents, _permission, done) => done(false));
  appSession.setPermissionCheckHandler(() => false);
  appSession.on('will-download', (event) => event.preventDefault());
  registerBridge();
  await createWindow();
  app.on('activate', () => {
    if (!window) createWindow().catch(fatal);
  });
}).catch(fatal);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
