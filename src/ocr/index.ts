/** OCR entry point: the real engine in the OCR edition, nothing in the standard edition (see vite.config.ts). */
export { OCR_AVAILABLE, createOcr } from '@ocr-impl';
export type { OcrEngine, OcrImageLine, OcrLine, OcrPages, OcrWord } from './types';
