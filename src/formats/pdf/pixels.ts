import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFName, PDFNumber, PDFObjectCopier, PDFRawStream, PDFRef, type PDFObject } from 'pdf-lib';
import type { PixelCodec, Pixels } from '../../core/image';
import type { ImagePlacement } from './content/interpret';
import { invert, type Matrix } from './content/interpret';
import { colorSpace, decodePdfImage } from './images';
import { lookupDict, nameOf, streamBytes } from './pdfdoc';

/**
 * Pixel-level redaction of PDF images — scanned pages, where a label or stamp is part of the picture.
 *
 * This is real removal, not a box drawn on top: the image is decoded, the pixels inside the area are replaced by
 * the surrounding paper colour, and the image is re-encoded as a NEW image object that only the affected placement
 * points to. The original stays only where it is still drawn unchanged (e.g. the same logo on a page outside the
 * range); when nothing uses it any more, it is dropped and garbage-collected out of the file.
 *
 * Decoding:
 *   - in-engine:  raw / Flate / LZW / ASCII / RunLength images (8-bit or 1-bit, Gray / RGB / CMYK / Indexed / ICC)
 *   - browser:    JPEG (DCT) at full resolution
 *   - browser:    anything else pdf.js can draw (CCITT G4 and JBIG2 black-and-white scans, JPEG 2000, /Decode …),
 *                 by rendering a one-image PDF at exactly one pixel per image sample
 * Every rewritten image is decoded again and checked before the file is written.
 */

export type { PixelCodec };

export type Poly = Array<[number, number]>;

/** Erase `polys` (user space of the placement's page) from the image drawn by placement `p`. */
export interface PixelJob {
  p: ImagePlacement;
  polys: Poly[];
  /**
   * 'area' (default): every pixel inside the polygons becomes paper.
   * 'ink': only coloured ink (`color`, default red) inside the polygons is removed (a rubber stamp), so black text
   * under it survives.
   */
  mode?: 'area' | 'ink';
  color?: InkColor;
}

/** Stamp ink colours. Blue ink is red ink with the red and blue channels' roles swapped. */
export type InkColor = 'red' | 'blue';
export const INK_COLORS: readonly InkColor[] = ['red', 'blue'];
/** Strict ink test for a colour (detection and the residual check). */
export const isInk = (c: InkColor, r: number, g: number, b: number) => (c === 'red' ? isRedInk(r, g, b) : isRedInk(b, g, r));
/** Swap the red and blue channels in place (to run the red-ink maths on blue ink). */
function swapRB(d: Uint8ClampedArray | Uint8Array): void {
  for (let i = 0; i < d.length; i += 4) {
    const t = d[i]!;
    d[i] = d[i + 2]!;
    d[i + 2] = t;
  }
}

/**
 * Stamp-red ink, judged by hue rather than brightness (strict: detection, and checking nothing is left). Dark red
 * strokes — dense ink, a maroon stamp — count too: a bright-only test would erase a stamp's frame, leave its darker
 * lettering readable, and still report the stamp as gone.
 */
export const isRedInk = (r: number, g: number, b: number) => {
  const gb = Math.max(g, b);
  return r >= 60 && r - gb >= 40 && r >= 1.8 * gb;
};
/** Reddish (loose: anti-aliased stamp edges and JPEG colour bleed), used when erasing. */
const isReddish = (r: number, g: number, b: number) => {
  const gb = Math.max(g, b);
  return r - gb >= 22 && r >= 1.3 * gb + 8;
};

type Route = 'engine' | 'decode' | 'render';
type Kind = 'mask' | 'bw' | 'color';

const num = (o: PDFObject | undefined) => (o instanceof PDFNumber ? o.asNumber() : undefined);
const MAX_PIXELS = 60_000_000;

function filtersOf(dict: PDFDict): string[] {
  const f = dict.lookup(PDFName.of('Filter'));
  if (f instanceof PDFName) return [f.decodeText()];
  if (f instanceof PDFArray) return f.asArray().map((x) => (x instanceof PDFName ? x.decodeText() : ''));
  return [];
}

