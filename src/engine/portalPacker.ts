import { PDFDocument } from 'pdf-lib';
import { ensurePdfWorker } from '../lib/pdfWorker';
import { scrubMetadata } from './metadata';
import type { PageItem, SourceFile } from './types';

export interface PackProgress {
  attempt: number;
  maxAttempts: number;
  dpi: number;
  quality: number;
  currentBytes: number;
}

export interface PackResult {
  bytes: Uint8Array;
  finalBytes: number;
  dpi: number;
  quality: number;
  hitTarget: boolean;
}

async function renderPageToJpegBytes(
  sources: Map<string, SourceFile>,
  item: PageItem,
  dpi: number,
  quality: number,
  pdfCache: Map<string, Awaited<ReturnType<ReturnType<typeof ensurePdfWorker>['getDocument']>['promise']>>,
): Promise<{ jpeg: Uint8Array; ptWidth: number; ptHeight: number }> {
  const src = sources.get(item.sourceFileId);
  if (!src) {
    throw new Error(`Missing source file for page ${item.id}`);
  }

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize 2D canvas context');
  }

  let ptWidth = item.width;
  let ptHeight = item.height;

  if (item.kind === 'pdf') {
    const pdfjs = ensurePdfWorker();
    let pdfDoc = pdfCache.get(src.id);
    if (!pdfDoc) {
      pdfDoc = await pdfjs.getDocument({ data: src.bytes.slice() }).promise;
      pdfCache.set(src.id, pdfDoc);
    }
    const page = await pdfDoc.getPage(item.pageIndex + 1);
    const scale = dpi / 72;
    const viewport = page.getViewport({ scale, rotation: item.rotation });
    const baseViewport = page.getViewport({ scale: 1, rotation: item.rotation });
    ptWidth = baseViewport.width;
    ptHeight = baseViewport.height;

    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvas, canvasContext: ctx, viewport }).promise;
  } else {
    const copy = new Uint8Array(src.bytes.byteLength);
    copy.set(src.bytes);
    const blob = new Blob([copy], { type: src.mimeType || 'image/png' });
    const bitmap = await createImageBitmap(blob);
    try {
      const targetScale = Math.min(1.5, dpi / 110);
      const w = Math.max(1, Math.round(bitmap.width * targetScale));
      const h = Math.max(1, Math.round(bitmap.height * targetScale));
      const rotated = item.rotation === 90 || item.rotation === 270;
      canvas.width = rotated ? h : w;
      canvas.height = rotated ? w : h;
      ptWidth = rotated ? bitmap.height : bitmap.width;
      ptHeight = rotated ? bitmap.width : bitmap.height;

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((item.rotation * Math.PI) / 180);
      ctx.drawImage(bitmap, -w / 2, -h / 2, w, h);
      ctx.restore();
    } finally {
      bitmap.close();
    }
  }

  const jpegBlob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('JPEG encoding failed'))),
      'image/jpeg',
      quality,
    );
  });

  // Explicitly release canvas backing memory (important for iOS Safari limits)
  const jpeg = new Uint8Array(await jpegBlob.arrayBuffer());
  canvas.width = 0;
  canvas.height = 0;

  return {
    jpeg,
    ptWidth,
    ptHeight,
  };
}

async function buildRasterPdf(
  sources: Map<string, SourceFile>,
  pages: PageItem[],
  dpi: number,
  quality: number,
  pdfCache: Map<string, Awaited<ReturnType<ReturnType<typeof ensurePdfWorker>['getDocument']>['promise']>>,
): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const item of pages) {
    const { jpeg, ptWidth, ptHeight } = await renderPageToJpegBytes(
      sources,
      item,
      dpi,
      quality,
      pdfCache,
    );
    const img = await doc.embedJpg(jpeg);
    const page = doc.addPage([ptWidth, ptHeight]);
    page.drawImage(img, { x: 0, y: 0, width: ptWidth, height: ptHeight });
  }
  scrubMetadata(doc);
  return doc.save({ updateMetadata: false });
}

/**
 * Compresses mixed PDFs and images to fit safely under 95% of `targetBytes`
 * using a 5-step binary search over DPI (72–150) and JPEG quality (0.40–0.85).
 */
export async function packPdfToTargetSize(
  sources: Map<string, SourceFile>,
  pages: PageItem[],
  targetBytes: number,
  onProgress?: (progress: PackProgress) => void,
): Promise<PackResult> {
  const safeLimit = Math.floor(targetBytes * 0.95);
  const maxAttempts = 5;
  const pdfCache = new Map<
    string,
    Awaited<ReturnType<ReturnType<typeof ensurePdfWorker>['getDocument']>['promise']>
  >();

  let low = 0;
  let high = 1;
  let bestUnder: PackResult | null = null;
  let smallestOverall: PackResult | null = null;

  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const t = attempt === 1 ? 0.75 : (low + high) / 2;
      const dpi = Math.round(72 + t * (150 - 72));
      const quality = Number((0.40 + t * (0.85 - 0.40)).toFixed(2));

      const bytes = await buildRasterPdf(sources, pages, dpi, quality, pdfCache);
      const current: PackResult = {
        bytes,
        finalBytes: bytes.byteLength,
        dpi,
        quality,
        hitTarget: bytes.byteLength <= safeLimit,
      };

      onProgress?.({
        attempt,
        maxAttempts,
        dpi,
        quality,
        currentBytes: bytes.byteLength,
      });

      if (!smallestOverall || current.finalBytes < smallestOverall.finalBytes) {
        smallestOverall = current;
      }

      if (current.finalBytes <= safeLimit) {
        bestUnder = current;
        low = t;
      } else {
        high = t;
      }
    }

    return bestUnder ?? smallestOverall!;
  } finally {
    for (const doc of pdfCache.values()) {
      await doc.destroy();
    }
  }
}
