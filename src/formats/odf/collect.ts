import type { TextUnit } from '../../core/candidates';
import type { Segment } from '../../core/segments';
import type { LocationKind } from '../../core/types';
import { ODF, type OdfPackage } from './package';

export type OdfFormat = 'odt' | 'ods' | 'odp';

const SVG = 'urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0';

/** Paragraph-like elements: each is one text unit. */
const BLOCKS = new Set(['p', 'h']);

/**
 * One ODF paragraph (text:p / text:h) → segments. ODF stores text as mixed content, so each segment is a text node:
 * text inside spans, links and fields (text:span, text:a, text:title, text:user-defined …) is part of the paragraph;
 * text:s / text:tab / text:line-break become virtual spaces. Paragraphs nested inside frames, shapes, notes and
 * annotations are units of their own and are skipped here.
 */
export function odfParagraphSegments(p: Element): { segments: Segment[]; nodes: Array<Text | null> } {
  const segments: Segment[] = [];
  const nodes: Array<Text | null> = [];
  const walk = (el: Element) => {
    for (let n = el.firstChild; n; n = n.nextSibling) {
      if (n.nodeType === 3 /* TEXT_NODE */ || n.nodeType === 4 /* CDATA */) {
        segments.push({ text: (n as Text).data });
        nodes.push(n as Text);
        continue;
      }
      if (n.nodeType !== 1) continue;
      const c = n as Element;
      if (c.namespaceURI === ODF.text) {
        if (c.localName === 's') {
          const count = Math.max(1, Math.min(1000, Number(c.getAttributeNS(ODF.text, 'c')) || 1));
          segments.push({ text: ' '.repeat(count), virtual: true });
          nodes.push(null);
          continue;
        }
        if (c.localName === 'tab' || c.localName === 'line-break') {
          segments.push({ text: ' ', virtual: true });
          nodes.push(null);
          continue;
        }
        if (BLOCKS.has(c.localName) || c.localName === 'note' || c.localName === 'list') continue;
      }
      if ((c.namespaceURI === ODF.office || c.namespaceURI === ODF.officeooo) && (c.localName === 'annotation' || c.localName === 'annotation-end')) continue;
      if (c.namespaceURI === ODF.draw) continue; // frames, shapes: their paragraphs are separate units
      walk(c);
    }
  };
  walk(p);
  return { segments, nodes };
}

interface Where {
  location: LocationKind;
  where: string;
  page?: number;
  note?: string;
  wholeObject?: TextUnit['wholeObject'];
  reportOnly?: string;
}

export const FORMULA_NOTE = '這是公式算出的結果，試算表重新計算時會再出現。請在 LibreOffice / Excel 中手動修改公式。';

const WATERMARK_RE = /watermark/i;

/** Column number (1-based) → spreadsheet letters. */
export function columnName(n: number): string {
  let s = '';
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(65 + ((x - 1) % 26)) + s;
  return s;
}

/** Cell references (`B4`) of every cell of a table, honouring repeated rows and columns. */
function cellRefs(table: Element): Map<Element, string> {
  const refs = new Map<Element, string>();
  let row = 0;
  for (const r of Array.from(table.getElementsByTagNameNS(ODF.table, 'table-row'))) {
    if (closestEl(r, ODF.table, 'table') !== table) continue; // a sub-table's rows
    const rowRepeat = Math.max(1, Number(r.getAttributeNS(ODF.table, 'number-rows-repeated')) || 1);
    let col = 0;
    for (let c = r.firstElementChild; c; c = c.nextElementSibling) {
      if (c.namespaceURI !== ODF.table || (c.localName !== 'table-cell' && c.localName !== 'covered-table-cell')) continue;
      refs.set(c, `${columnName(col + 1)}${row + 1}`);
      col += Math.max(1, Number(c.getAttributeNS(ODF.table, 'number-columns-repeated')) || 1);
    }
    row += rowRepeat;
  }
  return refs;
}

function closestEl(el: Element, ns: string, local: string): Element | null {
  for (let p = el.parentElement; p; p = p.parentElement) if (p.namespaceURI === ns && p.localName === local) return p;
  return null;
}