const CODEC_FILTERS = new Set(['DCTDecode', 'DCT', 'JPXDecode', 'CCITTFaxDecode', 'CCF', 'JBIG2Decode']);

/** How an image can be decoded, or null if it cannot (then it cannot be erased either). */
function route(doc: PDFDocument, s: PDFRawStream, codec?: PixelCodec): Route | null {
  const d = s.dict;
  const w = num(d.lookup(PDFName.of('Width'))) ?? 0;
  const h = num(d.lookup(PDFName.of('Height'))) ?? 0;
  if (!w || !h || w * h > MAX_PIXELS) return null;
  // explicit masks (/Mask: a colour key or a stencil) would have to be rewritten together with the pixels — a
  // re-encoded image without them turns transparent areas opaque across the WHOLE image. Not supported: refuse.
  if (d.get(PDFName.of('Mask'))) return null;
  // a soft mask must be erased too (or the shape stays visible); only simple in-engine masks are supported
  const smask = d.lookup(PDFName.of('SMask'));
  if (smask && !(smask instanceof PDFRawStream && engineGray(doc, smask, w, h))) return null;
  const filters = filtersOf(d);
  const codecFilter = filters.some((f) => CODEC_FILTERS.has(f));
  const decodeArr = d.lookup(PDFName.of('Decode'));
  const isMask = d.lookup(PDFName.of('ImageMask')) instanceof PDFBool && (d.lookup(PDFName.of('ImageMask')) as PDFBool).asBoolean();
  const bpc = num(d.lookup(PDFName.of('BitsPerComponent'))) ?? (isMask ? 1 : 8);
  if (!codecFilter && !decodeArr && (isMask ? bpc === 1 : (bpc === 8 || bpc === 1) && !!colorSpace(doc, d.lookup(PDFName.of('ColorSpace'))))) return 'engine';
  if (!codec) return null;
  if (filters.length === 1 && (filters[0] === 'DCTDecode' || filters[0] === 'DCT') && !decodeArr && !isMask) {
    const cs = nameOf(d.lookup(PDFName.of('ColorSpace')));
    if (cs === 'DeviceGray' || cs === 'DeviceRGB') return 'decode';
  }
  return 'render';
}

/** Can this placement's image be erased? (Only images drawn directly by a page: a shared form would change other pages.) */
export function erasable(doc: PDFDocument, p: ImagePlacement, codec?: PixelCodec): boolean {
  if (p.src.kind !== 'page' || !p.ref) return false;
  const s = doc.context.lookup(p.ref);
  return s instanceof PDFRawStream && route(doc, s, codec) !== null;
}

function engineGray(doc: PDFDocument, s: PDFRawStream, w: number, h: number): Uint8Array | null {
  if (num(s.dict.lookup(PDFName.of('Width'))) !== w || num(s.dict.lookup(PDFName.of('Height'))) !== h) return null;
  if (filtersOf(s.dict).some((f) => CODEC_FILTERS.has(f)) || s.dict.lookup(PDFName.of('Decode'))) return null;
  const px = decodePdfImage(doc, s, MAX_PIXELS).pixels;
  if (!px) return null;
  const g = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) g[i] = px.data[i * 4]!;
  return g;
}

interface Loaded {
  px: Pixels;
  kind: Kind;
  dct: boolean;
  smask?: Uint8Array;
}

/** A PDF with one page of w×h points showing only this image (masks removed), for pdf.js to decode. */
async function onePageWith(doc: PDFDocument, s: PDFRawStream, w: number, h: number, isMask: boolean): Promise<Uint8Array> {
  const out = await PDFDocument.create();
  const copy = PDFObjectCopier.for(doc.context, out.context).copy(s) as PDFRawStream;
  copy.dict.delete(PDFName.of('SMask'));
  copy.dict.delete(PDFName.of('Mask'));
  const ref = out.context.register(copy);
  const page = out.addPage([w, h]);
  page.node.set(PDFName.of('Resources'), out.context.obj({ XObject: { I: ref } }));
  page.node.set(PDFName.of('Contents'), out.context.register(out.context.flateStream(`q ${isMask ? '0 g ' : ''}${w} 0 0 ${h} 0 0 cm /I Do Q`)));
  return out.save({ useObjectStreams: false });
}

