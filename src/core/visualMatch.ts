import type { Pixels } from './image';
import type { NormRect } from './types';

interface Window { x: number; y: number; w: number; h: number }
interface Integral { sum: Uint32Array; stride: number; w: number; h: number }
interface Grid { values: number[]; centered: number[]; mean: number; energy: number }
interface Cell { tl: number; tr: number; bl: number; br: number; area: number }
export interface VisualTemplate {
  w: number;
  h: number;
  /** Content inside the original rectangle. Used to put the user's margins back around a hit. */
  crop: NormRect;
  coarse: Grid;
  fine: Grid;
}

const COARSE = 5;
const FINE = 12;
const SCALES = [0.55, 0.64, 0.74, 0.86, 1, 1.16, 1.35, 1.57, 1.82];

function ink(p: Pixels): Uint8Array {
  const dark = new Uint8Array(p.w * p.h);
  for (let i = 0; i < dark.length; i++) {
    const j = i * 4;
    const brightness = (p.data[j]! + p.data[j + 1]! + p.data[j + 2]!) / 3;
    dark[i] = Math.round((255 - brightness) * p.data[j + 3]! / 255);
  }
  return dark;
}

function integral(dark: Uint8Array, w: number, h: number): Integral {
  const stride = w + 1;
  const sum = new Uint32Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += dark[y * w + x]!;
      const i = (y + 1) * stride + x + 1;
      sum[i] = sum[i - stride]! + row;
    }
  }
  return { sum, stride, w, h };
}

function cells(w: number, h: number, stride: number, size: number): Cell[] {
  const out: Cell[] = [];
  for (let y = 0; y < size; y++) {
    const top = Math.floor(y * h / size);
    const bottom = Math.max(top + 1, Math.floor((y + 1) * h / size));
    for (let x = 0; x < size; x++) {
      const left = Math.floor(x * w / size);
      const right = Math.max(left + 1, Math.floor((x + 1) * w / size));
      out.push({ tl: top * stride + left, tr: top * stride + right, bl: bottom * stride + left, br: bottom * stride + right, area: (right - left) * (bottom - top) });
    }
  }
  return out;
}

function mean(sum: Uint32Array, i: number, c: Cell): number {
  return (sum[i + c.br]! + sum[i + c.tl]! - sum[i + c.tr]! - sum[i + c.bl]!) / c.area;
}

function grid(table: Integral, bounds: Window, size: number): Grid {
  const i = bounds.y * table.stride + bounds.x;
  const values = cells(bounds.w, bounds.h, table.stride, size).map((c) => mean(table.sum, i, c));
  const average = values.reduce((sum, x) => sum + x, 0) / values.length;
  const centered = values.map((x) => x - average);
  return { values, centered, mean: average, energy: centered.reduce((sum, x) => sum + x * x, 0) };
}

/** Trim the quiet outside margin. Keep a little surrounding paper for contrast and restore the margin on hits. */
export function visualTemplate(sample: Pixels, w: number, h: number): VisualTemplate | undefined {
  const dark = ink(sample);
  const sorted = dark.slice().sort();
  const paper = sorted[Math.floor(sorted.length / 5)]!;
  const threshold = paper + Math.max(14, (sorted[sorted.length - 1]! - paper) * 0.16);
  let left = sample.w, right = 0, top = sample.h, bottom = 0;
  for (let y = 0; y < sample.h; y++) {
    for (let x = 0; x < sample.w; x++) {
      if (dark[y * sample.w + x]! < threshold) continue;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
    }
  }
  if (right - left < 3 || bottom - top < 3) return undefined;
  const x = Math.max(0, left - 2);
  const y = Math.max(0, top - 2);
  const bounds = { x, y, w: Math.min(sample.w, right + 2) - x, h: Math.min(sample.h, bottom + 2) - y };
  const table = integral(dark, sample.w, sample.h);
  const coarse = grid(table, bounds, COARSE);
  const fine = grid(table, bounds, FINE);
  if (coarse.energy < 180 || fine.energy < 700) return undefined;
  const crop = { x: x / sample.w, y: y / sample.h, w: bounds.w / sample.w, h: bounds.h / sample.h };
  return { w: w * crop.w, h: h * crop.h, crop, coarse, fine };
}

function correlation(sum: Uint32Array, offset: number, layout: Cell[], sample: Grid): number {
  let total = 0, squares = 0, product = 0;
  for (let c = 0; c < layout.length; c++) {
    const v = mean(sum, offset, layout[c]!);
    total += v;
    squares += v * v;
    product += v * sample.centered[c]!;
  }
  const energy = squares - total * total / layout.length;
  return energy > 0 ? product / Math.sqrt(sample.energy * energy) : 0;
}

