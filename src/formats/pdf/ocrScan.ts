import { PDFRawStream, type PDFDocument } from 'pdf-lib';
import type { Candidate } from '../../core/candidates';
import type { PixelCodec } from '../../core/image';
import type { CompiledRules } from '../../core/matcher';
import { matchSegments, type Segment } from '../../core/segments';
import type { LocationKind, NormRect, ScanContext } from '../../core/types';
import type { OcrPages, OcrWord } from '../../ocr/types';

type OcrWordBox = OcrWord['box'];
import { apply, type ImagePlacement, type InterpretResult, type Matrix } from './content/interpret';
import { denormRect, normRect } from './pdfdoc';
import { erasable, loadPixels, type PixelJob, type Poly } from './pixels';

/**
 * OCR on scanned pages that have NO text layer (pages with one are already handled through it).
 *
 * The scan stores recognised words with the document so matching, removal and verification use the same boxes.
 */

function matrixOf(p: ImagePlacement): Matrix {
  const [q0, q1, , q3] = p.quad as [[number, number], [number, number], [number, number], [number, number]];
  return [q1[0] - q0[0], q1[1] - q0[1], q3[0] - q0[0], q3[1] - q0[1], q0[0], q0[1]];
}

const quadArea = (doc: PDFDocument, p: ImagePlacement) => {
  const xs = p.quad.map((q) => q[0]);
  const ys = p.quad.map((q) => q[1]);
  const r = normRect(doc, p.page - 1, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
  return r.w * r.h;
};

/** Pages that are one big erasable image with no text at all — where OCR can find (and the tool can erase) labels. */
export function ocrCandidatesPages(doc: PDFDocument, res: InterpretResult, codec?: PixelCodec): number[] {
  const withText = new Set(res.runs.filter((r) => r.glyphs.length).map((r) => r.page));
  const pages = new Set<number>();
  for (const im of res.images) if (!withText.has(im.page) && im.src.kind === 'page' && quadArea(doc, im) > 0.6 && erasable(doc, im, codec)) pages.add(im.page);
  return [...pages].sort((a, b) => a - b);
}

/** The image OCR reads on a page: its largest erasable image drawn by the page itself. */
function pageImage(doc: PDFDocument, res: InterpretResult, page: number, erasableFn: (p: ImagePlacement) => boolean): ImagePlacement | undefined {
  return res.images.filter((i) => i.page === page && i.src.kind === 'page' && i.ref && erasableFn(i)).sort((a, b) => quadArea(doc, b) - quadArea(doc, a))[0];
}

/** Decode and recognise one scan image at a time. Missing entries indicate pages we couldn't read. */
export async function recognizeScanPages(
  doc: PDFDocument,
  res: InterpretResult,
  pages: readonly number[],
  recognize: NonNullable<ScanContext['recognizeOcr']>,
  ctx: Pick<ScanContext, 'pixels' | 'onProgress' | 'checkpoint'>,
): Promise<OcrPages> {
  const ocr: OcrPages = {};
  for (const [index, page] of pages.entries()) {
    await ctx.checkpoint?.();
    await ctx.onProgress?.('辨識掃描頁（OCR）', index + 1, pages.length);
    const im = pageImage(doc, res, page, (p) => erasable(doc, p, ctx.pixels));
    if (!im) continue;
    const stream = doc.context.lookup(im.ref!);
    if (!(stream instanceof PDFRawStream)) continue;

    const loaded = await loadPixels(doc, stream, ctx.pixels).catch(() => null);
    if (!loaded) continue;
    await ctx.checkpoint?.();
    const { px } = loaded;
    let lines;
    try {
      lines = await recognize(px);
    } catch {
      // A failed worker can leave the rest of the scan unreadable. Keep the pages already recognised.
      break;
    }
    await ctx.checkpoint?.();
    const m = matrixOf(im);
    ocr[page] = lines.map(({ words }) => ({
      words: words.filter(({ text }) => text.trim()).map(({ text, conf, bbox }) => {
        const box = { x0: bbox.x0 / px.w, y0: bbox.y0 / px.h, x1: bbox.x1 / px.w, y1: bbox.y1 / px.h };
        const points = [
          apply(m, box.x0, 1 - box.y0), apply(m, box.x1, 1 - box.y0),
          apply(m, box.x1, 1 - box.y1), apply(m, box.x0, 1 - box.y1),
        ];
        const xs = points.map(([x]) => x);
        const ys = points.map(([, y]) => y);
        const rect = normRect(doc, page - 1, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
        return { text, conf, box, rect };
      }),
    }));
  }
  return ocr;
}

const union = (rs: NormRect[]): NormRect => {
  const x1 = Math.min(...rs.map((r) => r.x));
  const y1 = Math.min(...rs.map((r) => r.y));
  const x2 = Math.max(...rs.map((r) => r.x + r.w));
  const y2 = Math.max(...rs.map((r) => r.y + r.h));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
};

export interface OcrOptions {
  erasable: (p: ImagePlacement) => boolean;
  /** verification scans: does the image still show something inside the polygons? */
  ink?: (p: ImagePlacement, polys: Poly[]) => Promise<boolean>;
}

export async function ocrFindings(doc: PDFDocument, res: InterpretResult, ocr: OcrPages, compiled: CompiledRules, jobs: PixelJob[], opts: OcrOptions): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const [pageKey, lines] of Object.entries(ocr)) {
    const page = Number(pageKey);
    if (!(page >= 1 && page <= doc.getPageCount())) continue;
    const images = res.images.filter((im) => im.page === page && im.src.kind === 'page' && opts.erasable(im));
    const ocrImage = pageImage(doc, res, page, opts.erasable);
    for (const [li, line] of lines.entries()) {
      if (!line.words.length) continue;
      // words with an inferred space between them (CJK labels split into single characters still match)
      const segments: Segment[] = [];
      const wordOfSeg: Array<number | null> = [];
      line.words.forEach((w, wi) => {
        if (wi) {
          segments.push({ text: ' ', virtual: true });
          wordOfSeg.push(null);
        }
        segments.push({ text: w.text });
        wordOfSeg.push(wi);
      });
      for (const h of matchSegments(segments, compiled)) {
        const words = [...new Set(h.pieces.map((p) => wordOfSeg[p.seg]).filter((x): x is number => x !== null && x !== undefined))].map((wi) => line.words[wi]!);
        if (!words.length) continue;
        const rect = union(words.map((w) => w.rect));
        let polys: Poly[];
        let targets: ImagePlacement[];
        const boxes = words.map((w) => w.box).filter((b): b is NonNullable<OcrWordBox> => !!b);
        if (ocrImage && boxes.length === words.length) {
          // pad in the IMAGE, by the character height there, then map onto the page (correct for any rotation)
          const b = { x0: Math.min(...boxes.map((x) => x.x0)), y0: Math.min(...boxes.map((x) => x.y0)), x1: Math.max(...boxes.map((x) => x.x1)), y1: Math.max(...boxes.map((x) => x.y1)) };
          const pv = (b.y1 - b.y0) * 0.3;
          const ph = (b.y1 - b.y0) * 0.25;
          const m = matrixOf(ocrImage);
          polys = [
            [
              [b.x0 - ph, b.y1 + pv],
              [b.x1 + ph, b.y1 + pv],
              [b.x1 + ph, b.y0 - pv],
              [b.x0 - ph, b.y0 - pv],
            ].map(([x, y]) => apply(m, x!, 1 - y!)),
          ];
          targets = [ocrImage];
        } else {
          // words without an image box (older data): pad on the page
          const pad = Math.min(rect.h, rect.w) * 0.3;
          const padded = { x: rect.x - pad, y: rect.y - pad, w: rect.w + 2 * pad, h: rect.h + 2 * pad };
          const [x1, y1, x2, y2] = denormRect(doc, page - 1, padded);
          polys = [
            [
              [x1, y1],
              [x2, y1],
              [x2, y2],
              [x1, y2],
            ],
          ];
          targets = images.filter((im) => {
            const xs = im.quad.map((q) => q[0]);
            const ys = im.quad.map((q) => q[1]);
            return Math.min(...xs) < x2 && Math.max(...xs) > x1 && Math.min(...ys) < y2 && Math.max(...ys) > y1;
          });
        }
        if (!targets.length) continue; // nothing this tool could erase
        if (opts.ink) {
          let left = false;
          for (const im of targets) if (await opts.ink(im, polys)) left = true;
          if (!left) continue; // verification: already erased
        }
        const conf = Math.round(Math.min(...words.map((w) => w.conf)));
        // the space we inferred between OCR words is not part of the label when both sides are CJK ("機 密" → "機密")
        const tidy = (t: string) => t.replace(/(?<=[\u3000-\u9fff\uf900-\ufaff])\s+(?=[\u3000-\u9fff\uf900-\ufaff])/g, '');
        const location: LocationKind = rect.y + rect.h < 0.1 ? 'header' : rect.y > 0.9 ? 'footer' : 'body';
        out.push({
          finding: {
            id: `ocr:p${page}:L${li}:${h.start}-${h.end}`,
            kind: 'text',
            location,
            ruleId: h.ruleId,
            matchText: tidy(h.text),
            context: { before: h.context.before, match: tidy(h.context.match), after: h.context.after },
            where: `第 ${page} 頁・掃描影像（OCR）`,
            page,
            rects: [rect],
            confidence: conf >= 80 ? 'high' : 'medium',
            removable: true,
            defaultSelected: true,
            note: `OCR 在掃描影像上辨識到（信心 ${conf}%）：會清除影像上這個字的範圍（像素層級刪除）`,
          },
          remove: () => {
            for (const im of targets) jobs.push({ p: im, polys });
          },
        });
      }
    }
  }
  return out;
}
