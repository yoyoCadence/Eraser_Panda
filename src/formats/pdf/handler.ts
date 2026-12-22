import { applyCandidates, unitCandidates, type Candidate } from '../../core/candidates';
import { compileRules } from '../../core/matcher';
import type { FormatHandler, ScanContext, ScanResult } from '../../core/types';
import { forkScoped } from './content/fork';
import { applyPlan, scanPageText } from './content/textScan';
import { dropImageResources, fullyDeletedImages, scanPdfImages } from './images';
import { scanPdfMetadata } from './metadata';
import { loadPdf, normRect, savePdf } from './pdfdoc';
import { erasable, inkInside, runPixelJobs } from './pixels';
import { scanRegions } from './regions';
import { scanStamps } from './stamps';
import { ocrCandidatesPages, ocrFindings, recognizeScanPages } from './ocrScan';
import { scanAnnotations, scanAttachments, scanFormFields, scanOutlines, scanStructTree } from './structure';

async function collect(bytes: Uint8Array, ctx: ScanContext, recognize?: ScanContext['recognizeOcr'], editing = false) {
  const doc = await loadPdf(bytes);
  const compiled = compileRules(ctx.rules);
  const meta = scanPdfMetadata(doc, compiled);
  const form = scanFormFields(doc);
  const units = [...meta.units, ...scanOutlines(doc), ...form.units, ...scanStructTree(doc)];
  const attachments = scanAttachments(doc);
  const canErase = (p: import('./content/interpret').ImagePlacement) => erasable(doc, p, ctx.pixels);
  const text = await scanPageText(doc, compiled, !!ctx.regions?.length, canErase, ctx.checkpoint);
  const ocrPages = ocrCandidatesPages(doc, text.result, ctx.pixels);
  const recognized = ctx.ocr ?? (recognize && ocrPages.length ? await recognizeScanPages(doc, text.result, ocrPages, recognize, ctx) : undefined);
  const images = await scanPdfImages(doc, text, ctx);
  const progress = async (label: string, done: number, total: number) => {
    await ctx.checkpoint?.();
    await ctx.onProgress?.(label, done, total);
  };
  const stamps = await scanStamps(doc, text.result, text.pixelJobs, ctx.pixels, bytes, (done, total) => progress('尋找彩色印章', done, total));
  const ocr = recognized
    ? await ocrFindings(doc, text.result, recognized, compiled, text.pixelJobs, {
        erasable: canErase,
        ink: ctx.verify ? (p, polys) => inkInside(doc, p, polys, ctx.pixels) : undefined,
      })
    : [];
  const regions = await scanRegions(doc, text.result, ctx.regions ?? [], {
    erasable: canErase,
    ink: ctx.verify ? (p, polys) => inkInside(doc, p, polys, ctx.pixels) : undefined,
    checkpoint: ctx.checkpoint,
    edit: editing ? text : undefined,
  });
  const candidates: Candidate[] = [...regions.candidates, ...text.candidates, ...ocr, ...images.candidates, ...stamps, ...unitCandidates(units, compiled), ...meta.candidates, ...scanAnnotations(doc, compiled), ...attachments.candidates];
  const warnings: string[] = [...form.warnings];
  if (text.undecodable > 0) warnings.push(`有 ${text.undecodable} 個字元因字型缺少字元對照表（ToUnicode）而無法辨識，這些文字無法被偵測。`);
  if (!text.result.runs.length && !ocrPages.length && doc.getPageCount() > 0) warnings.push('頁面上沒有可辨識的文字（可能是掃描影像或文字已轉為外框）。可在預覽中框選要清除的區域。');
  const unread = ocrPages.filter((page) => !recognized?.[page]);
  if (unread.length) {
    const pages = `第 ${unread.slice(0, 5).join('、')}${unread.length > 5 ? ' 等' : ''} 頁`;
    warnings.push(`${pages}的掃描影像未完成 OCR 辨識。請檢查預覽，並用「✂️ 框選」清除影像上的標籤。`);
  }
  const scannedPages = scannedPagesOf(doc, text.result);
  if (scannedPages.length) {
    const pages = `第 ${scannedPages.slice(0, 5).join('、')}${scannedPages.length > 5 ? ' 等' : ''} 頁`;
    const pageSet = new Set(scannedPages);
    const canClean = text.result.images.some((im) => pageSet.has(im.page) && canErase(im));
    const labelRemoval = ocrPages.length
      ? '找到的文字標籤可連同影像上的字一起清除'
      : 'OCR 文字層裡找到的標籤，會連同影像上的同一個字一起清除';
    warnings.push(
      canClean
        ? `${pages}是掃描影像：${labelRemoval}。影像上未辨識的標籤（例如手寫），可用「✂️ 框選」清除。`
        : `${pages}是掃描影像，且影像格式無法在此清除：只能移除可搜尋的文字與 metadata，影像中看得到的標籤與 Logo 仍在。請盡量改用原始電子檔。`,
    );
  }
  return {
    doc,
    candidates,
    warnings,
    regionStats: regions.stats,
    pdfImageRects: images.rectsByPage,
    recognized,
    finalize: [
      attachments.finalize,
      form.finalize,
      async () => {
        // erase pixels first: the content rewrite below then points each affected placement at its erased copy
        const { replaced } = await runPixelJobs(doc, text.pixelJobs, ctx.pixels, (done, total) => progress('清除掃描影像', done, total));
        for (const r of replaced) {
          const m = text.replaces.get(r.p.src.key) ?? new Map<number, string>();
          m.set(r.p.instr, r.name);
          text.replaces.set(r.p.src.key, m);
        }
      },
      () => void forkScoped(doc, text), // after pixel erasure (copies inherit its replacements), before the rewrite
      () => applyPlan(doc, text),
      () => dropImageResources(doc, [...text.dropXObjects, ...fullyDeletedImages(text)]),
    ],
  };
}

/** Pages whose content is essentially one big image (a scan) — with or without an invisible OCR layer. */
function scannedPagesOf(doc: import('pdf-lib').PDFDocument, res: import('./content/interpret').InterpretResult): number[] {
  const pages = new Set<number>();
  for (const im of res.images) {
    const xs = im.quad.map((q) => q[0]);
    const ys = im.quad.map((q) => q[1]);
    const r = normRect(doc, im.page - 1, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
    if (r.w * r.h > 0.6) pages.add(im.page);
  }
  const visibleText = new Set(res.runs.filter((r) => !r.invisible && r.glyphs.length).map((r) => r.page));
  return [...pages].filter((p) => !visibleText.has(p)).sort((a, b) => a - b);
}

export const pdfHandler: FormatHandler = {
  id: 'pdf',
  async scan(bytes, ctx): Promise<ScanResult> {
    const { doc, candidates, warnings, regionStats, pdfImageRects, recognized } = await collect(bytes, ctx, ctx.verify ? undefined : ctx.recognizeOcr);
    return { format: 'pdf', findings: candidates.map((c) => c.finding), warnings, pageCount: doc.getPageCount(), regionStats, pdfImageRects, ocr: recognized };
  },
  async apply(bytes, ctx, removeIds) {
    const { doc, candidates, finalize } = await collect(bytes, ctx, undefined, true);
    applyCandidates(candidates.filter((c) => c.finding.removable && removeIds.has(c.finding.id)));
    for (const f of finalize) {
      await ctx.checkpoint?.();
      await f();
    }
    await ctx.checkpoint?.();
    return savePdf(doc);
  },
};
