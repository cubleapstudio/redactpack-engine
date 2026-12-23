import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { scrubMetadata } from '../src/engine/metadata';

vi.mock('../src/lib/pdfWorker', () => ({
  ensurePdfWorker: () => {
    throw new Error('pdfjs-dist worker is browser-only');
  },
}));

import {
  findPiiBoxesInLines,
  groupSpansIntoLines,
  isValidLuhn,
  mergeAdjacentBoxes,
  REDACTION_PRESETS,
} from '../src/engine/redactor';

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectSourceFiles(full));
    } else if (full.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('RedactPack Engine — Security & Privacy Guarantees', () => {
  it('contains zero network calls or external URLs anywhere in src/', () => {
    const files = collectSourceFiles(join(process.cwd(), 'src'));
    expect(files.length).toBeGreaterThanOrEqual(7);

    const forbidden = /\b(fetch\(|XMLHttpRequest|axios|sendBeacon|WebSocket|https?:\/\/)/;
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, `Unexpected network reference in ${file}`).not.toMatch(forbidden);
    }
  });

  it('explicitly releases canvas backing memory in portalPacker and redactor', () => {
    const packer = readFileSync(join(process.cwd(), 'src/engine/portalPacker.ts'), 'utf8');
    const redactor = readFileSync(join(process.cwd(), 'src/engine/redactor.ts'), 'utf8');
    expect(packer).toContain('canvas.width = 0');
    expect(packer).toContain('canvas.height = 0');
    expect(redactor).toContain('canvas.width = 0');
    expect(redactor).toContain('canvas.height = 0');
  });
});

describe('scrubMetadata()', () => {
  it('strips author, title, subject, keywords, and timestamps after save & reload', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    doc.setTitle('Confidential Tax Return');
    doc.setAuthor('Jane Doe');
    doc.setSubject('2026 Filing');
    doc.setKeywords(['ssn', 'tax', 'private']);
    doc.setCreator('Secret Editor');
    doc.setProducer('Secret Producer');
    doc.setCreationDate(new Date('2026-06-15T12:00:00Z'));
    doc.setModificationDate(new Date('2026-06-16T12:00:00Z'));

    scrubMetadata(doc);
    const saved = await doc.save();

    const reloaded = await PDFDocument.load(saved, { updateMetadata: false });
    expect(reloaded.getTitle() ?? '').toBe('');
    expect(reloaded.getAuthor() ?? '').toBe('');
    expect(reloaded.getSubject() ?? '').toBe('');
    expect(reloaded.getKeywords() ?? '').toBe('');
    expect(reloaded.getCreator()).toBe('RedactPack');
    expect(reloaded.getProducer()).toBe('RedactPack Local Engine');
    expect(reloaded.getCreationDate()?.getTime()).toBe(0);
    expect(reloaded.getModificationDate()?.getTime()).toBe(0);
  });
});

