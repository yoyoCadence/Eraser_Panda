import { PDFRawStream, type PDFDocument } from 'pdf-lib';
import type { Candidate } from '../../core/candidates';
import { dataUrl, pngEncode, thumbnail, type PixelCodec, type Pixels } from '../../core/image';
import { pagesLabel } from '../../core/pages';
import type { NormRect } from '../../core/types';
import { apply, type ImagePlacement, type InterpretResult, type Matrix } from './content/interpret';
import { erasable, INK_COLORS, isInk, loadPixels, type InkColor, type PixelJob, type Poly } from './pixels';
import { normRect } from './pdfdoc';

/**
 * Red rubber stamps on colour scans ("機密", "CONFIDENTIAL", "限閱" …).
 *
 * OCR cannot read them (tilted, boxed, printed over body text — measured 0/2 in the OCR trial), but their ink colour
 * gives them away. Each full-page colour scan is checked for clusters of red ink; a cluster at the same place on two
 * or more pages is almost certainly a classification stamp (pre-selected), a one-off is left for the user to confirm
 * (it may be an approval stamp, a signature or a red-pen remark). Removal erases only the red ink inside the stamp's
 * box, so the black text the stamp was printed over stays readable.
 */

const SMALL = 640; // detection resolution (longest side, in cells)
const MIN_RED_CELLS = 12;

interface Found {
  color: InkColor;
  p: ImagePlacement;
  /** bounding box in image unit space (u, v ∈ 0..1, v up) */
  unit: [number, number, number, number];
  rect: NormRect;
  poly: Poly;
  thumb?: string;
}

/** Image unit square → user space, from the placement's corners. */
function matrixOf(p: ImagePlacement): Matrix {
  const [q0, q1, , q3] = p.quad as [[number, number], [number, number], [number, number], [number, number]];
  return [q1[0] - q0[0], q1[1] - q0[1], q3[0] - q0[0], q3[1] - q0[1], q0[0], q0[1]];
}

/** Clusters of red ink in a decoded image, as boxes in cell coordinates of a ≤ SMALL grid. */
export function inkClusters(px: Pixels, color: InkColor = 'red'): { boxes: Array<[number, number, number, number]>; gw: number; gh: number; f: number } {
  const f = Math.max(1, Math.ceil(Math.max(px.w, px.h) / SMALL));
  const gw = Math.ceil(px.w / f);
  const gh = Math.ceil(px.h / f);
  const grid = new Uint8Array(gw * gh);
  const d = px.data;
  for (let y = 0; y < px.h; y++)
    for (let x = 0; x < px.w; x++) {
      const o = (y * px.w + x) * 4;
      if (isInk(color, d[o]!, d[o + 1]!, d[o + 2]!)) grid[((y / f) | 0) * gw + ((x / f) | 0)] = 1;
    }
  // close small gaps between strokes so one stamp is one cluster
  const R = 2;
  const grown = new Uint8Array(gw * gh);
  for (let y = 0; y < gh; y++)
    for (let x = 0; x < gw; x++) {
      if (!grid[y * gw + x]) continue;
      for (let dy = -R; dy <= R; dy++)
        for (let dx = -R; dx <= R; dx++) {
          const yy = y + dy;
          const xx = x + dx;
          if (yy >= 0 && yy < gh && xx >= 0 && xx < gw) grown[yy * gw + xx] = 1;
        }
    }
  const seen = new Uint8Array(gw * gh);
  type Box = { b: [number, number, number, number]; red: number };
  let parts: Box[] = [];
  for (let start = 0; start < gw * gh; start++) {
    if (!grown[start] || seen[start]) continue;
    let x1 = gw;
    let y1 = gh;
    let x2 = -1;
    let y2 = -1;
    let red = 0;
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const i = stack.pop()!;
      const x = i % gw;
      const y = (i / gw) | 0;
      if (grid[i]) red++;
      if (x < x1) x1 = x;
      if (x > x2) x2 = x;
      if (y < y1) y1 = y;
      if (y > y2) y2 = y;
      for (const j of [x > 0 ? i - 1 : -1, x < gw - 1 ? i + 1 : -1, i - gw, i + gw]) if (j >= 0 && j < gw * gh && grown[j] && !seen[j]) {
        seen[j] = 1;
        stack.push(j);
      }
    }
    parts.push({ b: [x1, y1, x2, y2], red });
  }
  // A stamp's strokes need not touch (letters inside a frame, black text printed over the ink): merge pieces whose
  // boxes overlap or nearly touch, until nothing changes.
  const big = Math.max(gw, gh);
  const gap = Math.max(3, Math.round(big * 0.015));
  const near = (a: Box['b'], b: Box['b']) => a[0] - gap <= b[2] && b[0] - gap <= a[2] && a[1] - gap <= b[3] && b[1] - gap <= a[3];
  for (let changed = true; changed; ) {
    changed = false;
    const next: Box[] = [];
    for (const p of parts) {
      const q = next.find((n) => near(n.b, p.b));
      if (q) {
        q.b = [Math.min(q.b[0], p.b[0]), Math.min(q.b[1], p.b[1]), Math.max(q.b[2], p.b[2]), Math.max(q.b[3], p.b[3])];
        q.red += p.red;
        changed = true;
      } else next.push({ b: [...p.b] as Box['b'], red: p.red });
    }
    parts = next;
  }
  const boxes: Array<[number, number, number, number]> = [];
  for (const { b, red } of parts) {
    const bw = b[2] - b[0] + 1;
    const bh = b[3] - b[1] + 1;
    // a stamp: enough ink, not a speck, not a page-wide rule, not most of the page
    if (red < MIN_RED_CELLS || Math.max(bw, bh) < big * 0.02) continue;
    if (bw / bh > 8 || bh / bw > 8) continue;
    if (bw * bh > gw * gh * 0.2) continue;
    boxes.push(b);
  }
  return { boxes, gw, gh, f };
}