interface Probe extends Window { score: number; stepX: number; stepY: number }

function compareFine(table: Integral, box: Window, layout: Cell[], sample: Grid): number {
  const i = box.y * table.stride + box.x;
  let total = 0;
  let delta = 0;
  for (let c = 0; c < layout.length; c++) {
    const v = mean(table.sum, i, layout[c]!);
    total += v;
    delta += Math.abs(v - sample.values[c]!);
  }
  const error = delta / (sample.mean * layout.length + total);
  if (error > 0.31) return Infinity;
  const corr = correlation(table.sum, i, layout, sample);
  return corr >= 0.85 ? error + (1 - corr) * 0.3 : Infinity;
}

/** Compare an entire rendered page at several scales, then refine promising locations at a finer grid. */
export async function searchVisualPage(pixels: Pixels, sample: VisualTemplate, checkpoint?: () => void | Promise<void>): Promise<Array<{ rect: NormRect; score: number }>> {
  const table = integral(ink(pixels), pixels.w, pixels.h);
  const { sum, stride } = table;
  const bins = new Map<number, Probe>();
  const binW = Math.max(8, sample.w / 3);
  const binH = Math.max(8, sample.h / 3);
  const rowBins = Math.ceil(table.w / binW);

  for (const scale of SCALES) {
    const w = Math.round(sample.w * scale);
    const h = Math.round(sample.h * scale);
    if (w < 8 || h < 8 || w > table.w || h > table.h) continue;
    const stepX = Math.max(2, Math.floor(w / 12));
    const stepY = Math.max(2, Math.floor(h / 12));
    const layout = cells(w, h, stride, COARSE);
    const totalCell = { tl: 0, tr: w, bl: h * stride, br: h * stride + w, area: w * h };
    for (let y = 0; y <= table.h - h; y += stepY) {
      const pause = checkpoint?.();
      if (pause) await pause;
      for (let x = 0; x <= table.w - w; x += stepX) {
        const offset = y * stride + x;
        const density = mean(sum, offset, totalCell);
        if (density < sample.coarse.mean * 0.50 || density > sample.coarse.mean * 1.85) continue;
        const score = correlation(sum, offset, layout, sample.coarse);
        if (score < 0.71) continue;
        const key = Math.floor((y + h / 2) / binH) * rowBins + Math.floor((x + w / 2) / binW);
        if (score > (bins.get(key)?.score ?? 0)) bins.set(key, { x, y, w, h, score, stepX, stepY });
      }
    }
  }

  const matches: Array<{ rect: NormRect; score: number }> = [];
  const layouts = new Map<number, Cell[]>();
  for (const box of [...bins.values()].sort((a, b) => b.score - a.score).slice(0, 40)) {
    const pause = checkpoint?.();
    if (pause) await pause;
    let best: { box: Window; score: number } | undefined;
    for (const scale of [1, 0.94, 1.06]) {
      const w = Math.round(box.w * scale);
      const h = Math.round(box.h * scale);
      const key = h * stride + w;
      let layout = layouts.get(key);
      if (!layout) layouts.set(key, (layout = cells(w, h, stride, FINE)));
      for (const dx of [0, -0.5, 0.5, -1, 1]) {
        for (const dy of [0, -0.5, 0.5, -1, 1]) {
          const x = Math.min(table.w - w, Math.max(0, Math.round(box.x + (box.w - w) / 2 + box.stepX * dx)));
          const y = Math.min(table.h - h, Math.max(0, Math.round(box.y + (box.h - h) / 2 + box.stepY * dy)));
          if (x < 0 || y < 0) continue;
          const at = { x, y, w, h };
          const score = compareFine(table, at, layout, sample.fine);
          if (score < (best?.score ?? 0.31)) best = { box: at, score };
        }
      }
    }
    if (!best) continue;
    const { crop } = sample;
    const { x, y, w, h } = best.box;
    const left = Math.max(0, x - w * crop.x / crop.w);
    const top = Math.max(0, y - h * crop.y / crop.h);
    const right = Math.min(table.w, x + w * (1 - crop.x) / crop.w);
    const bottom = Math.min(table.h, y + h * (1 - crop.y) / crop.h);
    matches.push({ rect: { x: left / table.w, y: top / table.h, w: (right - left) / table.w, h: (bottom - top) / table.h }, score: best.score });
  }
  return matches.sort((a, b) => a.score - b.score);
}