async function load(doc: PDFDocument, s: PDFRawStream, codec?: PixelCodec): Promise<Loaded | null> {
  const how = route(doc, s, codec);
  if (!how) return null;
  const d = s.dict;
  const w = num(d.lookup(PDFName.of('Width')))!;
  const h = num(d.lookup(PDFName.of('Height')))!;
  const isMask = d.lookup(PDFName.of('ImageMask')) instanceof PDFBool && (d.lookup(PDFName.of('ImageMask')) as PDFBool).asBoolean();
  const filters = filtersOf(d);
  const bw = isMask ? false : (num(d.lookup(PDFName.of('BitsPerComponent'))) ?? 8) === 1 || filters.some((f) => ['CCITTFaxDecode', 'CCF', 'JBIG2Decode'].includes(f));
  const kind: Kind = isMask ? 'mask' : bw ? 'bw' : 'color';
  const dct = filters.some((f) => f === 'DCTDecode' || f === 'DCT');
  let px: Pixels | null = null;
  if (how === 'engine') px = isMask ? decodeStencil(s, w, h) : (decodePdfImage(doc, s, MAX_PIXELS).pixels ?? null);
  else if (how === 'decode') px = (await codec!.decode(s.contents, 'image/jpeg')) ?? null;
  else px = (await codec!.renderPdf(await onePageWith(doc, s, w, h, isMask), w, h, !isMask)) ?? null;
  if (!px || px.w !== w || px.h !== h) return null;
  const data = new Uint8ClampedArray(px.data); // own copy; alpha is handled through the soft mask
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  const smaskObj = d.lookup(PDFName.of('SMask'));
  const smask = smaskObj instanceof PDFRawStream ? (engineGray(doc, smaskObj, w, h) ?? undefined) : undefined;
  return { px: { w, h, data }, kind, dct, smask };
}

/** 1-bit stencil mask → RGBA: painted samples black, others white (honours /Decode [1 0]). */
function decodeStencil(s: PDFRawStream, w: number, h: number): Pixels | null {
  const bytes = streamBytes(s);
  if (!bytes) return null;
  const dec = lookupArrayLocal(s.dict.lookup(PDFName.of('Decode')));
  const paintBit = dec && dec[0] === 1 ? 1 : 0;
  const stride = Math.ceil(w / 8);
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const bit = ((bytes[y * stride + (x >> 3)] ?? 0) >> (7 - (x & 7))) & 1;
      const v = bit === paintBit ? 0 : 255;
      const o = (y * w + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = v;
      data[o + 3] = 255;
    }
  return { w, h, data };
}

function lookupArrayLocal(o: PDFObject | undefined): number[] | undefined {
  return o instanceof PDFArray ? o.asArray().map((x) => num(x) ?? 0) : undefined;
}

/** The matrix that maps the image's unit square to user space, from the placement's corners. */
function placementMatrix(p: ImagePlacement): Matrix {
  const [q0, q1, , q3] = p.quad as [[number, number], [number, number], [number, number], [number, number]];
  return [q1[0] - q0[0], q1[1] - q0[1], q3[0] - q0[0], q3[1] - q0[1], q0[0], q0[1]];
}

