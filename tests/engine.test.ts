import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { scrubMetadata } from '../src/engine/metadata';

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
    const saved = await doc.save({ updateMetadata: false });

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
