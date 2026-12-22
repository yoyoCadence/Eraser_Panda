import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Finding, NormRect, Region } from '../core/types';
import { openForPreview, renderPage, type OpenedPdf, type PdfJsDoc } from '../formats/pdf/render';
import type { LogoMatch } from './logoSearch';

export type RegionState = 'on' | 'off' | 'empty';

interface Props {
  bytes: Uint8Array;
  /** Findings to overlay (only in "original" mode). */
  findings: Finding[];
  selected: Set<string>;
  focusId: string | null;
  focusPage?: number;
  /** bump to re-trigger the flash on the same finding */
  focusTick: number;
  onPick?: (id: string, page: number, rect: NormRect) => void;
  /** user-drawn removal regions, drawn on every page of their range */
  regions?: Region[];
  regionState?: (r: Region) => RegionState;
  /** drag on a page to draw a new region */
  drawing?: boolean;
  onDrawn?: (page: number, rect: NormRect) => void;
  /** region being drawn / configured (not yet added) */
  pending?: { page: number; rect: NormRect; from: number; to: number; regionId?: string; findingId?: string } | null;
  onResize?: (rect: NormRect) => void;
  logoMatches?: LogoMatch[];
}

interface PageInfo {
  w: number;
  h: number;
}

interface Spot {
  f: Finding;
  rects: NormRect[];
}

const pct = (r: NormRect) => ({ left: `${r.x * 100}%`, top: `${r.y * 100}%`, width: `${r.w * 100}%`, height: `${r.h * 100}%` });

/** Scrollable stack of rendered PDF pages with highlight boxes; renders pages lazily as they scroll into view. */
export function PdfPreview({ bytes, findings, selected, focusId, focusPage, focusTick, onPick, regions = [], regionState, drawing, onDrawn, pending, onResize, logoMatches }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PdfJsDoc | null>(null);
  const [pages, setPages] = useState<PageInfo[]>([]);
  const [width, setWidth] = useState(0);
  const [error, setError] = useState('');

  // open document
  useEffect(() => {
    let cancelled = false;
    let opened: OpenedPdf | null = null;
    setDoc(null);
    setPages([]);
    setError('');
    (async () => {
      try {
        opened = await openForPreview(bytes);
        const d = opened.doc;
        const info: PageInfo[] = [];
        for (let i = 1; i <= d.numPages; i++) {
          const p = await d.getPage(i);
          const v = p.getViewport({ scale: 1 });
          info.push({ w: v.width, h: v.height });
        }
        if (cancelled) return void opened.destroy();
        setPages(info);
        setDoc(d);
      } catch (e) {
        if (!cancelled) setError(`預覽失敗：${(e as Error).message}`);
      }
    })();
    return () => {
      cancelled = true;
      void opened?.destroy();
    };
  }, [bytes]);

  // track available width
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(Math.floor(el.clientWidth)));
    ro.observe(el);
    setWidth(Math.floor(el.clientWidth));
    return () => ro.disconnect();
  }, []);

  // scroll to focused finding / region
  useEffect(() => {
    const el = host.current;
    if (!focusPage || !el) return;
    const pageEl = el.querySelector<HTMLElement>(`[data-page="${focusPage}"]`);
    if (!pageEl) return;
    const selector = focusId ? `[data-hl="${CSS.escape(focusId)}"]` : '[data-hl]';
    const box = pageEl.querySelector<HTMLElement>(`.pending${selector}`) ?? pageEl.querySelector<HTMLElement>(selector);
    const target = (box ?? pageEl).getBoundingClientRect();
    const viewport = el.getBoundingClientRect();
    if (target.top < viewport.top || target.bottom > viewport.bottom) {
      el.scrollTo({ top: el.scrollTop + target.top - viewport.top - (el.clientHeight - target.height) / 2, behavior: 'smooth' });
    }
    if (box) {
      box.classList.remove('flash');
      void box.offsetWidth; // restart animation
      box.classList.add('flash');
    }
  }, [focusId, focusPage, focusTick, doc, width]);

  const byPage = useMemo(() => {
    const spots = new Map<number, Spot[]>();
    for (const f of findings) {
      if (f.kind === 'region') continue;
      for (const h of f.highlights ?? (f.page && f.rects?.length ? [{ page: f.page, rects: f.rects }] : [])) {
        const list = spots.get(h.page) ?? [];
        list.push({ f, rects: h.rects });
        spots.set(h.page, list);
      }
    }
    return spots;
  }, [findings]);
  const matchesByPage = useMemo(() => {
    const matches = new Map<number, NormRect[]>();
    for (const { page, rect } of logoMatches ?? []) {
      const list = matches.get(page) ?? [];
      list.push(rect);
      matches.set(page, list);
    }
    return matches;
  }, [logoMatches]);

  return (
    <div class={`pdf-preview${drawing ? ' drawing' : ''}`} ref={host} data-testid="pdf-preview">
      {error && <p class="error">{error}</p>}
      {!error && !doc && <p class="muted">載入預覽…</p>}
      {doc &&
        width > 0 &&
        pages.map((p, i) => {
          const n = i + 1;
          const resizing = pending?.page === n && !drawing;
          const showsDraft = pending && (resizing || (n >= Math.min(pending.from, pending.to) && n <= Math.max(pending.from, pending.to)));
          const draftId = pending?.regionId ? `region:${pending.regionId}` : pending?.findingId;
          return (
            <Page key={i} doc={doc} n={n} info={p} width={width - 4}>
              {(byPage.get(n) ?? []).flatMap(({ f, rects }) =>
                rects.map((r, k) => (
                  <button
                    type="button"
                    key={`${f.id}:${k}`}
                    data-hl={f.id}
                    class={`hl${selected.has(f.id) ? '' : ' kept'}`}
                    style={pct(r)}
                    title={`${f.matchText}・${f.where}${selected.has(f.id) ? '・將被移除' : '・保留'}${f.removable ? '（點擊編輯）' : ''}`}
                    onClick={() => onPick?.(f.id, n, r)}
                  />
                )),
              )}
              {regions.map((r, idx) =>
                r.id !== pending?.regionId && n >= r.from && n <= r.to ? (
                  <button
                    type="button"
                    key={`region:${r.id}`}
                    data-hl={`region:${r.id}`}
                    data-region={r.id}
                    class={`region-box ${regionState?.(r) ?? 'on'}`}
                    style={pct(r.rect)}
                    title={`編輯框選區域 ${idx + 1}`}
                    onClick={() => onPick?.(`region:${r.id}`, n, r.rect)}
                  >
                    <span class={`region-tag${r.rect.y < 0.05 ? ' below' : ''}`}>✂️ {idx + 1}</span>
                  </button>
                ) : null,
              )}
              {(matchesByPage.get(n) ?? []).map((r, k) => (
                <div key={k} class="region-box logo-match" style={pct(r)} data-hl="logo-matches" data-testid="logo-match" />
              ))}
              {showsDraft && (resizing && onResize
                ? <ResizeBox key={draftId ?? 'new'} rect={pending.rect} id={draftId} onResize={onResize} />
                : <div class="region-box pending" style={pct(pending.rect)} data-hl={draftId} data-testid="pending-region" />)}
              {drawing && <DrawLayer onDone={(rect) => onDrawn?.(n, rect)} />}
            </Page>
          );
        })}
    </div>
  );
}

