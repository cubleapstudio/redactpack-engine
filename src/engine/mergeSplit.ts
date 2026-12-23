import { PDFDocument, degrees } from 'pdf-lib';
import { scrubMetadata } from './metadata';
import type { PageItem, SourceFile } from './types';

async function imageBytesToPngOrJpeg(
  bytes: Uint8Array,
  mimeType: string,
): Promise<{ bytes: Uint8Array; format: 'jpg' | 'png' }> {
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') {
    return { bytes, format: 'jpg' };
  }
  if (mimeType === 'image/png') {
    return { bytes, format: 'png' };
  }
  // Convert WebP or other browser-supported formats to PNG via canvas
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mimeType || 'image/png' });
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(bitmap, 0, 0);
    }
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Canvas export failed'))), 'image/png');
    });
    return { bytes: new Uint8Array(await pngBlob.arrayBuffer()), format: 'png' };
  } finally {
    bitmap.close();
  }
}

/**
 * Merges, reorders, rotates, and converts mixed PDFs + images into a single PDF.
 */
export async function buildPdfFromPages(
  sources: Map<string, SourceFile>,
  pages: PageItem[],
  options: { scrub?: boolean } = {},
): Promise<Uint8Array> {
  const outDoc = await PDFDocument.create();
  const loadedPdfCache = new Map<string, PDFDocument>();

  for (const item of pages) {
    const src = sources.get(item.sourceFileId);
    if (!src) continue;

    if (item.kind === 'pdf') {
      let srcDoc = loadedPdfCache.get(src.id);
      if (!srcDoc) {
        srcDoc = await PDFDocument.load(src.bytes);
        loadedPdfCache.set(src.id, srcDoc);
      }
      const [copied] = await outDoc.copyPages(srcDoc, [item.pageIndex]);
      if (item.rotation !== 0) {
        const existing = copied.getRotation().angle;
        copied.setRotation(degrees((existing + item.rotation) % 360));
      }
      outDoc.addPage(copied);
    } else {
      const prepared = await imageBytesToPngOrJpeg(src.bytes, src.mimeType);
      const embedded =
        prepared.format === 'jpg'
          ? await outDoc.embedJpg(prepared.bytes)
          : await outDoc.embedPng(prepared.bytes);

      const page = outDoc.addPage([embedded.width, embedded.height]);
      page.drawImage(embedded, {
        x: 0,
        y: 0,
        width: embedded.width,
        height: embedded.height,
      });
      if (item.rotation !== 0) {
        page.setRotation(degrees(item.rotation));
      }
    }
  }

  if (options.scrub !== false) {
    scrubMetadata(outDoc);
    return outDoc.save({ updateMetadata: false });
  }

  return outDoc.save();
}
