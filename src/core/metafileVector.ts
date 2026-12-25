import type { Pixels } from './image';

/**
 * Draws the vector shapes of a Windows metafile (EMF / WMF) into a small bitmap.
 *
 * Logos are often saved as pure vector metafiles (no bitmap inside), so `metafileRaster` finds nothing and the user
 * sees no thumbnail and logo samples cannot match. This renderer covers what such logos are made of: filled and
 * stroked polygons, polylines, Bézier paths, rectangles and ellipses, with solid pens and brushes, the world transform
 * and the window / viewport mapping. Text, clipping, regions, hatches and EMF+ records are not drawn.
 *
 * The drawing is fitted into `size` pixels on its longest side, on a white background. Returns null when the
 * metafile draws nothing visible.
 */
export function metafileVector(bytes: Uint8Array, size = 256): Pixels | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    const ops = isEmf(bytes, dv) ? parseEmf(bytes, dv) : parseWmf(bytes, dv);
    if (!ops || !ops.length) return null;
    return render(ops, size);
  } catch {
    return null; // a damaged metafile only loses its thumbnail
  }
}

type Pt = [number, number];
type Rgb = [number, number, number];
type Figure = { pts: Pt[]; closed: boolean };
type Op = { kind: 'fill'; figs: Figure[]; rule: 'evenodd' | 'nonzero'; color: Rgb } | { kind: 'stroke'; figs: Figure[]; width: number; color: Rgb };
type Brush = { color: Rgb | null };
type Pen = { color: Rgb | null; width: number };
type Obj = { brush: Brush } | { pen: Pen } | { other: true };

const MAX_POINTS = 200_000;
/** Stroke pieces drawn per op: longer outlines are thinned out (a thumbnail cannot show more detail anyway). */
const MAX_STROKE_PIECES = 20_000;
const BEZIER_STEPS = 16;
const ELLIPSE_STEPS = 48;

/** Graphics state shared by both formats. */
class Dc {
  brush: Brush = { color: [255, 255, 255] };
  pen: Pen = { color: [0, 0, 0], width: 0 };
  rule: 'evenodd' | 'nonzero' = 'evenodd';
  mapMode = 1;
  wOrg: Pt = [0, 0];
  wExt: Pt = [1, 1];
  vOrg: Pt = [0, 0];
  vExt: Pt = [1, 1];
  xf = [1, 0, 0, 1, 0, 0];
  cur: Pt = [0, 0];

  clone(): Dc {
    const d = new Dc();
    Object.assign(d, this, { wOrg: [...this.wOrg], wExt: [...this.wExt], vOrg: [...this.vOrg], vExt: [...this.vExt], xf: [...this.xf], cur: [...this.cur] });
    return d;
  }
}

class Builder {
  ops: Op[] = [];
  points = 0;
  dc = new Dc();
  stack: Dc[] = [];
  path: Figure[] | null = null;
  /** A path closed by ENDPATH, waiting for FILLPATH / STROKEPATH; drawing calls after ENDPATH draw normally. */
  ended: Figure[] | null = null;
  /** Logical start of the path's current figure, where CLOSEFIGURE leaves the current position. */
  start: Pt = [0, 0];
  /** WMF has no window / viewport mapping modes in practice: only the sign of the window extent matters. */
  constructor(private readonly wmf: boolean) {}

  /** Logical → device: world transform, then the page mapping. */
  map(x: number, y: number): Pt {
    const [a, b, c, d, e, f] = this.dc.xf as [number, number, number, number, number, number];
    const wx = x * a + y * c + e;
    const wy = x * b + y * d + f;
    const [sx, sy] = this.scale();
    return [(wx - this.dc.wOrg[0]) * sx + this.dc.vOrg[0], (wy - this.dc.wOrg[1]) * sy + this.dc.vOrg[1]];
  }

  scale(): Pt {
    const dc = this.dc;
    if (this.wmf) return [Math.sign(dc.wExt[0]) || 1, Math.sign(dc.wExt[1]) || 1];
    if (dc.mapMode === 7 || dc.mapMode === 8) return [dc.vExt[0] / (dc.wExt[0] || 1), dc.vExt[1] / (dc.wExt[1] || 1)];
    if (dc.mapMode >= 2 && dc.mapMode <= 6) return [1, -1]; // metric / English / twips modes: y grows upwards
    return [1, 1];
  }

