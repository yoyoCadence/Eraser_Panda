import { describe, expect, it } from 'vitest';
import type { Pixels } from '../src/core/image';
import { searchVisualPage, visualTemplate } from '../src/core/visualMatch';
import type { NormRect } from '../src/core/types';

const strokes = [
  [0.0, 0.17, 0.16, 0.70],
  [0.25, 0.0, 0.48, 0.15],
  [0.25, 0.35, 0.32, 0.22],
  [0.61, 0.74, 0.39, 0.26],
  [0.79, 0.06, 0.13, 0.44],
] as const;

function paper(w: number, h: number, level = 255): Pixels {
  const data = new Uint8Array(w * h * 4).fill(level);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { w, h, data };
}

function mark(p: Pixels, box: NormRect, level: number, mirror = false) {
  for (const [x, y, w, h] of strokes) {
    const left = Math.round((box.x + (mirror ? 1 - x - w : x) * box.w) * p.w);
    const right = left + Math.round(w * box.w * p.w);
    const top = Math.round((box.y + y * box.h) * p.h);
    const bottom = top + Math.round(h * box.h * p.h);
    for (let j = top; j < bottom; j++) {
      for (let i = left; i < right; i++) p.data.fill(level, (j * p.w + i) * 4, (j * p.w + i) * 4 + 3);
    }
  }
}

const overlap = (a: NormRect, b: NormRect) =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)) / (b.w * b.h);

describe('whole-page mark matching', () => {
  const sample = paper(72, 52);
  mark(sample, { x: 0.08, y: 0.13, w: 0.83, h: 0.76 }, 34);
  const template = visualTemplate(sample, 130, 74)!;

  it('locates moved and scaled marks on light grey paper, including duplicate placements', async () => {
    const page = paper(768, 600, 247);
    const big = { x: 0.62, y: 0.56, w: 0.19, h: 0.126 };
    const small = { x: 0.18, y: 0.71, w: 0.095, h: 0.063 };
    mark(page, big, 45);
    mark(page, small, 43);
    const matches = await searchVisualPage(page, template);
    for (const expected of [big, small]) {
      expect(matches.some((m) => overlap(m.rect, expected) > 0.95 && overlap(expected, m.rect) > 0.50)).toBe(true);
    }
  });

  it('rejects a mirrored arrangement with the same shapes and ink', async () => {
    const page = paper(768, 600);
    mark(page, { x: 0.55, y: 0.60, w: 0.18, h: 0.12 }, 34, true);
    expect(await searchVisualPage(page, template)).toEqual([]);
  });
});
