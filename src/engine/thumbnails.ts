import { ensurePdfWorker } from '../lib/pdfWorker';
import type { PageItem, SourceFile } from './types';

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID()}`;
}

async function renderImageThumbnail(
  bytes: Uint8Array,
  mimeType: string,
): Promise<{ thumbnailUrl: string; width: number; height: number }> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mimeType || 'image/png' });
  const bitmap = await createImageBitmap(blob);
  try {
    const targetWidth = 260;
    const scale = Math.min(1, targetWidth / bitmap.width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    }
    return {
      thumbnailUrl: canvas.toDataURL('image/jpeg', 0.8),
      width: bitmap.width,
      height: bitmap.height,
    };
  } finally {
    bitmap.close();
  }
}

export async function loadInputFiles(
  files: File[],
): Promise<{ sources: SourceFile[]; pages: PageItem[] }> {
  const pdfjs = ensurePdfWorker();
  const sources: SourceFile[] = [];
  const pages: PageItem[] = [];

  for (const file of files) {
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const isPdf =
      file.type === 'application/pdf' ||
      file.name.toLowerCase().endsWith('.pdf');
    const isImage =
      file.type.startsWith('image/') ||
      /\.(jpe?g|png|webp)$/i.test(file.name);

    if (!isPdf && !isImage) {
      continue;
    }

    const sourceId = makeId('src');

    if (isPdf) {
      const loadingTask = pdfjs.getDocument({ data: bytes.slice() });
      const pdfDoc = await loadingTask.promise;
      try {
        sources.push({
          id: sourceId,
          name: file.name,
          bytes,
          mimeType: 'application/pdf',
          kind: 'pdf',
          pageCount: pdfDoc.numPages,
        });

        for (let i = 0; i < pdfDoc.numPages; i++) {
          const page = await pdfDoc.getPage(i + 1);
          const baseViewport = page.getViewport({ scale: 1 });
          const thumbScale = Math.min(1, 260 / baseViewport.width);
          const viewport = page.getViewport({ scale: thumbScale });

          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(viewport.width));
          canvas.height = Math.max(1, Math.round(viewport.height));
          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            await page.render({ canvas, canvasContext: ctx, viewport }).promise;
          }

          pages.push({
            id: makeId('pg'),
            sourceFileId: sourceId,
            sourceFileName: file.name,
            pageIndex: i,
            rotation: 0,
            thumbnailUrl: canvas.toDataURL('image/jpeg', 0.8),
            width: baseViewport.width,
            height: baseViewport.height,
            kind: 'pdf',
          });
        }
      } finally {
        await pdfDoc.destroy();
      }
    } else {
      const thumb = await renderImageThumbnail(bytes, file.type);
      sources.push({
        id: sourceId,
        name: file.name,
        bytes,
        mimeType: file.type || 'image/png',
        kind: 'image',
        pageCount: 1,
      });
      pages.push({
        id: makeId('pg'),
        sourceFileId: sourceId,
        sourceFileName: file.name,
        pageIndex: 0,
        rotation: 0,
        thumbnailUrl: thumb.thumbnailUrl,
        width: thumb.width,
        height: thumb.height,
        kind: 'image',
      });
    }
  }

  return { sources, pages };
}