/** Display name of an embedded object part: `Object 1/content.xml` → `Object 1`. */
function objectName(part: string): string {
  return part.slice(0, part.lastIndexOf('/'));
}

/**
 * Text units of one XML part (content.xml / styles.xml of the document or of an embedded object such as a chart).
 * Locations follow the ancestors: annotations are comments, master-page headers / footers, slide notes, text boxes,
 * a LibreOffice text watermark (a shape named PowerPlusWaterMarkObject*) is removed as a whole.
 */
export function collectPart(pkg: OdfPackage, part: string, format: OdfFormat): TextUnit[] {
  const doc = pkg.xml(part);
  if (!doc) return [];
  const units: TextUnit[] = [];
  const embedded = part.includes('/');
  const isStyles = /(^|\/)styles\.xml$/.test(part);

  // pages / sheets in document order
  const pages = new Map<Element, number>();
  Array.from(doc.getElementsByTagNameNS(ODF.draw, 'page')).forEach((el, i) => pages.set(el, i + 1));
  const sheets = new Map<Element, { index: number; name: string; cells: Map<Element, string> }>();
  if (format === 'ods' && !embedded) {
    let i = 0;
    for (const t of Array.from(doc.getElementsByTagNameNS(ODF.table, 'table'))) {
      if (closestEl(t, ODF.table, 'table')) continue;
      sheets.set(t, { index: ++i, name: t.getAttributeNS(ODF.table, 'name') ?? `工作表 ${i}`, cells: cellRefs(t) });
    }
  }

  const markDirty = () => pkg.markDirty(part);

  const classify = (el: Element): Where => {
    let annotation = false;
    let header = '';
    let master = false;
    let notes = false;
    let box = false;
    let footnote = '';
    let deleted = false;
    let watermark: Element | null = null;
    let page: number | undefined;
    let sheet: { index: number; name: string; cells: Map<Element, string> } | undefined;
    let cell: string | undefined;
    let formula = false;
    for (let a = el.parentElement; a; a = a.parentElement) {
      const ns = a.namespaceURI;
      const ln = a.localName;
      if ((ns === ODF.office || ns === ODF.officeooo) && ln === 'annotation') annotation = true;
      else if (ns === ODF.style && /^(header|footer)(-left|-first)?$/.test(ln)) header = header || ln.replace(/-.*/, '');
      else if (ns === ODF.style && ln === 'master-page') master = true;
      else if (ns === ODF.presentation && ln === 'notes') notes = true;
      else if (ns === ODF.draw && (ln === 'text-box' || ln === 'custom-shape' || ln === 'frame')) {
        box = true;
        if (ln === 'custom-shape' && WATERMARK_RE.test(a.getAttributeNS(ODF.draw, 'name') ?? '')) watermark = a;
      } else if (ns === ODF.draw && ln === 'page') page ??= pages.get(a);
      else if (ns === ODF.text && ln === 'note-body') footnote = footnote || (a.parentElement?.getAttributeNS(ODF.text, 'note-class') === 'endnote' ? '尾註' : '註腳');
      else if (ns === ODF.text && ln === 'deletion') deleted = true;
      else if (ns === ODF.table && ln === 'table-cell' && a.hasAttributeNS(ODF.table, 'formula')) formula = true;
      else if (ns === ODF.table && ln === 'table' && sheets.has(a)) sheet = sheets.get(a);
    }
    if (sheet) {
      for (let a = el.parentElement; a; a = a.parentElement) {
        const ref = sheet.cells.get(a);
        if (ref) {
          cell = ref;
          break;
        }
      }
    }
    const sheetWhere = sheet ? `${sheet.name}${cell ? `!${cell}` : ''}` : '';

    if (watermark) {
      const shape = watermark;
      return {
        location: 'watermark',
        where: '浮水印',
        wholeObject: {
          label: '浮水印（整個圖形移除）',
          remove: () => {
            shape.parentNode?.removeChild(shape);
            markDirty();
          },
        },
      };
    }
    if (embedded) return { location: 'chart', where: `內嵌物件 ${objectName(part)}` };
    if (annotation) return { location: 'comment', where: sheetWhere ? `${sheetWhere} 的註解` : page ? `第 ${page} 張投影片的註解` : '註解', page: sheet?.index ?? page };
    if (header) return { location: header === 'header' ? 'header' : 'footer', where: header === 'header' ? '頁首' : '頁尾', page: sheet?.index };
    if (notes) return { location: 'notes', where: page ? `第 ${page} 張投影片的備忘稿` : '備忘稿母片', page };
    if (master || (isStyles && format === 'odp')) return { location: 'master', where: '母片' };
    if (deleted) return { location: 'body', where: '追蹤修訂：已刪除的文字', note: '已刪除、但仍保存在檔案中的修訂文字' };
    if (footnote) return { location: 'body', where: footnote };
    if (format === 'odp') return { location: page ? 'body' : 'textbox', where: page ? `第 ${page} 張投影片` : '投影片', page };
    if (sheet && formula && !box) return { location: 'formula', where: sheetWhere, page: sheet.index, reportOnly: FORMULA_NOTE };
    if (sheet) return { location: box ? 'textbox' : 'body', where: sheetWhere, page: sheet.index };
    if (box) return { location: 'textbox', where: '文字方塊' };
    return { location: 'body', where: '內文' };
  };

  // ---- paragraphs ----
  let pi = 0;
  for (const p of Array.from(doc.getElementsByTagNameNS(ODF.text, '*'))) {
    if (!BLOCKS.has(p.localName)) continue;
    const { segments, nodes } = odfParagraphSegments(p);
    const w = classify(p);
    units.push({
      part,
      key: `p${pi++}`,
      location: w.location,
      where: w.where,
      page: w.page,
      note: w.note,
      wholeObject: w.wholeObject,
      reportOnly: w.reportOnly,
      segments,
      refs: nodes.map(() => null),
      write: (after) => {
        let changed = false;
        after.forEach((t, i) => {
          const n = nodes[i];
          if (n && n.data !== t) {
            n.data = t;
            changed = true;
          }
        });
        if (changed) markDirty();
      },
    });
  }

  // ---- Impress header / footer / date fields: plain text declared once in content.xml, shown on every slide ----
  let di = 0;
  for (const local of ['header-decl', 'footer-decl', 'date-time-decl']) {
    for (const el of Array.from(doc.getElementsByTagNameNS(ODF.presentation, local))) {
      const { segments, nodes } = odfParagraphSegments(el);
      units.push({
        part,
        key: `decl${di++}`,
        location: local === 'header-decl' ? 'header' : 'footer',
        where: local === 'header-decl' ? '投影片頁首' : local === 'footer-decl' ? '投影片頁尾' : '投影片日期欄位',
        segments,
        refs: nodes.map(() => null),
        write: (after) => {
          let changed = false;
          after.forEach((t, i) => {
            const n = nodes[i];
            if (n && n.data !== t) {
              n.data = t;
              changed = true;
            }
          });
          if (changed) markDirty();
        },
      });
    }
  }

  // ---- attribute text: cell string values, user field values, hidden / conditional text, slide names, links ----
  let ai = 0;
  const unit = (el: Element, ns: string, local: string, value: string, w: Where) =>
    units.push(attrUnit(el, ns, local, value, { part, key: `a${ai++}`, location: w.location, where: w.where, page: w.page, reportOnly: w.reportOnly }, markDirty));
  // slide names are what custom shows and "go to slide" links point at: renaming them then breaks those
  const slideRefs = doc.getElementsByTagNameNS(ODF.presentation, 'show').length > 0 || Array.from(doc.getElementsByTagNameNS('*', '*')).some((el) => (el.getAttributeNS(ODF.xlink, 'href') ?? '').startsWith('#'));
  for (const el of Array.from(doc.getElementsByTagNameNS('*', '*'))) {
    const value = el.getAttributeNS(ODF.office, 'string-value');
    // a formula cell's cached result: its displayed text:p is already reported, the formula is the source of truth
    if (value && !el.hasAttributeNS(ODF.table, 'formula')) {
      const isField = el.namespaceURI === ODF.text;
      const name = isField ? el.getAttributeNS(ODF.text, 'name') ?? '' : '';
      unit(el, ODF.office, 'string-value', value, isField ? { location: 'other', where: `欄位「${name}」的值` } : classify(el.firstElementChild ?? el));
    }
    if (el.namespaceURI === ODF.text && (el.localName === 'hidden-text' || el.localName === 'conditional-text')) {
      // the field's texts are kept in attributes and shown again when the condition is re-evaluated
      const w = classify(el);
      const label = el.localName === 'hidden-text' ? '隱藏文字欄位' : '條件文字欄位';
      for (const local of el.localName === 'hidden-text' ? ['string-value'] : ['string-value-if-true', 'string-value-if-false']) {
        const v = el.getAttributeNS(ODF.text, local);
        if (v) unit(el, ODF.text, local, v, { ...w, where: `${w.where}（${label}）` });
      }
    }
    if (el.namespaceURI === ODF.draw && el.localName === 'page' && !embedded) {
      const v = el.getAttributeNS(ODF.draw, 'name');
      const n = pages.get(el);
      if (v)
        unit(el, ODF.draw, 'name', v, {
          location: 'body',
          where: n ? `第 ${n} 張投影片的名稱` : '投影片名稱',
          page: n,
          reportOnly: slideRefs ? '這份簡報有自訂放映或連到投影片的連結，它們以名稱指向投影片。請在 LibreOffice 中手動重新命名投影片。' : undefined,
        });
    }
    if ((el.namespaceURI === ODF.text || el.namespaceURI === ODF.draw) && el.localName === 'a') {
      const href = el.getAttributeNS(ODF.xlink, 'href');
      if (href && !href.startsWith('#')) {
        const w = classify(el);
        unit(el, ODF.xlink, 'href', href, { ...w, where: `${w.where}（連結位址）`, reportOnly: '連結位址含有字眼。改寫位址會改變連結指向的地方，請在 LibreOffice 中手動修改或移除連結。' });
      }
    }
  }

  // ---- alternative text of images and shapes ----
  let ti = 0;
  for (const local of ['title', 'desc']) {
    for (const el of Array.from(doc.getElementsByTagNameNS(SVG, local))) {
      const text = el.textContent ?? '';
      if (!text.trim()) continue;
      const node = el.firstChild && el.firstChild.nodeType === 3 && el.childNodes.length === 1 ? (el.firstChild as Text) : null;
      units.push({
        part,
        key: `${local}${ti++}`,
        location: 'textbox',
        where: local === 'title' ? '圖片替代文字（標題）' : '圖片替代文字（描述）',
        segments: [{ text }],
        refs: [null],
        write: ([t]) => {
          if (t === undefined || t === text) return;
          if (node) node.data = t;
          else el.textContent = t;
          markDirty();
        },
      });
    }
  }
  return units;
}

