import { readFileSync } from 'node:fs';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_RULES } from '../src/core/rules';
import { interpretAll } from '../src/formats/pdf/content/textScan';
import { pdfHandler } from '../src/formats/pdf/handler';
import { decodePdfImage } from '../src/formats/pdf/images';
import type { OcrPages } from '../src/ocr/types';
import { patchTesseractWorker } from '../src/ocr/workerPatch';

const ctx = { rules: [...DEFAULT_RULES] };
const W = 400;
const H = 560;
const LABEL = { x0: 40, y0: 20, x1: 200, y1: 44 }; // "CONFIDENTIAL" burnt into the scan
const BODY = { x0: 40, y0: 200, x1: 300, y1: 220 };
const ZH = { x0: 40, y0: 520, x1: 100, y1: 540 }; // "機密" in the footer
const recognizeLabel = () => Promise.resolve([{ words: [{ text: 'CONFIDENTIAL', conf: 91, bbox: LABEL }] }]);

/** A scan without any text layer: paper with three dark blocks standing in for printed words. */
async function scan(rotate = 0, extra?: typeof LABEL): Promise<Uint8Array> {
  const g = new Uint8Array(W * H).fill(238);
  for (const b of [LABEL, BODY, ZH, ...(extra ? [extra] : [])]) for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) if (x % 5 < 3) g[y * W + x] = 30;
  const doc = await PDFDocument.create();
  const c = doc.context;
  const img = c.register(c.flateStream(g, { Type: 'XObject', Subtype: 'Image', Width: W, Height: H, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
  const page = doc.addPage([400, 560]);
  page.node.set(PDFName.of('Contents'), c.register(c.flateStream('q 400 0 0 560 0 0 cm /S Do Q')));
  page.node.set(PDFName.of('Resources'), c.obj({ XObject: { S: img } }));
  if (rotate) page.setRotation({ type: 'degrees', angle: rotate } as never);
  return doc.save({ useObjectStreams: false });
}
const norm = (b: typeof LABEL) => ({ x: b.x0 / W, y: b.y0 / H, w: (b.x1 - b.x0) / W, h: (b.y1 - b.y0) / H });
/** What the OCR engine would return for that page (words already mapped to page rectangles). */
const OCR: OcrPages = {
  1: [
    { words: [{ text: 'CONFIDENTIAL', rect: norm(LABEL), conf: 91 }] },
    { words: [{ text: 'Quarterly', rect: norm({ ...BODY, x1: 150 }), conf: 88 }, { text: 'report', rect: norm({ ...BODY, x0: 160 }), conf: 90 }] },
    // Tesseract often returns CJK one character per word
    { words: [{ text: '機', rect: norm({ ...ZH, x1: 70 }), conf: 77 }, { text: '密', rect: norm({ ...ZH, x0: 70 }), conf: 82 }] },
  ],
};
async function pixels(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  const im = interpretAll(doc).images[0]!;
  return decodePdfImage(doc, doc.context.lookup(im.ref!) as PDFRawStream, 60_000_000).pixels!;
}
const dark = (px: { data: ArrayLike<number> }, b: typeof LABEL) => {
  let n = 0;
  for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) if (px.data[(y * W + x) * 4]! < 128) n++;
  return n;
};

describe('OCR on scans without a text layer (engine side)', () => {
  it('automatically recognises an image-only page and skips pages with visible or invisible text', async () => {
    const doc = await PDFDocument.load(await scan());
    const layer = await PDFDocument.load(new Uint8Array(readFileSync('tests/fixtures/scanned.pdf')));
    doc.addPage((await doc.copyPages(layer, [0]))[0]!);
    doc.addPage().drawText('Confidential');
    const input = await doc.save();
    const recognizeOcr = vi.fn(recognizeLabel);
    const result = await pdfHandler.scan(input, { ...ctx, recognizeOcr });
    expect(recognizeOcr).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ w: W, h: H }));
    expect(Object.keys(result.ocr!)).toEqual(['1']);
    const r = result.ocr![1]![0]!.words[0]!.rect;
    expect(r.x).toBeCloseTo(LABEL.x0 / W, 5);
    expect(r.y).toBeCloseTo(LABEL.y0 / H, 5);
    expect(result.findings.filter((f) => f.id.startsWith('ocr:')).map((f) => f.page)).toEqual([1]);
    expect(result.findings.some((f) => f.page === 3 && f.matchText === 'Confidential')).toBe(true);
    const rescanned = await pdfHandler.scan(input, { ...ctx, ocr: result.ocr, recognizeOcr });
    expect(rescanned.findings.map((f) => f.id)).toEqual(result.findings.map((f) => f.id));
    expect(recognizeOcr).toHaveBeenCalledTimes(1);
  });

  it('keeps findings and identifies unread pages if the OCR worker fails partway through', async () => {
    const doc = await PDFDocument.load(await scan());
    doc.addPage((await doc.copyPages(doc, [0]))[0]!);
    doc.addPage((await doc.copyPages(doc, [0]))[0]!);
    const recognizeOcr = vi.fn(recognizeLabel).mockImplementationOnce(recognizeLabel).mockRejectedValueOnce(new Error('Engine failed'));
    const input = await doc.save();
    const result = await pdfHandler.scan(input, { ...ctx, recognizeOcr });
    expect(Object.keys(result.ocr!)).toEqual(['1']);
    expect(result.findings.some((f) => f.id.startsWith('ocr:p1:'))).toBe(true);
    expect(result.warnings).toContain('第 2、3 頁的掃描影像未完成 OCR 辨識。請檢查預覽，並用「✂️ 框選」清除影像上的標籤。');
    expect(recognizeOcr).toHaveBeenCalledTimes(2);
  });

  it('turns recognised labels into findings — CJK split into single characters too', async () => {
    const { findings } = await pdfHandler.scan(await scan(), { ...ctx, ocr: OCR });
    const ocr = findings.filter((f) => f.id.startsWith('ocr:'));
    expect(ocr.map((f) => [f.matchText, f.location, f.confidence])).toEqual([
      ['CONFIDENTIAL', 'header', 'high'],
      ['機密', 'footer', 'medium'],
    ]);
    expect(ocr[0]!.where).toBe('第 1 頁・掃描影像（OCR）');
  });

  it('erases the label from the image; body untouched; verification sees it is gone', async () => {
    const input = await scan();
    const octx = { ...ctx, ocr: OCR };
    const { findings } = await pdfHandler.scan(input, octx);
    const out = await pdfHandler.apply(input, octx, new Set(findings.filter((f) => f.id.startsWith('ocr:')).map((f) => f.id)));
    const before = await pixels(input);
    const after = await pixels(out);
    expect(dark(before, LABEL)).toBeGreaterThan(1000);
    expect(dark(after, LABEL)).toBe(0);
    expect(dark(after, ZH)).toBe(0);
    expect(dark(after, BODY)).toBe(dark(before, BODY));
    // the stored OCR words still say "CONFIDENTIAL": a verification scan decodes the image and finds it blank
    expect((await pdfHandler.scan(out, { ...octx, verify: true })).findings.some((f) => f.id.startsWith('ocr:'))).toBe(false);
    expect((await pdfHandler.scan(input, { ...octx, verify: true })).findings.some((f) => f.id.startsWith('ocr:'))).toBe(true);
  });
});

