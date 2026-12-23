import { PDFDocument } from 'pdf-lib';
import { ensurePdfWorker } from '../lib/pdfWorker';
import { scrubMetadata } from './metadata';
import type { PageItem, SourceFile } from './types';

export type RedactionPresetId =
  | 'email'
  | 'phone'
  | 'ssn'
  | 'credit_card'
  | 'pan'
  | 'aadhaar';

export interface RedactionBox {
  id: string;
  pageId: string;
  /** Normalized coordinates (0..1) relative to displayed/rotated page dimensions */
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
  source: 'auto' | 'manual';
}

export const REDACTION_PRESETS: Array<{
  id: RedactionPresetId;
  label: string;
  regex: RegExp;
}> = [
  {
    id: 'email',
    label: 'Email',
    regex: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
  },
  {
    id: 'phone',
    label: 'Phone',
    regex: /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)?\d{3,4}[\s.-]?\d{4}/g,
  },
  {
    id: 'ssn',
    label: 'SSN',
    regex: /\b\d{3}-\d{2}-\d{4}\b/g,
  },
  {
    id: 'credit_card',
    label: 'Credit Card',
    regex: /\b(?:\d[ -]*?){13,16}\b/g,
  },
  {
    id: 'pan',
    label: 'PAN',
    regex: /\b[A-Z]{5}[0-9]{4}[A-Z]\b/g,
  },
  {
    id: 'aadhaar',
    label: 'Aadhaar',
    regex: /\b\d{4}\s?\d{4}\s?\d{4}\b/g,
  },
];

interface TextItemLike {
  str: string;
  transform: number[];
  width: number;
  height: number;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Scans PDF pages with pdfjs-dist `getTextContent()` and returns normalized
 * bounding boxes for matches of selected PII presets and custom keywords.
 */
export async function detectPiiBoxes(
  sources: Map<string, SourceFile>,
  pages: PageItem[],
  enabledPresets: RedactionPresetId[],
  customWords: string[],
): Promise<RedactionBox[]> {
  const pdfjs = ensurePdfWorker();
  const activePatterns: Array<{ label: string; regex: RegExp }> = [];

  for (const preset of REDACTION_PRESETS) {
    if (enabledPresets.includes(preset.id)) {
      activePatterns.push({
        label: preset.label,
        regex: new RegExp(preset.regex.source, preset.regex.flags),
      });
    }
  }

  for (const word of customWords) {
    const trimmed = word.trim();
    if (!trimmed) continue;
    activePatterns.push({
      label: `Custom: ${trimmed}`,
      regex: new RegExp(escapeRegExp(trimmed), 'gi'),
    });
  }

  if (activePatterns.length === 0) return [];

  const boxes: RedactionBox[] = [];
  const pdfCache = new Map<
    string,
    Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>
  >();

  try {
    for (const pageItem of pages) {
      if (pageItem.kind !== 'pdf') continue;
      const src = sources.get(pageItem.sourceFileId);
      if (!src) continue;

      let pdfDoc = pdfCache.get(src.id);
      if (!pdfDoc) {
        pdfDoc = await pdfjs.getDocument({ data: src.bytes.slice() }).promise;
        pdfCache.set(src.id, pdfDoc);
      }

      const page = await pdfDoc.getPage(pageItem.pageIndex + 1);
      const viewport = page.getViewport({ scale: 1, rotation: pageItem.rotation });
      const textContent = await page.getTextContent();

      for (const rawItem of textContent.items) {
        const item = rawItem as Partial<TextItemLike>;
        if (!item.str || !item.transform) continue;
        const text = item.str;

        for (const pattern of activePatterns) {
          pattern.regex.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = pattern.regex.exec(text)) !== null) {
            const matchText = match[0];
            if (!matchText) break;

            // Transform PDF text coordinates into viewport pixel space (scale=1)
            const tx = pdfjs.Util.transform(viewport.transform, item.transform);
            const fontHeight = Math.max(8, Math.hypot(tx[2], tx[3]) || item.height || 12);
            const totalWidth = Math.max(1, item.width || text.length * (fontHeight * 0.5));

            const startRatio = match.index / Math.max(1, text.length);
            const lenRatio = matchText.length / Math.max(1, text.length);

            const boxX = (tx[4] + totalWidth * startRatio) / viewport.width;
            const boxW = (totalWidth * lenRatio) / viewport.width;
            const boxH = (fontHeight * 1.25) / viewport.height;
            const boxY = (tx[5] - fontHeight * 1.05) / viewport.height;

            boxes.push({
              id: `red_${crypto.randomUUID()}`,
              pageId: pageItem.id,
              x: Math.max(0, Math.min(1, boxX - 0.004)),
              y: Math.max(0, Math.min(1, boxY)),
              width: Math.max(0.015, Math.min(1, boxW + 0.008)),
              height: Math.max(0.012, Math.min(1, boxH)),
              label: pattern.label,
              source: 'auto',
            });
          }
        }
      }
    }
    return boxes;
  } finally {
    for (const doc of pdfCache.values()) {
      await doc.destroy();
    }
  }
}

