import type { Pixels } from './image';

/**
 * Raster content of a Windows metafile (EMF / WMF).
 *
 * A logo pasted into Office is often stored as a metafile that only wraps a bitmap (EMR_STRETCHDIBITS,
 * META_STRETCHDIB …) or carries an EMF+ image with PNG / JPEG data. The largest bitmap found is enough to show a
 * thumbnail and to compare against uploaded logo samples; metafiles without one are drawn by `metafileVector`.
 */
export type MetafileRaster = { pixels: Pixels } | { bytes: Uint8Array; mime: 'image/png' | 'image/jpeg' };

const MAX_PIXELS = 4096 * 4096;

export function metafileRaster(bytes: Uint8Array): MetafileRaster | null {
  const found: Array<{ raster: MetafileRaster; area: number }> = [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const addDib = (start: number, bmiSize: number, bitsStart: number, bitsSize: number) => {
    const r = decodeDib(bytes, start, bmiSize, bitsStart, bitsSize);
    if (r) found.push(r);
  };
  if (isEmf(bytes, dv)) {
    let off = 0;
    for (let n = 0; off + 8 <= bytes.length && n < 1_000_000; n++) {
      const type = dv.getUint32(off, true);
      const size = dv.getUint32(off + 4, true);
      if (size < 8 || size % 4 !== 0 || off + size > bytes.length) break;
      // offsets of offBmiSrc / cbBmiSrc / offBitsSrc / cbBitsSrc inside the record
      // STRETCHDIBITS, SETDIBITSTODEVICE: 48; BITBLT, STRETCHBLT, MASKBLT, ALPHABLEND, TRANSPARENTBLT: 84
      const at = type === 81 || type === 80 ? 48 : [76, 77, 78, 114, 116].includes(type) ? 84 : -1;
      if (at > 0 && size >= at + 16) {
        const offBmi = dv.getUint32(off + at, true);
        const cbBmi = dv.getUint32(off + at + 4, true);
        const offBits = dv.getUint32(off + at + 8, true);
        const cbBits = dv.getUint32(off + at + 12, true);
        if (cbBmi && cbBits && offBmi + cbBmi <= size && offBits + cbBits <= size) addDib(off + offBmi, cbBmi, off + offBits, cbBits);
      }
      if (type === 14) break; // EMR_EOF
      off += size;
    }
  } else {
    let off = dv.byteLength >= 22 && dv.getUint32(0, true) === 0x9ac6cdd7 ? 22 : 0; // placeable header
    if (off + 18 <= bytes.length && (dv.getUint16(off, true) === 1 || dv.getUint16(off, true) === 2) && dv.getUint16(off + 2, true) === 9) {
      off += 18;
      for (let n = 0; off + 6 <= bytes.length && n < 1_000_000; n++) {
        const words = dv.getUint32(off, true);
        const fn = dv.getUint16(off + 4, true);
        const size = words * 2;
        if (size < 6 || off + size > bytes.length) break;
        if (fn === 0) break; // META_EOF
        // where the device-independent bitmap starts inside the record
        const at = fn === 0x0f43 ? 28 : fn === 0x0b41 ? 26 : fn === 0x0940 ? 22 : -1; // STRETCHDIB, DIBSTRETCHBLT, DIBBITBLT
        if (at > 0 && size > at + 40) addDib(off + at, -1, -1, size - at);
        off += size;
      }
    }
  }
  // EMF+ images (and anything else) may carry whole PNG / JPEG files
  for (const e of embeddedImages(bytes)) found.push(e);
  if (!found.length) return null;
  found.sort((a, b) => b.area - a.area);
  return found[0]!.raster;
}

function isEmf(bytes: Uint8Array, dv: DataView): boolean {
  return bytes.length >= 88 && dv.getUint32(0, true) === 1 && dv.getUint32(40, true) === 0x464d4520; // ' EMF'
}

/**
 * Decode a DIB: a BITMAPINFO at `start` (size `bmiSize`, or -1 when the bits follow the header and palette directly)
 * and its pixel data.
 */
function decodeDib(bytes: Uint8Array, start: number, bmiSize: number, bitsStart: number, bitsSize: number): { raster: MetafileRaster; area: number } | null {
  if (start + 40 > bytes.length) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const hdr = dv.getUint32(start, true);
  if (hdr !== 40 && hdr !== 52 && hdr !== 56 && hdr !== 108 && hdr !== 124) return null;
  const w = dv.getInt32(start + 4, true);
  const rawH = dv.getInt32(start + 8, true);
  const bpp = dv.getUint16(start + 14, true);
  const compression = dv.getUint32(start + 16, true);
  const sizeImage = dv.getUint32(start + 20, true);
  const clrUsed = dv.getUint32(start + 32, true);
  const h = Math.abs(rawH);
  if (w <= 0 || h <= 0 || w * h > MAX_PIXELS) return null;
  const masks = hdr === 40 && compression === 3 ? 12 : 0;
  const paletteCount = bpp <= 8 ? clrUsed || 1 << bpp : 0;
  const paletteStart = start + hdr + masks;
  if (bmiSize < 0) {
    bitsStart = paletteStart + paletteCount * 4;
    bitsSize = bytes.length - bitsStart;
  }
  if (bitsStart < 0 || bitsStart >= bytes.length) return null;
  const bits = bytes.subarray(bitsStart, Math.min(bytes.length, bitsStart + bitsSize));

  if (compression === 4 || compression === 5) {
    const data = bits.subarray(0, sizeImage || bits.length);
    return { raster: { bytes: data, mime: compression === 5 ? 'image/png' : 'image/jpeg' }, area: w * h };
  }
  if (compression !== 0 && !(compression === 3 && (bpp === 32 || bpp === 16))) return null;
  if (![1, 4, 8, 24, 32].includes(bpp)) return null;
  const stride = ((w * bpp + 31) >> 5) * 4;
  if (bits.length < stride * h) return null;
  const palette: number[] = [];
  for (let i = 0; i < paletteCount; i++) {
    const p = paletteStart + i * 4;
    if (p + 3 >= bytes.length) return null;
    palette.push((bytes[p + 2]! << 16) | (bytes[p + 1]! << 8) | bytes[p]!);
  }
  const data = new Uint8ClampedArray(w * h * 4);
  let anyAlpha = false;
  for (let y = 0; y < h; y++) {
    const row = rawH > 0 ? h - 1 - y : y; // bottom-up unless the height is negative
    const src = row * stride;
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      let r: number, g: number, b: number, a = 255;
      if (bpp >= 24) {
        const p = src + x * (bpp / 8);
        b = bits[p]!;
        g = bits[p + 1]!;
        r = bits[p + 2]!;
        if (bpp === 32) {
          a = bits[p + 3]!;
          if (a) anyAlpha = true;
        }
      } else {
        const bit = x * bpp;
        const byte = bits[src + (bit >> 3)]!;
        const idx = (byte >> (8 - bpp - (bit & 7))) & ((1 << bpp) - 1);
        const c = palette[idx] ?? 0;
        r = c >> 16;
        g = (c >> 8) & 0xff;
        b = c & 0xff;
      }
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = a;
    }
  }
  // 32-bit DIBs in metafiles usually leave the alpha byte at 0: treat that as opaque
  if (bpp === 32 && !anyAlpha) for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { raster: { pixels: { w, h, data } }, area: w * h };
}

