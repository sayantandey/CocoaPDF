import * as pdfLib from '/vendor/pdf-lib/pdf-lib.esm.min.mjs';
import { createEditablePdfInspector, MAX_EDIT_FONTS, PdfEditError, writeEditedPdf } from './pdf-edit-model.mjs';
import { PdfTextEditError } from './pdf-text-edit.mjs';
import { PdfShapeError } from './pdf-shaped-text.mjs';
import { PdfVisualError } from './pdf-visual-edit.mjs';
import { PdfImageEditError } from './pdf-image-edit.mjs';
import { PdfFieldError } from './pdf-form-edit.mjs';

let source;
let inspector;

async function fontOptions(list) {
  if (!list?.length) return undefined;
  if (!Array.isArray(list) || list.length > MAX_EDIT_FONTS) throw new PdfEditError('Choose up to four fallback fonts per PDF.');
  const { default: fontkit } = await import('/vendor/fontkit/fontkit.mjs');
  return { fontkit, fonts: new Map(list.map((entry) => [entry.id, entry])) };
}

self.onmessage = async ({ data }) => {
  const { id, type, bytes, draft, page, fonts, images } = data;
  try {
    if (type === 'inspect') {
      inspector = await createEditablePdfInspector(pdfLib, bytes);
      source = bytes;
      self.postMessage({ id, details: { count: inspector.count } });
    } else if (type === 'page-text' && inspector) {
      const details = await inspector.inspectPage(page);
      self.postMessage({ id, details });
    } else if (type === 'edit' && source) {
      const fits = [];
      const output = await writeEditedPdf(pdfLib, source, draft, { ...await fontOptions(fonts), images, fits });
      self.postMessage({ id, bytes: output, fits }, [output.buffer]);
    } else {
      throw new PdfEditError('Open the PDF before requesting an edit.');
    }
  } catch (error) {
    const expected = [PdfEditError, PdfTextEditError, PdfImageEditError, PdfShapeError, PdfVisualError, PdfFieldError]
      .some((type) => error instanceof type);
    const message = expected
      ? error.message
      : 'CocoaPDF could not save this edit. Your original file and previous edits are still available.';
    self.postMessage({ id, error: message, code: expected ? error.code : undefined, missing: expected ? error.missing : undefined });
  }
};
