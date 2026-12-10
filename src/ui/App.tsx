import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { buildRules, loadSettings, saveSettings, type Settings } from '../core/settings';
import { reportCsv, reportJson } from '../core/report';
import type { Region, ScanContext } from '../core/types';
import { BusyOverlay, formatElapsed, type Busy } from './BusyOverlay';
import { DropZone } from './DropZone';
import { CLEAN_STEPS, cleanDoc, docContext, download, exportZip, readAndScan, reserveName, scanBytes, unreviewedWarnings, yieldToUi, type CleanOutput, type DocState } from './engine';
import { FindingsPanel } from './FindingsPanel';
import { browserDecode, browserPixels, encodePng } from './imageDecode';
import { createOcr, OCR_AVAILABLE, type OcrEngine, type OcrPages } from '../ocr';
import { ocrTargets } from '../formats/pdf/ocrScan';

const OCR_STEPS = ['載入 OCR 引擎', '辨識掃描頁', '重新掃描'] as const;
import { SettingsDialog } from './SettingsDialog';

let seq = 0;
const ACK_KEY = 'eraser-panda:ack:v1';

const STATUS_LABEL: Record<DocState['status'], string> = {
  reading: '讀取中…',
  scanning: '掃描中…',
  ready: '',
  done: '已清除',
  error: '無法處理',
};

