import { readFileSync } from 'node:fs';
import { PDFDocument, PDFName, PDFRawStream, PDFRef } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { compileRules } from '../src/core/matcher';
import { DEFAULT_RULES } from '../src/core/rules';
import type { Region } from '../src/core/types';
import { interpretAll } from '../src/formats/pdf/content/textScan';
import { pdfHandler } from '../src/formats/pdf/handler';
import { decodePdfImage } from '../src/formats/pdf/images';
import { rawScan } from '../src/verify/raw';

const ctx = { rules: [...DEFAULT_RULES] };
const load = (name: string) => new Uint8Array(readFileSync(`tests/fixtures/${name}`));
const latin1 = (b: Uint8Array) => new TextDecoder('latin1').decode(b);

/** Decoded pixels (RGBA) of the image drawn on `page` (1-based), plus how many image objects the file has. */
async function pageImage(bytes: Uint8Array, page = 1) {
  const doc = await PDFDocument.load(bytes);
  const res = interpretAll(doc);
  const im = res.images.find((i) => i.page === page)!;
  const s = doc.context.lookup(im.ref!) as PDFRawStream;
  const px = decodePdfImage(doc, s, 60_000_000).pixels!;
  const images = [...doc.context.enumerateIndirectObjects()].filter(([, o]) => o instanceof PDFRawStream && o.dict.get(PDFName.of('Subtype'))?.toString() === '/Image' && !o.dict.get(PDFName.of('ImageMask'))).length;
  return { px, s, images, ref: im.ref as PDFRef };
}
/** Number of dark pixels in the image rectangle [x0, y0, x1, y1) (pixel coordinates, row 0 at the top). */
function dark(px: { w: number; data: ArrayLike<number> }, [x0, y0, x1, y1]: number[], threshold = 128): number {
  let n = 0;
  for (let y = y0!; y < y1!; y++) for (let x = x0!; x < x1!; x++) if (px.data[(y * px.w + x) * 4]! < threshold) n++;
  return n;
}

// scanned.pdf: an 850×1100 grey scan; "CONFIDENTIAL" burnt in at about (80, 72), body text at (80, 200),
// a box outline [60, 60, 330, 100]; an invisible OCR text layer on top says where the words are.
const LABEL = [78, 68, 160, 86];
const BODY = [78, 196, 260, 214];

describe('scanned pages: the OCR text layer guides pixel erasure', () => {
  it('erases the label from the image itself, keeps everything else, drops the original image', async () => {
    const input = load('scanned.pdf');
    const before = await pageImage(input);
    expect(dark(before.px, LABEL)).toBeGreaterThan(20);
    const scan = await pdfHandler.scan(input, ctx);
    const label = scan.findings.find((f) => f.matchText === 'CONFIDENTIAL')!;
    const out = await pdfHandler.apply(input, ctx, new Set([label.id]));

    const after = await pageImage(out);
    expect(dark(after.px, LABEL)).toBe(0); // gone from the pixels
    expect(dark(after.px, BODY)).toBe(dark(before.px, BODY)); // body text untouched, pixel for pixel
    expect(dark(after.px, [60, 60, 62, 100])).toBe(dark(before.px, [60, 60, 62, 100])); // box outline (left edge) untouched
    expect(after.images).toBe(1); // the erased copy replaced the original, which was garbage-collected
    expect(after.ref.toString()).not.toBe(before.ref.toString());
    expect(rawScan('pdf', out, compileRules(DEFAULT_RULES))).toEqual([]);
    expect((await pdfHandler.scan(out, ctx)).findings.some((f) => f.matchText === 'CONFIDENTIAL')).toBe(false);
  });

  it('nothing selected → the image is not touched', async () => {
    const input = load('scanned.pdf');
    const out = await pdfHandler.apply(input, ctx, new Set());
    expect(dark((await pageImage(out)).px, LABEL)).toBe(dark((await pageImage(input)).px, LABEL));
  });
});

describe('regions on scanned pages erase pixels', () => {
  // body line "Quarterly report for the board": pixels (80..250, 200..212) of 850×1100 → normalised page rect
  const region: Region = { id: 'b', rect: { x: 75 / 850, y: 194 / 1100, w: (262 - 75) / 850, h: (216 - 194) / 1100 }, from: 1, to: 1 };

  it('erases exactly the boxed area, verification sees it is clean', async () => {
    const input = load('scanned.pdf');
    const rctx = { ...ctx, regions: [region] };
    const scan = await pdfHandler.scan(input, rctx);
    expect(scan.regionStats!.b).toMatchObject({ erased: 1, partial: 0, images: 0 });
    const f = scan.findings.find((x) => x.id === 'region:b')!;
    expect(f.note).toMatch(/清除 1 張影像中框內的像素/);
    const out = await pdfHandler.apply(input, rctx, new Set([f.id]));
    const before = await pageImage(input);
    const after = await pageImage(out);
    expect(dark(before.px, BODY)).toBeGreaterThan(20);
    expect(dark(after.px, BODY)).toBe(0);
    expect(dark(after.px, LABEL)).toBe(dark(before.px, LABEL)); // outside the box: untouched
    // a normal re-scan still sees the image under the box; a verification scan decodes it and sees it is blank
    expect((await pdfHandler.scan(out, { ...rctx, verify: true })).findings.some((x) => x.kind === 'region')).toBe(false);
    expect((await pdfHandler.scan(input, { ...rctx, verify: true })).findings.some((x) => x.kind === 'region')).toBe(true);
  });
});