  /** A logical length (pen width) in device units. */
  length(w: number): number {
    const [a, b, c, d] = this.dc.xf as [number, number, number, number];
    const [sx, sy] = this.scale();
    return w * Math.sqrt(Math.abs((a * d - b * c) * sx * sy));
  }

  add(op: Op) {
    // a NaN or infinite coordinate (a broken transform) would spoil the bounding box of the whole drawing
    const figs = op.figs.map((f) => ({ ...f, pts: f.pts.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y)) })).filter((f) => f.pts.length >= 2);
    if (!figs.length || (op.kind === 'stroke' && !Number.isFinite(op.width))) return;
    for (const f of figs) this.points += f.pts.length;
    if (this.points <= MAX_POINTS) this.ops.push({ ...op, figs });
  }

  /** Add figures to the open path, counting their points toward the limit. */
  toPath(figs: Figure[]) {
    for (const f of figs) this.points += f.pts.length;
    if (this.points <= MAX_POINTS) this.path!.push(...figs);
  }

  /** A closed shape: fill with the brush, outline with the pen (or add it to the open path). */
  shape(figs: Figure[]) {
    if (this.path) {
      this.toPath(figs);
      return;
    }
    if (this.dc.brush.color) this.add({ kind: 'fill', figs, rule: this.dc.rule, color: this.dc.brush.color });
    this.outline(figs);
  }

  outline(figs: Figure[]) {
    if (this.path) {
      this.toPath(figs);
      return;
    }
    if (this.dc.pen.color) this.add({ kind: 'stroke', figs, width: this.length(this.dc.pen.width), color: this.dc.pen.color });
  }

  polygon(pts: Pt[]) {
    if (pts.length >= 2) this.shape([{ pts: pts.map(([x, y]) => this.map(x, y)), closed: true }]);
  }

  polyline(pts: Pt[]) {
    // POLYLINE and POLYBEZIER leave the current position alone; only the …TO records move it
    if (pts.length >= 2) this.outline([{ pts: pts.map(([x, y]) => this.map(x, y)), closed: false }]);
  }

  rect(l: number, t: number, r: number, b: number) {
    this.polygon([
      [l, t],
      [r, t],
      [r, b],
      [l, b],
    ]);
  }

  ellipse(l: number, t: number, r: number, b: number) {
    const cx = (l + r) / 2;
    const cy = (t + b) / 2;
    const rx = Math.abs(r - l) / 2;
    const ry = Math.abs(b - t) / 2;
    const pts: Pt[] = [];
    for (let i = 0; i < ELLIPSE_STEPS; i++) {
      const a = (i / ELLIPSE_STEPS) * Math.PI * 2;
      pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
    }
    this.polygon(pts);
  }

  /** Points continuing from the current position (…TO records): extend the open path's figure or stroke a line. */
  lineTo(pts: Pt[]) {
    if (!pts.length) return;
    if (this.path) {
      let fig = this.path[this.path.length - 1];
      if (!fig || fig.closed) {
        this.start = this.dc.cur;
        fig = { pts: [this.map(...this.dc.cur)], closed: false };
        this.path.push(fig);
      }
      if (this.points + pts.length <= MAX_POINTS) for (const [x, y] of pts) fig.pts.push(this.map(x, y));
      this.points += pts.length;
      this.dc.cur = pts[pts.length - 1]!;
      return;
    }
    this.polyline([this.dc.cur, ...pts]);
    this.dc.cur = pts[pts.length - 1]!;
  }

  moveTo(x: number, y: number) {
    this.dc.cur = [x, y];
    this.start = [x, y];
    if (this.path) this.path.push({ pts: [this.map(x, y)], closed: false });
  }

  beginPath() {
    this.path = [];
    this.ended = null;
  }

  endPath() {
    this.ended = this.path;
    this.path = null;
  }

  /** ABORTPATH, SELECTCLIPPATH: the path is dropped (clipping is not drawn). */
  dropPath() {
    this.path = null;
    this.ended = null;
  }

  closeFigure() {
    const fig = this.path?.[this.path.length - 1];
    if (fig) {
      fig.closed = true;
      this.dc.cur = this.start;
    }
  }

  usePath(fill: boolean, stroke: boolean) {
    const figs = (this.path ?? this.ended ?? []).filter((f) => f.pts.length >= 2);
    this.path = null;
    this.ended = null;
    if (!figs.length) return;
    if (fill && this.dc.brush.color) this.add({ kind: 'fill', figs, rule: this.dc.rule, color: this.dc.brush.color });
    if (stroke && this.dc.pen.color) this.add({ kind: 'stroke', figs, width: this.length(this.dc.pen.width), color: this.dc.pen.color });
  }

  save() {
    this.stack.push(this.dc.clone());
  }

  restore(n: number) {
    // n < 0: pop that many states; n > 0: the n-th saved state counted from the bottom
    const target = n < 0 ? this.stack.length + n : n - 1;
    if (target < 0 || target >= this.stack.length) return;
    this.dc = this.stack[target]!;
    this.stack.length = target;
  }
}