/** Rasterise polygons (user space) into a per-pixel mask of the image (pixel centres, even-odd per polygon). */
export function pixelMask(p: ImagePlacement, w: number, h: number, polys: Poly[]): { mask: Uint8Array; count: number; box: [number, number, number, number] } {
  const inv = invert(placementMatrix(p));
  const mask = new Uint8Array(w * h);
  let count = 0;
  let bx1 = w;
  let by1 = h;
  let bx2 = -1;
  let by2 = -1;
  if (!inv) return { mask, count, box: [0, 0, -1, -1] };
  for (const poly of polys) {
    // user space → unit square → pixel space (row 0 is the TOP of the image)
    const pts = poly.map(([x, y]) => {
      const u = inv[0] * x + inv[2] * y + inv[4];
      const v = inv[1] * x + inv[3] * y + inv[5];
      return [u * w, (1 - v) * h] as [number, number];
    });
    const ys = pts.map((q) => q[1]);
    const y0 = Math.max(0, Math.floor(Math.min(...ys)));
    const y1 = Math.min(h - 1, Math.ceil(Math.max(...ys)));
    for (let y = y0; y <= y1; y++) {
      const cy = y + 0.5;
      const xs: number[] = [];
      for (let i = 0; i < pts.length; i++) {
        const [ax, ay] = pts[i]!;
        const [bx, by] = pts[(i + 1) % pts.length]!;
        if (ay <= cy !== by <= cy) xs.push(ax + ((cy - ay) / (by - ay)) * (bx - ax));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const from = Math.max(0, Math.ceil(xs[k]! - 0.5));
        const to = Math.min(w - 1, Math.floor(xs[k + 1]! - 0.5));
        for (let x = from; x <= to; x++) {
          const i = y * w + x;
          if (!mask[i]) {
            mask[i] = 1;
            count++;
            if (x < bx1) bx1 = x;
            if (x > bx2) bx2 = x;
            if (y < by1) by1 = y;
            if (y > by2) by2 = y;
          }
        }
      }
    }
  }
  return { mask, count, box: [bx1, by1, bx2, by2] };
}

/** Cheap scan-time test (no decoding): does any polygon cover at least one pixel centre of the image? */
export function touchesPixels(doc: PDFDocument, p: ImagePlacement, polys: Poly[]): boolean {
  if (!p.ref) return false;
  const s = doc.context.lookup(p.ref);
  if (!(s instanceof PDFRawStream)) return false;
  const w = num(s.dict.lookup(PDFName.of('Width'))) ?? 0;
  const h = num(s.dict.lookup(PDFName.of('Height'))) ?? 0;
  const inv = invert(placementMatrix(p));
  if (!inv || !w || !h) return false;
  return polys.some((poly) => {
    const pts = poly.map(([x, y]) => [(inv[0] * x + inv[2] * y + inv[4]) * w, (1 - (inv[1] * x + inv[3] * y + inv[5])) * h]);
    const xs = pts.map((q) => q[0]!);
    const ys = pts.map((q) => q[1]!);
    const x0 = Math.max(0, Math.ceil(Math.min(...xs) - 0.5));
    const x1 = Math.min(w - 1, Math.floor(Math.max(...xs) - 0.5));
    const y0 = Math.max(0, Math.ceil(Math.min(...ys) - 0.5));
    const y1 = Math.min(h - 1, Math.floor(Math.max(...ys) - 0.5));
    return x0 <= x1 && y0 <= y1;
  });
}

/** Median colour of a ring of pixels just outside the erased area — the "paper" around it. */
function paperColour(px: Pixels, mask: Uint8Array, box: [number, number, number, number]): [number, number, number] {
  const { w, h, data } = px;
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const ring = 3;
  for (let y = Math.max(0, box[1] - ring); y <= Math.min(h - 1, box[3] + ring); y++)
    for (let x = Math.max(0, box[0] - ring); x <= Math.min(w - 1, box[2] + ring); x++) {
      const inner = x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];
      if (inner || mask[y * w + x]) continue;
      const o = (y * w + x) * 4;
      rs.push(data[o]!);
      gs.push(data[o + 1]!);
      bs.push(data[o + 2]!);
    }
  if (!rs.length) return [255, 255, 255];
  const med = (a: number[]) => a.sort((x, y) => x - y)[a.length >> 1]!;
  return [med(rs), med(gs), med(bs)];
}

/** Does the area still contain marks (pixels that differ clearly from the area's own median)? */
export function hasInk(px: Pixels, mask: Uint8Array, count: number): boolean {
  if (!count) return false;
  const hist = new Uint32Array(256);
  const d = px.data;
  for (let i = 0; i < mask.length; i++) if (mask[i]) hist[(d[i * 4]! * 3 + d[i * 4 + 1]! * 6 + d[i * 4 + 2]!) / 10 | 0]!++;
  let acc = 0;
  let median = 0;
  for (; median < 256; median++) if ((acc += hist[median]!) * 2 >= count) break;
  let off = 0;
  for (let v = 0; v < 256; v++) if (Math.abs(v - median) > 48) off += hist[v]!;
  return off > Math.max(2, count * 0.003);
}

