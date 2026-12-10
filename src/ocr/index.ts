import { createOcr } from './impl';
import type { OcrEngine, OcrImageLine } from './types';

let engine: OcrEngine | undefined;
let previous = Promise.resolve();

/** Start the worker on demand and share it across file selections, one recognition job at a time. */
export function recognizeImage(image: Uint8Array, mime: string): Promise<OcrImageLine[]> {
  const result = previous.then(async () => {
    const active = (engine ??= await createOcr());
    try {
      return await active.recognize(image, mime);
    } catch (error) {
      engine = undefined;
      await active.terminate().catch(() => {});
      throw error;
    }
  });
  previous = result.then(() => {}, () => {});
  return result;
}
