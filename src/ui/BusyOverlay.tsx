import { useEffect, useState } from 'preact/hooks';
import { CLEAN_STEPS } from './engine';
import { ProgressPanda } from './ProgressPanda';

export interface Busy {
  file: string;
  /** 1-based position of this file in a batch */
  index: number;
  total: number;
  /** index into the step list */
  step: number;
  /** finer progress inside the current step, e.g. "清除掃描影像 12 / 87" */
  detail?: string;
  /** Monotonic start time for the whole export, shared across files. */
  startedAt?: number;
  cancelling?: boolean;
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((part) => String(part).padStart(2, '0')).join(':');
}

export function BusyOverlay({ busy, onCancel }: { busy: Busy; onCancel: () => void }) {
  const done = (busy.index - 1 + busy.step / CLEAN_STEPS.length) / busy.total;
  const phase = busy.cancelling ? 'pause' : CLEAN_STEPS[busy.step]!.phase;
  const [now, setNow] = useState(() => performance.now());
  const startedAt = busy.startedAt;
  useEffect(() => {
    if (startedAt === undefined) return;
    const interval = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(interval);
  }, [startedAt]);
  return (
    <div class="export-progress" data-testid="busy-overlay">
      <div class="busy-card">
        <ProgressPanda phase={phase} />
        <div class="busy-heading">
          <b role="status">
            {busy.cancelling ? '正在取消匯出…' : '正在清除'}
            {busy.total > 1 ? `（第 ${busy.index} / ${busy.total} 個檔案）` : ''}
          </b>
          {startedAt !== undefined && <span class="busy-clock" role="timer" aria-label="已經過時間" data-testid="export-elapsed">{formatElapsed(now - startedAt)}</span>}
        </div>
        <button type="button" class="busy-cancel" disabled={busy.cancelling} onClick={onCancel} data-testid="cancel-export">取消匯出</button>
        <div class="busy-text">
          <span class="busy-file">{busy.file}</span>
          <ol class="busy-steps">
            {CLEAN_STEPS.map(({ label, phase }, i) => (
              <li key={phase} class={i < busy.step ? 'done' : i === busy.step ? 'now' : ''} aria-current={i === busy.step ? 'step' : undefined}>
                {i < busy.step ? '✓' : i === busy.step ? '›' : '·'} {label}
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
          <span class="muted small">本次使用開始時的選取。新增框選會留到下次匯出。</span>
        </div>
      </div>
    </div>
  );
}