/** Points of a Bézier run: `start`, then triples of (control 1, control 2, end). */
function bezier(start: Pt, rest: Pt[]): Pt[] {
  const out: Pt[] = [];
  let p0 = start;
  for (let i = 0; i + 2 < rest.length; i += 3) {
    const [p1, p2, p3] = [rest[i]!, rest[i + 1]!, rest[i + 2]!];
    for (let s = 1; s <= BEZIER_STEPS; s++) {
      const t = s / BEZIER_STEPS;
      const u = 1 - t;
      out.push([
        u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
        u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
      ]);
    }
    p0 = p3;
  }
  return out;
}

/** A COLORREF (red, green, blue bytes); null when the record is too short to hold it. */
const colorref = (dv: DataView, at: number, end: number): Rgb | null => (at + 3 <= end ? [dv.getUint8(at), dv.getUint8(at + 1), dv.getUint8(at + 2)] : null);

function isEmf(bytes: Uint8Array, dv: DataView): boolean {
  return bytes.length >= 88 && dv.getUint32(0, true) === 1 && dv.getUint32(40, true) === 0x464d4520; // ' EMF'
}

const STOCK: Record<number, Obj> = {
  0: { brush: { color: [255, 255, 255] } },
  1: { brush: { color: [192, 192, 192] } },
  2: { brush: { color: [128, 128, 128] } },
  3: { brush: { color: [64, 64, 64] } },
  4: { brush: { color: [0, 0, 0] } },
  5: { brush: { color: null } },
  6: { pen: { color: [255, 255, 255], width: 0 } },
  7: { pen: { color: [0, 0, 0], width: 0 } },
  8: { pen: { color: null, width: 0 } },
};

function select(b: Builder, obj: Obj | undefined) {
  if (!obj) return;
  if ('brush' in obj) b.dc.brush = obj.brush;
  else if ('pen' in obj) b.dc.pen = obj.pen;
}