describe('PII Detection — Multi-Span Stitching & Validation', () => {
  const byId = (id: string) => {
    const p = REDACTION_PRESETS.find((item) => item.id === id)!;
    return { label: p.label, regex: new RegExp(p.regex.source, p.regex.flags), validate: p.validate };
  };

  it('validates credit card numbers with Luhn checksum', () => {
    expect(isValidLuhn('4111 1111 1111 1111')).toBe(true);
    expect(isValidLuhn('4532015112830366')).toBe(true);
    expect(isValidLuhn('4111 1111 1111 1112')).toBe(false);
    expect(isValidLuhn('12345678901234')).toBe(false);
  });

  it('detects Aadhaar split across 3 separate PDF TextItem spans and builds one union box', () => {
    const lines = groupSpansIntoLines([
      { str: 'Aadhaar:', x: 40, y: 100, width: 55, height: 12 },
      { str: '2345', x: 102, y: 100.5, width: 28, height: 12 },
      { str: '6789', x: 136, y: 99.8, width: 28, height: 12 },
      { str: '0123', x: 170, y: 100.1, width: 28, height: 12 },
    ]);

    expect(lines).toHaveLength(1);
    const boxes = findPiiBoxesInLines(lines, 600, 800, 'pg_1', [byId('aadhaar')]);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].label).toBe('Aadhaar');
    // Union box must span from start of "2345" (~102/600) past end of "0123" (~198/600)
    expect(boxes[0].x).toBeLessThan(102 / 600);
    expect(boxes[0].x + boxes[0].width).toBeGreaterThan(198 / 600);
  });

  it('detects SSN and Email split across separate spans', () => {
    const lines = groupSpansIntoLines([
      { str: '123', x: 50, y: 120, width: 20, height: 12 },
      { str: '-', x: 70, y: 120, width: 5, height: 12 },
      { str: '45', x: 75, y: 120, width: 14, height: 12 },
      { str: '-', x: 89, y: 120, width: 5, height: 12 },
      { str: '6789', x: 94, y: 120, width: 28, height: 12 },
      { str: 'alex', x: 50, y: 160, width: 24, height: 12 },
      { str: '@', x: 74, y: 160, width: 10, height: 12 },
      { str: 'example.com', x: 84, y: 160, width: 68, height: 12 },
    ]);

    expect(lines).toHaveLength(2);
    const boxes = findPiiBoxesInLines(lines, 600, 800, 'pg_1', [byId('ssn'), byId('email')]);
    expect(boxes.map((b) => b.label).sort()).toEqual(['Email', 'SSN']);
  });

  it('detects PAN (case-insensitive) and rejects non-Luhn invoice numbers as credit cards', () => {
    const lines = groupSpansIntoLines([
      { str: 'PAN: abcde1234f', x: 40, y: 100, width: 120, height: 12 },
      { str: 'Card: 4111 1111 1111 1111', x: 40, y: 140, width: 160, height: 12 },
      { str: 'Inv: 9999 8888 7777 6666', x: 40, y: 180, width: 160, height: 12 },
    ]);

    const boxes = findPiiBoxesInLines(lines, 600, 800, 'pg_1', [byId('pan'), byId('credit_card')]);
    expect(boxes.filter((b) => b.label === 'PAN')).toHaveLength(1);
    expect(boxes.filter((b) => b.label === 'Credit Card')).toHaveLength(1);
  });

  it('matches phone numbers without falsely flagging short dates', () => {
    const lines = groupSpansIntoLines([
      { str: 'Date: 2026-12-23', x: 40, y: 100, width: 110, height: 12 },
      { str: 'Tel: +1 (555) 019-2834', x: 40, y: 140, width: 140, height: 12 },
    ]);

    const boxes = findPiiBoxesInLines(lines, 600, 800, 'pg_1', [byId('phone')]);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].label).toBe('Phone');
  });

  it('does NOT match Aadhaar inside 16-digit card or invoice numbers', () => {
    const lines = groupSpansIntoLines([
      { str: 'Invoice Ref: 9999 8888 7777 6666', x: 40, y: 100, width: 220, height: 12 },
      { str: 'Card: 4111 1111 1111 1111', x: 40, y: 130, width: 180, height: 12 },
      { str: 'Aadhaar: 2345 6789 0123', x: 40, y: 160, width: 150, height: 12 },
    ]);

    const boxes = findPiiBoxesInLines(lines, 600, 800, 'pg_1', [byId('aadhaar')]);
    expect(boxes).toHaveLength(1);
    expect(boxes[0].label).toBe('Aadhaar');
  });

  it('produces zero matches across ALL 6 presets on a non-Luhn 16-digit invoice ref', () => {
    const lines = groupSpansIntoLines([
      {
        str: 'Invoice Ref (non-card, should not match Luhn): 9999 8888 7777 6666',
        x: 40,
        y: 100,
        width: 360,
        height: 12,
      },
    ]);

    const allPresets = REDACTION_PRESETS.map((p) => ({
      label: p.label,
      regex: new RegExp(p.regex.source, p.regex.flags),
      validate: p.validate,
    }));
    const boxes = findPiiBoxesInLines(lines, 600, 800, 'pg_1', allPresets);
    expect(boxes).toHaveLength(0);
  });

  it('merges overlapping or nearly touching boxes on the same line', () => {
    const merged = mergeAdjacentBoxes([
      { id: '1', pageId: 'pg_1', x: 0.2, y: 0.3, width: 0.1, height: 0.02, label: 'Credit Card', source: 'auto' },
      { id: '2', pageId: 'pg_1', x: 0.31, y: 0.301, width: 0.1, height: 0.02, label: 'Credit Card', source: 'auto' },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].width).toBeCloseTo(0.21, 2);
  });
});