/** One page per entry; every page draws the image `ref` at 400×400 pt from (100, 100). */
async function imagePdf(make: (c: PDFDocument['context']) => PDFRef, pages = 1): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ref = make(doc.context);
  for (let i = 0; i < pages; i++) {
    const page = doc.addPage([600, 600]);
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream('q 400 0 0 400 100 100 cm /I Do Q')));
    page.node.set(PDFName.of('Resources'), doc.context.obj({ XObject: { I: ref } }));
  }
  return doc.save({ useObjectStreams: false });
}
/** 8×8 grey paper (240) with a black 2×2 mark in each corner. */
function cornerMarks(c: PDFDocument['context']): PDFRef {
  const g = new Uint8Array(64).fill(240);
  for (const [x0, y0] of [[0, 0], [6, 0], [0, 6], [6, 6]] as const) for (let y = y0; y < y0 + 2; y++) for (let x = x0; x < x0 + 2; x++) g[y * 8 + x] = 0;
  return c.register(c.flateStream(g, { Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
}
// the top-left quarter of the image on the page: user x 100..300, y 300..500 → normalised (origin top-left)
const TOP_LEFT = { x: 100 / 600, y: 100 / 600, w: 200 / 600, h: 200 / 600 };

describe('pixel erasure: orientation, 1-bit images, stencil masks, shared images', () => {
  it('maps the box to the right pixels (row 0 is the top of the image) and fills with the paper colour', async () => {
    const input = await imagePdf(cornerMarks);
    const rctx = { ...ctx, regions: [{ id: 'q', rect: TOP_LEFT, from: 1, to: 1 }] };
    const out = await pdfHandler.apply(input, rctx, new Set(['region:q']));
    const { px } = await pageImage(out);
    expect(dark(px, [0, 0, 2, 2])).toBe(0); // top-left mark: inside the box → erased
    expect(dark(px, [6, 0, 8, 2])).toBe(4); // top-right: outside → kept
    expect(dark(px, [0, 6, 2, 8])).toBe(4); // bottom-left: outside → kept (so rows are not flipped)
    expect(px.data[0]).toBe(240); // filled with the surrounding paper, not white
  });

  it('1-bit black-and-white images stay 1-bit', async () => {
    const input = await imagePdf((c) => c.register(c.flateStream(new Uint8Array(8).fill(0), { Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, ColorSpace: 'DeviceGray', BitsPerComponent: 1 })));
    const out = await pdfHandler.apply(input, { ...ctx, regions: [{ id: 'q', rect: TOP_LEFT, from: 1, to: 1 }] }, new Set(['region:q']));
    const { px, s } = await pageImage(out);
    expect(s.dict.get(PDFName.of('BitsPerComponent'))?.toString()).toBe('1');
    expect(dark(px, [0, 0, 4, 4])).toBe(0);
    expect(dark(px, [4, 4, 8, 8])).toBe(16);
  });

  it('stencil masks (/ImageMask) lose the painted samples inside the box', async () => {
    const input = await imagePdf((c) => c.register(c.flateStream(new Uint8Array(8).fill(0), { Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, ImageMask: true, BitsPerComponent: 1 })));
    const out = await pdfHandler.apply(input, { ...ctx, regions: [{ id: 'q', rect: TOP_LEFT, from: 1, to: 1 }] }, new Set(['region:q']));
    const doc = await PDFDocument.load(out);
    const im = interpretAll(doc).images[0]!;
    const s = doc.context.lookup(im.ref!) as PDFRawStream;
    expect(s.dict.get(PDFName.of('ImageMask'))?.toString()).toBe('true');
    const bits = decodePdfImageMask(s);
    // 0 = painted (default /Decode): top-left 4×4 now unpainted (1), the rest still painted (0)
    expect(bits.slice(0, 4).map((row) => row.slice(0, 4).join(''))).toEqual(['1111', '1111', '1111', '1111']);
    expect(bits[6]!.join('')).toBe('00000000');
  });

  it('images with an explicit /Mask are not erased (their transparency would be lost across the whole image)', async () => {
    const input = await imagePdf((c) => {
      const g = new Uint8Array(64).fill(240);
      return c.register(c.flateStream(g, { Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Mask: [240, 240] }));
    });
    const scan = await pdfHandler.scan(input, { ...ctx, regions: [{ id: 'q', rect: TOP_LEFT, from: 1, to: 1 }] });
    expect(scan.regionStats!.q).toMatchObject({ erased: 0, partial: 1 });
  });

  it('an image shared by several pages is only changed where the region applies', async () => {
    const input = await imagePdf(cornerMarks, 2);
    const one = await pdfHandler.apply(input, { ...ctx, regions: [{ id: 'q', rect: TOP_LEFT, from: 1, to: 1 }] }, new Set(['region:q']));
    expect(dark((await pageImage(one, 1)).px, [0, 0, 2, 2])).toBe(0);
    expect(dark((await pageImage(one, 2)).px, [0, 0, 2, 2])).toBe(4); // page 2 still draws the original
    expect((await pageImage(one, 2)).images).toBe(2); // original kept (page 2) + erased copy (page 1)
    const both = await pdfHandler.apply(input, { ...ctx, regions: [{ id: 'q', rect: TOP_LEFT, from: 1, to: 2 }] }, new Set(['region:q']));
    expect((await pageImage(both, 2)).images).toBe(2); // two erased copies; the original is gone
    expect(dark((await pageImage(both, 2)).px, [0, 0, 2, 2])).toBe(0);
  });
});

function decodePdfImageMask(s: PDFRawStream): number[][] {
  const doc = s.dict.context;
  void doc;
  const bytes = require('pdf-lib').decodePDFRawStream(s).decode() as Uint8Array;
  const rows: number[][] = [];
  for (let y = 0; y < 8; y++) rows.push([0, 1, 2, 3, 4, 5, 6, 7].map((x) => (bytes[y] >> (7 - x)) & 1));
  return rows;
}

void latin1;
