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

export interface RedactionPreset {
  id: RedactionPresetId;
  label: string;
  regex: RegExp;
  validate?: (match: string, lineText?: string, start?: number, end?: number) => boolean;
}

function hasAdjacentDigit(lineText: string | undefined, start: number | undefined, end: number | undefined): boolean {
  if (lineText === undefined || start === undefined || end === undefined) return false;
  const before = lineText.slice(0, start).replace(/[\s-]+$/, '');
  const after = lineText.slice(end).replace(/^[\s-]+/, '');
  return /\d$/.test(before) || /^\d/.test(after);
}

/**
 * Standard Luhn checksum validator to cut false positives on random digit runs
 * (like order/invoice IDs) while catching real Visa/Mastercard/Amex/RuPay numbers.
 */
export function isValidLuhn(input: string): boolean {
  const digits = input.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let doubleNext = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number(digits[i]);
    if (doubleNext) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    doubleNext = !doubleNext;
  }
  return sum % 10 === 0;
}

function countDigits(input: string): number {
  return input.replace(/\D/g, '').length;
}

export const REDACTION_PRESETS: RedactionPreset[] = [
  {
    id: 'email',
    label: 'Email',
    regex: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
  },
  {
    id: 'phone',
    label: 'Phone',
    regex: /(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?\d{3,4}[\s.-]?\d{4}/g,
    validate: (m, lineText, start, end) => {
      const len = countDigits(m);
      return len >= 10 && len <= 15 && !hasAdjacentDigit(lineText, start, end);
    },
  },
  {
    id: 'ssn',
    label: 'SSN',
    regex: /\b\d{3}[\s-]\d{2}[\s-]\d{4}\b/g,
    validate: (_m, lineText, start, end) => !hasAdjacentDigit(lineText, start, end),
  },
  {
    id: 'credit_card',
    label: 'Credit Card',
    regex: /\b(?:\d[ -]*?){13,19}\b/g,
    validate: (m, lineText, start, end) =>
      isValidLuhn(m) && !hasAdjacentDigit(lineText, start, end),
  },
  {
    id: 'pan',
    label: 'PAN',
    regex: /\b[A-Z]{5}[0-9]{4}[A-Z]\b/gi,
  },
  {
    id: 'aadhaar',
    label: 'Aadhaar',
    regex: /\b[2-9]\d{3}[\s-]?\d{4}[\s-]?\d{4}\b/g,
    validate: (m, lineText, start, end) =>
      countDigits(m) === 12 && !hasAdjacentDigit(lineText, start, end),
  },
];

export interface PositionedTextSpan {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface LineSegment {
  span: PositionedTextSpan;
  start: number;
  end: number;
}

export interface StitchedLine {
  text: string;
  baselineY: number;
  fontHeight: number;
  segments: LineSegment[];
}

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
 * Groups positioned PDF text spans that share the same visual baseline, sorts
 * them left-to-right, and stitches them into a single line string with exact
 * character-offset mappings back to each fragment's bounding box.
 *
 * This fixes missed detections when PDF generators split values like
 * Aadhaar ("2345" | "6789" | "0123"), SSN ("123" | "-" | "45" | "-" | "6789"),
 * or emails ("alex" | "@" | "example.com") across multiple TextItem spans.
 */
export function groupSpansIntoLines(spans: PositionedTextSpan[]): StitchedLine[] {
  const nonEmpty = spans.filter((s) => s.str.length > 0);
  if (nonEmpty.length === 0) return [];

  // Sort roughly top-to-bottom, then left-to-right
  const sorted = [...nonEmpty].sort((a, b) => {
    const dy = a.y - b.y;
    if (Math.abs(dy) > Math.max(a.height, b.height) * 0.45) return dy;
    return a.x - b.x;
  });

  const rows: PositionedTextSpan[][] = [];
  for (const span of sorted) {
    const lastRow = rows[rows.length - 1];
    if (!lastRow) {
      rows.push([span]);
      continue;
    }
    const avgY = lastRow.reduce((acc, s) => acc + s.y, 0) / lastRow.length;
    const avgH = lastRow.reduce((acc, s) => acc + s.height, 0) / lastRow.length;
    if (Math.abs(span.y - avgY) <= Math.max(4, avgH * 0.45)) {
      lastRow.push(span);
    } else {
      rows.push([span]);
    }
  }

  return rows.map((row) => {
    row.sort((a, b) => a.x - b.x);
    let text = '';
    const segments: LineSegment[] = [];
    const avgH = row.reduce((acc, s) => acc + s.height, 0) / row.length;
    const avgY = row.reduce((acc, s) => acc + s.y, 0) / row.length;

    for (let i = 0; i < row.length; i++) {
      const span = row[i];
      if (i > 0) {
        const prev = row[i - 1];
        const gap = span.x - (prev.x + prev.width);
        const endsWithSpace = /\s$/.test(text);
        const startsWithSpace = /^\s/.test(span.str);
        // Insert a separator space only when there's a visible gap between fragments
        if (!endsWithSpace && !startsWithSpace && gap > avgH * 0.16) {
          text += ' ';
        }
      }
      const start = text.length;
      text += span.str;
      segments.push({ span, start, end: text.length });
    }

    return { text, baselineY: avgY, fontHeight: avgH, segments };
  });
}

interface ActivePattern {
  label: string;
  regex: RegExp;
  validate?: (match: string, lineText?: string, start?: number, end?: number) => boolean;
}

/**
 * Estimates relative glyph width for proportional fonts (Helvetica/Arial)
 * so slicing a value out of a longer "Label: value" PDF span does not clip
 * leading or trailing characters.
 */
function charWidthWeight(ch: string): number {
  if (ch === ' ') return 0.45;
  if (/[iljt.,:;'|!()[\]-]/.test(ch)) return 0.48;
  if (/[MW@%#]/.test(ch)) return 1.35;
  if (/[A-Z]/.test(ch)) return 1.15;
  if (/[0-9]/.test(ch)) return 1.0;
  return 0.9;
}

function weightedFraction(str: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= str.length) return 1;
  let total = 0;
  let prefix = 0;
  for (let i = 0; i < str.length; i++) {
    const w = charWidthWeight(str[i]);
    total += w;
    if (i < index) prefix += w;
  }
  return total > 0 ? prefix / total : index / Math.max(1, str.length);
}

/**
 * Merges overlapping or nearly touching redaction boxes on the same line so
 * multi-group numbers (like credit cards) render as one clean solid bar.
 */
export function mergeAdjacentBoxes(boxes: RedactionBox[]): RedactionBox[] {
  if (boxes.length <= 1) return boxes;
  const sorted = [...boxes].sort((a, b) => {
    if (a.pageId !== b.pageId) return a.pageId.localeCompare(b.pageId);
    if (Math.abs(a.y - b.y) > 0.008) return a.y - b.y;
    return a.x - b.x;
  });

  const merged: RedactionBox[] = [];
  for (const box of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && prev.pageId === box.pageId) {
      const yOverlap =
        Math.min(prev.y + prev.height, box.y + box.height) - Math.max(prev.y, box.y);
      const minH = Math.min(prev.height, box.height);
      const xGap = box.x - (prev.x + prev.width);
      if (yOverlap >= minH * 0.5 && xGap <= 0.015) {
        const right = Math.max(prev.x + prev.width, box.x + box.width);
        const bottom = Math.max(prev.y + prev.height, box.y + box.height);
        prev.x = Math.min(prev.x, box.x);
        prev.y = Math.min(prev.y, box.y);
        prev.width = right - prev.x;
        prev.height = bottom - prev.y;
        if (!prev.label.includes(box.label)) {
          prev.label = `${prev.label}, ${box.label}`;
        }
        continue;
      }
    }
    merged.push({ ...box });
  }
  return merged;
}

/**
 * Matches patterns across stitched visual lines and returns normalized (0..1)
 * bounding boxes computed as the union of all overlapping text fragments,
 * with proportional-font weighting and generous edge bleed so no characters leak.
 */
export function findPiiBoxesInLines(
  lines: StitchedLine[],
  viewportWidth: number,
  viewportHeight: number,
  pageId: string,
  patterns: ActivePattern[],
): RedactionBox[] {
  const boxes: RedactionBox[] = [];
  const safeW = Math.max(1, viewportWidth);
  const safeH = Math.max(1, viewportHeight);

  for (const line of lines) {
    for (const pattern of patterns) {
      pattern.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.regex.exec(line.text)) !== null) {
        const matchText = match[0];
        if (!matchText) break;
        const matchStart = match.index;
        const matchEnd = matchStart + matchText.length;

        if (pattern.validate && !pattern.validate(matchText, line.text, matchStart, matchEnd)) {
          continue;
        }

        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;

        for (const seg of line.segments) {
          const overlapStart = Math.max(matchStart, seg.start);
          const overlapEnd = Math.min(matchEnd, seg.end);
          if (overlapStart >= overlapEnd) continue;

          const localStart = weightedFraction(seg.span.str, overlapStart - seg.start);
          const localEnd = weightedFraction(seg.span.str, overlapEnd - seg.start);

          const x1 = seg.span.x + seg.span.width * localStart;
          const x2 = seg.span.x + seg.span.width * localEnd;
          const y1 = seg.span.y - seg.span.height * 1.12;
          const y2 = seg.span.y + seg.span.height * 0.28;

          minX = Math.min(minX, x1);
          maxX = Math.max(maxX, x2);
          minY = Math.min(minY, y1);
          maxY = Math.max(maxY, y2);
        }

        if (!Number.isFinite(minX)) continue;

        const boxX = minX / safeW;
        const boxW = (maxX - minX) / safeW;
        const boxY = minY / safeH;
        const boxH = (maxY - minY) / safeH;
        const padLeft = 0.005;
        const padRight = 0.008;

        const x = Math.max(0, Math.min(1, boxX - padLeft));
        const right = Math.min(1, boxX + boxW + padRight);

        boxes.push({
          id: `red_${crypto.randomUUID()}`,
          pageId,
          x,
          y: Math.max(0, Math.min(1, boxY)),
          width: Math.max(0.015, right - x),
          height: Math.max(0.014, Math.min(1, boxH)),
          label: pattern.label,
          source: 'auto',
        });
      }
    }
  }

  return mergeAdjacentBoxes(boxes);
}

/**
 * Scans PDF pages with pdfjs-dist `getTextContent()`, stitches fragmented
 * spans on the same baseline, and returns normalized bounding boxes for
 * selected PII presets and custom keywords.
 */
export async function detectPiiBoxes(
  sources: Map<string, SourceFile>,
  pages: PageItem[],
  enabledPresets: RedactionPresetId[],
  customWords: string[],
): Promise<RedactionBox[]> {
  const pdfjs = ensurePdfWorker();
  const activePatterns: ActivePattern[] = [];

  for (const preset of REDACTION_PRESETS) {
    if (enabledPresets.includes(preset.id)) {
      activePatterns.push({
        label: preset.label,
        regex: new RegExp(preset.regex.source, preset.regex.flags),
        validate: preset.validate,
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

      const spans: PositionedTextSpan[] = [];
      for (const rawItem of textContent.items) {
        const item = rawItem as Partial<TextItemLike>;
        if (!item.str || !item.transform) continue;
        const tx = pdfjs.Util.transform(viewport.transform, item.transform);
        const fontHeight = Math.max(8, Math.hypot(tx[2], tx[3]) || item.height || 12);
        const width = Math.max(1, item.width || item.str.length * (fontHeight * 0.5));
        spans.push({
          str: item.str,
          x: tx[4],
          y: tx[5],
          width,
          height: fontHeight,
        });
      }

      const lines = groupSpansIntoLines(spans);
      boxes.push(
        ...findPiiBoxesInLines(
          lines,
          viewport.width,
          viewport.height,
          pageItem.id,
          activePatterns,
        ),
      );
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
    return outDoc.save();
  } finally {
    for (const doc of pdfCache.values()) {
      await doc.destroy();
    }
  }
}
