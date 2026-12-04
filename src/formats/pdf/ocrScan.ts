import { PDFRawStream, type PDFDocument } from 'pdf-lib';
import type { Candidate } from '../../core/candidates';
import type { PixelCodec, Pixels } from '../../core/image';
import type { CompiledRules } from '../../core/matcher';
import { matchSegments, type Segment } from '../../core/segments';
import type { LocationKind, NormRect } from '../../core/types';
import type { OcrPages, OcrWord } from '../../ocr/types';

type OcrWordBox = OcrWord['box'];
import { apply, type ImagePlacement, type InterpretResult, type Matrix } from './content/interpret';
import { interpretAll } from './content/textScan';
import { denormRect, loadPdf, normRect } from './pdfdoc';
import { erasable, loadPixels, type PixelJob, type Poly } from './pixels';

/**
 * OCR on scanned pages that have NO text layer (pages with one are already handled through it).
 *
 * The OCR itself runs in the UI (OCR edition only); its words are stored with the document (`ScanContext.ocr`), so a
 * scan, the clean and the verification all see the same words. Here those words are matched like any other text and
 * each hit becomes a finding that erases the word's box from the page image (pixel-level, see pixels.ts).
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

export interface OcrTarget {
  page: number;
  pixels: Pixels;
  /** a box in image pixels (row 0 at the top) → rectangle normalised to the displayed page */
  toRect(b: { x0: number; y0: number; x1: number; y1: number }): NormRect;
}

/** The image OCR reads on a page: its largest erasable image drawn by the page itself. */
function pageImage(doc: PDFDocument, res: InterpretResult, page: number, erasableFn: (p: ImagePlacement) => boolean): ImagePlacement | undefined {
  return res.images.filter((i) => i.page === page && i.src.kind === 'page' && i.ref && erasableFn(i)).sort((a, b) => quadArea(doc, b) - quadArea(doc, a))[0];
}

/**
 * The page images OCR should read, decoded at full resolution — ONE AT A TIME (a 300-dpi A4 scan is ~35 MB of
 * pixels; decoding a 100-page document up front would hold gigabytes): consume with `for await` and let each page's
 * pixels go before the next is decoded.
 */
export async function* ocrTargets(bytes: Uint8Array, pages: readonly number[], codec?: PixelCodec): AsyncGenerator<OcrTarget> {
  const doc = await loadPdf(bytes);
  const res = interpretAll(doc);
  for (const page of pages) {
    const im = pageImage(doc, res, page, (p) => erasable(doc, p, codec));
    const s = im && doc.context.lookup(im.ref!);
    if (!im || !(s instanceof PDFRawStream)) continue;
    const loaded = await loadPixels(doc, s, codec);
    if (!loaded) continue;
    const { px } = loaded;
    const m = matrixOf(im);
    yield {
      page,
      pixels: px,
      toRect: (b) => {
        const pts = [
          [b.x0, b.y0],
          [b.x1, b.y0],
          [b.x1, b.y1],
          [b.x0, b.y1],
        ].map(([x, y]) => apply(m, x! / px.w, 1 - y! / px.h));
        const xs = pts.map((q) => q[0]);
        const ys = pts.map((q) => q[1]);
        return normRect(doc, page - 1, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
      },
    };
  }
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
