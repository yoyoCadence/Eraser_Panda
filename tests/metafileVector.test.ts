import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { logoHash, sameLogo, type Pixels } from '../src/core/image';
import { metafileRaster } from '../src/core/metafile';
import { metafileVector } from '../src/core/metafileVector';
import { describeMedia } from '../src/formats/ooxml/images';

const load = (name: string) => new Uint8Array(readFileSync(`tests/fixtures/${name}`));
const at = (p: Pixels, fx: number, fy: number) => {
  const o = (Math.floor(fy * p.h) * p.w + Math.floor(fx * p.w)) * 4;
  return [p.data[o], p.data[o + 1], p.data[o + 2]];
};

/** An EMF made of the given records (each a list of 32-bit words after type and size), between header and EOF. */
function emf(records: Array<[number, number[]]>): Uint8Array {
  const parts: number[][] = [];
  const header = new Array(27).fill(0);
  header[0] = 1;
  header[1] = 108;
  header[10] = 0x464d4520;
  parts.push(header);
  for (const [type, words] of [...records, [14, [0, 0, 0]] as [number, number[]]]) parts.push([type, 8 + words.length * 4, ...words]);
  const all = parts.flat();
  const out = new Uint8Array(all.length * 4);
  const dv = new DataView(out.buffer);
  all.forEach((w, i) => dv.setUint32(i * 4, w >>> 0, true));
  return out;
}
const f32 = (v: number) => new Uint32Array(new Float32Array([v]).buffer)[0]!;
const brush = (ih: number, rgb: number) => [39, [ih, 0, rgb, 0]] as [number, number[]];
const select = (ih: number) => [37, [ih]] as [number, number[]];
const NULL_PEN = 0x80000008;
const rect = (l: number, t: number, r: number, b: number) => [43, [l, t, r, b]] as [number, number[]];
const RED = 0x0000ff;
const BLUE = 0xff0000;