export interface EraseResult {
  /** placements whose image was replaced: placement key → new resource name */
  replaced: Array<{ p: ImagePlacement; name: string }>;
}

const keyOf = (p: ImagePlacement) => `${p.src.key}#${p.instr}`;

/**
 * Run all pixel jobs: one re-encoded copy per affected placement, registered under a fresh name in the page's
 * resources. Returns the replacements for the content-stream rewrite. Throws if a rewritten image fails its check.
 */
export async function runPixelJobs(doc: PDFDocument, jobs: readonly PixelJob[], codec?: PixelCodec, onProgress?: (done: number, total: number) => void | Promise<void>): Promise<EraseResult> {
  const byPlacement = new Map<string, { p: ImagePlacement; area: Poly[]; ink: Map<InkColor, Poly[]> }>();
  for (const j of jobs) {
    const k = keyOf(j.p);
    const cur = byPlacement.get(k) ?? { p: j.p, area: [], ink: new Map<InkColor, Poly[]>() };
    if (j.mode === 'ink') {
      const c = j.color ?? 'red';
      cur.ink.set(c, [...(cur.ink.get(c) ?? []), ...j.polys]);
    } else cur.area.push(...j.polys);
    byPlacement.set(k, cur);
  }
  const replaced: EraseResult['replaced'] = [];
  let n = 0;
  let done = 0;
  const total = byPlacement.size;
  for (const { p, area, ink } of byPlacement.values()) {
    await onProgress?.(done++, total);
    if (!erasable(doc, p, codec)) continue;
    const s = doc.context.lookup(p.ref!) as PDFRawStream;
    const img = await load(doc, s, codec);
    if (!img) throw new Error('無法解碼掃描影像，影像上的範圍沒有被清除');
    const { w, h } = img.px;
    const data = img.px.data;
    const a = pixelMask(p, w, h, area);
    if (a.count) {
      const fill: [number, number, number] = img.kind === 'color' ? paperColour(img.px, a.mask, a.box) : [255, 255, 255];
      for (let i = 0; i < w * h; i++) {
        if (!a.mask[i]) continue;
        data[i * 4] = fill[0];
        data[i * 4 + 1] = fill[1];
        data[i * 4 + 2] = fill[2];
        if (img.smask) img.smask[i] = 0; // fully transparent: not even the outline of what was there survives
      }
    }
    // ink, one colour at a time (blue runs the red maths on a red/blue-swapped image)
    const inkMasks: Array<{ color: InkColor; mask: Uint8Array; count: number }> = [];
    let inkTotal = 0;
    for (const [color, polys] of img.kind === 'color' ? ink : new Map<InkColor, Poly[]>()) {
      const k = pixelMask(p, w, h, polys);
      if (!k.count) continue;
      inkMasks.push({ color, mask: k.mask, count: k.count });
      if (color === 'blue') swapRB(data);
      // only ink-coloured pixels inside the polygons, plus a two-pixel stroke zone around them: JPEG keeps colour at
      // half resolution, so a stroke's edge is dark but barely coloured — left alone, it draws a readable outline
      const inkErase = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) if (k.mask[i] && isReddish(data[i * 4]!, data[i * 4 + 1]!, data[i * 4 + 2]!)) inkErase[i] = 1;
      for (let pass = 0; pass < 2; pass++) {
        const grown = inkErase.slice();
        for (let y = 0; y < h; y++)
          for (let x = 0; x < w; x++) {
            const i = y * w + x;
            if (!inkErase[i]) continue;
            if (x > 0 && k.mask[i - 1]) grown[i - 1] = 1;
            if (x < w - 1 && k.mask[i + 1]) grown[i + 1] = 1;
            if (y > 0 && k.mask[i - w]) grown[i - w] = 1;
            if (y < h - 1 && k.mask[i + w]) grown[i + w] = 1;
          }
        inkErase.set(grown);
      }
      let count = 0;
      for (let i = 0; i < w * h; i++) if (inkErase[i]) count++;
      if (count) unstamp(img.px, k.mask, inkErase);
      inkTotal += count;
      if (color === 'blue') swapRB(data);
    }
    if (!a.count && !inkTotal) continue;
    const stream = await encode(doc, s, img, codec);
    await selfCheck(doc, stream, codec, (px) => {
      if (a.count && hasInk(px, a.mask, a.count)) return '清除範圍內仍有內容';
      for (const m of inkMasks) if (inkLeft(px, m.mask, m.color) > Math.max(3, m.count * 0.002)) return `印章範圍內仍有${m.color === 'red' ? '紅' : '藍'}色`;
      return null;
    });
    const ref = doc.context.register(stream);
    const name = freshName(doc, p, ++n);
    const xo = xobjects(doc, p);
    xo.set(PDFName.of(name), ref);
    replaced.push({ p, name });
  }
  await onProgress?.(total, total);
  return { replaced };
}

