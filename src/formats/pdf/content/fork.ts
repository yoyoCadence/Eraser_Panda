import { PDFDict, PDFName, PDFRawStream, PDFRef, type PDFDocument } from 'pdf-lib';
import { lookupDict } from '../pdfdoc';
import { callsByKey, placementPages, placementsOf, type InterpretResult, type Placement, type Source } from './interpret';
import type { PdfTextScan, RemovalPlan, ScopedEdits } from './textScan';

/**
 * Page-scoped edits of shared Form XObjects.
 *
 * A header form drawn on all 100 pages, with a region over pages 3–10: the form cannot simply be edited (pages 1–2 and
 * 11–100 would lose the header too). Instead pages 3–10 get their own copy of the form — and of every form on the way
 * from the page to it — and the edits go into the copy. Pages with identical edits share one copy.
 *
 * True deletion is kept: when every page that draws a form gets edits, one group takes the original instead of a
 * copy, so no unedited original is left behind in the file.
 */

const RES = PDFName.of('Resources');
const XOBJ = PDFName.of('XObject');

/** Forms (by key) between the pages and `key` — every form that draws it, directly or not — plus `key` itself. */
function ancestors(res: InterpretResult, key: string): Set<string> {
  const out = new Set<string>([key]);
  const stack = [key];
  const calls = callsByKey(res);
  while (stack.length) {
    for (const c of calls.get(stack.pop()!) ?? []) {
      if (c.parent.kind !== 'form' || out.has(c.parent.key)) continue;
      out.add(c.parent.key);
      stack.push(c.parent.key);
    }
  }
  return out;
}

/**
 * Can `src` get a per-page copy? It (and every form that draws it) must be an indirect object, and every form that
 * draws it must have its own /Resources (where the copy's name is repointed; inherited resources are not followed).
 */
export function forkable(doc: PDFDocument, res: InterpretResult, src: Source): boolean {
  if (src.kind !== 'form' || !src.ref) return false;
  const byKey = new Map(res.sources.map((s) => [s.key, s]));
  for (const k of ancestors(res, src.key)) {
    const s = byKey.get(k);
    if (!s?.ref) return false;
    if (k === src.key) continue;
    const obj = doc.context.lookup(s.ref);
    if (!(obj instanceof PDFRawStream) || !lookupDict(doc, obj.dict.get(RES))) return false;
  }
  return true;
}

