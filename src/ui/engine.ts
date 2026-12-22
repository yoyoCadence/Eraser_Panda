import { zipSync } from 'fflate';
import { detectFormat } from '../core/fileType';
import { outputFileName, scanFileName } from '../core/fileName';
import { compileRules } from '../core/matcher';
import { sha256, TOOL, type ReportFile } from '../core/report';
import { rawScan, type RawHit } from '../verify/raw';
import type { FormatId, Region, ScanContext, ScanResult } from '../core/types';
import { handlerFor } from '../formats';
import { previewPdfRegions } from '../formats/pdf/regions';

export type DocStatus = 'reading' | 'scanning' | 'ready' | 'done' | 'error';

export interface CleanOutput {
  name: string;
  bytes: Uint8Array;
  removed: number;
  kept: number;
  /** Findings in the output that were not deliberately kept — should be 0. */
  residual: number;
  /** Raw-byte hits in the output (independent of the structured scanners). */
  raw: RawHit[];
  /** Raw hits are expected because something was kept (exceptions / manual items). */
  rawExpected: boolean;
  report: ReportFile;
}

export interface DocState {
  key: string;
  name: string;
  size: number;
  status: DocStatus;
  bytes?: Uint8Array;
  format?: FormatId;
  error?: string;
  result?: ScanResult;
  selected: Set<string>;
  reviewedWarnings?: ReadonlySet<string>;
  output?: CleanOutput;
  /** Most recent download's audit report, even when the current selection has changed. */
  lastReport?: ReportFile;
  /** last cleaning attempt failed (the scan result is still valid) */
  cleanError?: string;
  /** user-drawn removal regions (PDF) */
  regions: Region[];
  /** a background re-scan is running (regions changed) — the panel stays usable */
  rescanning?: boolean;
  /** what a long scan is doing right now ("尋找彩色印章 12 / 300") */
  progress?: string;
}

/**
 * Turn a handler's per-item progress into text, at most a few times a second (each update waits for a frame, so
 * reporting every item of a 300-page scan would itself cost seconds). The first and the last update always show.
 */
export function progressText(show: (text: string) => void, minGap = 150, showSingle = false): NonNullable<ScanContext['onProgress']> {
  let last = -Infinity;
  return async (label, done, total) => {
    if (total < 1 || (total === 1 && !showSingle)) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (done > 0 && done < total && now - last < minGap) return;
    last = now;
    show(`${label} ${done} / ${total}`);
    await yieldToUi();
  };
}

/**
 * Let the browser paint (spinners, progress text) before a long synchronous step. A plain setTimeout(0) can run
 * before the next frame is painted, so wait for a frame — with a timer fallback for background tabs, where
 * requestAnimationFrame does not fire.
 */