/**
 * Lift red ink off the pixels marked in `ink`, restoring what was printed under it.
 *
 * Ink multiplies with what lies under it. Red ink lets most red light through (transmission tR) and little green /
 * blue (tGB). For a pixel with ink coverage a (0..1) over a page of brightness `base` (0 black … 1 paper):
 *   red   = base · (1 − a·(1 − tR))        green/blue = base · (1 − a·(1 − tGB))
 * Two channels, two unknowns: the green/red ratio gives a, then red gives base. The pixel is repainted as paper at
 * that brightness. Stamp on paper → paper; stamp over black text → black text again; plain grey text that merely
 * borders the stamp (a ≈ 0) keeps its brightness. Both transmissions are measured from the stamp itself.
 */
function unstamp(px: Pixels, area: Uint8Array, ink: Uint8Array): void {
  const d = px.data;
  const w = px.w;
  const h = px.h;
  // Print the stamp may cover: neutral dark pixels, grown by 3 px. A dark, strongly red pixel near print is ink over
  // that print (keep the print); far from any print it is dense ink on paper (a stamp's darker lettering) → paper.
  const nearPrint = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    if (!area[i]) continue;
    const r = d[i * 4]!;
    const g = d[i * 4 + 1]!;
    const b = d[i * 4 + 2]!;
    if (Math.max(r, g, b) < 120 && r - Math.max(g, b) < 12) nearPrint[i] = 1;
  }
  for (let pass = 0; pass < 2; pass++) {
    // separable 3-px dilation: rows, then columns
    const src = nearPrint.slice();
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (nearPrint[i]) continue;
        for (let k = 1; k <= 3; k++) {
          const j = pass === 0 ? (x - k >= 0 ? i - k : -1) : y - k >= 0 ? i - k * w : -1;
          const l = pass === 0 ? (x + k < w ? i + k : -1) : y + k < h ? i + k * w : -1;
          if ((j >= 0 && src[j]) || (l >= 0 && src[l])) {
            nearPrint[i] = 1;
            break;
          }
        }
      }
  }
  const paper = paperUnder(px, area, ink);
  const [pR, pG, pB] = paper.map((v) => Math.max(1, v)) as [number, number, number];
  const tRs: number[] = [];
  const tGBs: number[] = [];
  for (let i = 0; i < ink.length; i++) {
    if (!ink[i] || !isRedInk(d[i * 4]!, d[i * 4 + 1]!, d[i * 4 + 2]!) || d[i * 4]! < pR * 0.5) continue; // stamp on paper
    tRs.push(d[i * 4]! / pR);
    tGBs.push((d[i * 4 + 1]! / pG + d[i * 4 + 2]! / pB) / 2);
  }
  const median = (a: number[], fallback: number) => (a.length ? a.sort((x, y) => x - y)[a.length >> 1]! : fallback);
  const tR = Math.min(1, Math.max(0.4, median(tRs, 0.8)));
  const tGB = Math.min(tR - 0.05, Math.max(0, median(tGBs, 0.15)));
  for (let i = 0; i < ink.length; i++) {
    if (!ink[i]) continue;
    const r = d[i * 4]! / pR;
    const g = Math.max(0.01, (d[i * 4 + 1]! / pG + d[i * 4 + 2]! / pB) / 2);
    const q = r / g; // > 1 where there is red ink
    const a = q <= 1 ? 0 : Math.min(1, Math.max(0, (q - 1) / (q * (1 - tGB) - (1 - tR))));
    let base = Math.min(1, Math.max(0, r / (1 - a * (1 - tR))));
    // What is left after lifting the ink is either print (dark) or paper. Grey in the stroke zone is the stamp's own
    // residue — JPEG stores colour at half resolution, so a stroke's edge keeps its darkness but loses most of its red
    // and the lift above underestimates the paper. It would trace the stamp's shape, so it becomes paper: below 0.6
    // for neutral pixels, below 0.35 where the pixel was visibly tinted red (ink was there). Black print is ~0.1.
    const redness = d[i * 4]! - Math.max(d[i * 4 + 1]!, d[i * 4 + 2]!);
    const tinted = redness > 8;
    if (base > (tinted ? 0.35 : 0.6)) base = 1;
    else if (redness >= 30 && !nearPrint[i]) base = 1; // dense ink with no print nearby: the stamp's own stroke
    d[i * 4] = Math.round(pR * base);
    d[i * 4 + 1] = Math.round(pG * base);
    d[i * 4 + 2] = Math.round(pB * base);
  }
}

