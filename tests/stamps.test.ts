import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RULES } from '../src/core/rules';
import { interpretAll } from '../src/formats/pdf/content/textScan';
import { pdfHandler } from '../src/formats/pdf/handler';
import { decodePdfImage } from '../src/formats/pdf/images';
import { inkLeft, redLeft } from '../src/formats/pdf/pixels';
import { stampStats } from '../src/formats/pdf/stamps';

const ctx = { rules: [...DEFAULT_RULES] };
const W = 300;
const H = 400;
const PAPER = [240, 238, 230];
const RED = [200, 30, 40];

/** Colour scans: paper, rows of black "text", a red stamp printed over the text at the same place on every page;
 *  page 2 also carries a one-off red mark lower down. Black text is drawn last, i.e. over the red, as with real ink. */
function scanPixels(page: number, gray = false, ink: number[] = RED): Uint8Array {
  const rgb = new Uint8Array(W * H * 3);
  const set = (x: number, y: number, c: number[]) => rgb.set(c, (y * W + x) * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) set(x, y, PAPER);
  const red = (x0: number, y0: number, w: number, h: number) => {
    for (let y = y0; y < y0 + h; y++)
      for (let x = x0; x < x0 + w; x++) {
        const edge = x < x0 + 3 || x >= x0 + w - 3 || y < y0 + 3 || y >= y0 + h - 3;
        const glyph = (x - x0) % 9 < 4 && y > y0 + 8 && y < y0 + h - 8; // stamp "letters"
        if (edge || glyph) set(x, y, ink);
      }
  };
  red(180, 40, 90, 40); // the stamp, top right
  if (page === 2) red(40, 320, 50, 30); // a one-off red mark
  for (let r = 0; r < 12; r++) for (let x = 30; x < 270; x++) if (x % 7 < 4) for (let y = 30 + r * 20; y < 34 + r * 20; y++) set(x, y, [25, 25, 25]);
  if (!gray) return rgb;
  const g = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) g[i] = (rgb[i * 3]! * 3 + rgb[i * 3 + 1]! * 6 + rgb[i * 3 + 2]!) / 10;
  return g;
}

async function scanPdf(pages = 3, gray = false, ink: number[] = RED): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const c = doc.context;
  for (let p = 1; p <= pages; p++) {
    const img = c.register(c.flateStream(scanPixels(p, gray, ink), { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: gray ? 'DeviceGray' : 'DeviceRGB', BitsPerComponent: 8 }));
    const page = doc.addPage([600, 800]);
    page.node.set(PDFName.of('Contents'), c.register(c.flateStream('q 600 0 0 800 0 0 cm /S Do Q')));
    page.node.set(PDFName.of('Resources'), c.obj({ XObject: { S: img } }));
  }
  return doc.save({ useObjectStreams: false });
}

async function pagePixels(bytes: Uint8Array, page: number) {
  const doc = await PDFDocument.load(bytes);
  const im = interpretAll(doc).images.find((i) => i.page === page)!;
  return decodePdfImage(doc, doc.context.lookup(im.ref!) as PDFRawStream, 60_000_000).pixels!;
}
const box = (x0: number, y0: number, w: number, h: number) => {
  const m = new Uint8Array(W * H);
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) m[y * W + x] = 1;
  return m;
};
const darkIn = (px: { data: ArrayLike<number> }, m: Uint8Array) => {
  let n = 0;
  // black print: all three channels dark (blue ink has low red and green too, so two channels are not enough)
  for (let i = 0; i < m.length; i++) if (m[i] && px.data[i * 4]! < 80 && px.data[i * 4 + 1]! < 80 && px.data[i * 4 + 2]! < 80) n++;
  return n;
};
const STAMP = box(180, 40, 90, 40);
const ONE_OFF = box(40, 320, 50, 30);

/**
 * Realistic ink: the stamp MULTIPLIES with the page (black text stays black under it), then colour is stored at half
 * resolution like JPEG 4:2:0 — which leaves dark, barely red fringes along every stroke. Returns the page with and
 * without the stamp (ground truth).
 */
