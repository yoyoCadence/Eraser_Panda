import type { NormRect } from '../core/types';

/** One recognised word on a scanned page; `rect` is normalised to the page as displayed (0..1, origin top-left). */
export interface OcrWord {
  text: string;
  rect: NormRect;
  /** 0..100 */
  conf: number;
}

/** A line of words, in reading order. */
export interface OcrLine {
  words: OcrWord[];
}

/** OCR results of one document: page number → lines. Stored with the document so scans are reproducible. */
export type OcrPages = Record<number, OcrLine[]>;

/** Raw engine output for one image, in image pixel coordinates (row 0 at the top). */
export interface OcrImageLine {
  words: Array<{ text: string; conf: number; bbox: { x0: number; y0: number; x1: number; y1: number } }>;
}

export interface OcrEngine {
  /** Recognise an encoded image (PNG / JPEG). */
  recognize(image: Uint8Array, mime: string): Promise<OcrImageLine[]>;
  terminate(): Promise<void>;
}