/** Median of the bright, non-red pixels in the stamp's area: the paper the stamp sits on. */
function paperUnder(px: Pixels, area: Uint8Array, ink: Uint8Array): [number, number, number] {
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  let n = 0;
  const d = px.data;
  for (let i = 0; i < area.length; i++) {
    if (!area[i] || ink[i]) continue;
    const r = d[i * 4]!;
    const g = d[i * 4 + 1]!;
    const b = d[i * 4 + 2]!;
    if ((r * 3 + g * 6 + b) / 10 < 150) continue; // text, not paper
    hist[0]![r]!++;
    hist[1]![g]!++;
    hist[2]![b]!++;
    n++;
  }
  if (!n) return [255, 255, 255];
  const med = (h: Uint32Array) => {
    let acc = 0;
    for (let v = 0; v < 256; v++) if ((acc += h[v]!) * 2 >= n) return v;
    return 255;
  };
  return [med(hist[0]!), med(hist[1]!), med(hist[2]!)];
}

/** Pixels of strict stamp ink of a colour left inside a mask. */
export function inkLeft(px: Pixels, mask: Uint8Array, color: InkColor): number {
  let n = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i] && isInk(color, px.data[i * 4]!, px.data[i * 4 + 1]!, px.data[i * 4 + 2]!)) n++;
  return n;
}
export const redLeft = (px: Pixels, mask: Uint8Array) => inkLeft(px, mask, 'red');

function xobjects(doc: PDFDocument, p: ImagePlacement): PDFDict {
  const page = doc.getPage(p.page - 1);
  let res = page.node.Resources();
  if (!res) {
    res = doc.context.obj({});
    page.node.set(PDFName.of('Resources'), res);
  }
  let xo = lookupDict(doc, res.get(PDFName.of('XObject')));
  if (!xo) {
    xo = doc.context.obj({});
    res.set(PDFName.of('XObject'), xo);
  }
  return xo;
}

function freshName(doc: PDFDocument, p: ImagePlacement, n: number): string {
  const xo = xobjects(doc, p);
  let name = `EPx${n}`;
  while (xo.get(PDFName.of(name))) name = `EPx${++n}_`;
  return name;
}

function packBits(px: Pixels, set: (lum: number) => boolean): Uint8Array {
  const { w, h, data } = px;
  const stride = Math.ceil(w / 8);
  const out = new Uint8Array(stride * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const lum = (data[o]! * 3 + data[o + 1]! * 6 + data[o + 2]!) / 10;
      if (set(lum)) out[y * stride + (x >> 3)]! |= 0x80 >> (x & 7);
    }
  return out;
}