const clamp = (v: number) => Math.min(1, Math.max(0, v));

const corners = { nw: '左上', ne: '右上', sw: '左下', se: '右下' } as const;
type Corner = keyof typeof corners;

function resizeRect(rect: NormRect, corner: Corner, dx: number, dy: number, width: number, height: number): NormRect {
  const minWidth = Math.min(rect.w, 4 / width);
  const minHeight = Math.min(rect.h, 4 / height);
  const right = rect.x + rect.w;
  const bottom = rect.y + rect.h;
  const x = corner.endsWith('w') ? Math.min(right - minWidth, clamp(rect.x + dx / width)) : rect.x;
  const y = corner.startsWith('n') ? Math.min(bottom - minHeight, clamp(rect.y + dy / height)) : rect.y;
  const r = corner.endsWith('e') ? Math.max(x + minWidth, clamp(right + dx / width)) : right;
  const b = corner.startsWith('s') ? Math.max(y + minHeight, clamp(bottom + dy / height)) : bottom;
  return { x, y, w: r - x, h: b - y };
}

function ResizeBox({ rect, id, onResize }: { rect: NormRect; id?: string; onResize: (r: NormRect) => void }) {
  const drag = useRef<{ pointer: number; corner: Corner; x: number; y: number; width: number; height: number; start: NormRect } | null>(null);
  const [dragRect, setDragRect] = useState<NormRect | null>(null);
  const position = (e: PointerEvent) => {
    const g = drag.current;
    if (!g || g.pointer !== e.pointerId) return;
    if (e.clientX === g.x && e.clientY === g.y) return g.start;
    return resizeRect(g.start, g.corner, e.clientX - g.x, e.clientY - g.y, g.width, g.height);
  };
  const end = (e: PointerEvent, save: boolean) => {
    if (drag.current?.pointer !== e.pointerId) return;
    const next = save ? position(e) : undefined;
    drag.current = null;
    setDragRect(null);
    if (next) onResize(next);
  };
  return (
    <div class="region-box pending" style={pct(dragRect ?? rect)} data-hl={id} data-testid="pending-region">
      {(Object.keys(corners) as Corner[]).map((corner) => (
        <button
          type="button"
          key={corner}
          class={`resize-handle ${corner}`}
          aria-label={`拖曳${corners[corner]}角調整範圍`}
          data-resize={corner}
          onPointerDown={(e) => {
            if (e.button !== 0 || drag.current) return;
            const page = e.currentTarget.closest<HTMLElement>('.pdf-page')!;
            e.currentTarget.setPointerCapture(e.pointerId);
            e.preventDefault();
            drag.current = { pointer: e.pointerId, corner, x: e.clientX, y: e.clientY, width: page.clientWidth, height: page.clientHeight, start: rect };
          }}
          onPointerMove={(e) => {
            const next = position(e);
            if (next) setDragRect(next);
          }}
          onPointerUp={(e) => end(e, true)}
          onPointerCancel={(e) => end(e, false)}
          onLostPointerCapture={(e) => end(e, false)}
          onKeyDown={(e) => {
            const delta = e.shiftKey ? 10 : 2;
            const directions: Record<string, [number, number]> = { ArrowLeft: [-delta, 0], ArrowRight: [delta, 0], ArrowUp: [0, -delta], ArrowDown: [0, delta] };
            const d = directions[e.key];
            if (!d || drag.current) return;
            e.preventDefault();
            const page = e.currentTarget.closest<HTMLElement>('.pdf-page')!;
            onResize(resizeRect(rect, corner, d[0], d[1], page.clientWidth, page.clientHeight));
          }}
        />
      ))}
    </div>
  );
}

