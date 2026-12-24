import { compileRules } from './matcher';
import { matchSegments } from './segments';
import type { Finding, Rule } from './types';

/**
 * The file name is part of what an upload gateway (and the recipient) sees: "ACME_Confidential_Q3.pdf" still says
 * Confidential after every byte inside has been cleaned. Labels in the name are findings like any other; the output
 * name drops the selected ones.
 */

const ID = 'filename#';
export const isFileNameFinding = (id: string) => id.startsWith(ID);

function split(name: string): { base: string; ext: string } {
  const i = name.lastIndexOf('.');
  return i <= 0 ? { base: name, ext: '' } : { base: name.slice(0, i), ext: name.slice(i) };
}

export function scanFileName(name: string | undefined, rules: Rule[]): Finding[] {
  if (!name) return [];
  const { base } = split(name);
  return matchSegments([{ text: base }], compileRules(rules), 'none').map((h) => ({
    id: `${ID}${h.start}-${h.end}`,
    kind: 'metadata',
    location: 'property',
    ruleId: h.ruleId,
    matchText: h.text,
    context: { before: base.slice(0, h.start), match: h.text, after: base.slice(h.end) },
    where: '檔案名稱',
    confidence: 'high',
    removable: true,
    defaultSelected: true,
    note: '上傳閘道與收件人都看得到檔名；下載的檔案名稱會去掉這個字眼',
  }));
}

/** Characters that separate words in file names. */
const SEP = /[ _\-.·,，、;；+~]/;
const PAIRS: Array<[string, string]> = [
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
  ['（', '）'],
  ['【', '】'],
  ['「', '」'],
];

/**
 * Remove the given [start, end) ranges from a name and tidy what is left: "ACME_Confidential_Q3" → "ACME_Q3".
 * Ranges are UTF-16 offsets (JavaScript string indices, as the matcher reports them) — not code points, which would
 * shift every cut after an emoji or other astral character.
 */
export function cutName(base: string, ranges: Array<[number, number]>): string {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let out = '';
  let pos = 0;
  for (const [s, e] of sorted) {
    if (s > pos) out += base.slice(pos, s);
    pos = Math.max(pos, e);
  }
  out += base.slice(pos);
  for (const [o, c] of PAIRS) out = out.split(`${o}${c}`).join('').replace(new RegExp(`\\${o}[ _\\-]*\\${c}`, 'g'), '');
  // collapse runs of separators to the first one, then trim separators at both ends
  let collapsed = '';
  for (const ch of out) {
    const last = collapsed[collapsed.length - 1];
    if (SEP.test(ch) && last !== undefined && SEP.test(last)) continue;
    collapsed += ch;
  }
  while (collapsed && SEP.test(collapsed[0]!)) collapsed = collapsed.slice(1);
  while (collapsed && SEP.test(collapsed[collapsed.length - 1]!)) collapsed = collapsed.slice(0, -1);
  return collapsed;
}

/**
 * Output file name: selected labels removed from the name, then the user's suffix (default "_clean").
 * Falls back to "document" when nothing is left of the name.
 */
export function outputFileName(name: string, findings: readonly Finding[], removeIds: ReadonlySet<string>, suffix = '_clean'): string {
  const { base, ext } = split(name);
  const ranges = findings
    .filter((f) => isFileNameFinding(f.id) && removeIds.has(f.id))
    .map((f) => f.id.slice(ID.length).split('-').map(Number) as [number, number]);
  const cleaned = ranges.length ? cutName(base, ranges) || 'document' : base;
  return `${cleaned}${sanitizeSuffix(suffix)}${ext}`;
}

/** A suffix may not contain path or reserved characters. */
export function sanitizeSuffix(s: string): string {
  return s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').slice(0, 40);
}

/** YYYYMMDD in the user's own time zone, for report file names (toISOString would give the UTC date). */
export function dateStamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
}