const byKeyOrder = <T>(a: [string, T], b: [string, T]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
const byNum = <T>(a: [number, T], b: [number, T]) => a[0] - b[0];

function signature(e: ScopedEdits): string {
  const plan = [...e.plan]
    .sort(byKeyOrder)
    .map(([k, m]) => [k, [...m].sort(byNum).map(([i, el]) => [i, [...el].sort(byNum).map(([j, set]) => [j, [...set].sort((a, b) => a - b)])])]);
  const dels = [...e.deletes].sort(byKeyOrder).map(([k, set]) => [k, [...set].sort((a, b) => a - b)]);
  return JSON.stringify([plan, dels]);
}

function mergePlan(into: RemovalPlan, key: string, from: RemovalPlan, fromKey = key): void {
  const src = from.get(fromKey);
  if (!src) return;
  let bySrc = into.get(key);
  if (!bySrc) into.set(key, (bySrc = new Map()));
  for (const [instr, elems] of src) {
    let byInstr = bySrc.get(instr);
    if (!byInstr) bySrc.set(instr, (byInstr = new Map()));
    for (const [elem, glyphs] of elems) {
      const set = byInstr.get(elem) ?? new Set<number>();
      for (const g of glyphs) set.add(g);
      byInstr.set(elem, set);
    }
  }
}

function mergeDeletes(into: Map<string, Set<number>>, key: string, from: Map<string, Set<number>>, fromKey = key): void {
  const src = from.get(fromKey);
  if (!src?.size) return;
  const set = into.get(key) ?? new Set<number>();
  for (const i of src) set.add(i);
  into.set(key, set);
}

interface Group {
  pages: number[];
  edits: ScopedEdits;
  /** forms this group needs its own version of */
  chain: Set<string>;
  /** form key → copy made for this group */
  forks: Map<string, PDFRef>;
}

/** Give `owner` its own /Resources and /XObject dictionaries (they may be shared with other pages / forms). */
function privateXObjects(doc: PDFDocument, owner: PDFDict, done: Map<PDFDict, PDFDict>, inherited?: PDFDict): PDFDict | null {
  const seen = done.get(owner);
  if (seen) return seen;
  const res = lookupDict(doc, owner.get(RES)) ?? inherited;
  if (!res) return null;
  const resCopy = res.clone(doc.context);
  const xo = lookupDict(doc, resCopy.get(XOBJ));
  const xoCopy = xo ? xo.clone(doc.context) : doc.context.obj({});
  resCopy.set(XOBJ, xoCopy);
  owner.set(RES, resCopy);
  done.set(owner, xoCopy);
  return xoCopy;
}

/**
 * Turn `scan.scoped` into copies of the affected forms and fold every edit into `scan.plan` / `scan.deletes` under
 * the copies' keys (or the originals' where a group takes the original). Call after pixel erasure and before
 * `applyPlan`. Returns the number of form copies made.
 */
export function forkScoped(doc: PDFDocument, scan: PdfTextScan): number {
  const res = scan.result;
  const byKey = new Map(res.sources.map((s) => [s.key, s]));
  const memo = new Map<string, Placement[]>();

  // 1. pages with identical edits form a group
  const groups: Group[] = [];
  const bySig = new Map<string, Group>();
  for (const [page, edits] of [...scan.scoped].sort(byNum)) {
    if (!edits.plan.size && !edits.deletes.size) continue;
    const sig = signature(edits);
    const g = bySig.get(sig);
    if (g) g.pages.push(page);
    else {
      const ng: Group = { pages: [page], edits, chain: new Set(), forks: new Map() };
      bySig.set(sig, ng);
      groups.push(ng);
    }
  }
  if (!groups.length) return 0;

  const pagesOf = (key: string) => {
    const s = byKey.get(key);
    return s ? placementPages(placementsOf(res, s, memo)) : [];
  };
  for (const g of groups) {
    const on = new Set(g.pages);
    for (const target of new Set([...g.edits.plan.keys(), ...g.edits.deletes.keys()]))
      for (const k of ancestors(res, target)) if (pagesOf(k).some((p) => on.has(p))) g.chain.add(k);
  }

  // 2. who keeps the original: a group, when every page drawing the form belongs to groups that edit it
  const owner = new Map<string, Group | null>();
  for (const g of groups)
    for (const k of g.chain) {
      if (owner.has(k)) continue;
      const touching = groups.filter((x) => x.chain.has(k));
      const covered = new Set(touching.flatMap((x) => x.pages));
      owner.set(k, pagesOf(k).every((p) => covered.has(p)) ? touching.reduce((a, b) => (b.pages.length > a.pages.length ? b : a)) : null);
    }

  // 3. copies, all made from the untouched originals (before any name is repointed)
  const ctx = doc.context;
  let made = 0;
  const forkSources: Array<{ g: Group; orig: Source; fork: Source }> = [];
  groups.forEach((g, gi) => {
    for (const k of g.chain) {
      if (owner.get(k) === g) continue;
      const orig = byKey.get(k)!;
      const obj = ctx.lookup(orig.ref!);
      if (!(obj instanceof PDFRawStream)) continue;
      const ref = ctx.register(obj.clone(ctx));
      g.forks.set(k, ref);
      forkSources.push({ g, orig, fork: { ...orig, key: `${k}~${gi}`, ref, page: g.pages[0]! } });
      made++;
    }
  });

  // 4. edits: a copy gets the document-wide edits of its original plus its group's; an original kept by a group
  //    gets that group's edits
  for (const { g, orig, fork } of forkSources) {
    mergePlan(scan.plan, fork.key, scan.plan, orig.key);
    mergePlan(scan.plan, fork.key, g.edits.plan, orig.key);
    mergeDeletes(scan.deletes, fork.key, scan.deletes, orig.key);
    mergeDeletes(scan.deletes, fork.key, g.edits.deletes, orig.key);
    const rep = scan.replaces.get(orig.key);
    if (rep) scan.replaces.set(fork.key, new Map(rep));
    res.sources.push(fork);
    // the copy draws the same text and images: register them so the rewrite and image clean-up see the copy
    for (const r of res.runs.filter((x) => x.src === orig)) res.runs.push({ ...r, src: fork, page: fork.page });
    for (const im of res.images.filter((x) => x.src === orig)) res.images.push({ ...im, src: fork, page: fork.page });
  }
  for (const [k, g] of owner) {
    if (!g) continue;
    mergePlan(scan.plan, k, g.edits.plan);
    mergeDeletes(scan.deletes, k, g.edits.deletes);
  }

  // 5. repoint: the group's pages draw its copies, and its copies (or kept originals) draw its copies of their children
  const priv = new Map<PDFDict, PDFDict>();
  const calls = res.formCalls;
  for (const g of groups) {
    if (!g.forks.size) continue;
    const on = new Set(g.pages);
    for (const c of calls) {
      const to = g.forks.get(c.key);
      if (!to) continue;
      if (c.parent.kind === 'page') {
        if (!on.has(c.parent.page)) continue;
        const node = doc.getPage(c.parent.page - 1).node;
        // a page's resources may be inherited from the page tree: the page gets its own copy
        privateXObjects(doc, node, priv, node.Resources())?.set(PDFName.of(c.name), to);
      } else if (g.chain.has(c.parent.key)) {
        const holder = g.forks.get(c.parent.key) ?? byKey.get(c.parent.key)?.ref;
        const obj = holder && ctx.lookup(holder);
        if (obj instanceof PDFRawStream) privateXObjects(doc, obj.dict, priv)?.set(PDFName.of(c.name), to);
      }
    }
  }
  return made;
}
