import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Finding, LocationKind, NormRect, Region, RegionStats } from '../core/types';
import { rangeLabel, regionSummary, regionWarnings } from '../formats/pdf/regions';
import type { DocState } from './engine';
import { coverage, findSimilarLogos, type LogoMatch } from './logoSearch';
import { PdfPreview, type RegionState } from './PdfPreview';
import { TextPreview } from './TextPreview';

let regionSeq = 0;

interface Group {
  key: string;
  label: string;
  hint?: string;
  test: (f: Finding) => boolean;
}

const OTHER: LocationKind[] = ['textbox', 'chart', 'formula', 'comment', 'notes', 'annotation', 'bookmark', 'formField', 'other'];

const GROUPS: Group[] = [
  { key: 'label', label: '敏感度標籤 / 分級屬性', hint: 'DLP 最常見的觸發來源（隱藏在檔案 metadata）', test: (f) => f.removable && f.location === 'label' },
  { key: 'watermark', label: '浮水印', test: (f) => f.removable && f.location === 'watermark' },
  { key: 'stamp', label: '印章（彩色掃描）', hint: '依紅色 / 藍色印泥找出；只清除印泥，底下的黑色文字保留。紅色且在多頁同一位置出現的已預選，其他請確認', test: (f) => f.removable && f.location === 'stamp' },
  { key: 'logo', label: 'Logo / 圖片', hint: '依「跨頁重複」「頁首頁尾 / 母片」「符合 Logo 樣本」判斷', test: (f) => f.removable && f.kind === 'image' && f.location !== 'property' && f.location !== 'watermark' && f.location !== 'stamp' },
  { key: 'hf', label: '頁首 / 頁尾 / 母片', test: (f) => f.removable && f.kind !== 'image' && ['header', 'footer', 'master'].includes(f.location) },
  { key: 'body', label: '內文', hint: '刪除內文語句中的字眼可能改變語意，請確認', test: (f) => f.removable && f.kind !== 'image' && f.location === 'body' },
  { key: 'other', label: '文字方塊 / 圖表 / 公式 / 註解 / 備忘稿', test: (f) => f.removable && f.kind !== 'image' && OTHER.includes(f.location) },
  { key: 'property', label: '檔名 / 文件屬性 / 身分資訊 / 縮圖', test: (f) => f.removable && f.location === 'property' },
  { key: 'report', label: '僅提示（無法自動處理）', hint: '請在原始軟體中手動修改', test: (f) => !f.removable },
];

const FORMAT_LABEL = { docx: 'Word', xlsx: 'Excel', pptx: 'PowerPoint', odt: 'OpenDocument 文字', ods: 'OpenDocument 試算表', odp: 'OpenDocument 簡報', pdf: 'PDF', text: '純文字' } as const;

interface Props {
  doc: DocState;
  onSelect: (ids: Set<string>) => void;
  onRegions: (regions: Region[], replaceFinding?: string) => void;
  exporting: boolean;
  onClean: () => void;
  onDownloadAgain: () => void;
}

interface Pending {
  page: number;
  rect: NormRect;
  from: number;
  to: number;
  regionId?: string;
  findingId?: string;
}

type LogoSearch = { status: 'queued'; sample: LogoMatch } | { status: 'searching'; done: number; total: number } | { status: 'done'; matches: LogoMatch[]; skipped: number } | { status: 'error' };

const pageRange = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const sortedPages = (pages: number[]) => [...new Set(pages)].sort((a, b) => a - b);
const findingPages = (finding: Finding) => sortedPages(finding.highlights?.length ? finding.highlights.map((h) => h.page) : finding.page ? [finding.page] : []);
const findingRects = (finding: Finding, page: number) =>
  finding.highlights?.find((h) => h.page === page)?.rects ?? (finding.page === page ? finding.rects : undefined);
const newRegion = (rect: NormRect, from: number, to: number): Region => ({ id: `r${++regionSeq}`, rect, from, to });