export const yieldToUi = () =>
  new Promise<void>((resolve) => {
    let done = false;
    const go = () => {
      if (done) return;
      done = true;
      setTimeout(resolve, 0);
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(go);
    setTimeout(go, 50);
  });

/** Check on each iteration, but only wait for a frame once a slice of work has elapsed. */
function workCheckpoint(check: () => void) {
  let sliceStart = performance.now();
  return () => {
    check();
    if (performance.now() - sliceStart < 32) return;
    return yieldToUi().then(() => {
      sliceStart = performance.now();
      check();
    });
  };
}

/** Handler scan + labels in the file name (the name is not part of the bytes, so handlers never see it). */
export async function scanWithName(format: FormatId, bytes: Uint8Array, ctx: ScanContext): Promise<ScanResult> {
  const result = await handlerFor(format)!.scan(bytes, ctx);
  const labelRules = new Set(ctx.rules.filter((r) => r.category === 'label').map((r) => r.id));
  const findings = [...scanFileName(ctx.fileName, ctx.rules), ...result.findings].map((f) =>
    f.requiresReview || f.location === 'label' || (f.ruleId && labelRules.has(f.ruleId))
      ? { ...f, requiresReview: true }
      : f,
  );
  return { ...result, findings };
}

/** Pre-selected classification markings whose notice this document has not shown yet (report-only hits are not "selected for removal"). */
export function unreviewedWarnings(doc: DocState | null) {
  return doc?.result?.findings.filter((f) => f.requiresReview && f.removable && !doc.reviewedWarnings?.has(f.id)) ?? [];
}

/** The scan context for one document: shared settings + this file's name and regions. */
export function docContext(base: ScanContext, doc: Pick<DocState, 'name' | 'regions' | 'result'>): ScanContext {
  return { ...base, fileName: doc.name, regions: doc.regions, ocr: doc.result?.ocr };
}

/** Progress scenes in the order cleanDoc reports them. */
export const CLEAN_STEPS = [
  { label: '移除選取的項目', phase: 'remove' },
  { label: '驗證：重新掃描輸出檔', phase: 'rescan' },
  { label: '驗證：檢查原始位元組', phase: 'bytes' },
  { label: '產生處理報告', phase: 'report' },
] as const;
export type CleanProgress = (step: number, detail?: string) => void;

export type Patch = (key: string, patch: Partial<DocState>) => void;

export async function readAndScan(
  file: File,
  key: string,
  context: () => ScanContext,
  patch: Patch,
  isCurrent: () => boolean,
  recognizeOcr: NonNullable<ScanContext['recognizeOcr']>,
): Promise<void> {
  try {
    if (!isCurrent()) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!isCurrent()) return;
    const det = detectFormat(file.name, bytes);
    if (!det.ok) return patch(key, { status: 'error', error: det.message, bytes });
    const handler = handlerFor(det.format);
    if (!handler) return patch(key, { status: 'error', format: det.format, bytes, error: '不支援的檔案格式。' });
    patch(key, { status: 'scanning', bytes, format: det.format });
    const ctx = docContext(context(), { name: file.name, regions: [] });
    await scanBytes(key, bytes, det.format, { ...ctx, recognizeOcr }, patch, undefined, isCurrent, { latestContext: context });
  } catch (e) {
    if (isCurrent()) patch(key, { status: 'error', error: errorMessage(e) });
  }
}

/**
 * Initial selection after a scan. On a RE-scan (rules changed) the user's decisions must survive: a finding the
 * user had unchecked stays unchecked, one the user had checked stays checked — matched by finding id, which is
 * stable for findings the rule change did not affect. New findings get their default.
 */
export function initialSelection(result: ScanResult, previous?: { result?: ScanResult; selected: Set<string> }): Set<string> {
  const before = new Map((previous?.result?.findings ?? []).map((f) => [f.id, previous!.selected.has(f.id)]));
  return new Set(
    result.findings
      .filter((f) => f.removable)
      .filter((f) => (before.has(f.id) ? before.get(f.id)! : f.defaultSelected))
      .map((f) => f.id),
  );
}

type Previous = { result?: ScanResult; selected: Set<string> };

export async function scanBytes(
  key: string,
  bytes: Uint8Array,
  format: FormatId,
  ctx: ScanContext,
  patch: Patch,
  /**
   * The selection to carry over. Pass a getter when the user can keep editing the selection while the scan runs
   * (background re-scans): it is read when the scan COMPLETES, so those edits are not overwritten.
   */
  previous?: Previous | (() => Previous | undefined),
  /** false → a newer scan of this document started meanwhile; drop this result */
  isCurrent: () => boolean = () => true,
  options: {
    /** Latest settings during an initial scan, which may be waiting for OCR. */
    latestContext?: () => ScanContext;
    /** Reuse the original non-region findings when only the PDF regions changed. */
    regionBase?: ScanResult;
  } = {},
): Promise<void> {
  try {
    await yieldToUi();
    if (!isCurrent()) return;
    const onProgress = progressText((text) => isCurrent() && patch(key, { progress: text }), 150, true);
    const checkpoint = workCheckpoint(() => {
      if (!isCurrent()) throw new DOMException('Scan superseded', 'AbortError');
    });
    const context = { ...ctx, onProgress, checkpoint };
    const regionBase = options.regionBase;
    let result: ScanResult;
    if (regionBase && format === 'pdf') {
      const { findings, regionStats } = await previewPdfRegions(bytes, context);
      result = { ...regionBase, findings: [...findings, ...regionBase.findings.filter((f) => f.kind !== 'region')], regionStats };
    } else {
      result = await scanWithName(format, bytes, context);
    }
    let rules = ctx.rules;
    let latest = options.latestContext?.();
    while (latest && latest.rules !== rules && isCurrent()) {
      rules = latest.rules;
      result = await scanWithName(format, bytes, { ...latest, fileName: ctx.fileName, regions: ctx.regions, ocr: result.ocr, onProgress, checkpoint });
      latest = options.latestContext?.();
    }
    if (!isCurrent()) return;
    const prev = typeof previous === 'function' ? previous() : previous;
    patch(key, { status: 'ready', rescanning: false, progress: undefined, result, selected: initialSelection(result, prev), output: undefined, error: undefined });
  } catch (e) {
    if (isCurrent()) patch(key, { status: 'error', rescanning: false, progress: undefined, error: errorMessage(e) });
  }
}

