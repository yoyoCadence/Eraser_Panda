/**
 * OCR edition only (vite --mode ocr aliases '@ocr-impl' to this file). Tesseract.js runs in a Web Worker, entirely
 * offline: its engine (JavaScript with the WebAssembly embedded), its worker script and the English + Traditional
 * Chinese models are all inlined in the page and handed over as blob: URLs / bytes — nothing is fetched. The page's
 * CSP adds exactly one permission for this edition: 'wasm-unsafe-eval' (WebAssembly); connect-src stays 'none'.
 */
import { createWorker } from 'tesseract.js';
import workerCode from 'tesseract.js/dist/worker.min.js?raw';
import coreCode from 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js?raw';
import engUrl from '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url';
import zhUrl from '@tesseract.js-data/chi_tra/4.0.0_best_int/chi_tra.traineddata.gz?url';
import type { OcrEngine, OcrImageLine } from './types';
import { patchTesseractWorker } from './workerPatch';

export const OCR_AVAILABLE = true;

/** Bytes of an inlined asset (a data: URL — decoded here, never fetched: the CSP forbids fetch). */
function dataUrlBytes(url: string): Uint8Array {
  const b64 = url.slice(url.indexOf(',') + 1);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

interface TessWord {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

export async function createOcr(): Promise<OcrEngine | null> {
  // The engine is defined first, so the worker never tries to load it from a URL. Tesseract prints a harmless
  // "Parameter not found" warning per legacy-engine setting the LSTM models do not carry — filter exactly that.
  const quiet = `const __epErr = console.error.bind(console); console.error = (...a) => { if (typeof a[0] === 'string' && a[0].startsWith('Warning: Parameter not found:')) return; __epErr(...a); };`;
  const source = `${quiet}\n${coreCode}\n;self.TesseractCore = TesseractCore;\n${patchTesseractWorker(workerCode)}`;
  const workerPath = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const worker = await createWorker(
    [
      { code: 'eng', data: dataUrlBytes(engUrl) },
      { code: 'chi_tra', data: dataUrlBytes(zhUrl) },
    ] as never,
    1, // LSTM only
    { workerPath, workerBlobURL: false, corePath: 'inlined.js', cacheMethod: 'none', logger: () => {} } as never,
  );
  return {
    async recognize(image, mime) {
      const { data } = (await worker.recognize(new Blob([image as BlobPart], { type: mime }), {}, { blocks: true })) as unknown as {
        data: { blocks: Array<{ paragraphs: Array<{ lines: Array<{ words: TessWord[] }> }> }> | null };
      };
      const lines: OcrImageLine[] = [];
      for (const b of data.blocks ?? [])
        for (const p of b.paragraphs)
          for (const l of p.lines) lines.push({ words: l.words.map((w) => ({ text: w.text, conf: w.confidence, bbox: w.bbox })) });
      return lines;
    },
    async terminate() {
      await worker.terminate();
      URL.revokeObjectURL(workerPath);
    },
  };
}
