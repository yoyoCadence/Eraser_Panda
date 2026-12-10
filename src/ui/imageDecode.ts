import type { ImageDecoder, PixelCodec, Pixels } from '../core/image';
import { openForPreview } from '../formats/pdf/render';
import { recognizeImage } from '../ocr';

/** Decode JPEG / PNG / GIF / WebP / BMP with the browser, downscaled to at most 256 px (enough for hashing + thumbs). */
export const browserDecode: ImageDecoder = async (bytes, mime) => {
  try {
    const bmp = await createImageBitmap(new Blob([bytes as BlobPart], { type: mime }));
    return bitmapPixels(bmp);
  } catch {
    return null;
  }
};

export function bitmapPixels(bmp: ImageBitmap, max = 256): Pixels | null {
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * s));
  const h = Math.max(1, Math.round(bmp.height * s));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const g = canvas.getContext('2d');
  if (!g) return null;
  g.drawImage(bmp, 0, 0, w, h);
  return { w, h, data: g.getImageData(0, 0, w, h).data };
}

const MAX_PIXELS = 60_000_000;

function canvasOf(w: number, h: number): CanvasRenderingContext2D | null {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c.getContext('2d', { willReadFrequently: true });
}

/**
 * Codecs for erasing pixels of scanned images. Everything runs in this page: the image bytes never leave the
 * browser (no network: the page's CSP forbids it anyway).
 */
export const browserPixels: PixelCodec = {
  /** Full-resolution decode, raw pixel values (no EXIF rotation, no colour management — PDF images have neither). */
  async decode(bytes, mime) {
    try {
      const blob = new Blob([bytes as BlobPart], { type: mime });
      let bmp: ImageBitmap;
      try {
        bmp = await createImageBitmap(blob, { imageOrientation: 'none', colorSpaceConversion: 'none', premultiplyAlpha: 'none' } as ImageBitmapOptions);
      } catch {
        bmp = await createImageBitmap(blob);
      }
      if (bmp.width * bmp.height > MAX_PIXELS) return null;
      const g = canvasOf(bmp.width, bmp.height);
      if (!g) return null;
      g.drawImage(bmp, 0, 0);
      return { w: bmp.width, h: bmp.height, data: g.getImageData(0, 0, bmp.width, bmp.height).data };
    } catch {
      return null;
    }
  },

  /** pdf.js decodes every image format PDFs use (CCITT G4, JBIG2, JPEG 2000 …); render a one-image page 1:1. */
  async renderPdf(pdf, w, h, opaque = true) {
    if (w * h > MAX_PIXELS) return null;
    const opened = await openForPreview(pdf);
    try {
      const page = await opened.doc.getPage(1);
      const viewport = page.getViewport({ scale: 1 });
      const g = canvasOf(w, h);
      if (!g) return null;
      // An image pdf.js cannot decode is silently skipped. Have pdf.js paint the page a colour no scan contains
      // (its own `background` fill — a fill done before render() would be painted over with white): if any of it
      // is still visible afterwards, the image did not cover the page → "cannot decode", never "blank" (a blank
      // result would erase the whole scan).
      g.imageSmoothingEnabled = false;
      await page.render({ canvas: g.canvas, canvasContext: g, viewport, background: opaque ? 'rgb(255,0,254)' : '#ffffff' }).promise;
      const data = g.getImageData(0, 0, w, h).data;
      if (opaque) {
        let left = 0;
        for (let i = 0; i < data.length; i += 4) if (data[i] === 255 && data[i + 1] === 0 && data[i + 2] === 254) left++;
        if (left > w * h * 0.001) return null;
      } else {
        let painted = 0;
        for (let i = 0; i < data.length && !painted; i += 4) if (data[i]! < 128) painted++;
        if (!painted) return null; // a stencil mask that paints nothing: most likely not decoded
      }
      return { w, h, data };
    } catch {
      return null;
    } finally {
      await opened.destroy();
    }
  },

  async encodeJpeg(p, quality) {
    const g = canvasOf(p.w, p.h);
    if (!g) return null;
    g.putImageData(new ImageData(new Uint8ClampedArray(p.data), p.w, p.h), 0, 0);
    const blob = await new Promise<Blob | null>((r) => g.canvas.toBlob(r, 'image/jpeg', quality));
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  },
};

/** Encode page pixels as PNG for the local OCR worker. */
export async function recognizeScanImage(p: Pixels) {
  const g = canvasOf(p.w, p.h);
  if (!g) throw new Error('Could not create an OCR canvas');
  g.putImageData(new ImageData(new Uint8ClampedArray(p.data), p.w, p.h), 0, 0);
  const blob = await new Promise<Blob | null>((r) => g.canvas.toBlob(r, 'image/png'));
  if (!blob) throw new Error('Could not encode the scan image for OCR');
  return recognizeImage(new Uint8Array(await blob.arrayBuffer()), 'image/png');
}