function realisticScan(): { stamped: Uint8Array; truth: Uint8Array } {
  const truth = new Uint8Array(W * H * 3);
  for (let i = 0; i < W * H; i++) truth.set(PAPER, i * 3);
  for (let r = 0; r < 12; r++) for (let x = 30; x < 270; x++) if (x % 7 < 4) for (let y = 30 + r * 20; y < 34 + r * 20; y++) truth.set([25, 25, 25], (y * W + x) * 3);
  const stamped = truth.slice();
  const ink = [200 / 255, 30 / 255, 40 / 255];
  for (let y = 40; y < 80; y++)
    for (let x = 180; x < 270; x++) {
      const edge = x < 183 || x >= 267 || y < 43 || y >= 77;
      const glyph = (x - 180) % 9 < 4 && y > 48 && y < 72;
      if (!edge && !glyph) continue;
      for (let c = 0; c < 3; c++) stamped[(y * W + x) * 3 + c] = Math.round(stamped[(y * W + x) * 3 + c]! * ink[c]!);
    }
  // 4:2:0 chroma subsampling: keep each pixel's luma, average the colour over 2×2 blocks
  const ycc = (i: number) => {
    const [r, g, b] = [stamped[i]!, stamped[i + 1]!, stamped[i + 2]!];
    return [0.299 * r + 0.587 * g + 0.114 * b, -0.1687 * r - 0.3313 * g + 0.5 * b, 0.5 * r - 0.4187 * g - 0.0813 * b];
  };
  const out = stamped.slice();
  for (let y = 0; y < H; y += 2)
    for (let x = 0; x < W; x += 2) {
      const idx = [(y * W + x) * 3, (y * W + x + 1) * 3, ((y + 1) * W + x) * 3, ((y + 1) * W + x + 1) * 3];
      const v = idx.map(ycc);
      const cb = v.reduce((a, q) => a + q[1]!, 0) / 4;
      const cr = v.reduce((a, q) => a + q[2]!, 0) / 4;
      idx.forEach((i, k) => {
        const Y = v[k]![0]!;
        out[i] = Math.max(0, Math.min(255, Math.round(Y + 1.402 * cr)));
        out[i + 1] = Math.max(0, Math.min(255, Math.round(Y - 0.344136 * cb - 0.714136 * cr)));
        out[i + 2] = Math.max(0, Math.min(255, Math.round(Y + 1.772 * cb)));
      });
    }
  return { stamped: out, truth };
}

