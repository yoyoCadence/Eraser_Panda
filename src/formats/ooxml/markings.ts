import type { Candidate } from '../../core/candidates';
import { pageList } from '../../core/pages';
import type { LocationKind } from '../../core/types';
import { partRole, pruneRels, slideNumbers } from './images';
import type { OoxmlPackage } from './package';
import { NS, closest, els, removeEl } from './xml';

/**
 * Microsoft Purview / AIP content markings (header, footer and watermark text that a sensitivity label adds).
 *
 * Office inserts each marking as its own shape: a text box named `MSIPCM<guid>` (Word) or `MSIPCMContentMarking`
 * (PowerPoint), described by a JSON string such as {"HashCode":…,"Placement":"Header",…}. The marking text is set
 * by each company ("Sensitivity: Highly Restricted – ACME internal only"), so keyword rules may only cut some words
 * of it. The shape name is a definitive signal: the whole shape is one finding and is removed as a whole.
 */

type Format = 'docx' | 'xlsx' | 'pptx';

const NAME = /^MSIPCM/i;
/** the description Office writes on the shape (attribute value, entities already decoded) */
const DESCR = /"HashCode"\s*:[^}]*"Placement"\s*:/;

const PLACEMENT: Record<string, { label: string; location: LocationKind }> = {
  header: { label: '頁首', location: 'header' },
  footer: { label: '頁尾', location: 'footer' },
  watermark: { label: '浮水印', location: 'watermark' },
};

interface Mark {
  part: string;
  /** index of the shape's id element in its part (document order): a stable finding id */
  n: number;
  container: Element;
  text: string;
  placement?: string;
}

/** The marking text box's id element (`wp:docPr`, `p:cNvPr`, `xdr:cNvPr`) when it is a content marking. */
function isMarking(el: Element): boolean {
  return NAME.test(el.getAttribute('name') ?? '') || DESCR.test(el.getAttribute('descr') ?? '');
}

function placementOf(el: Element): string | undefined {
  const m = /"Placement"\s*:\s*"([^"]*)"/.exec(el.getAttribute('descr') ?? '');
  return m?.[1]?.toLowerCase();
}

/** Element whose removal removes the shape (and its compatibility fallback copy, if any) — and the shape's text. */
function containerOf(el: Element, format: Format): { container: Element; textRoot: Element } | null {
  if (format === 'docx') {
    const drawing = closest(el, NS.w, 'drawing');
    if (!drawing) return null;
    const alt = closest(drawing, NS.mc, 'AlternateContent');
    // the run holding the drawing; a run may hold other text too — then only the drawing (and its fallback) goes
    const run = closest(alt ?? drawing, NS.w, 'r');
    const onlyShape = run && Array.from(run.children).every((c) => c === (alt ?? drawing) || c.localName === 'rPr');
    return { container: onlyShape ? run! : (alt ?? drawing), textRoot: drawing };
  }
  if (format === 'pptx') {
    const sp = closest(el, NS.p, 'sp');
    return sp ? { container: sp, textRoot: sp } : null;
  }
  const anchor = closest(el, NS.xdr, 'twoCellAnchor') ?? closest(el, NS.xdr, 'oneCellAnchor') ?? closest(el, NS.xdr, 'absoluteAnchor');
  return anchor ? { container: anchor, textRoot: anchor } : null;
}

function textOf(root: Element, format: Format): string {
  const runs = format === 'docx' ? els(root, NS.w, 't') : els(root, NS.a, 't');
  return runs
    .map((t) => t.textContent ?? '')
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parts that can hold a marking shape. Never worksheets / shared strings: those are huge and are only ever read in
 * fragments (AGENTS.md rule 7) — parsing one whole would also make later `fragment()` calls on it fail.
 */
const SHAPE_PARTS: Record<Format, RegExp> = {
  docx: /wordprocessingml\.(document\.main|template\.main|header|footer|footnotes|endnotes)\+xml$|ms-word\.(document|template)\.macroEnabled\.main\+xml$/,
  pptx: /presentationml\.(slide|slideLayout|slideMaster|notesSlide|notesMaster|handoutMaster)\+xml$/,
  xlsx: /officedocument\.drawing\+xml$/,
};

export function scanContentMarkings(pkg: OoxmlPackage, format: Format, idPrefix = ''): Candidate[] {
  const marks: Mark[] = [];
  for (const part of pkg.paths) {
    if (!SHAPE_PARTS[format].test(pkg.contentType(part) ?? '')) continue;
    // cheap text check first: most parts have no marking, and need no DOM for this scan
    if (!/MSIPCM|HashCode/i.test(pkg.text(part) ?? '')) continue;
    const doc = pkg.xml(part);
    if (!doc) continue;
    const ids = format === 'docx' ? els(doc, NS.wp, 'docPr') : format === 'pptx' ? els(doc, NS.p, 'cNvPr') : els(doc, NS.xdr, 'cNvPr');
    ids.forEach((el, n) => {
      if (!isMarking(el)) return;
      const c = containerOf(el, format);
      if (c) marks.push({ part, n, container: c.container, text: textOf(c.textRoot, format), placement: placementOf(el) });
    });
  }
  if (!marks.length) return [];

  // the same marking on every slide / in every header is one finding
  const slideNo = format === 'pptx' ? slideNumbers(pkg) : new Map<string, number>();
  const groups = new Map<string, Mark[]>();
  for (const m of marks) {
    const key = `${m.placement ?? ''}\u0000${m.text}`;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  return [...groups.values()].map((list) => {
    const first = list[0]!;
    const place = PLACEMENT[first.placement ?? ''];
    const roles = list.map((m) => partRole(pkg, format, m.part, slideNo));
    const slides = roles.map((r) => r?.page).filter((n): n is number => !!n);
    const parts = [...new Set(roles.map((r, i) => r?.where ?? list[i]!.part.slice(list[i]!.part.lastIndexOf('/') + 1)))];
    const where = slides.length > 1 ? `第 ${pageList(slides)} 張投影片` : parts.length > 3 ? `${parts.slice(0, 3).join('、')} 等 ${parts.length} 處` : parts.join('、');
    const label = `Purview 內容標記${place ? `（${place.label}）` : ''}`;
    const text = first.text || '（空白）';
    return {
      finding: {
        id: `${idPrefix}${first.part}#msipcm${first.n}`,
        kind: 'watermark',
        location: place?.location ?? roles[0]?.location ?? 'header',
        matchText: text,
        context: { before: `${label}：`, match: text, after: '' },
        where: `${where}・${label}`,
        page: slides[0] ?? roles[0]?.page,
        part: first.part,
        confidence: 'high',
        removable: true,
        defaultSelected: false,
        requiresReview: true,
        note: `敏感度標籤自動加上的文字方塊（圖形名稱 MSIPCM…）；整個文字方塊將被移除${list.length > 1 ? `（共 ${list.length} 處）` : ''}`,
      },
      remove: () => {
        for (const m of list) {
          removeEl(m.container);
          pkg.markDirty(m.part);
        }
        for (const part of new Set(list.map((m) => m.part))) pruneRels(pkg, part);
      },
    };
  });
}