export function App() {
  const [docs, setDocs] = useState<DocState[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [confirm, setConfirm] = useState<null | (() => void)>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState<Busy | null>(null);
  const [busySteps, setBusySteps] = useState<readonly string[]>(CLEAN_STEPS);
  const [exportResult, setExportResult] = useState<{ message: string; endedAt: Date; elapsedMs: number; completed: boolean } | null>(null);
  /** Export paused until the user has seen the classification notice for these documents. */
  const [reviewGate, setReviewGate] = useState<{ keys: string[]; exportKey?: string } | null>(null);
  const exportJob = useRef<AbortController | null>(null);
  const downloadNames = useRef(new Set<string>());
  const ocrRunning = useRef(false);
  const ocrEngine = useRef<Promise<OcrEngine | null> | null>(null);
  /** per-document scan generation: a re-scan result is applied only if no newer scan of that document started */
  const scanGen = useRef(new Map<string, number>());
  const nextGen = (key: string) => {
    const g = (scanGen.current.get(key) ?? 0) + 1;
    scanGen.current.set(key, g);
    return () => scanGen.current.get(key) === g;
  };
  const onSkipped = useCallback((n: number) => setNotice(`資料夾中有 ${n} 個檔案未加入（不支援的格式、Office 暫存鎖定檔 ~$ 或隱藏檔）。`), []);
  const confirmRef = useRef<HTMLDialogElement>(null);
  const warningRef = useRef<HTMLDialogElement>(null);
  const [dontAsk, setDontAsk] = useState(false);
  useEffect(() => {
    const d = confirmRef.current;
    if (!d) return;
    if (confirm && !d.open) d.showModal();
    if (!confirm && d.open) d.close();
  }, [confirm]);
  /** One-time reminder that the tool does not decide whether a document may be shared. */
  const guarded = (action: () => void) => {
    let acknowledged = false;
    try {
      acknowledged = localStorage.getItem(ACK_KEY) === '1';
    } catch {
      acknowledged = false;
    }
    if (acknowledged) action();
    else setConfirm(() => action);
  };
  // only settings that change what is FOUND re-scan the documents (the output-name suffix does not)
  const ruleKey = JSON.stringify([settings.languages, settings.disabledRuleIds, settings.customWords, settings.customRegex, settings.logoSamples.map((l) => l.hash)]);
  const scanCtx = useMemo<ScanContext>(
    () => ({ rules: buildRules(settings), logoHashes: settings.logoSamples.map((l) => l.hash), decodeImage: browserDecode, pixels: browserPixels }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ruleKey],
  );
  const ctxRef = useRef(scanCtx);
  ctxRef.current = scanCtx;
  const suffixRef = useRef(settings.outputSuffix);
  suffixRef.current = settings.outputSuffix;
  const docsRef = useRef(docs);
  docsRef.current = docs;

  const patch = useCallback((key: string, p: Partial<DocState>) => {
    setDocs((list) => list.map((d) => (d.key === key ? { ...d, ...p } : d)));
  }, []);

  const addFiles = useCallback(
    async (files: File[]) => {
      const added: DocState[] = files.map((f) => ({ key: `d${++seq}`, name: f.name, size: f.size, status: 'reading', selected: new Set(), regions: [] }));
      setDocs((list) => [...list, ...added]);
      setActiveKey((k) => k ?? added[0]?.key ?? null);
      for (let i = 0; i < files.length; i++) await readAndScan(files[i]!, added[i]!.key, ctxRef.current, patch);
    },
    [patch],
  );

  // Rules changed → re-scan every document that was scanned before.
  const firstRun = useRef(true);
  useEffect(() => {
    if (firstRun.current) {
      firstRun.current = false;
      return;
    }
    (async () => {
      for (const d of docsRef.current) {
        if (d.bytes && d.format && (d.status === 'ready' || d.status === 'done')) {
          patch(d.key, { status: 'scanning' });
          await scanBytes(d.key, d.bytes, d.format, docContext(scanCtx, d), patch, { result: d.result, selected: d.selected }, nextGen(d.key));
        }
      }
    })();
  }, [scanCtx, patch]);

  /** Regions changed → re-scan this document in the background; the panel and preview stay in place. */
  const setRegions = useCallback(
    (key: string, regions: Region[]) => {
      const doc = docsRef.current.find((d) => d.key === key);
      if (!doc?.bytes || !doc.format) return;
      const next = { ...doc, regions };
      patch(key, { regions, rescanning: true, output: undefined, status: 'ready' });
      // the user may tick / untick findings while this runs: merge against the selection as it is when it finishes
      const latest = () => {
        const d = docsRef.current.find((x) => x.key === key);
        return d && { result: d.result, selected: d.selected };
      };
      void scanBytes(key, doc.bytes, doc.format, docContext(ctxRef.current, next), patch, latest, nextGen(key));
    },
    [patch],
  );

  /** OCR edition: read the scanned pages that have no text layer, keep the words with the document, re-scan. */
  const runOcr = useCallback(
    async (key: string) => {
      if (exportJob.current || ocrRunning.current) return;
      const doc = docsRef.current.find((d) => d.key === key);
      const pages = (doc?.result?.ocrPages ?? []).filter((p) => !doc?.ocr?.[p]);
      if (!doc?.bytes || !doc.format || !pages.length) return;
      ocrRunning.current = true;
      setBusySteps(OCR_STEPS);
      const progress = (step: number, detail?: string) => setBusy({ file: doc.name, index: 1, total: 1, step, detail, title: '正在辨識掃描頁（OCR）' });
      try {
        progress(0);
        await yieldToUi();
        ocrEngine.current ??= createOcr();
        const engine = await ocrEngine.current;
        if (!engine) throw new Error('此版本不含 OCR 引擎');
        const ocr: OcrPages = { ...(doc.ocr ?? {}) };
        let i = 0;
        // one page at a time: each page's pixels are released before the next is decoded
        for await (const t of ocrTargets(doc.bytes, pages, browserPixels)) {
          progress(1, `第 ${t.page} 頁（${++i} / ${pages.length}）`);
          await yieldToUi();
          const png = await encodePng(t.pixels);
          if (!png) continue;
          const lines = await engine.recognize(png, 'image/png');
          const { w, h } = t.pixels;
          ocr[t.page] = lines.map((l) => ({
            words: l.words
              .filter((x) => x.text.trim())
              .map((x) => ({ text: x.text, conf: x.conf, rect: t.toRect(x.bbox), box: { x0: x.bbox.x0 / w, y0: x.bbox.y0 / h, x1: x.bbox.x1 / w, y1: x.bbox.y1 / h } })),
          }));
        }
        for (const p of pages) ocr[p] ??= []; // read (or unreadable): do not offer it again
        progress(2);
        await yieldToUi();
        const latest = docsRef.current.find((d) => d.key === key)!;
        patch(key, { ocr, output: undefined });
        await scanBytes(key, latest.bytes!, latest.format!, docContext(ctxRef.current, { ...latest, ocr }), patch, () => {
          const d = docsRef.current.find((x) => x.key === key);
          return d && { result: d.result, selected: d.selected };
        }, nextGen(key));
      } catch (e) {
        patch(key, { cleanError: `OCR 失敗：${(e as Error).message}` });
      } finally {
        ocrRunning.current = false;
        setBusy(null);
        setBusySteps(CLEAN_STEPS);
      }
    },
    [patch],
  );

  const runExport = useCallback(async (key?: string, reviewed = false) => {
    if (exportJob.current || ocrRunning.current) return;
    const targets = docsRef.current.filter((d) => (key === undefined || d.key === key) && (d.status === 'ready' || d.status === 'done') && d.result);
    if (!targets.length || targets.some((d) => d.rescanning)) return;
    // classification markings are pre-selected; every document's notice is shown once (one dialog for a batch) before export
    const needsReview = targets.filter((d) => unreviewedWarnings(d).length > 0);
    if (needsReview.length && !reviewed) {
      setReviewGate({ keys: needsReview.map((d) => d.key), exportKey: key });
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const startedAt = performance.now();
    const context = ctxRef.current;
    const suffix = suffixRef.current;
    const outputs = new Map<string, CleanOutput>();
    exportJob.current = controller;
    setBusySteps(CLEAN_STEPS);
    setExportResult(null);
    let message = '匯出失敗';
    let completed = false;
    try {
      for (let i = 0; i < targets.length; i++) {
        signal.throwIfAborted();
        const doc = targets[i]!;
        patch(doc.key, { cleanError: undefined });
        const progress = (step: number, detail?: string) => {
          if (!signal.aborted) setBusy({ file: doc.name, index: i + 1, total: targets.length, step, detail, startedAt });
        };
        try {
          outputs.set(doc.key, await cleanDoc(doc, context, progress, suffix, signal));
        } catch (e) {
          signal.throwIfAborted();
          patch(doc.key, { cleanError: `清除失敗：${(e as Error).message}` });
        }
      }

      const zip = outputs.size > 1;
      const used = zip ? new Set<string>() : new Set(downloadNames.current);
      for (const [docKey, output] of outputs) {
        const name = reserveName(output.name, used);
        outputs.set(docKey, { ...output, name, report: { ...output.report, outputName: name } });
      }
      if (!outputs.size) return;
      if (zip) setBusy((b) => b && { ...b, detail: '建立 ZIP' });
      await yieldToUi();
      signal.throwIfAborted();
      const file = zip ? exportZip([...outputs.values()]) : outputs.values().next().value!;
      await yieldToUi();
      signal.throwIfAborted();
      const name = zip ? reserveName(file.name, downloadNames.current) : file.name;
      download(name, file.bytes, zip ? 'application/zip' : undefined);
      downloadNames.current.add(name.toLowerCase());
      completed = true;
      const snapshots = new Map(targets.map((d) => [d.key, d]));
      setDocs((list) => list.map((doc) => {
        const output = outputs.get(doc.key);
        const start = snapshots.get(doc.key);
        if (!output || !start) return doc;
        const latest = { ...doc, lastReport: output.report };
        if (doc.result !== start.result || doc.selected !== start.selected || doc.regions !== start.regions) return latest;
        return { ...latest, status: 'done', output };
      }));
      const failed = targets.length - outputs.size;
      message = `${zip ? `已送出 ZIP 下載（${outputs.size} 個檔案）` : '已送出檔案下載'}${failed ? `，${failed} 個檔案處理失敗` : ''}`;
    } catch (e) {
      message = signal.aborted ? '已取消匯出' : `匯出失敗：${(e as Error).message}`;
    } finally {
      exportJob.current = null;
      setBusy(null);
      setExportResult({ message, endedAt: new Date(), elapsedMs: performance.now() - startedAt, completed });
    }
  }, [patch]);

  const cancelExport = () => {
    exportJob.current?.abort();
    setBusy((b) => b && { ...b, cancelling: true });
  };

  const remove = (key: string) => {
    scanGen.current.delete(key);
    setDocs((list) => list.filter((d) => d.key !== key));
    if (activeKey === key) setActiveKey(docs.find((d) => d.key !== key)?.key ?? null);
  };

  const reports = docs.flatMap((d) => d.lastReport ? [d.lastReport] : []);
  const stamp = () => new Date().toISOString().slice(0, 10).replace(/-/g, '');

  const active = docs.find((d) => d.key === activeKey) ?? null;
  const pendingWarnings = unreviewedWarnings(active);
  const gateDocs = reviewGate ? docs.filter((d) => reviewGate.keys.includes(d.key)) : [];
  const showWarning = pendingWarnings.length > 0 || gateDocs.length > 0;
  /** The notice has been seen: rescans prompt only for markings found later. */
  const markReviewed = (list: DocState[]) => {
    for (const d of list) patch(d.key, { reviewedWarnings: new Set([...(d.reviewedWarnings ?? []), ...unreviewedWarnings(d).map((f) => f.id)]) });
  };
  useEffect(() => {
    const dialog = warningRef.current;
    if (showWarning && dialog && !dialog.open) dialog.showModal();
    if (!showWarning && dialog?.open) dialog.close();
  }, [showWarning]);
  const exporting = busy?.startedAt !== undefined;
  const cleanable = docs.filter((d) => (d.status === 'ready' || d.status === 'done') && d.result && d.result.findings.length > 0);

  return (
    <div class="app">
      <header class="topbar">
        <h1>
          <span aria-hidden="true">🐼</span> Eraser Panda
        </h1>
        <span class="tagline">文件分級標籤 / Logo / 敏感度 metadata 一鍵清除</span>
        <button type="button" class="ghost" onClick={() => setSettingsOpen(true)} data-testid="open-settings">
          ⚙️ 關鍵字設定
        </button>
        <span class="badge-local" title="所有處理都在瀏覽器內完成，頁面已以 CSP 封鎖所有網路連線">
          🔒 100% 本機處理・不連網
        </span>
      </header>

      {busy && exporting && <BusyOverlay busy={busy} steps={busySteps} onCancel={cancelExport} />}
      {exportResult && (
        <div class="export-result" role="status" data-testid="export-result">
          <b>{exportResult.message}</b>
          <span>耗時 {formatElapsed(exportResult.elapsedMs)}</span>
          <span>{exportResult.completed ? '完成時間' : '結束時間'} <time dateTime={exportResult.endedAt.toISOString()}>{exportResult.endedAt.toLocaleString('zh-TW', { hour12: false })}</time></span>
        </div>
      )}

      {docs.length === 0 ? (
        <main class="landing">
          <DropZone onFiles={addFiles} onSkipped={onSkipped} />
          <ol class="steps">
            <li>
              <b>拖曳文件</b>：PDF、Word、Excel、PowerPoint、TXT / CSV，可一次多個
            </li>
            <li>
              <b>檢視發現</b>：Confidential、機密等字眼、浮水印、敏感度標籤 metadata、作者 / 公司資訊
            </li>
            <li>
              <b>標記例外</b>：取消勾選要保留的項目
            </li>
            <li>
              <b>一鍵清除</b>：下載 <code>原檔名_clean</code>，原始檔案不會被修改
            </li>
          </ol>
          <p class="disclaimer">本工具不判斷文件是否可以外傳 —— 請只在已確認可外傳的前提下使用，並保留處理紀錄。</p>
        </main>
      ) : (
        <main class="workspace">
          <aside class="sidebar">
            <DropZone onFiles={addFiles} onSkipped={onSkipped} compact />
            {notice && (
              <p class="notice small" data-testid="notice">
                {notice}{' '}
                <button type="button" class="link" onClick={() => setNotice('')}>
                  知道了
                </button>
              </p>
            )}
            <ul class="filelist" data-testid="file-list">
              {docs.map((d) => (
                <li key={d.key} class={`${d.key === activeKey ? 'active' : ''} ${d.status}`}>
                  <button type="button" class="file-btn" onClick={() => setActiveKey(d.key)}>
                    <span class="fname">{d.name}</span>
                    <span class="fstat">
                      {d.status === 'ready' || d.status === 'done' ? (
                        <>
                          {d.status === 'done' && (d.output?.residual ? '⚠️ ' : '✅ ')}
                          {d.result?.findings.length ?? 0} 項
                        </>
                      ) : (
                        STATUS_LABEL[d.status]
                      )}
                    </span>
                  </button>
                  <button type="button" class="file-x" aria-label={`移除 ${d.name}`} onClick={() => remove(d.key)}>
                    ×
                  </button>
                </li>
              ))}
            </ul>
            {cleanable.length > 1 && (
              <button type="button" class="primary block" onClick={() => guarded(() => void runExport())} disabled={!!busy || docs.some((d) => d.rescanning)} data-testid="clean-all">
                {docs.some((d) => d.rescanning) ? '更新框選區域中…' : `🧹 全部清除並下載 ZIP（${cleanable.length} 個檔案）`}
              </button>
            )}
            {reports.length > 0 && (
              <div class="report-box">
                <span class="muted small">處理報告（稽核紀錄，只含標籤字眼與位置）</span>
                <div class="report-actions">
                  <button type="button" onClick={() => download(`EraserPanda_report_${stamp()}.csv`, new TextEncoder().encode(reportCsv(reports)), 'text/csv')} data-testid="report-csv">
                    📄 CSV
                  </button>
                  <button type="button" onClick={() => download(`EraserPanda_report_${stamp()}.json`, new TextEncoder().encode(reportJson(reports)), 'application/json')}>
                    🧾 JSON
                  </button>
                </div>
              </div>
            )}
          </aside>
          <div class="content">
            {!active ? null : active.status === 'error' ? (
              <section class="panel">
                <h2>{active.name}</h2>
                <p class="error" data-testid="doc-error">
                  {active.error}
                </p>
              </section>
            ) : active.status === 'reading' || active.status === 'scanning' ? (
              <section class="panel loading">
                <div class="spinner" aria-hidden="true" />
                <p>{STATUS_LABEL[active.status]}</p>
                {active.progress && (
                  <p class="muted" data-testid="scan-progress">
                    {active.progress}
                  </p>
                )}
              </section>
            ) : (
              <FindingsPanel
                doc={active}
                onSelect={(ids) => patch(active.key, { selected: ids, output: undefined, status: 'ready' })}
                onRegions={(regions) => setRegions(active.key, regions)}
                ocrAvailable={OCR_AVAILABLE}
                operationRunning={!!busy}
                exporting={exporting}
                onOcr={() => void runOcr(active.key)}
                onClean={() => guarded(() => void runExport(active.key))}
                onDownloadAgain={() => active.output && download(reserveName(active.output.name, downloadNames.current), active.output.bytes)}
              />
            )}
          </div>
        </main>
      )}

      {busy && !exporting && <BusyOverlay busy={busy} steps={busySteps} />}

      <dialog
        ref={warningRef}
        class="settings confirm"
        aria-labelledby="classification-title"
        onCancel={(e) => e.preventDefault()}
        data-testid="classification-dialog"
      >
        {gateDocs.length > 0 ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const gate = reviewGate!;
              markReviewed(gateDocs);
              setReviewGate(null);
              void runExport(gate.exportKey, true);
            }}
          >
            <h2 id="classification-title">{gateDocs.length > 1 ? `${gateDocs.length} 個檔案` : '本檔案'}含有分級警語或標記</h2>
            <ul class="small gate-files" data-testid="classification-files">
              {gateDocs.map((d) => (
                <li key={d.key}>
                  {d.name}：{unreviewedWarnings(d).length} 項
                </li>
              ))}
            </ul>
            <p>這些項目<b>已預設勾選清除</b>。請確定檔案內容沒有敏感資訊、可以清除這些標記。</p>
            <div class="dialog-actions">
              <button
                type="button"
                data-testid="classification-back"
                onClick={() => {
                  markReviewed(gateDocs);
                  setActiveKey(gateDocs[0]!.key);
                  setReviewGate(null);
                }}
              >
                返回檢查
              </button>
              <button type="submit" class="primary" data-testid="classification-ok">確定清除</button>
            </div>
          </form>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (active) markReviewed([active]);
            }}
          >
            <h2 id="classification-title">本檔案含有分級警語或標記</h2>
            <p>{active?.name} 有 {pendingWarnings.length} 項分級警語或標記，<b>已預設勾選清除</b>。</p>
            <p>請確定檔案內容沒有敏感資訊、可以清除這些標記。若有要保留的項目，按「確定」後取消勾選即可。</p>
            <div class="dialog-actions">
              <button type="submit" class="primary" data-testid="classification-ok">確定</button>
            </div>
          </form>
        )}
      </dialog>

      <dialog
        ref={confirmRef}
        class="settings confirm"
        onClose={() => setConfirm(null)}
        onCancel={() => setConfirm(null)}
        data-testid="confirm-dialog"
      >
        <form method="dialog" onSubmit={(e) => e.preventDefault()}>
          <h2>開始清除前請確認</h2>
          <p>本工具只移除分級標籤、Logo 與敏感度 metadata，<b>不會判斷文件是否可以外傳</b>。</p>
          <p>請確認這些文件的內容已經過授權，可以分享到外部或上傳到 AI 服務。處理後可下載報告作為稽核紀錄。</p>
          <label class="small">
            <input type="checkbox" checked={dontAsk} onChange={(e) => setDontAsk(e.currentTarget.checked)} /> 我了解，之後不再提醒
          </label>
          <div class="dialog-actions">
            <button type="button" onClick={() => setConfirm(null)}>
              取消
            </button>
            <button
              type="button"
              class="primary"
              data-testid="confirm-ok"
              onClick={() => {
                if (dontAsk) {
                  try {
                    localStorage.setItem(ACK_KEY, '1');
                  } catch {
                    /* storage unavailable — ask again next time */
                  }
                }
                const action = confirm;
                setConfirm(null);
                action?.();
              }}
            >
              已確認，開始清除
            </button>
          </div>
        </form>
      </dialog>

      <footer class="appfoot">
        Eraser Panda v{__APP_VERSION__}・所有處理都在你的瀏覽器內完成，頁面不會連上網路・原始碼：github.com/yoyoCadence/Eraser_Panda
      </footer>

      <SettingsDialog
        open={settingsOpen}
        settings={settings}
        onClose={() => setSettingsOpen(false)}
        onSave={(s) => {
          saveSettings(s);
          setSettings(s);
          setSettingsOpen(false);
        }}
      />
    </div>
  );
}