describe('red stamps on colour scans', () => {
  it('a stamp at the same place on every page is one pre-selected finding; a one-off asks for confirmation', async () => {
    const { findings } = await pdfHandler.scan(await scanPdf(), ctx);
    const stamps = findings.filter((f) => f.location === 'stamp');
    expect(stamps.map((f) => [f.where, f.confidence, f.defaultSelected])).toEqual([
      ['第 1–3 頁・紅色印章', 'high', true],
      ['第 2 頁・紅色印章', 'low', false],
    ]);
    expect(stamps[0]!.id).toBe('stamp:red:p1:0');
    expect(stamps[0]!.highlights!.map((h) => h.page)).toEqual([1, 2, 3]);
    const r = stamps[0]!.highlights![0]!.rects[0]!;
    expect(r.x).toBeGreaterThan(0.55); // top right of the page
    expect(r.y).toBeLessThan(0.25);
    expect(stamps[0]!.thumbnail).toMatch(/^data:image\/png/);
  });

  it('removes only the red ink: the black text under the stamp is kept, other red marks are untouched', async () => {
    const input = await scanPdf();
    const { findings } = await pdfHandler.scan(input, ctx);
    const stamp = findings.find((f) => f.where === '第 1–3 頁・紅色印章')!;
    const out = await pdfHandler.apply(input, ctx, new Set([stamp.id]));
    for (const page of [1, 2, 3]) {
      const before = await pagePixels(input, page);
      const after = await pagePixels(out, page);
      expect(redLeft(before, STAMP)).toBeGreaterThan(500);
      expect(redLeft(after, STAMP), `page ${page} red left`).toBe(0);
      expect(darkIn(after, STAMP), `page ${page} text kept`).toBe(darkIn(before, STAMP));
    }
    expect(redLeft(await pagePixels(out, 2), ONE_OFF)).toBe(redLeft(await pagePixels(input, 2), ONE_OFF)); // not selected
    const again = (await pdfHandler.scan(out, ctx)).findings.filter((f) => f.location === 'stamp');
    expect(again.map((f) => f.where)).toEqual(['第 2 頁・紅色印章']); // verification: the removed stamp is gone
  });

  it('lifts the ink like the page was never stamped: no outline of the stamp, text under it intact', async () => {
    const { stamped, truth } = realisticScan();
    const doc = await PDFDocument.create();
    const c = doc.context;
    for (let p = 0; p < 2; p++) {
      const img = c.register(c.flateStream(stamped, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
      const page = doc.addPage([600, 800]);
      page.node.set(PDFName.of('Contents'), c.register(c.flateStream('q 600 0 0 800 0 0 cm /S Do Q')));
      page.node.set(PDFName.of('Resources'), c.obj({ XObject: { S: img } }));
    }
    const input = await doc.save({ useObjectStreams: false });
    const { findings } = await pdfHandler.scan(input, ctx);
    const stamp = findings.find((f) => f.location === 'stamp')!;
    expect(stamp.where).toBe('第 1–2 頁・紅色印章');
    const after = await pagePixels(await pdfHandler.apply(input, ctx, new Set([stamp.id])), 1);
    let ghost = 0;
    let textTruth = 0;
    let textKept = 0;
    let diff = 0;
    let n = 0;
    for (let y = 36; y < 84; y++)
      for (let x = 176; x < 274; x++) {
        const i = y * W + x;
        const t = truth[i * 3]!;
        const a = after.data[i * 4]!;
        if (t > 200 && (after.data[i * 4]! + after.data[i * 4 + 1]! + after.data[i * 4 + 2]!) / 3 < 200) ghost++; // a mark where the page is blank
        if (t < 80) {
          textTruth++;
          if (a < 80) textKept++;
        }
        diff += Math.abs(a - t);
        n++;
      }
    expect(redLeft(after, STAMP)).toBe(0);
    expect(ghost, 'outline of the stamp left behind').toBeLessThanOrEqual(2);
    // Trade-off, on purpose: where a text pixel shares a JPEG colour block with the stamp it carries the same red
    // tint as stamp residue; erasing residue strictly (no readable outline of the stamp) costs a few text pixels
    // exactly where stamp and text cross. Text stays readable; the stamp does not.
    expect(textKept / textTruth, 'text under the stamp kept').toBeGreaterThan(0.9);
    expect(diff / n, 'average difference from the unstamped page').toBeLessThan(6);
  });

  it('dark red lettering inside a bright frame is removed too (and would be caught if it were left)', async () => {
    const px = new Uint8Array(W * H * 3);
    for (let i = 0; i < W * H; i++) px.set(PAPER, i * 3);
    for (let r = 0; r < 4; r++) for (let x = 30; x < 150; x++) if (x % 7 < 4) for (let y = 30 + r * 20; y < 34 + r * 20; y++) px.set([25, 25, 25], (y * W + x) * 3);
    for (let y = 40; y < 80; y++)
      for (let x = 180; x < 270; x++) {
        if (x < 183 || x >= 267 || y < 43 || y >= 77) px.set([200, 30, 40], (y * W + x) * 3); // bright frame
        else if ((x - 180) % 9 < 4 && y > 50 && y < 70) px.set([80, 0, 0], (y * W + x) * 3); // dark red lettering
      }
    const doc = await PDFDocument.create();
    const c = doc.context;
    for (let p = 0; p < 2; p++) {
      const img = c.register(c.flateStream(px, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }));
      const page = doc.addPage([600, 800]);
      page.node.set(PDFName.of('Contents'), c.register(c.flateStream('q 600 0 0 800 0 0 cm /S Do Q')));
      page.node.set(PDFName.of('Resources'), c.obj({ XObject: { S: img } }));
    }
    const input = await doc.save({ useObjectStreams: false });
    const before = await pagePixels(input, 1);
    expect(redLeft(before, box(185, 52, 80, 16))).toBeGreaterThan(100); // the lettering itself counts as red ink
    const { findings } = await pdfHandler.scan(input, ctx);
    const stamp = findings.find((f) => f.location === 'stamp')!;
    const after = await pagePixels(await pdfHandler.apply(input, ctx, new Set([stamp.id])), 1);
    expect(redLeft(after, STAMP)).toBe(0);
    let marks = 0;
    for (let y = 40; y < 80; y++) for (let x = 180; x < 270; x++) if (after.data[(y * W + x) * 4]! < 200) marks++;
    expect(marks, 'lettering left as grey shapes').toBe(0);
    expect(darkIn(after, box(30, 30, 120, 80))).toBe(darkIn(before, box(30, 30, 120, 80))); // text elsewhere untouched
  });

  it('blue stamps: found, never pre-selected (could be a logo), and only the blue ink is lifted', async () => {
    const BLUE = [40, 60, 200];
    const input = await scanPdf(3, false, BLUE);
    const { findings } = await pdfHandler.scan(input, ctx);
    const stamps = findings.filter((f) => f.location === 'stamp');
    expect(stamps.map((f) => [f.where, f.confidence, f.defaultSelected])).toEqual([
      ['第 1–3 頁・藍色印章 / 標誌', 'low', false],
      ['第 2 頁・藍色印章 / 標誌', 'low', false],
    ]);
    const out = await pdfHandler.apply(input, ctx, new Set([stamps[0]!.id]));
    for (const page of [1, 2, 3]) {
      const before = await pagePixels(input, page);
      const after = await pagePixels(out, page);
      expect(inkLeft(before, STAMP, 'blue')).toBeGreaterThan(500);
      expect(inkLeft(after, STAMP, 'blue'), `page ${page} blue left`).toBe(0);
      expect(darkIn(after, STAMP), `page ${page} text kept`).toBe(darkIn(before, STAMP));
    }
  });

  it('re-scans of the same file reuse the detection; a cleaned output is checked afresh', async () => {
    const input = await scanPdf();
    const start = stampStats.decodes;
    const first = await pdfHandler.scan(input, ctx);
    expect(stampStats.decodes - start).toBe(3); // one decode per page image
    const again = await pdfHandler.scan(input, { ...ctx, regions: [{ id: 'r', rect: { x: 0.1, y: 0.5, w: 0.2, h: 0.1 }, from: 1, to: 1 }] });
    expect(stampStats.decodes - start).toBe(3); // a region change: no new decodes
    expect(again.findings.filter((f) => f.location === 'stamp').map((f) => f.id)).toEqual(first.findings.filter((f) => f.location === 'stamp').map((f) => f.id));
    const out = await pdfHandler.apply(input, ctx, new Set([first.findings.find((f) => f.location === 'stamp')!.id]));
    await pdfHandler.scan(out, ctx);
    expect(stampStats.decodes - start).toBeGreaterThan(3); // the output is decoded again
  });

  it('reports progress per decoded image while scanning, and none when the detection is cached', async () => {
    const input = await scanPdf();
    const seen: string[] = [];
    const onProgress = (label: string, done: number, total: number) => void seen.push(`${label} ${done}/${total}`);
    await pdfHandler.scan(input, { ...ctx, onProgress });
    expect(seen).toEqual(['尋找彩色印章 0/3', '尋找彩色印章 1/3', '尋找彩色印章 2/3', '尋找彩色印章 3/3']);
    seen.length = 0;
    await pdfHandler.scan(input, { ...ctx, onProgress });
    expect(seen).toEqual([]);
  });

  it('grey scans have no colour to go by: nothing is reported', async () => {
    const { findings } = await pdfHandler.scan(await scanPdf(2, true), ctx);
    expect(findings.some((f) => f.location === 'stamp')).toBe(false);
  });

  it('reports progress per image while erasing', async () => {
    const input = await scanPdf();
    const { findings } = await pdfHandler.scan(input, ctx);
    const seen: string[] = [];
    await pdfHandler.apply(input, { ...ctx, onProgress: (label, done, total) => void seen.push(`${label} ${done}/${total}`) }, new Set(findings.filter((f) => f.location === 'stamp').map((f) => f.id)));
    expect(seen[0]).toBe('清除掃描影像 0/3');
    expect(seen[seen.length - 1]).toBe('清除掃描影像 3/3');
  });
});
