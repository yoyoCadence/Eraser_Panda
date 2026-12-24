import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { logoHash, pngDecode, sameLogo, type Pixels } from '../src/core/image';
import { metafileRaster } from '../src/core/metafile';
import { describeMedia } from '../src/formats/ooxml/images';

const load = (name: string) => new Uint8Array(readFileSync(`tests/fixtures/${name}`));
const photo = pngDecode(load('photo.png'))!;

/** A minimal EMF: header, one EMR_STRETCHDIBITS with a 24-bit bottom-up DIB, EOF. */
function emfWith(p: Pixels, opts: { comment?: Uint8Array } = {}): Uint8Array {
  const stride = ((p.w * 24 + 31) >> 5) * 4;
  const bits = new Uint8Array(stride * p.h);
  for (let y = 0; y < p.h; y++)
    for (let x = 0; x < p.w; x++) {
      const s = (y * p.w + x) * 4;
      const d = (p.h - 1 - y) * stride + x * 3;
      bits[d] = p.data[s + 2]!;
      bits[d + 1] = p.data[s + 1]!;
      bits[d + 2] = p.data[s]!;
    }
  const header = new Uint8Array(108);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, 1, true);
  hv.setUint32(4, 108, true);
  hv.setUint32(40, 0x464d4520, true);
  const records: Uint8Array[] = [header];
  if (opts.comment) {
    const size = (12 + opts.comment.length + 3) & ~3;
    const c = new Uint8Array(size);
    const cv = new DataView(c.buffer);
    cv.setUint32(0, 70, true);
    cv.setUint32(4, size, true);
    cv.setUint32(8, opts.comment.length, true);
    c.set(opts.comment, 12);
    records.push(c);
  }
  const bmi = 40;
  const recSize = 80 + bmi + bits.length;
  const r = new Uint8Array(recSize);
  const rv = new DataView(r.buffer);
  rv.setUint32(0, 81, true);
  rv.setUint32(4, recSize, true);
  rv.setUint32(48, 80, true);
  rv.setUint32(52, bmi, true);
  rv.setUint32(56, 80 + bmi, true);
  rv.setUint32(60, bits.length, true);
  rv.setUint32(80, 40, true);
  rv.setInt32(84, p.w, true);
  rv.setInt32(88, p.h, true);
  rv.setUint16(92, 1, true);
  rv.setUint16(94, 24, true);
  r.set(bits, 80 + bmi);
  records.push(r);
  const eof = new Uint8Array(20);
  new DataView(eof.buffer).setUint32(0, 14, true);
  new DataView(eof.buffer).setUint32(4, 20, true);
  records.push(eof);
  const out = new Uint8Array(records.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of records) {
    out.set(x, o);
    o += x.length;
  }
  return out;
}

describe('metafileRaster', () => {
  it('decodes the bitmap of an EMF exactly', () => {
    const r = metafileRaster(emfWith(photo));
    expect(r && 'pixels' in r).toBe(true);
    if (!r || !('pixels' in r)) return;
    expect([r.pixels.w, r.pixels.h]).toEqual([photo.w, photo.h]);
    for (const i of [0, 4 * 37 + 1, photo.data.length - 4]) expect(r.pixels.data[i]).toBe(photo.data[i]);
    expect(r.pixels.data[3]).toBe(255);
  });

  it('reads the bitmap LibreOffice writes into EMF and WMF files, close enough to match the logo sample', () => {
    for (const name of ['photo.emf', 'photo.wmf']) {
      const r = metafileRaster(load(name));
      expect(r, name).not.toBeNull();
      const pixels = r && 'pixels' in r ? r.pixels : r ? pngDecode(r.bytes) : null;
      expect(pixels, name).not.toBeNull();
      expect(sameLogo(logoHash(photo), logoHash(pixels!)), name).toBe(true);
    }
  });

  it('prefers the larger of a bitmap and an embedded PNG', () => {
    const tiny: Pixels = { w: 2, h: 2, data: new Uint8ClampedArray(16).fill(200) };
    const r = metafileRaster(emfWith(tiny, { comment: load('photo.png') }));
    expect(r && 'bytes' in r && r.mime).toBe('image/png');
  });

  it('returns null for data that is not a metafile, or a metafile without bitmaps', () => {
    expect(metafileRaster(new Uint8Array(200))).toBeNull();
    const empty = emfWith({ w: 1, h: 1, data: new Uint8ClampedArray(4) }).slice(0, 108);
    expect(metafileRaster(empty)).toBeNull();
  });
});

describe('describeMedia with metafiles', () => {
  it('gives an EMF logo a thumbnail and a hash that matches the sample', async () => {
    const info = await describeMedia(emfWith(photo), 'word/media/image1.emf', { rules: [] });
    expect(info.thumb).toMatch(/^data:image\/png;base64,/);
    expect(sameLogo(info.hash!, logoHash(photo))).toBe(true);
  });

  it('decodes an embedded PNG through the PNG path', async () => {
    const info = await describeMedia(emfWith({ w: 1, h: 1, data: new Uint8ClampedArray(4) }, { comment: load('photo.png') }), 'x.emf', { rules: [] });
    expect(sameLogo(info.hash!, logoHash(photo))).toBe(true);
  });
});