export async function cleanDoc(doc: DocState, baseCtx: ScanContext, onStep: CleanProgress = () => {}, suffix = '_clean', signal?: AbortSignal): Promise<CleanOutput> {
  const handler = handlerFor(doc.format!)!;
  const check = () => signal?.throwIfAborted();
  const step = async (index: number) => {
    check();
    onStep(index);
    await yieldToUi();
    check();
  };
  // same context as the scan, so removals match what was shown; long handler steps report per-item progress
  const ctx: ScanContext = {
    ...docContext(baseCtx, doc),
    onProgress: progressText((text) => onStep(0, text)),
    checkpoint: workCheckpoint(check),
  };
  await step(0);
  const ids = new Set([...doc.selected].filter((id) => doc.result!.findings.some((f) => f.id === id && f.removable)));
  const bytes = await handler.apply(doc.bytes!, ctx, ids);
  const name = outputFileName(doc.name, doc.result!.findings, ids, suffix);
  // Verify: re-scan the output — its bytes AND its name. Everything still found must be something the user kept.
  await step(1);
  const rescan = await scanWithName(doc.format!, bytes, { ...ctx, onProgress: progressText((text) => onStep(1, text)), fileName: name, verify: true });
  const kept = doc.result!.findings.length - ids.size;
  const residual = Math.max(0, rescan.findings.length - kept);
  await step(2);
  const raw = rawScan(doc.format!, bytes, compileRules(ctx.rules));
  await step(3);
  const findings = doc.result!.findings;
  const sha256In = await sha256(doc.bytes!);
  check();
  const sha256Out = await sha256(bytes);
  check();
  const report: ReportFile = {
    file: doc.name,
    format: doc.format!,
    outputName: name,
    processedAt: new Date().toISOString(),
    sizeIn: doc.bytes!.length,
    sizeOut: bytes.length,
    sha256In,
    sha256Out,
    removed: findings.filter((f) => ids.has(f.id)),
    kept: findings.filter((f) => f.removable && !ids.has(f.id)),
    manual: findings.filter((f) => !f.removable),
    warnings: doc.result!.warnings,
    residual,
    rawResidual: raw.length,
  };
  return { name, bytes, removed: ids.size, kept, residual, raw, rawExpected: kept > 0, report };
}

export function download(name: string, bytes: Uint8Array, mime = 'application/octet-stream'): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Reserve a distinct name on case-insensitive file systems and inside ZIP archives. */
export function reserveName(name: string, used: Set<string>): string {
  let candidate = name;
  for (let i = 2; used.has(candidate.toLowerCase()); i++) candidate = name.replace(/(\.[^.]+)?$/, ` (${i})$1`);
  used.add(candidate.toLowerCase());
  return candidate;
}

export function exportZip(outputs: CleanOutput[]): { name: string; bytes: Uint8Array } {
  const files = Object.fromEntries<[Uint8Array, { level: 0 }]>(outputs.map((o) => [o.name, [o.bytes, { level: 0 }]]));
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  return { name: `${TOOL}_clean_${stamp}.zip`, bytes: zipSync(files) };
}

function errorMessage(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return /[一-鿿]/.test(msg) ? msg : `處理失敗：${msg}`;
}