async function encode(doc: PDFDocument, original: PDFRawStream, img: Loaded, codec?: PixelCodec): Promise<PDFRawStream> {
  const ctx = doc.context;
  const { w, h, data } = img.px;
  const keep: Record<string, PDFObject> = {};
  for (const k of ['Interpolate', 'Intent']) {
    const v = original.dict.get(PDFName.of(k));
    if (v) keep[k] = v;
  }
  if (img.smask) {
    keep.SMask = ctx.register(ctx.flateStream(img.smask, { Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
  }
  const base = { Type: 'XObject', Subtype: 'Image', Width: w, Height: h, ...keep };
  if (img.kind === 'mask') {
    // default /Decode [0 1]: a 0 sample is painted
    return ctx.flateStream(packBits(img.px, (lum) => lum >= 128), { ...base, ImageMask: true, BitsPerComponent: 1 } as never);
  }
  if (img.kind === 'bw') {
    return ctx.flateStream(packBits(img.px, (lum) => lum >= 128), { ...base, ColorSpace: 'DeviceGray', BitsPerComponent: 1 } as never);
  }
  if (img.dct && codec) {
    const jpeg = await codec.encodeJpeg(img.px, 0.92);
    if (jpeg) return PDFRawStream.of(ctx.obj({ ...base, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode', Length: jpeg.length } as never) as unknown as PDFDict, jpeg);
  }
  let gray = true;
  for (let i = 0; i < w * h && gray; i++) gray = data[i * 4] === data[i * 4 + 1] && data[i * 4] === data[i * 4 + 2];
  const raw = new Uint8Array(w * h * (gray ? 1 : 3));
  for (let i = 0, o = 0; i < w * h; i++) {
    raw[o++] = data[i * 4]!;
    if (!gray) {
      raw[o++] = data[i * 4 + 1]!;
      raw[o++] = data[i * 4 + 2]!;
    }
  }
  return ctx.flateStream(raw, { ...base, ColorSpace: gray ? 'DeviceGray' : 'DeviceRGB', BitsPerComponent: 8 } as never);
}

/** Decode the rewritten image and run `problem` on it: any message aborts the whole clean. */
async function selfCheck(doc: PDFDocument, s: PDFRawStream, codec: PixelCodec | undefined, problem: (px: Pixels) => string | null): Promise<void> {
  const isJpeg = filtersOf(s.dict).includes('DCTDecode');
  let px: Pixels | null | undefined;
  if (s.dict.lookup(PDFName.of('ImageMask'))) {
    px = decodeStencil(s, num(s.dict.lookup(PDFName.of('Width')))!, num(s.dict.lookup(PDFName.of('Height')))!);
  } else if (isJpeg) {
    px = codec ? await codec.decode(s.contents, 'image/jpeg') : null;
  } else {
    const copy = PDFRawStream.of(s.dict.clone(doc.context), s.contents);
    copy.dict.delete(PDFName.of('SMask'));
    px = decodePdfImage(doc, copy, MAX_PIXELS).pixels;
  }
  if (!px) throw new Error('清除後的影像無法重新解碼驗證');
  const msg = problem(px);
  if (msg) throw new Error(`影像清除驗證失敗：${msg}`);
}

/** Full-resolution RGBA of an image XObject (null when it cannot be decoded here). */
export async function loadPixels(doc: PDFDocument, s: PDFRawStream, codec?: PixelCodec): Promise<{ px: Pixels; color: boolean } | null> {
  const img = await load(doc, s, codec);
  return img && { px: img.px, color: img.kind === 'color' };
}

/** Verification helper: does this placement's image still show something inside the polygons? */
export async function inkInside(doc: PDFDocument, p: ImagePlacement, polys: Poly[], codec?: PixelCodec): Promise<boolean> {
  if (!p.ref) return true;
  const s = doc.context.lookup(p.ref);
  if (!(s instanceof PDFRawStream)) return true;
  const img = await load(doc, s, codec);
  if (!img) return true; // cannot tell → assume there is something (never claim a false "clean")
  const { mask, count } = pixelMask(p, img.px.w, img.px.h, polys);
  return hasInk(img.px, mask, count);
}