function parseEmf(bytes: Uint8Array, dv: DataView): Op[] {
  const b = new Builder(false);
  const objects = new Map<number, Obj>();
  let off = 0;
  for (let n = 0; off + 8 <= bytes.length && n < 1_000_000; n++) {
    const type = dv.getUint32(off, true);
    const size = dv.getUint32(off + 4, true);
    if (size < 8 || size % 4 !== 0 || off + size > bytes.length) break;
    const i32 = (at: number) => (at + 4 <= size ? dv.getInt32(off + at, true) : 0);
    const u32 = (at: number) => (at + 4 <= size ? dv.getUint32(off + at, true) : 0);
    const f32 = (at: number) => (at + 4 <= size ? dv.getFloat32(off + at, true) : 0);
    const points = (at: number, count: number, small: boolean): Pt[] => {
      const step = small ? 4 : 8;
      const n = Math.max(0, Math.min(count, Math.floor((size - at) / step)));
      const out: Pt[] = [];
      for (let k = 0; k < n; k++) {
        const p = off + at + k * step;
        out.push(small ? [dv.getInt16(p, true), dv.getInt16(p + 2, true)] : [dv.getInt32(p, true), dv.getInt32(p + 4, true)]);
      }
      return out;
    };
    switch (type) {
      case 2:
      case 85: {
        // POLYBEZIER(16)
        const pts = points(28, u32(24), type === 85);
        if (pts.length) {
          const figPts = [pts[0]!, ...bezier(pts[0]!, pts.slice(1))];
          if (b.path) {
            b.moveTo(...pts[0]!);
            b.lineTo(figPts.slice(1));
          } else b.polyline(figPts);
        }
        break;
      }
      case 3:
      case 86: // POLYGON(16)
        b.polygon(points(28, u32(24), type === 86));
        break;
      case 4:
      case 87: {
        // POLYLINE(16)
        const pts = points(28, u32(24), type === 87);
        if (b.path && pts.length) {
          b.moveTo(...pts[0]!);
          b.lineTo(pts.slice(1));
        } else b.polyline(pts);
        break;
      }
      case 5:
      case 88: // POLYBEZIERTO(16)
        b.lineTo(bezier(b.dc.cur, points(28, u32(24), type === 88)));
        break;
      case 6:
      case 89: // POLYLINETO(16)
        b.lineTo(points(28, u32(24), type === 89));
        break;
      case 7:
      case 8:
      case 90:
      case 91: {
        // POLYPOLYLINE / POLYPOLYGON (16)
        const polys = Math.min(u32(24), 100_000);
        const counts: number[] = [];
        for (let k = 0; k < polys; k++) counts.push(u32(32 + k * 4));
        const all = points(32 + polys * 4, u32(28), type >= 90);
        const closed = type === 8 || type === 91;
        const figs: Figure[] = [];
        let at = 0;
        for (const c of counts) {
          const pts = all.slice(at, at + c);
          at += c;
          if (pts.length >= 2) figs.push({ pts: pts.map(([x, y]) => b.map(x, y)), closed });
        }
        if (figs.length && closed) b.shape(figs);
        else if (figs.length) b.outline(figs);
        break;
      }
      case 9: // SETWINDOWEXTEX
        b.dc.wExt = [i32(8), i32(12)];
        break;
      case 10: // SETWINDOWORGEX
        b.dc.wOrg = [i32(8), i32(12)];
        break;
      case 11: // SETVIEWPORTEXTEX
        b.dc.vExt = [i32(8), i32(12)];
        break;
      case 12: // SETVIEWPORTORGEX
        b.dc.vOrg = [i32(8), i32(12)];
        break;
      case 17: // SETMAPMODE
        b.dc.mapMode = u32(8);
        break;
      case 19: // SETPOLYFILLMODE
        b.dc.rule = u32(8) === 2 ? 'nonzero' : 'evenodd';
        break;
      case 27: // MOVETOEX
        b.moveTo(i32(8), i32(12));
        break;
      case 33: // SAVEDC
        b.save();
        break;
      case 34: // RESTOREDC
        b.restore(i32(8));
        break;
      case 35: // SETWORLDTRANSFORM
        b.dc.xf = [f32(8), f32(12), f32(16), f32(20), f32(24), f32(28)];
        break;
      case 36: {
        // MODIFYWORLDTRANSFORM
        const x = [f32(8), f32(12), f32(16), f32(20), f32(24), f32(28)];
        const mode = u32(32);
        if (mode === 1) b.dc.xf = [1, 0, 0, 1, 0, 0];
        else if (mode === 2) b.dc.xf = multiply(x, b.dc.xf);
        else if (mode === 3) b.dc.xf = multiply(b.dc.xf, x);
        else if (mode === 4) b.dc.xf = x;
        break;
      }
      case 37: {
        // SELECTOBJECT
        const ih = u32(8);
        select(b, ih & 0x80000000 ? STOCK[ih & 0x7fffffff] : objects.get(ih));
        break;
      }
      case 38: {
        // CREATEPEN
        const style = u32(12) & 0xf;
        objects.set(u32(8), { pen: { color: style === 5 ? null : colorref(dv, off + 24, off + size), width: i32(16) } });
        break;
      }
      case 39: {
        // CREATEBRUSHINDIRECT (hatched brushes are drawn solid)
        objects.set(u32(8), { brush: { color: u32(12) === 1 ? null : colorref(dv, off + 16, off + size) } });
        break;
      }
      case 40: // DELETEOBJECT
        objects.delete(u32(8));
        break;
      case 42: // ELLIPSE
        b.ellipse(i32(8), i32(12), i32(16), i32(20));
        break;
      case 43: // RECTANGLE
      case 44: // ROUNDRECT (corners drawn square)
        b.rect(i32(8), i32(12), i32(16), i32(20));
        break;
      case 54: // LINETO
        b.lineTo([[i32(8), i32(12)]]);
        break;
      case 59: // BEGINPATH
        b.beginPath();
        break;
      case 60: // ENDPATH
        b.endPath();
        break;
      case 67: // SELECTCLIPPATH
        b.dropPath();
        break;
      case 93: // CREATEMONOBRUSH
      case 94: // CREATEDIBPATTERNBRUSHPT: drawn as grey, as in WMF
        objects.set(u32(8), { brush: { color: [128, 128, 128] } });
        break;
      case 61: // CLOSEFIGURE
        b.closeFigure();
        break;
      case 62: // FILLPATH
        b.usePath(true, false);
        break;
      case 63: // STROKEANDFILLPATH
        b.usePath(true, true);
        break;
      case 64: // STROKEPATH
        b.usePath(false, true);
        break;
      case 68: // ABORTPATH
        b.dropPath();
        break;
      case 95: {
        // EXTCREATEPEN: LogPenEx at 28 (style, width, brush style, color)
        const style = u32(28) & 0xf;
        const brushStyle = u32(36);
        objects.set(u32(8), { pen: { color: style === 5 || brushStyle === 1 ? null : colorref(dv, off + 40, off + size), width: u32(28) & 0x10000 ? u32(32) : 0 } });
        break;
      }
      default:
        // everything else (text, clipping, bitmaps, EMF+ comments) is not drawn
        break;
    }
    if (type === 14) break; // EOF
    off += size;
  }
  return b.ops;
}

