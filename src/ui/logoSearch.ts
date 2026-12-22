import type { NormRect, Region } from '../core/types';
import { openForPreview, renderPage } from '../formats/pdf/render';

export interface LogoMatch {
  page: number;
  rect: NormRect;
}

const SAMPLE_SIZE = 24;
const MAX_DIFFERENCE = 0.23;
type Sample = { data: Uint8ClampedArray; ink: number; aspect: number };

function sampleCrop(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, rect: NormRect): Sample | undefined {
  const w = rect.w * canvas.width;
  const h = rect.h * canvas.height;
  if (w < 5 || h < 5) return undefined;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  ctx.drawImage(canvas, rect.x * canvas.width, rect.y * canvas.height, w, h, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  const { data } = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
  let ink = 0;
  let dark = 765;
  let light = 0;
  for (let i = 0; i < data.length; i += 4) {
    const brightness = data[i]! + data[i + 1]! + data[i + 2]!;
    ink += 765 - brightness;
    dark = Math.min(dark, brightness);
    light = Math.max(light, brightness);
  }
  if (light - dark < 75 || ink < 8 * SAMPLE_SIZE ** 2) return undefined;
  return { data, ink, aspect: w / h };
}

function difference(a: Sample, b: Sample | undefined): number {
  if (!b || Math.max(a.aspect, b.aspect) > Math.min(a.aspect, b.aspect) * 1.35) return Infinity;
  let change = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    for (let c = 0; c < 3; c++) change += Math.abs(a.data[i + c]! - b.data[i + c]!);
  }
  return change / (a.ink + b.ink);
}

export function coverage(a: NormRect, b: NormRect): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return (Math.max(0, w) * Math.max(0, h)) / (a.w * a.h);
}

const area = (r: NormRect) => r.w * r.h;
const fits = (r: NormRect) => r.x >= 0 && r.y >= 0 && r.x + r.w <= 1.000001 && r.y + r.h <= 1.000001;
const sameSpot = (a: NormRect, b: NormRect) => coverage(a, b) > 0.65 && coverage(b, a) > 0.65;

/** Keep the crop's relative padding when the embedded image moves or changes size. */
function aroundImage(crop: NormRect, source: NormRect, target: NormRect): NormRect {
  return {
    x: target.x + ((crop.x - source.x) / source.w) * target.w,
    y: target.y + ((crop.y - source.y) / source.h) * target.h,
    w: (crop.w / source.w) * target.w,
    h: (crop.h / source.h) * target.h,
  };
}

export async function findSimilarLogos(
  bytes: Uint8Array,
  sample: LogoMatch,
  imageRects: Record<number, NormRect[]> | undefined,
  signal: AbortSignal,
  regions: readonly Region[],
  onProgress: (done: number, total: number) => void,
): Promise<{ matches: LogoMatch[]; skipped: number }> {
  const opened = await openForPreview(bytes);
  const { doc } = opened;
  const matches: LogoMatch[] = [];
  let skipped = 0;
  const scratch = document.createElement('canvas');
  scratch.width = scratch.height = SAMPLE_SIZE;
  const ctx = scratch.getContext('2d', { willReadFrequently: true })!;
  const render = async (page: number) => {
    const { width, height } = (await doc.getPage(page)).getViewport({ scale: 1 });
    return (await renderPage(doc, page, (width / Math.max(width, height)) * 800, 1, signal)).canvas;
  };
  const source = imageRects?.[sample.page]
    ?.filter((r) => area(r) >= area(sample.rect) * 0.35 && coverage(r, sample.rect) >= 0.7)
    .sort((a, b) => area(b) - area(a))[0];

  try {
    signal.throwIfAborted();
    const sampleCanvas = await render(sample.page);
    const template = sampleCrop(ctx, sampleCanvas, sample.rect);
    sampleCanvas.width = 0;
    if (!template) return { matches, skipped };
    const { rect } = sample;
    const nearby: NormRect[] = [];
    for (const dx of [0, -1, 1, -2, 2]) {
      for (const dy of [0, -1, 1, -2, 2]) {
        const crop = { ...rect, x: rect.x + dx * Math.min(rect.w * 0.08, 0.015), y: rect.y + dy * Math.min(rect.h * 0.08, 0.015) };
        if (fits(crop)) nearby.push(crop);
      }
    }
    let done = 0;
    let reportedAt = -Infinity;
    for (let page = 1; page <= doc.numPages; page++) {
      signal.throwIfAborted();
      if (page === sample.page) continue;
      const now = performance.now();
      if (now - reportedAt >= 150) {
        onProgress(done, doc.numPages - 1);
        reportedAt = now;
      }
      done++;
      const shifted = source ? (imageRects?.[page] ?? []).map((image) => aroundImage(rect, source, image)).filter(fits) : [];
      const covered = regions.filter((r) => r.from <= page && page <= r.to);
      // Every possible hit would be discarded by the preview, so this page needs no rendering.
      if ([...nearby, ...shifted].every((crop) => covered.some((r) => coverage(crop, r.rect) >= 0.9))) continue;
      let canvas: HTMLCanvasElement;
      try {
        canvas = await render(page);
      } catch {
        signal.throwIfAborted();
        skipped++;
        continue;
      }
      // Nearby crops cover slightly shifted artwork printed directly into a scan or drawn as vectors.
      let best = { score: MAX_DIFFERENCE, rect };
      for (const crop of nearby) {
        const score = difference(template, sampleCrop(ctx, canvas, crop));
        if (score < best.score) best = { score, rect: crop };
      }
      const hits = best.score < MAX_DIFFERENCE ? [best] : [];
      for (const crop of shifted) {
        const score = difference(template, sampleCrop(ctx, canvas, crop));
        if (score < MAX_DIFFERENCE) hits.push({ score, rect: crop });
      }
      const pageMatches: LogoMatch[] = [];
      for (const hit of hits.sort((a, b) => a.score - b.score)) {
        if (!pageMatches.some((m) => sameSpot(m.rect, hit.rect))) pageMatches.push({ page, rect: hit.rect });
      }
      matches.push(...pageMatches);
      canvas.width = 0;
    }
    return { matches, skipped };
  } finally {
    await opened.destroy();
  }
}
