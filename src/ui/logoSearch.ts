import type { NormRect, Region } from '../core/types';
import { searchVisualPage, visualTemplate } from '../core/visualMatch';
import { openForPreview, renderPage } from '../formats/pdf/render';
import { yieldToUi } from './engine';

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
  let sliceStart = performance.now();
  const checkpoint = () => {
    signal.throwIfAborted();
    if (performance.now() - sliceStart < 22) return;
    return yieldToUi().then(() => {
      sliceStart = performance.now();
      signal.throwIfAborted();
    });
  };
  const render = async (page: number) => {
    const { width, height } = (await doc.getPage(page)).getViewport({ scale: 1 });
    return (await renderPage(doc, page, (width / Math.max(width, height)) * 960, 1, signal)).canvas;
  };
  const source = imageRects?.[sample.page]
    ?.filter((r) => area(r) >= area(sample.rect) * 0.18 && coverage(r, sample.rect) >= 0.7)
    .sort((a, b) => area(b) - area(a))[0];

  try {
    signal.throwIfAborted();
    const sampleCanvas = await render(sample.page);
    const template = sampleCrop(ctx, sampleCanvas, sample.rect);
    const visual = template && visualTemplate(
      { w: SAMPLE_SIZE, h: SAMPLE_SIZE, data: template.data },
      sample.rect.w * sampleCanvas.width,
      sample.rect.h * sampleCanvas.height,
    );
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
      const alreadyCovered = (r: NormRect) => covered.some(({ rect: current }) => coverage(r, current) >= 0.9 || sameSpot(r, current));
      // A page-wide search can find other placements even when the original area is covered.
      if (covered.some(({ rect: r }) => r.x <= 0.000001 && r.y <= 0.000001 && r.x + r.w >= 0.999999 && r.y + r.h >= 0.999999)) continue;
      if (!visual && [...nearby, ...shifted].every(alreadyCovered)) continue;
      let canvas: HTMLCanvasElement;
      try {
        canvas = await render(page);
      } catch {
        signal.throwIfAborted();
        skipped++;
        continue;
      }
      try {
        // Prefer exact image placements and the original neighbourhood when both searches find the same mark.
        let best = { score: MAX_DIFFERENCE, rect };
        for (const crop of nearby) {
          if (alreadyCovered(crop)) continue;
          const score = difference(template, sampleCrop(ctx, canvas, crop));
          if (score < best.score) best = { score, rect: crop };
        }
        const hits = best.score < MAX_DIFFERENCE ? [best] : [];
        for (const crop of shifted) {
          if (alreadyCovered(crop)) continue;
          const score = difference(template, sampleCrop(ctx, canvas, crop));
          if (score < MAX_DIFFERENCE) hits.push({ score, rect: crop });
        }
        const pageMatches: LogoMatch[] = [];
        const add = (r: NormRect) => {
          if (!alreadyCovered(r) && !pageMatches.some((m) => sameSpot(m.rect, r))) pageMatches.push({ page, rect: r });
        };
        for (const hit of hits.sort((a, b) => a.score - b.score)) add(hit.rect);
        if (visual) {
          const pageContext = canvas.getContext('2d')!;
          const data = pageContext.getImageData(0, 0, canvas.width, canvas.height).data;
          const moved = await searchVisualPage({ w: canvas.width, h: canvas.height, data }, visual, checkpoint);
          for (const hit of moved) add(hit.rect);
        }
        matches.push(...pageMatches);
      } finally {
        canvas.width = 0;
      }
    }
    return { matches, skipped };
  } finally {
    await opened.destroy();
  }
}
