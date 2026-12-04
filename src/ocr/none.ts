import type { OcrEngine } from './types';

/** The standard edition has no OCR engine (and no WebAssembly permission in its CSP). */
export const OCR_AVAILABLE = false;
export async function createOcr(): Promise<OcrEngine | null> {
  return null;
}