describe('OCR erasure on a page shown rotated by 90°', () => {
  it('pads by the character height in the image, so a long label does not take its neighbours with it', async () => {
    const BELOW = { x0: 40, y0: 54, x1: 200, y1: 70 }; // another line just under the label (10 px gap)
    const input = await scan(90, BELOW);
    const { findings, ocr } = await pdfHandler.scan(input, { ...ctx, recognizeOcr: recognizeLabel });
    const rect = ocr![1]![0]!.words[0]!.rect;
    expect(rect.h).toBeGreaterThan(rect.w); // displayed sideways
    const f = findings.find((x) => x.id.startsWith('ocr:'))!;
    const out = await pdfHandler.apply(input, { ...ctx, ocr }, new Set([f.id]));
    const before = await pixels(input);
    const after = await pixels(out);
    expect(dark(after, LABEL)).toBe(0);
    expect(dark(after, BELOW)).toBe(dark(before, BELOW)); // the neighbouring line survives
  });
});

describe('Tesseract.js worker patch', () => {
  it('fixes the language-name bug in the bundled worker, exactly once', () => {
    const code = readFileSync('node_modules/tesseract.js/dist/worker.min.js', 'utf8');
    const out = patchTesseractWorker(code);
    expect(out).not.toMatch(/"string"==typeof (\w)\?\1:\1\.data/);
    expect(out).toMatch(/"string"==typeof (\w)\?\1:\1\.code/);
  });

  it('fails loudly if tesseract.js changes', () => {
    expect(() => patchTesseractWorker('nothing to patch')).toThrow(/tesseract\.js changed/);
  });
});