/**
 * Renders a single page at 150 DPI for interactive preview or final export,
 * burning any redaction boxes permanently into the canvas pixels.
 */
export async function renderPageWithRedactions(
  sources: Map<string, SourceFile>,
  pageItem: PageItem,
  boxes: RedactionBox[],
  dpi = 150,
  pdfCache?: Map<
    string,
    Awaited<ReturnType<ReturnType<typeof ensurePdfWorker>['getDocument']>['promise']>
  >,
): Promise<{ canvas: HTMLCanvasElement; ptWidth: number; ptHeight: number }> {
  const src = sources.get(pageItem.sourceFileId);
  if (!src) {
    throw new Error(`Missing source file for page ${pageItem.id}`);
  }

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not initialize 2D canvas context');

  let ptWidth = pageItem.width;
  let ptHeight = pageItem.height;

  if (pageItem.kind === 'pdf') {
    const pdfjs = ensurePdfWorker();
    let pdfDoc = pdfCache?.get(src.id);
    let ownDoc = false;
    if (!pdfDoc) {
      pdfDoc = await pdfjs.getDocument({ data: src.bytes.slice() }).promise;
      if (pdfCache) {
        pdfCache.set(src.id, pdfDoc);
      } else {
        ownDoc = true;
      }
    }
    try {
      const page = await pdfDoc.getPage(pageItem.pageIndex + 1);
      const scale = dpi / 72;
      const viewport = page.getViewport({ scale, rotation: pageItem.rotation });
      const baseViewport = page.getViewport({ scale: 1, rotation: pageItem.rotation });
      ptWidth = baseViewport.width;
      ptHeight = baseViewport.height;

      canvas.width = Math.max(1, Math.round(viewport.width));
      canvas.height = Math.max(1, Math.round(viewport.height));
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, canvasContext: ctx, viewport }).promise;
    } finally {
      if (ownDoc) {
        await pdfDoc.destroy();
      }
    }
  } else {
    const copy = new Uint8Array(src.bytes.byteLength);
    copy.set(src.bytes);
    const blob = new Blob([copy], { type: src.mimeType || 'image/png' });
    const bitmap = await createImageBitmap(blob);
    try {
      const rotated = pageItem.rotation === 90 || pageItem.rotation === 270;
      const targetScale = Math.min(1.5, dpi / 100);
      const w = Math.max(1, Math.round(bitmap.width * targetScale));
      const h = Math.max(1, Math.round(bitmap.height * targetScale));
      canvas.width = rotated ? h : w;
      canvas.height = rotated ? w : h;
      ptWidth = rotated ? bitmap.height : bitmap.width;
      ptHeight = rotated ? bitmap.width : bitmap.height;

      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.rotate((pageItem.rotation * Math.PI) / 180);
      ctx.drawImage(bitmap, -w / 2, -h / 2, w, h);
      ctx.restore();
    } finally {
      bitmap.close();
    }
  }

  // Burn solid black boxes directly into the pixel buffer
  ctx.fillStyle = '#000000';
  for (const box of boxes) {
    if (box.pageId !== pageItem.id) continue;
    ctx.fillRect(
      Math.round(box.x * canvas.width),
      Math.round(box.y * canvas.height),
      Math.max(2, Math.round(box.width * canvas.width)),
      Math.max(2, Math.round(box.height * canvas.height)),
    );
  }

  return { canvas, ptWidth, ptHeight };
}

/**
 * Exports a permanently redacted PDF by rasterizing every page with burned-in
 * black boxes (removing all selectable text) and scrubbing document metadata.
 */
export async function exportRedactedPdf(
  sources: Map<string, SourceFile>,
  pages: PageItem[],
  boxes: RedactionBox[],
): Promise<Uint8Array> {
  const pdfjs = ensurePdfWorker();
  const pdfCache = new Map<
    string,
    Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>
  >();
  const outDoc = await PDFDocument.create();

  try {
    for (const pageItem of pages) {
      const { canvas, ptWidth, ptHeight } = await renderPageWithRedactions(
        sources,
        pageItem,
        boxes,
        150,
        pdfCache,
      );

      const pngBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('Failed to encode redacted page'))),
          'image/png',
        );
      });
      const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
      // Explicitly release canvas backing memory (important for iOS Safari limits)
      canvas.width = 0;
      canvas.height = 0;
      const embedded = await outDoc.embedPng(pngBytes);
      const outPage = outDoc.addPage([ptWidth, ptHeight]);
      outPage.drawImage(embedded, { x: 0, y: 0, width: ptWidth, height: ptHeight });
    }

    scrubMetadata(outDoc);
    return outDoc.save({ updateMetadata: false });
  } finally {
    for (const doc of pdfCache.values()) {
      await doc.destroy();
    }
  }
}
