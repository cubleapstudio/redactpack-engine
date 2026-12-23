import type { PDFDocument } from 'pdf-lib';

/**
 * Strips identifying document metadata (author, creator, producer, timestamps)
 * before exporting a PDF.
 */
export function scrubMetadata(doc: PDFDocument): void {
  doc.setTitle('');
  doc.setAuthor('');
  doc.setSubject('');
  doc.setKeywords([]);
  doc.setProducer('RedactPack Local Engine');
  doc.setCreator('RedactPack');
  const epoch = new Date(0);
  doc.setCreationDate(epoch);
  doc.setModificationDate(epoch);
}
