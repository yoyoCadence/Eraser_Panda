import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RULES } from '../src/core/rules';
import type { Finding, ScanResult } from '../src/core/types';
import { textHandler } from '../src/formats/text/handler';
import { initialSelection, progressText, scanBytes, scanWithName, type DocState } from '../src/ui/engine';

const f = (id: string, extra: Partial<Finding> = {}): Finding => ({
  id,
  kind: 'text',
  location: 'body',
  matchText: id,
  where: '',
  confidence: 'high',
  removable: true,
  defaultSelected: true,
  ...extra,
});
const res = (findings: Finding[]): ScanResult => ({ format: 'docx', findings, warnings: [] });

describe('initialSelection', () => {
  it('uses defaults on a first scan', () => {
    const r = res([f('a'), f('b', { defaultSelected: false }), f('c', { removable: false })]);
    expect([...initialSelection(r)]).toEqual(['a']);
  });

  it('keeps the user’s exceptions and opt-ins across a re-scan; new findings get defaults', () => {
    const before = res([f('a'), f('b'), f('low', { defaultSelected: false })]);
    const userSelected = new Set(['a', 'low']); // user unchecked "b" and opted into "low"
    const after = res([f('a'), f('b'), f('low', { defaultSelected: false }), f('new'), f('newLow', { defaultSelected: false })]);
    expect([...initialSelection(after, { result: before, selected: userSelected })].sort()).toEqual(['a', 'low', 'new']);
  });
});

describe('background re-scan', () => {
  it('keeps selection edits the user made while the scan was running', async () => {
    const ctx = { rules: [...DEFAULT_RULES], fileName: 'a.txt' };
    const bytes = new TextEncoder().encode('Plan - Confidential\nSecret appendix\n');
    const first = await textHandler.scan(bytes, ctx);
    const state: { result?: ScanResult; selected: Set<string> } = { result: first, selected: initialSelection(first) };
    expect(state.selected.size).toBe(2);
    let patched: Partial<DocState> = {};
    const done = scanBytes('k', bytes, 'text', ctx, (_k, p) => (patched = p), () => state);
    // the user unchecks a finding while the re-scan is still running
    const kept = [...state.selected][0]!;
    state.selected = new Set([...state.selected].filter((id) => id !== kept));
    await done;
    expect(patched.selected?.has(kept)).toBe(false);
    expect(patched.selected?.size).toBe(1);
  });
});

describe('progress text', () => {
  it('shows the first and last update always, and at most one in between per interval', async () => {
    const shown: string[] = [];
    const report = progressText((t) => void shown.push(t), 60_000);
    for (let i = 0; i <= 300; i++) await report('尋找彩色印章', i, 300);
    expect(shown).toEqual(['尋找彩色印章 0 / 300', '尋找彩色印章 300 / 300']);
  });

  it('says nothing for a single item, and everything when the interval is zero', async () => {
    const shown: string[] = [];
    await progressText((t) => void shown.push(t))('x', 0, 1);
    expect(shown).toEqual([]);
    const all = progressText((t) => void shown.push(t), 0);
    for (let i = 0; i <= 3; i++) await all('清除掃描影像', i, 3);
    expect(shown).toEqual(['清除掃描影像 0 / 3', '清除掃描影像 1 / 3', '清除掃描影像 2 / 3', '清除掃描影像 3 / 3']);
  });
});

describe('classification markings are pre-selected', () => {
  it.each(['office.pdf', 'sample.docx', 'sample.pptx'])('%s: every removable marking starts selected and carries the notice flag', async (name) => {
    const format = name.endsWith('.pdf') ? 'pdf' : name.endsWith('.docx') ? 'docx' : 'pptx';
    const bytes = new Uint8Array(readFileSync(`tests/fixtures/${name}`));
    const result = await scanWithName(format, bytes, { rules: [...DEFAULT_RULES], fileName: name });
    const marks = result.findings.filter((x) => x.requiresReview && x.removable);
    expect(marks.length).toBeGreaterThan(0);
    const selected = initialSelection(result);
    expect(marks.filter((x) => !selected.has(x.id)).map((x) => x.id)).toEqual([]);
  });
});