const PREFIX: Record<string, string> = { [ODF.office]: 'office', [ODF.text]: 'text', [ODF.draw]: 'draw', [ODF.xlink]: 'xlink' };

function attrUnit(el: Element, ns: string, local: string, value: string, base: Omit<TextUnit, 'segments' | 'refs'>, markDirty: () => void): TextUnit {
  return {
    ...base,
    segments: [{ text: value }],
    refs: [null],
    write: ([t]) => {
      if (t === undefined || t === value) return;
      el.setAttributeNS(ns, el.getAttributeNodeNS(ns, local)?.name ?? `${PREFIX[ns] ?? 'office'}:${local}`, t);
      markDirty();
    },
  };
}

/**
 * Formula text in spreadsheet cells (`table:formula`): report only — rewriting a formula's string literal could
 * change results, and the displayed value is recalculated from it.
 */
export function formulaCells(pkg: OdfPackage, part: string): Array<{ el: Element; formula: string; key: string }> {
  const doc = pkg.xml(part);
  if (!doc) return [];
  const out: Array<{ el: Element; formula: string; key: string }> = [];
  let i = 0;
  for (const el of Array.from(doc.getElementsByTagNameNS(ODF.table, 'table-cell'))) {
    const f = el.getAttributeNS(ODF.table, 'formula');
    if (f) out.push({ el, formula: f, key: `f${i}` });
    i++;
  }
  return out;
}