function multiply(a: number[], m: number[]): number[] {
  const [a11, a12, a21, a22, adx, ady] = a as [number, number, number, number, number, number];
  const [b11, b12, b21, b22, bdx, bdy] = m as [number, number, number, number, number, number];
  return [a11 * b11 + a12 * b21, a11 * b12 + a12 * b22, a21 * b11 + a22 * b21, a21 * b12 + a22 * b22, adx * b11 + ady * b21 + bdx, adx * b12 + ady * b22 + bdy];
}

function parseWmf(bytes: Uint8Array, dv: DataView): Op[] | null {
  let off = dv.byteLength >= 22 && dv.getUint32(0, true) === 0x9ac6cdd7 ? 22 : 0; // placeable header
  if (off + 18 > bytes.length || (dv.getUint16(off, true) !== 1 && dv.getUint16(off, true) !== 2) || dv.getUint16(off + 2, true) !== 9) return null;
  off += 18;
  const b = new Builder(true);
  const objects: Array<Obj | undefined> = [];
  const store = (obj: Obj) => {
    let i = objects.findIndex((o) => !o);
    if (i < 0) i = objects.length;
    objects[i] = obj;
  };
  for (let n = 0; off + 6 <= bytes.length && n < 1_000_000; n++) {
    const words = dv.getUint32(off, true);
    const fn = dv.getUint16(off + 4, true);
    const size = words * 2;
    if (size < 6 || off + size > bytes.length) break;
    if (fn === 0) break; // EOF
    const params = (size - 6) >> 1;
    const s16 = (k: number) => (k < params ? dv.getInt16(off + 6 + k * 2, true) : 0);
    const u16 = (k: number) => (k < params ? dv.getUint16(off + 6 + k * 2, true) : 0);
    const pts = (k: number, count: number): Pt[] => {
      const out: Pt[] = [];
      for (let i = 0; i < count && k + i * 2 + 1 < params; i++) out.push([s16(k + i * 2), s16(k + i * 2 + 1)]);
      return out;
    };
    switch (fn) {
      case 0x0103: // SETMAPMODE
        b.dc.mapMode = u16(0);
        break;
      case 0x020b: // SETWINDOWORG (y, x)
        b.dc.wOrg = [s16(1), s16(0)];
        break;
      case 0x020c: // SETWINDOWEXT (y, x)
        b.dc.wExt = [s16(1), s16(0)];
        break;
      case 0x0106: // SETPOLYFILLMODE
        b.dc.rule = u16(0) === 2 ? 'nonzero' : 'evenodd';
        break;
      case 0x001e: // SAVEDC
        b.save();
        break;
      case 0x0127: // RESTOREDC
        b.restore(s16(0));
        break;
      case 0x012d: // SELECTOBJECT
        select(b, objects[u16(0)]);
        break;
      case 0x01f0: // DELETEOBJECT
        objects[u16(0)] = undefined;
        break;
      case 0x02fc: // CREATEBRUSHINDIRECT: style, color, hatch
        store({ brush: { color: u16(0) === 1 ? null : colorref(dv, off + 8, off + size) } });
        break;
      case 0x02fa: // CREATEPENINDIRECT: style, width (x, y), color
        store({ pen: { color: (u16(0) & 0xf) === 5 ? null : colorref(dv, off + 12, off + size), width: s16(1) } });
        break;
      case 0x0142: // DIBCREATEPATTERNBRUSH: drawn as grey
        store({ brush: { color: [128, 128, 128] } });
        break;
      case 0x00f7: // CREATEPALETTE
      case 0x01f9: // CREATEPATTERNBRUSH
      case 0x02fb: // CREATEFONTINDIRECT
      case 0x06ff: // CREATEREGION
        store({ other: true });
        break;
      case 0x0324: // POLYGON
        b.polygon(pts(1, u16(0)));
        break;
      case 0x0325: // POLYLINE
        b.polyline(pts(1, u16(0)));
        break;
      case 0x0538: {
        // POLYPOLYGON: count, counts…, points…
        const polys = u16(0);
        const figs: Figure[] = [];
        let k = 1 + polys;
        for (let i = 0; i < polys; i++) {
          const c = u16(1 + i);
          const p = pts(k, c);
          k += c * 2;
          if (p.length >= 2) figs.push({ pts: p.map(([x, y]) => b.map(x, y)), closed: true });
        }
        if (figs.length) b.shape(figs);
        break;
      }
      case 0x041b: // RECTANGLE: bottom, right, top, left
      case 0x061c: // ROUNDRECT: height, width, bottom, right, top, left
        if (fn === 0x041b) b.rect(s16(3), s16(2), s16(1), s16(0));
        else b.rect(s16(5), s16(4), s16(3), s16(2));
        break;
      case 0x0418: // ELLIPSE: bottom, right, top, left
        b.ellipse(s16(3), s16(2), s16(1), s16(0));
        break;
      case 0x0214: // MOVETO (y, x)
        b.moveTo(s16(1), s16(0));
        break;
      case 0x0213: // LINETO (y, x)
        b.lineTo([[s16(1), s16(0)]]);
        break;
      default:
        break;
    }
    off += size;
  }
  return b.ops;
}

