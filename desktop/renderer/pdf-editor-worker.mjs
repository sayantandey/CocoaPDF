import * as pdfLib from '/vendor/pdf-lib/pdf-lib.esm.min.mjs';
import { inspectEditablePdf, PdfEditError, writeEditedPdf } from './pdf-edit-model.mjs';

let source;

self.onmessage = async ({ data }) => {
  const { id, type, bytes, draft } = data;
  try {
    if (type === 'inspect') {
      source = bytes;
      const details = await inspectEditablePdf(pdfLib, source);
      self.postMessage({ id, details });
    } else if (type === 'edit' && source) {
      const output = await writeEditedPdf(pdfLib, source, draft);
      self.postMessage({ id, bytes: output }, [output.buffer]);
    }
  } catch (error) {
    const message = error instanceof PdfEditError
      ? error.message
      : 'CocoaPDF could not save this edit. Your original file and previous edits are still available.';
    self.postMessage({ id, error: message });
  }
};