/** Whole PNG and JPEG files stored inside the metafile (EMF+ images, BI_PNG bitmaps that were not found above). */
function embeddedImages(bytes: Uint8Array): Array<{ raster: MetafileRaster; area: number }> {
  const out: Array<{ raster: MetafileRaster; area: number }> = [];
  for (let i = 0; i + 8 < bytes.length; i++) {
    if (bytes[i] === 0x89 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x4e && bytes[i + 3] === 0x47 && bytes[i + 4] === 0x0d && bytes[i + 5] === 0x0a) {
      const end = indexOf(bytes, [0x49, 0x45, 0x4e, 0x44], i + 8); // IEND
      if (end < 0) break;
      const png = bytes.subarray(i, end + 8);
      const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
      const area = png.length >= 24 ? dv.getUint32(16) * dv.getUint32(20) : 0;
      out.push({ raster: { bytes: png, mime: 'image/png' }, area });
      i = end + 7;
    } else if (bytes[i] === 0xff && bytes[i + 1] === 0xd8 && bytes[i + 2] === 0xff) {
      const end = indexOf(bytes, [0xff, 0xd9], i + 3);
      if (end < 0) break;
      const jpg = bytes.subarray(i, end + 2);
      out.push({ raster: { bytes: jpg, mime: 'image/jpeg' }, area: jpegArea(jpg) });
      i = end + 1;
    }
  }
  return out;
}

function indexOf(b: Uint8Array, pat: number[], from: number): number {
  outer: for (let i = from; i + pat.length <= b.length; i++) {
    for (let j = 0; j < pat.length; j++) if (b[i + j] !== pat[j]) continue outer;
    return i;
  }
  return -1;
}

/** Image size from a JPEG's SOF marker (0 when not found). */
function jpegArea(b: Uint8Array): number {
  let i = 2;
  while (i + 9 < b.length && b[i] === 0xff) {
    const marker = b[i + 1]!;
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return ((b[i + 5]! << 8) | b[i + 6]!) * ((b[i + 7]! << 8) | b[i + 8]!);
    i += 2 + len;
  }
  return 0;
}
