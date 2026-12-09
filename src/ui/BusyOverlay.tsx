import { useEffect, useState } from 'preact/hooks';

export interface Busy {
  file: string;
  /** 1-based position of this file in a batch */
  index: number;
  total: number;
  /** index into the step list */
  step: number;
  /** finer progress inside the current step, e.g. "清除掃描影像 12 / 87" */
  detail?: string;
  /** heading (default: cleaning) */
  title?: string;
  /** Monotonic start time for the whole export, shared across files. */
  startedAt?: number;
  cancelling?: boolean;
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((part) => String(part).padStart(2, '0')).join(':');
}

export function BusyOverlay({ busy, steps, onCancel }: { busy: Busy; steps: readonly string[]; onCancel?: () => void }) {
  const done = (busy.index - 1 + busy.step / steps.length) / busy.total;
  const [now, setNow] = useState(() => performance.now());
  const startedAt = busy.startedAt;
  useEffect(() => {
    if (startedAt === undefined) return;
    const interval = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(interval);
  }, [startedAt]);
  return (
    <div class={`busy-overlay${onCancel ? ' export-progress' : ''}`} data-testid="busy-overlay">
      <div class="busy-card">
        <div class="busy-spinner" aria-hidden="true" />
        <div class="busy-text">
          <div class="busy-heading">
            <b role="status">
              {busy.cancelling ? '正在取消匯出…' : busy.title ?? '正在清除'}
              {busy.total > 1 ? `（第 ${busy.index} / ${busy.total} 個檔案）` : ''}
            </b>
            {startedAt !== undefined && <span class="busy-clock" role="timer" aria-label="已經過時間" data-testid="export-elapsed">{formatElapsed(now - startedAt)}</span>}
          </div>
          <span class="busy-file">{busy.file}</span>
          <ol class="busy-steps">
            {steps.map((s, i) => (
              <li key={s} class={i < busy.step ? 'done' : i === busy.step ? 'now' : ''}>
                {i < busy.step ? '✓' : i === busy.step ? '›' : '·'} {s}
                {i === busy.step && busy.detail && (
                  <span class="busy-detail" data-testid="busy-detail">
                    {' '}
                    （{busy.detail}）
                  </span>
                )}
              </li>
            ))}
          </ol>
          <div class="busy-bar" aria-hidden="true">
            <span style={{ width: `${Math.round(done * 100)}%` }} />
          </div>
          <span class="muted small">{onCancel ? '本次使用開始時的選取。新增框選會留到下次匯出。' : '大型檔案可能需要數十秒，請勿關閉頁面。'}</span>
        </div>
        {onCancel && <button type="button" disabled={busy.cancelling} onClick={onCancel} data-testid="cancel-export">取消匯出</button>}
      </div>
    </div>
  );
}
