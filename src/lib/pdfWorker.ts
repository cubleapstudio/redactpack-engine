import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

let initialized = false;

/**
 * Configures pdfjs-dist to use the locally bundled worker (no CDN),
 * ensuring full offline PWA support and Manifest V3 compatibility.
 */
export function ensurePdfWorker(): typeof pdfjsLib {
  if (!initialized) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;
    initialized = true;
  }
  return pdfjsLib;
}