export function FindingsPanel({ doc, onSelect, onRegions, exporting, onClean, onDownloadAgain }: Props) {
  const findings = doc.result?.findings ?? [];
  const [filter, setFilter] = useState('');
  const [focus, setFocus] = useState<{ id: string | null; page?: number; tick: number }>({ id: null, tick: 0 });
  const [viewChoice, setView] = useState<'original' | 'clean'>('original');
  // "cleaned" only exists once this document has an output
  const view = doc.output ? viewChoice : 'original';
  const isPdf = doc.format === 'pdf' && !!doc.bytes;
  const blocks = doc.result?.preview ?? [];
  const hasPreview = isPdf || blocks.length > 0;
  const previewIds = useMemo(() => new Set(blocks.flatMap((b) => b.lines.flatMap((l) => l.marks.map((m) => m.id)))), [blocks]);
  const previewBytes = view === 'clean' && doc.output ? doc.output.bytes : doc.bytes;
  const removable = useMemo(() => findings.filter((f) => f.removable), [findings]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? findings.filter((f) => `${f.matchText} ${f.where}`.toLowerCase().includes(q)) : findings;
  }, [findings, filter]);

  const sel = doc.selected;
  const set = (ids: Iterable<string>, on: boolean) => {
    const next = new Set(sel);
    for (const id of ids) on ? next.add(id) : next.delete(id);
    onSelect(next);
  };
  const proseIds = removable.filter((f) => f.location === 'body' && f.confidence !== 'high').map((f) => f.id);
  const selectedCount = removable.filter((f) => sel.has(f.id)).length;

  // ---- user-drawn removal regions (PDF) ----
  const pageCount = doc.result?.pageCount ?? 1;
  const [drawing, setDrawing] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [logoSearch, setLogoSearch] = useState<LogoSearch | null>(null);
  const searchController = useRef<AbortController | null>(null);
  const logoRegion = useRef<string | undefined>(undefined);
  const groupsRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLElement>(null);
  useEffect(() => () => searchController.current?.abort(), []);
  useEffect(() => {
    if (!drawing && !pending) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setDrawing(false);
      setPending(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawing, pending]);
  const cancelEdit = () => {
    setDrawing(false);
    setPending(null);
  };
  const clearLogoSearch = () => {
    searchController.current?.abort();
    searchController.current = null;
    logoRegion.current = undefined;
    setLogoSearch(null);
    if (focus.id === 'logo-matches') setFocus({ ...focus, id: null });
  };
  useEffect(() => {
    if (logoSearch?.status !== 'queued' || doc.rescanning || !doc.bytes) return;
    const search = new AbortController();
    searchController.current = search;
    setLogoSearch({ status: 'searching', done: 0, total: pageCount - 1 });
    void findSimilarLogos(doc.bytes, logoSearch.sample, doc.result?.pdfImageRects, search.signal, doc.regions, (done, total) => {
      if (!search.signal.aborted) setLogoSearch({ status: 'searching', done, total });
    }).then(
      (result) => {
        if (!search.signal.aborted) setLogoSearch({ ...result, status: 'done' });
      },
      () => {
        if (!search.signal.aborted) setLogoSearch({ status: 'error' });
      },
    );
  }, [logoSearch, doc.bytes, doc.rescanning, doc.regions, doc.result?.pdfImageRects, pageCount]);
  const regionIds = useMemo(() => new Set(findings.filter((f) => f.kind === 'region').map((f) => f.id)), [findings]);
  const regionState = (r: Region): RegionState => (!regionIds.has(`region:${r.id}`) ? 'empty' : sel.has(`region:${r.id}`) ? 'on' : 'off');
  const clampPage = (n: number) => Math.min(pageCount, Math.max(1, Math.round(n) || 1));
  const savePending = () => {
    if (!pending) return;
    const from = clampPage(Math.min(pending.from, pending.to));
    const to = clampPage(Math.max(pending.from, pending.to));
    const { rect, regionId, findingId } = pending;
    const existing = doc.regions.find((r) => r.id === regionId);
    if (existing) {
      const before = existing.rect;
      const resized = before.x !== rect.x || before.y !== rect.y || before.w !== rect.w || before.h !== rect.h;
      if (resized || existing.from !== from || existing.to !== to) {
        if (logoRegion.current === regionId) clearLogoSearch();
        onRegions(doc.regions.map((r) => r === existing ? { ...r, rect, from, to } : r));
      }
    } else if (!regionId) {
      const region = newRegion(rect, from, to);
      onRegions([...doc.regions, region], findingId);
      clearLogoSearch();
      if (pageCount > 1) {
        logoRegion.current = region.id;
        setLogoSearch({ status: 'queued', sample: { page: pending.page, rect } });
      }
    }
    cancelEdit();
  };
  const updateRegion = (id: string, p: Partial<Region>) =>
    onRegions(
      doc.regions.map((r) => {
        if (r.id !== id) return r;
        const next = { ...r, ...p };
        return { ...next, from: clampPage(Math.min(next.from, next.to)), to: clampPage(Math.max(next.from, next.to)) };
      }),
    );
  const showRegions = isPdf && view === 'original';
  const regionFor = (id: string | null) => doc.regions.find((r) => `region:${r.id}` === id);
  const findingById = useMemo(() => new Map(findings.map((f) => [f.id, f])), [findings]);
  const pagesById = useMemo(() => new Map([
    ...findings.filter((f) => f.kind !== 'region').map((f) => [f.id, findingPages(f)] as const),
    ...doc.regions.map((r) => [`region:${r.id}`, pageRange(r.from, r.to)] as const),
  ]), [findings, doc.regions]);
  const allPages = useMemo(() => sortedPages([...pagesById.values()].flat()), [pagesById]);
  const logoMatches = logoSearch?.status === 'done'
    ? logoSearch.matches.filter(({ page, rect }) => !doc.regions.some((r) => r.from <= page && page <= r.to && coverage(rect, r.rect) >= 0.9))
    : [];
  const logoPages = sortedPages(logoMatches.map((m) => m.page));
  const focusedPages = focus.id === 'logo-matches' ? logoPages : focus.id ? pagesById.get(focus.id) ?? [] : [];
  const navPages = focusedPages.length > 1 ? focusedPages : allPages;
  const navIndex = focus.page === undefined ? -1 : navPages.indexOf(focus.page);
  const navigate = (step: number) => {
    const page = navPages[navIndex + step];
    if (page) locate(focusedPages.length > 1 ? focus.id : null, page);
  };
  const locate = (id: string | null, page = id ? pagesById.get(id)?.[0] : undefined) => {
    setView('original');
    setFocus((f) => ({ id, page, tick: f.tick + 1 }));
  };
  const revealPreview = () => {
    const preview = previewRef.current;
    if (!preview) return;
    const top = preview.getBoundingClientRect().top;
    if (top < 0 || top >= window.innerHeight) preview.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const rowFor = (id: string) => groupsRef.current?.querySelector<HTMLElement>(`[data-finding-id="${CSS.escape(id)}"]`);
  const editRegion = (region: Region, page = region.from) => {
    locate(`region:${region.id}`, page);
    setDrawing(false);
    setPending({ page, rect: region.rect, from: region.from, to: region.to, regionId: region.id });
  };
  const editFinding = (id: string, page: number, rect: NormRect) => {
    locate(id, page);
    setDrawing(false);
    setPending({ page, rect, from: page, to: page, findingId: id });
  };
  const pickPdf = (id: string, page: number, rect: NormRect) => {
    const region = regionFor(id);
    if (region) editRegion(region, page);
    else if (findingById.get(id)?.removable) editFinding(id, page, rect);
    else locate(id, page);
  };
  const acceptLogos = () => {
    const regions: Region[] = [];
    for (const { page, rect } of logoMatches) {
      const previous = regions.find((r) => r.to === page - 1 && r.rect.x === rect.x && r.rect.y === rect.y && r.rect.w === rect.w && r.rect.h === rect.h);
      if (previous) previous.to = page;
      else regions.push(newRegion(rect, page, page));
    }
    if (regions.length) onRegions([...doc.regions, ...regions]);
    clearLogoSearch();
  };
  const onGroupKey = (e: KeyboardEvent) => {
    if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const target = e.target as HTMLElement;
    if (target.closest('input:not([type="checkbox"]), textarea, select, [contenteditable="true"]')) return;
    const row = target.closest<HTMLElement>('[data-finding-id]');
    if (e.key === 'Enter' && row && (target === row || target.matches('input[type="checkbox"]'))) {
      const id = row.dataset.findingId!;
      if (findingById.get(id)?.removable) {
        e.preventDefault();
        if (!e.repeat) set([id], !sel.has(id));
      }
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = Array.from(groupsRef.current!.querySelectorAll<HTMLElement>('details[open] [data-finding-id]'));
    if (!rows.length) return;
    e.preventDefault();
    const index = row ? rows.indexOf(row) : e.key === 'ArrowDown' ? -1 : rows.length;
    const next = rows[index + (e.key === 'ArrowDown' ? 1 : -1)];
    if (!next) return;
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest' });
    locate(next.dataset.findingId!);
  };

  return (
    <section class="panel" data-testid="findings-panel">
      <header class="panel-head">
        <div class="panel-title">
          <h2>{doc.name}</h2>
          <span class="muted">
            {doc.format ? FORMAT_LABEL[doc.format] : ''}
            {doc.result?.pageCount ? `・${doc.result.pageCount} ${doc.format === 'xlsx' || doc.format === 'ods' ? '個工作表' : doc.format === 'pptx' || doc.format === 'odp' ? '張投影片' : '頁'}` : ''}
            ・{findings.length} 項發現
          </span>
        </div>
        {doc.result?.warnings.map((w) => (
          <p class="warn" key={w}>
            ⚠️ {w}
          </p>
        ))}
      </header>

      {findings.length === 0 && !isPdf ? (
        <NoFindings />
      ) : (
        <>
          <div class="actionbar">
            <button type="button" class="primary" disabled={exporting || !!doc.rescanning || selectedCount === 0} onClick={onClean} data-testid="clean-one">
              🧹 清除 {selectedCount} 項並下載
            </button>
            <button type="button" onClick={() => set(removable.map((f) => f.id), true)}>
              全選
            </button>
            <button type="button" onClick={() => set(removable.map((f) => f.id), false)}>
              全不選
            </button>
            {proseIds.length > 0 && (
              <button type="button" onClick={() => set(proseIds, false)} title="把出現在一般句子中的字眼都標為例外（保留）">
                保留內文語句（{proseIds.length}）
              </button>
            )}
            <input class="filter" type="search" placeholder="篩選…" value={filter} onInput={(e) => setFilter(e.currentTarget.value)} aria-label="篩選發現項目" />
          </div>

          {doc.cleanError && (
            <p class="warn" data-testid="clean-error">
              ⚠️ {doc.cleanError}
            </p>
          )}
          {doc.output && <CleanResult output={doc.output} warnings={doc.result?.warnings ?? []} onDownloadAgain={onDownloadAgain} />}

          <div class={hasPreview ? 'split' : ''}>
          <div class="groups" ref={groupsRef} tabIndex={0} role="region" aria-label="標註清單" onKeyDown={onGroupKey}>
            {(findings.length > 0 || doc.regions.length > 0) && <p class="finding-keys muted small">↑／↓ 切換標註，Enter 勾選或取消</p>}
            {findings.length === 0 && <NoFindings pdf />}
            {isPdf && doc.regions.length > 0 && (
              <details class="group" open data-group="region">
                <summary>
                  <span class="group-label">✂️ 手動框選區域</span>
                  <span class="count">{doc.regions.length}</span>
                  <span class="group-hint">框內的文字、圖片、向量圖形與註解會被真正刪除（不是蓋住）；可調整頁面範圍</span>
                </summary>
                <ul class="findings">
                  {doc.regions.map((r, idx) => (
                    <RegionRow
                      key={r.id}
                      index={idx + 1}
                      region={r}
                      pageCount={pageCount}
                      stats={doc.result?.regionStats?.[r.id]}
                      finding={regionIds.has(`region:${r.id}`)}
                      checked={sel.has(`region:${r.id}`)}
                      updating={!!doc.rescanning}
                      focused={focus.id === `region:${r.id}`}
                      onToggle={(v) => set([`region:${r.id}`], v)}
                      onRange={(from, to) => updateRegion(r.id, { from, to })}
                      onLocate={() => { locate(`region:${r.id}`); revealPreview(); }}
                      onEdit={() => { editRegion(r); revealPreview(); }}
                      onDelete={() => {
                        if (pending?.regionId === r.id) cancelEdit();
                        if (logoRegion.current === r.id) clearLogoSearch();
                        onRegions(doc.regions.filter((x) => x.id !== r.id));
                      }}
                    />
                  ))}
                </ul>
              </details>
            )}
            {GROUPS.map((g) => {
              const items = shown.filter(g.test);
              if (!items.length) return null;
              const ids = items.filter((f) => f.removable).map((f) => f.id);
              const on = ids.filter((id) => sel.has(id)).length;
              return (
                <details class="group" open key={g.key} data-group={g.key}>
                  <summary>
                    {ids.length > 0 && (
                      <input
                        type="checkbox"
                        checked={on === ids.length}
                        indeterminate={on > 0 && on < ids.length}
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => set(ids, e.currentTarget.checked)}
                        aria-label={`全選：${g.label}`}
                      />
                    )}
                    <span class="group-label">{g.label}</span>
                    <span class="count">{ids.length ? `${on}/${ids.length}` : items.length}</span>
                    {g.hint && <span class="group-hint">{g.hint}</span>}
                  </summary>
                  <ul class="findings">
                    {items.map((f) => {
                      const page = (focus.id === f.id ? focus.page : undefined) ?? pagesById.get(f.id)?.[0];
                      const rect = page ? findingRects(f, page)?.[0] : undefined;
                      return (
                        <FindingRow
                          key={f.id}
                          f={f}
                          checked={sel.has(f.id)}
                          focused={focus.id === f.id}
                          onToggle={(v) => set([f.id], v)}
                          onLocate={(isPdf && page) || previewIds.has(f.id) ? () => { locate(f.id); revealPreview(); } : undefined}
                          onEdit={isPdf && f.removable && page && rect ? () => { editFinding(f.id, page, rect); revealPreview(); } : undefined}
                        />
                      );
                    })}
                  </ul>
                </details>
              );
            })}
          </div>
          {hasPreview && (
            <aside class="preview-col" ref={previewRef}>
              <div class="preview-head">
                <span class="muted">
                  預覽
                  {doc.rescanning && (
                    <span class="updating" data-testid="rescanning">
                      <span class="btn-spinner dark" aria-hidden="true" /> {doc.progress ?? '更新框選區域…'}
                    </span>
                  )}
                </span>
                {isPdf && (
                  <button
                    type="button"
                    class={`draw-toggle${drawing ? ' on' : ''}`}
                    aria-pressed={drawing}
                    onClick={() => {
                      setView('original');
                      setPending(null);
                      setDrawing((d) => !d);
                    }}
                    data-testid="draw-toggle"
                  >
                    {drawing ? '✕ 取消框選' : '✂️ 框選要移除的區域'}
                  </button>
                )}
                {isPdf && doc.output && (
                  <div class="seg" role="tablist">
                    <button type="button" role="tab" aria-selected={view === 'original'} class={view === 'original' ? 'on' : ''} onClick={() => setView('original')}>
                      原始
                    </button>
                    <button type="button" role="tab" aria-selected={view === 'clean'} class={view === 'clean' ? 'on' : ''} onClick={() => { cancelEdit(); setView('clean'); }} data-testid="view-clean">
                      清除後
                    </button>
                  </div>
                )}
              </div>
              {showRegions && navPages.length > 0 && (
                <div class="annotation-pages" role="group" aria-label="標註頁面">
                  <button type="button" disabled={navIndex <= 0} onClick={() => navigate(-1)}>上一標註頁</button>
                  <span class="muted small" aria-live="polite" data-testid="annotation-page">
                    {navIndex >= 0 ? `第 ${focus.page} 頁（${navIndex + 1} / ${navPages.length}）` : `${navPages.length} 個標註頁`}
                  </span>
                  <button type="button" disabled={navIndex >= navPages.length - 1} onClick={() => navigate(1)}>下一標註頁</button>
                </div>
              )}
              {showRegions && drawing && <p class="draw-hint">在預覽上<b>按住拖曳</b>，框出要移除的範圍（Esc 取消）</p>}
              {showRegions && pending && (
                <form
                  class="pending-bar"
                  data-testid="pending-bar"
                  onSubmit={(e) => {
                    e.preventDefault();
                    savePending();
                  }}
                >
                  {pending.findingId && (
                    <div class="region-edit-heading">
                      <b>編輯自動標註</b>
                      <label class="selection-toggle">
                        <input type="checkbox" checked={sel.has(pending.findingId)} onChange={(e) => set([pending.findingId!], e.currentTarget.checked)} /> 勾選移除
                      </label>
                      <span class="small muted">儲存手動範圍時，原自動標註會取消勾選。</span>
                    </div>
                  )}
                  {pending.regionId && <b class="region-edit-heading">編輯框選區域</b>}
                  <span class="region-edit-heading small muted">拖曳預覽框角可調整大小。</span>
                  <span>
                    套用到 第{' '}
                    <input type="number" min={1} max={pageCount} value={pending.from} onInput={(e) => setPending({ ...pending, from: Number(e.currentTarget.value) })} aria-label="起始頁" data-testid="pending-from" /> 頁 到 第{' '}
                    <input type="number" min={1} max={pageCount} value={pending.to} onInput={(e) => setPending({ ...pending, to: Number(e.currentTarget.value) })} aria-label="結束頁" data-testid="pending-to" /> 頁
                    <span class="muted small">（共 {pageCount} 頁）</span>
                  </span>
                  <span class="pending-quick">
                    <button type="button" onClick={() => setPending({ ...pending, from: pending.page, to: pending.page })}>
                      只有第 {pending.page} 頁
                    </button>
                    <button type="button" onClick={() => setPending({ ...pending, from: pending.page, to: pageCount })}>
                      到最後一頁
                    </button>
                    <button type="button" onClick={() => setPending({ ...pending, from: 1, to: pageCount })} data-testid="pending-all">
                      全部頁面
                    </button>
                  </span>
                  <span class="pending-actions">
                    <button type="button" onClick={cancelEdit}>
                      取消
                    </button>
                    <button type="submit" class="primary" disabled={drawing} data-testid="pending-add">
                      {pending.regionId || pending.findingId ? '儲存區域' : '加入區域'}
                    </button>
                  </span>
                </form>
              )}
              {showRegions && logoSearch && (
                <div class="logo-search" data-testid="logo-search">
                  <span role="status">
                    {logoSearch.status === 'queued'
                      ? '區域更新後將搜尋相似區域…'
                      : logoSearch.status === 'searching'
                      ? `正在比對整頁中的相似區域（${logoSearch.done} / ${logoSearch.total} 頁）…`
                      : logoSearch.status === 'error'
                        ? '相似區域搜尋失敗。'
                        : logoMatches.length
                          ? `在 ${logoPages.length} 頁找到 ${logoMatches.length} 個相似區域。要一起加入移除清單嗎？`
                          : '其他頁面沒有可加入的相似區域。'}
                    {logoSearch.status === 'done' && logoSearch.skipped > 0 && ` 有 ${logoSearch.skipped} 頁無法比對。`}
                  </span>
                  {logoMatches.length > 0 && (
                    <>
                      <button type="button" onClick={() => locate('logo-matches', logoPages[0])}>查看候選區域</button>
                      <button type="button" class="primary" disabled={exporting} onClick={acceptLogos}>一起加入</button>
                    </>
                  )}
                  <button type="button" onClick={clearLogoSearch}>{logoSearch.status === 'searching' || logoSearch.status === 'queued' ? '停止搜尋' : logoMatches.length ? '略過' : '關閉'}</button>
                </div>
              )}
              {isPdf ? (
              <PdfPreview
                key={view}
                bytes={previewBytes!}
                findings={view === 'original' ? findings : []}
                selected={sel}
                focusId={view === 'original' ? focus.id : null}
                focusPage={view === 'original' ? focus.page : undefined}
                focusTick={focus.tick}
                onPick={pickPdf}
                regions={showRegions ? doc.regions : []}
                regionState={regionState}
                drawing={drawing && showRegions}
                pending={showRegions ? pending : null}
                onResize={(rect) => setPending((p) => p && { ...p, rect })}
                logoMatches={showRegions ? logoMatches : undefined}
                onDrawn={(page, rect) => {
                  setDrawing(false);
                  setPending({ page, rect, from: page, to: page });
                }}
              />
              ) : (
                <TextPreview
                  blocks={blocks}
                  selected={sel}
                  focusId={focus.id}
                  focusTick={focus.tick}
                  onPick={(id) => {
                    locate(id);
                    rowFor(id)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                  }}
                />
              )}
            </aside>
          )}
          </div>
        </>
      )}
    </section>
  );
}

function NoFindings({ pdf }: { pdf?: boolean }) {
  return (
    <div class={`empty-ok${pdf ? ' compact' : ''}`} data-testid="no-findings">
      <span aria-hidden="true">✅</span>
      <p>沒有找到任何標籤字眼或敏感度 metadata。</p>
      <p class="muted">
        若預期應該有，請到「關鍵字設定」新增公司名稱或專案代號
        {pdf ? '；或在右側預覽按「✂️ 框選要移除的區域」，直接框出要刪除的位置。' : '。'}
      </p>
    </div>
  );
}

interface RegionRowProps {
  index: number;
  region: Region;
  pageCount: number;
  stats?: RegionStats;
  /** the region contains something removable (it has a finding) */
  finding: boolean;
  checked: boolean;
  updating: boolean;
  focused: boolean;
  onToggle: (v: boolean) => void;
  onRange: (from: number, to: number) => void;
  onLocate: () => void;
  onEdit: () => void;
  onDelete: () => void;
}

function RegionRow({ index, region, pageCount, stats, finding, checked, updating, focused, onToggle, onRange, onLocate, onEdit, onDelete }: RegionRowProps) {
  const warnings = stats ? regionWarnings(stats) : [];
  return (
    <li class={`finding region-row${finding && !checked ? ' kept' : ''}${focused ? ' focused' : ''}`} tabIndex={-1} data-finding-id={`region:${region.id}`} data-testid="region-row">
      <div class="region-line">
        {finding ? (
          <label class="selection-toggle">
            <input type="checkbox" checked={checked} onChange={(e) => onToggle(e.currentTarget.checked)} aria-label={`框選區域 ${index}`} />
            <b>區域 {index}</b>
          </label>
        ) : (
          <b>ℹ️ 區域 {index}</b>
        )}
        <span class="region-range">
          第{' '}
          <input type="number" min={1} max={pageCount} value={region.from} onChange={(e) => onRange(Number(e.currentTarget.value), region.to)} aria-label={`區域 ${index} 起始頁`} />
          –
          <input type="number" min={1} max={pageCount} value={region.to} onChange={(e) => onRange(region.from, Number(e.currentTarget.value))} aria-label={`區域 ${index} 結束頁`} /> 頁
        </span>
        <button type="button" class="locate" onClick={onLocate} title={`在預覽中顯示位置（${rangeLabel(region)}）`}>
          📍 定位
        </button>
        <button type="button" class="icon-btn" onClick={onEdit} aria-label={`編輯區域 ${index}`}>
          編輯
        </button>
        <button type="button" class="icon-btn" onClick={onDelete} aria-label={`刪除區域 ${index}`} title="刪除這個區域">
          🗑
        </button>
      </div>
      <p class="note">
        {updating || !stats ? (
          <span class="muted">計算中…</span>
        ) : (
          <>
            {finding && !checked && <span class="tag keep">例外・保留</span>}
            {regionSummary(stats)}
            {stats.sample && <span class="muted">（框內文字：{stats.sample.length > 30 ? `${stats.sample.slice(0, 30)}…` : stats.sample}）</span>}
            {warnings.map((w) => (
              <span class="region-warn" key={w}>
                ⚠️ {w}
              </span>
            ))}
          </>
        )}
      </p>
    </li>
  );
}

function CleanResult({ output, warnings, onDownloadAgain }: { output: NonNullable<DocState['output']>; warnings: string[]; onDownloadAgain: () => void }) {
  const rawBad = output.raw.length > 0 && !output.rawExpected;
  const verified = output.residual === 0 && !rawBad;
  const manual = output.report.manual.length;
  const kept = output.report.kept.length;
  // what the tool could NOT do for this file — "residual 0" only means "nothing left that this tool looks for"
  const blind = [...warnings, manual ? `${manual} 項只能在原始軟體中手動處理（見「僅提示」）` : '', kept ? `你保留了 ${kept} 項例外` : ''].filter(Boolean);
  const state = !verified ? 'bad' : blind.length ? 'partial' : 'good';
  return (
    <div class={`result ${state}`} data-testid="clean-result" data-state={state}>
      <div>
        <div>
          {state === 'good' ? '✅' : '⚠️'} 已產生 <b>{output.name}</b>：移除 {output.removed} 項{output.kept > 0 && `、保留例外 / 手動項目 ${output.kept} 項`}
        </div>
        <div class="small">
          驗證：重新掃描殘留 <b>{output.residual}</b>・原始位元組殘留 <b data-testid="raw-residual">{output.raw.length}</b>
          {output.raw.length > 0 && output.rawExpected && '（含你保留的項目）'}
        </div>
        {blind.length > 0 && (
          <div class="blind" data-testid="blind-spots">
            <b class="small">上傳仍可能被擋：以下是本工具沒有處理的部分</b>
            <ul class="small">
              {blind.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          </div>
        )}
        <p class="small muted">「殘留 0」代表本工具找的標籤都清掉了。DLP 也可能比對內容本身（個資、財務數字、文件指紋）——那不是標籤誤報，本工具不處理。</p>
        {output.raw.length > 0 && (
          <details class="raw-details">
            <summary>查看原始位元組中的殘留位置</summary>
            <ul>
              {output.raw.slice(0, 50).map((h, i) => (
                <li key={i}>
                  <code>{h.where}</code> <mark>{h.text}</mark> <span class="muted">{h.context}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <button type="button" class="link" onClick={onDownloadAgain}>
        再次下載
      </button>
    </div>
  );
}

interface RowProps {
  f: Finding;
  checked: boolean;
  focused: boolean;
  onToggle: (v: boolean) => void;
  onLocate?: () => void;
  onEdit?: () => void;
}

function FindingRow({ f, checked, focused, onToggle, onLocate, onEdit }: RowProps) {
  const ctx = f.context ?? { before: '', match: f.matchText, after: '' };
  return (
    <li class={`finding${f.removable ? '' : ' report'}${f.removable && !checked ? ' kept' : ''}${focused ? ' focused' : ''}`} tabIndex={-1} data-finding-id={f.id} data-requires-review={f.requiresReview || undefined}>
      <div class="finding-line">
        <label class="selection-toggle">
          {f.removable ? <input type="checkbox" checked={checked} onChange={(e) => onToggle(e.currentTarget.checked)} /> : <span class="nocheck">ℹ️</span>}
          <span class="snippet">
            {f.thumbnail && <img class="thumb" src={f.thumbnail} alt="" />}
            <span class="ctx">{ctx.before}</span>
            <mark>{ctx.match}</mark>
            <span class="ctx">{ctx.after}</span>
          </span>
        </label>
        <span class="where">
          {onLocate ? (
            <button type="button" class="locate" onClick={onLocate} title="在預覽中顯示位置">
              📍 {f.where}
            </button>
          ) : (
            f.where
          )}
          {onEdit && <button type="button" class="icon-btn" onClick={onEdit}>編輯</button>}
        </span>
      </div>
      {(f.note || (f.removable && !checked)) && (
        <p class="note">
          {f.removable && !checked && <span class="tag keep">例外・保留</span>}
          {f.confidence === 'high' && f.removable && <span class="tag high">高信心</span>}
          {f.confidence === 'low' && f.removable && <span class="tag low">請確認</span>}
          {f.note}
        </p>
      )}
    </li>
  );
}