/** Transparent layer over a page that turns a drag into a normalised rectangle. */
function DrawLayer({ onDone }: { onDone: (rect: NormRect) => void }) {
  const el = useRef<HTMLDivElement>(null);
  const start = useRef<[number, number] | null>(null);
  const [rect, setRect] = useState<NormRect | null>(null);
  const at = (e: PointerEvent): [number, number] => {
    const b = el.current!.getBoundingClientRect();
    return [clamp((e.clientX - b.left) / b.width), clamp((e.clientY - b.top) / b.height)];
  };
  const toRect = (a: [number, number], b: [number, number]): NormRect => ({ x: Math.min(a[0], b[0]), y: Math.min(a[1], b[1]), w: Math.abs(b[0] - a[0]), h: Math.abs(b[1] - a[1]) });
  return (
    <div
      ref={el}
      class="draw-layer"
      data-testid="draw-layer"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        el.current!.setPointerCapture(e.pointerId);
        start.current = at(e);
        setRect(toRect(start.current, start.current));
      }}
      onPointerMove={(e) => {
        if (start.current) setRect(toRect(start.current, at(e)));
      }}
      onPointerUp={(e) => {
        const s = start.current;
        start.current = null;
        setRect(null);
        if (!s) return;
        const r = toRect(s, at(e));
        if (r.w > 0.008 && r.h > 0.004) onDone(r); // ignore clicks / accidental tiny drags
      }}
      onPointerCancel={() => {
        start.current = null;
        setRect(null);
      }}
    >
      {rect && <div class="region-box pending" style={pct(rect)} />}
    </div>
  );
}

function Page({ doc, n, info, width, children }: { doc: PdfJsDoc; n: number; info: PageInfo; width: number; children: preact.ComponentChildren }) {
  const holder = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const el = holder.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setVisible(true), { rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    (async () => {
      try {
        const { canvas } = await renderPage(doc, n, width);
        if (cancelled || !holder.current) return;
        holder.current.querySelector('canvas')?.remove();
        holder.current.prepend(canvas);
      } catch {
        /* page failed to render — leave the placeholder */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [visible, doc, n, width]);

  return (
    <div class="pdf-page" data-page={n} ref={holder} style={{ width: `${width}px`, height: `${(width * info.h) / info.w}px` }}>
      {children}
      <span class="page-no">{n}</span>
    </div>
  );
}