describe('vector metafiles', () => {
  it('draws a LibreOffice EMF and WMF logo that has no bitmap inside', () => {
    for (const name of ['vector.emf', 'vector.wmf']) {
      const bytes = load(name);
      expect(metafileRaster(bytes)).toBeNull();
      const p = metafileVector(bytes)!;
      expect(p.w).toBe(256);
      expect(p.h / p.w).toBeGreaterThan(0.4);
      expect(p.h / p.w).toBeLessThan(0.55);
      expect(at(p, 0.05, 0.1)).toEqual([208, 32, 32]); // red square
      expect(at(p, 0.25, 0.7)).toEqual([240, 192, 0]); // yellow curve inside it
      expect(at(p, 0.76, 0.5)).toEqual([32, 64, 192]); // blue circle
      expect(at(p, 0.97, 0.05)).toEqual([255, 255, 255]); // corner outside the circle
    }
    expect(sameLogo(logoHash(metafileVector(load('vector.emf'))!), logoHash(metafileVector(load('vector.wmf'))!))).toBe(true);
  });

  it('gives a vector logo a thumbnail and a logo hash', async () => {
    const d = await describeMedia(load('vector.emf'), 'word/media/image1.emf', {} as never);
    expect(d.thumb).toMatch(/^data:image\/png;base64,/);
    expect(d.hash).toBeTruthy();
  });

  it('follows a flipped window mapping', () => {
    const bytes = emf([
      [17, [8]], // MM_ANISOTROPIC
      [9, [100, -100]], // window extent: y flipped
      [11, [100, 100]],
      select(NULL_PEN),
      brush(1, BLUE),
      select(1),
      rect(0, 0, 100, 100),
      brush(2, RED),
      select(2),
      rect(0, 0, 100, 50), // the logical top half lands at the bottom
    ]);
    const p = metafileVector(bytes, 64)!;
    expect(at(p, 0.5, 0.25)).toEqual([0, 0, 255]);
    expect(at(p, 0.5, 0.75)).toEqual([255, 0, 0]);
  });

  it('applies the world transform and both fill modes', () => {
    const square = (s: number, cw: boolean) =>
      cw ? [-s, -s, s, -s, s, s, -s, s] : [-s, -s, -s, s, s, s, s, -s];
    const nested = (cw: boolean) => [8, [0, 0, 0, 0, 2, 8, 4, 4, ...square(40, true), ...square(20, cw)]] as [number, number[]];
    const draw = (mode: number, cw: boolean) =>
      metafileVector(emf([select(NULL_PEN), brush(1, RED), select(1), [19, [mode]], [35, [f32(1), 0, 0, f32(1), f32(500), f32(500)]], nested(cw)]), 80)!;
    // alternate: the inner square is a hole
    expect(at(draw(1, true), 0.5, 0.5)).toEqual([255, 255, 255]);
    expect(at(draw(1, true), 0.1, 0.5)).toEqual([255, 0, 0]);
    // winding: same direction fills the inner square, opposite direction leaves a hole
    expect(at(draw(2, true), 0.5, 0.5)).toEqual([255, 0, 0]);
    expect(at(draw(2, false), 0.5, 0.5)).toEqual([255, 255, 255]);
  });

  it('keeps drawing after a clip path', () => {
    const p = metafileVector(
      emf([
        select(NULL_PEN),
        [59, []], // BEGINPATH
        rect(0, 0, 100, 100),
        [60, []], // ENDPATH
        [67, [5]], // SELECTCLIPPATH
        brush(1, RED),
        select(1),
        rect(0, 0, 100, 100),
      ]),
      32,
    )!;
    expect(at(p, 0.5, 0.5)).toEqual([255, 0, 0]);
  });

  it('fills a path closed by ENDPATH', () => {
    const p = metafileVector(emf([select(NULL_PEN), brush(1, BLUE), select(1), [59, []], rect(0, 0, 50, 50), [60, []], [62, [0, 0, 0, 0]]]), 32)!;
    expect(at(p, 0.5, 0.5)).toEqual([0, 0, 255]);
  });

  it('a POLYLINE does not move the current position', () => {
    // MOVETO(0,0), POLYLINE (100,100)-(100,0), LINETO(0,100): GDI draws (0,0)-(0,100), not a diagonal
    const pen = [38, [1, 0, 10, 0, 0]] as [number, number[]]; // a 10-unit black pen
    const p = metafileVector(emf([pen, select(1), [27, [0, 0]], [4, [0, 0, 0, 0, 2, 100, 100, 100, 0]], [54, [0, 100]]]), 50)!;
    expect(at(p, 0.5, 0.5)).toEqual([255, 255, 255]);
  });

  it('draws pattern brushes as grey', () => {
    const p = metafileVector(emf([select(NULL_PEN), [94, [1, 0, 0, 0, 0, 0]], select(1), rect(0, 0, 10, 10)]), 16)!;
    expect(at(p, 0.5, 0.5)).toEqual([128, 128, 128]);
  });

  it('survives a truncated record and a broken transform', () => {
    // a brush record cut short at the end of the file
    const bytes = emf([select(NULL_PEN), brush(1, RED), select(1), rect(0, 0, 10, 10)]);
    const cut = new Uint8Array(bytes.length + 8);
    cut.set(bytes.subarray(0, bytes.length - 20));
    const v = new DataView(cut.buffer);
    v.setUint32(bytes.length - 20, 39, true);
    v.setUint32(bytes.length - 16, 8, true);
    expect(() => metafileVector(cut)).not.toThrow();
    // a NaN transform only loses the shapes drawn with it
    const nan = metafileVector(emf([select(NULL_PEN), brush(1, RED), select(1), rect(0, 0, 10, 10), [35, [f32(NaN), 0, 0, f32(NaN), 0, 0]], rect(0, 0, 5, 5)]), 16)!;
    expect(at(nan, 0.5, 0.5)).toEqual([255, 0, 0]);
  });

  it('returns nothing for an empty or all-white drawing', () => {
    expect(metafileVector(emf([]))).toBeNull();
    expect(metafileVector(emf([select(NULL_PEN), rect(0, 0, 10, 10)]))).toBeNull(); // default brush is white
  });
});
