/**
 * Tesseract.js runs in a Web Worker. The engine, worker script and English and Traditional Chinese models are
 * inlined and passed as blob URLs or bytes. CSP allows WebAssembly and blocks all connections.
 */
import { createWorker } from 'tesseract.js';
import workerCode from 'tesseract.js/dist/worker.min.js?raw';
import coreCode from 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js?raw';
import engUrl from '@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz?url';
import zhUrl from '@tesseract.js-data/chi_tra/4.0.0_best_int/chi_tra.traineddata.gz?url';
import type { OcrEngine, OcrImageLine } from './types';
import { patchTesseractWorker } from './workerPatch';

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

export async function createOcr(): Promise<OcrEngine> {
  // The engine is defined first, so the worker never tries to load it from a URL. Tesseract prints a harmless
  // "Parameter not found" warning per legacy-engine setting the LSTM models do not carry — filter exactly that.
  const quiet = `const __epErr = console.error.bind(console); console.error = (...a) => { if (typeof a[0] === 'string' && a[0].startsWith('Warning: Parameter not found:')) return; __epErr(...a); };`;
  const source = `${quiet}\n${coreCode}\n;self.TesseractCore = TesseractCore;\n${patchTesseractWorker(workerCode)}`;
  const workerPath = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  let rejectStartup!: (error: unknown) => void;
  const failed = new Promise<never>((_, reject) => { rejectStartup = reject; });
  const worker = await Promise.race([
    failed,
    createWorker(
      [
        { code: 'eng', data: dataUrlBytes(engUrl) },
        { code: 'chi_tra', data: dataUrlBytes(zhUrl) },
      ] as never,
      1, // LSTM only
      { workerPath, workerBlobURL: false, corePath: 'inlined.js', cacheMethod: 'none', errorHandler: rejectStartup } as never,
    ),
  ]).finally(() => URL.revokeObjectURL(workerPath));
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
    },
  };
}
