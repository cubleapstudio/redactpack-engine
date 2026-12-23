# RedactPack Engine (Public Audit Repository)

[![Engine Security & Privacy Tests](https://github.com/cubleapstudio/redactpack-engine/actions/workflows/test.yml/badge.svg)](https://github.com/cubleapstudio/redactpack-engine/actions/workflows/test.yml)

The pure TypeScript, client-side PDF processing engine powering **[RedactPack](https://redactpack.cubleap-studio.workers.dev/)** by **CubLeap Studio**.

This repository is intentionally public so anyone—users, security reviewers, and AI agents—can inspect the exact code that touches your PDFs and verify that **zero file bytes are ever uploaded**.

---

## Security & Privacy Guarantees (Auditable Here)

- **Zero network calls:** None of the files in `src/engine/` or `src/lib/pdfWorker.ts` call `fetch()`, `XMLHttpRequest`, `sendBeacon()`, or reference external URLs.
- **Local PDF worker only (`src/lib/pdfWorker.ts`):** `pdfjs-dist/build/pdf.worker.min.mjs` is bundled locally via Vite `?url`—never loaded from a CDN.
- **True pixel-burn redaction (`src/engine/redactor.ts`):** Pages are rendered at 150 DPI onto an HTML5 `<canvas>`, solid `#000000` rectangles are painted directly into the pixel buffer, and a brand-new PDF is rebuilt from the rasterized images with zero selectable text layer remaining.
- **Metadata scrubbing (`src/engine/metadata.ts`):** Clears `Title`, `Author`, `Subject`, `Keywords`, `Producer`, `Creator`, and resets creation/modification timestamps to epoch.
- **Target-size compression (`src/engine/portalPacker.ts`):** 5-step binary search scaling DPI (`72–150`) and JPEG quality (`0.40–0.85`) to fit safely under 95% of your chosen size limit (`500 KB`, `1 MB`, `2 MB`, `5 MB`).

## Files

| File | Purpose |
| :--- | :--- |
| `src/engine/mergeSplit.ts` | Merge PDFs and JPG/PNG/WebP images, reorder, rotate, delete pages (`pdf-lib`) |
| `src/engine/portalPacker.ts` | 5-step DPI / JPEG quality binary search for target KB limits |
| `src/engine/redactor.ts` | `pdfjs-dist` text-box PII detection + 150 DPI pixel-burn rasterized export |
| `src/engine/metadata.ts` | Strip hidden PDF metadata and timestamps |
| `src/engine/thumbnails.ts` | Render local page previews in browser memory |
| `src/engine/types.ts` | Shared TypeScript types |
| `src/lib/pdfWorker.ts` | Locally bundled `pdfjs-dist` worker loader (no CDN) |

## Verify Zero Network Calls Yourself

```bash
grep -rnE "fetch\(|XMLHttpRequest|axios|sendBeacon|http://|https://" src/
```

## Commercial App & Support

- **Live App:** https://redactpack.cubleap-studio.workers.dev/
- **Issues & Feedback:** Open an issue in this repository or email `cubleap.studio@gmail.com`

*Note: The UI shell and commercial licensing integration remain private; this repository contains the complete PDF processing engine under the MIT License.*