function render(ops: Op[], size: number): Pixels | null {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const op of ops) {
    const pad = op.kind === 'stroke' ? op.width / 2 : 0;
    for (const f of op.figs)
      for (const [x, y] of f.pts) {
        x0 = Math.min(x0, x - pad);
        y0 = Math.min(y0, y - pad);
        x1 = Math.max(x1, x + pad);
        y1 = Math.max(y1, y + pad);
      }
  }
  const bw = x1 - x0;
  const bh = y1 - y0;
  if (!(bw > 0) || !(bh > 0) || !Number.isFinite(bw + bh)) return null;
  const s = size / Math.max(bw, bh);
  const w = Math.max(1, Math.round(bw * s));
  const h = Math.max(1, Math.round(bh * s));
  const data = new Uint8ClampedArray(w * h * 4).fill(255);
  const toPx = ([x, y]: Pt): Pt => [(x - x0) * s, (y - y0) * s];
  for (const op of ops) {
    if (op.kind === 'fill') {
      fill(data, w, h, op.figs.map((f) => f.pts.map(toPx)), op.rule, op.color);
    } else {
      const hw = Math.max(0.5, (op.width * s) / 2);
      const quads: Pt[][] = [];
      const total = op.figs.reduce((n, f) => n + f.pts.length, 0);
      const step = Math.ceil(total / MAX_STROKE_PIECES);
      for (const f of op.figs) {
        let p = f.pts.map(toPx);
        if (f.closed) p.push(p[0]!);
        if (step > 1) p = p.filter((_, i) => i % step === 0 || i === p.length - 1);
        for (let i = 0; i + 1 < p.length; i++) quads.push(segment(p[i]!, p[i + 1]!, hw));
        // square joins fill the gaps between segments; skipped on very long outlines
        if (step === 1)
          for (const [x, y] of p)
            quads.push([
              [x - hw, y - hw],
              [x + hw, y - hw],
              [x + hw, y + hw],
              [x - hw, y + hw],
            ]);
      }
      // each piece filled on its own so overlapping pieces never cancel out
      for (const q of quads) fill(data, w, h, [q], 'nonzero', op.color);
    }
  }
  for (let i = 0; i < data.length; i += 4) if (data[i] !== 255 || data[i + 1] !== 255 || data[i + 2] !== 255) return { w, h, data };
  return null; // only white shapes on white
}