function crop(px: Pixels, x1: number, y1: number, x2: number, y2: number): Pixels {
  const w = Math.max(1, x2 - x1);
  const h = Math.max(1, y2 - y1);
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) data.set(px.data.subarray(((y1 + y) * px.w + x1) * 4, ((y1 + y) * px.w + x1 + w) * 4), y * w * 4);
  return { w, h, data };
}

/** Full-page colour scans whose pixels can be erased. */
function scanImages(doc: PDFDocument, res: InterpretResult, codec?: PixelCodec): ImagePlacement[] {
  return res.images.filter((im) => {
    if (im.src.kind !== 'page' || !im.ref || !erasable(doc, im, codec)) return false;
    const xs = im.quad.map((q) => q[0]);
    const ys = im.quad.map((q) => q[1]);
    const r = normRect(doc, im.page - 1, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
    return r.w * r.h > 0.5;
  });
}

/** Stamps found in one image, in its unit square — cached per document, keyed by the image's place in the content. */
interface Cached {
  color: InkColor;
  unit: [number, number, number, number];
  thumb?: string;
}
const cache = new WeakMap<Uint8Array, Map<string, Cached[]>>();
/** Number of image decodes for stamp detection (tests check the cache). */
export const stampStats = { decodes: 0 };

/**
 * Find stamps. `cacheKey` is the document's bytes: re-scans of the same file (every region change, every settings
 * change) reuse the detection instead of decoding every page image again; a cleaned output is another file and is
 * checked afresh.
 */
export async function scanStamps(
  doc: PDFDocument,
  res: InterpretResult,
  jobs: PixelJob[],
  codec?: PixelCodec,
  cacheKey?: Uint8Array,
  /** per decoded image (cached images are not counted): a 300-page colour scan takes a while */
  onProgress?: (done: number, total: number) => void | Promise<void>,
): Promise<Candidate[]> {
  const found: Found[] = [];
  const memo = cacheKey ? (cache.get(cacheKey) ?? new Map<string, Cached[]>()) : new Map<string, Cached[]>();
  if (cacheKey) cache.set(cacheKey, memo);
  const keyOf = (p: ImagePlacement) => `${codec ? 'codec' : 'engine'}:${p.src.key}#${p.instr}`; // what can be decoded depends on the codec
  const images = scanImages(doc, res, codec);
  const total = new Set(images.map(keyOf).filter((k) => !memo.has(k))).size;
  let done = 0;
  for (const p of images) {
    const key = keyOf(p);
    let stamps = memo.get(key);
    if (!stamps) {
      await onProgress?.(done++, total);
      stamps = [];
      const s = doc.context.lookup(p.ref!);
      const loaded = s instanceof PDFRawStream ? (stampStats.decodes++, await loadPixels(doc, s, codec)) : null;
      if (loaded?.color) {
        // grey / black-and-white scans carry no colour to go by
        const { px } = loaded;
        for (const color of INK_COLORS) {
          const { boxes, f } = inkClusters(px, color);
          for (const [x1, y1, x2, y2] of boxes) {
            // cells → pixels (padded by one cell) → unit square (v up)
            const X1 = Math.max(0, (x1 - 1) * f);
            const Y1 = Math.max(0, (y1 - 1) * f);
            const X2 = Math.min(px.w, (x2 + 2) * f);
            const Y2 = Math.min(px.h, (y2 + 2) * f);
            let thumb: string | undefined;
            try {
              thumb = dataUrl(pngEncode(thumbnail(crop(px, X1, Y1, X2, Y2))), 'image/png');
            } catch {
              thumb = undefined;
            }
            stamps.push({ color, unit: [X1 / px.w, 1 - Y2 / px.h, X2 / px.w, 1 - Y1 / px.h], thumb });
          }
        }
      }
      memo.set(key, stamps);
      if (done === total) await onProgress?.(done, total);
    }
    const m = matrixOf(p);
    for (const st of stamps) {
      const [u1, v1, u2, v2] = st.unit;
      const poly: Poly = [apply(m, u1, v1), apply(m, u2, v1), apply(m, u2, v2), apply(m, u1, v2)];
      const xs = poly.map((q) => q[0]);
      const ys = poly.map((q) => q[1]);
      const rect = normRect(doc, p.page - 1, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
      found.push({ color: st.color, p, unit: st.unit, rect, poly, thumb: st.thumb });
    }
  }

  // the same stamp on several pages: same place (±4 % of the page), similar size
  const groups: Found[][] = [];
  for (const fd of found) {
    const cx = fd.rect.x + fd.rect.w / 2;
    const cy = fd.rect.y + fd.rect.h / 2;
    const g = groups.find((gr) => {
      const r = gr[0]!.rect;
      const ratio = (fd.rect.w * fd.rect.h) / Math.max(1e-9, r.w * r.h);
      return gr[0]!.color === fd.color && !gr.some((x) => x.p.page === fd.p.page) && Math.abs(r.x + r.w / 2 - cx) < 0.04 && Math.abs(r.y + r.h / 2 - cy) < 0.04 && ratio > 0.6 && ratio < 1.67;
    });
    if (g) g.push(fd);
    else groups.push([fd]);
  }

  return groups.map((g, n) => {
    const pages = [...new Set(g.map((x) => x.p.page))].sort((a, b) => a - b);
    const repeated = pages.length >= 2;
    const first = g[0]!;
    const red = first.color === 'red';
    const label = red ? '紅色印章' : '藍色印章 / 標誌';
    const ink = red ? '紅色' : '藍色';
    // Red repeated at the same place is almost always a classification stamp → pre-selected. Blue is not: a blue
    // mark on every page is as likely a logo or a coloured table header → always left for the user to confirm.
    const preselect = red && repeated;
    return {
      finding: {
        id: `stamp:${first.color}:p${first.p.page}:${n}`,
        kind: 'image',
        location: 'stamp',
        matchText: label,
        context: { before: '', match: label, after: '' },
        where: `${pages.length > 1 ? pagesLabel(pages) : `第 ${pages[0]} 頁`}・${label}`,
        page: pages[0],
        rects: [first.rect],
        highlights: g.map((x) => ({ page: x.p.page, rects: [x.rect] })).sort((a, b) => a.page - b.page),
        thumbnail: first.thumb,
        confidence: preselect ? 'high' : 'low',
        removable: true,
        defaultSelected: preselect,
        note: preselect
          ? `在 ${pages.length} 頁的同一位置出現，像是分級印章；只清除紅色印泥，底下的黑色文字保留`
          : red
            ? '請確認：也可能是核准章、簽名或紅筆標註；只清除紅色印泥，底下的黑色文字保留'
            : `請確認：可能是藍色印章，也可能是 Logo 或彩色表格${repeated ? `（在 ${pages.length} 頁同一位置出現）` : ''}；只清除${ink}墨跡，底下的黑色文字保留`,
      },
      remove: () => {
        for (const x of g) jobs.push({ p: x.p, polys: [x.poly], mode: 'ink', color: x.color });
      },
    };
  });
}