/** A line segment of half-width `hw` as a quadrilateral. */
function segment(a: Pt, b: Pt, hw: number): Pt[] {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy) || 1;
  const nx = (-dy / len) * hw;
  const ny = (dx / len) * hw;
  return [
    [a[0] + nx, a[1] + ny],
    [b[0] + nx, b[1] + ny],
    [b[0] - nx, b[1] - ny],
    [a[0] - nx, a[1] - ny],
  ];
}

/** Scanline fill of closed polygons, sampling each pixel at its centre. */
function fill(data: Uint8ClampedArray, w: number, h: number, polys: Pt[][], rule: 'evenodd' | 'nonzero', color: Rgb) {
  const edges: Array<[number, number, number, number, number]> = [];
  let ymin = Infinity;
  let ymax = -Infinity;
  for (const poly of polys)
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      if (a[1] === b[1]) continue;
      const dir = a[1] < b[1] ? 1 : -1;
      const [lo, hi] = dir === 1 ? [a, b] : [b, a];
      edges.push([lo[0], lo[1], hi[0], hi[1], dir]);
      ymin = Math.min(ymin, lo[1]);
      ymax = Math.max(ymax, hi[1]);
    }
  if (!edges.length) return;
  const rowStart = Math.max(0, Math.floor(ymin));
  const rowEnd = Math.min(h - 1, Math.ceil(ymax));
  for (let y = rowStart; y <= rowEnd; y++) {
    const cy = y + 0.5;
    const xs: Array<[number, number]> = [];
    for (const [ax, ay, bx, by, dir] of edges) if (cy >= ay && cy < by) xs.push([ax + ((cy - ay) / (by - ay)) * (bx - ax), dir]);
    if (!xs.length) continue;
    xs.sort((p, q) => p[0] - q[0]);
    let wind = 0;
    for (let i = 0; i + 1 < xs.length; i++) {
      wind += rule === 'evenodd' ? 1 : xs[i]![1];
      const inside = rule === 'evenodd' ? wind % 2 === 1 : wind !== 0;
      if (!inside) continue;
      const from = Math.max(0, Math.ceil(xs[i]![0] - 0.5));
      const to = Math.min(w - 1, Math.ceil(xs[i + 1]![0] - 0.5) - 1);
      for (let x = from; x <= to; x++) {
        const o = (y * w + x) * 4;
        data[o] = color[0];
        data[o + 1] = color[1];
        data[o + 2] = color[2];
      }
    }
  }
}
