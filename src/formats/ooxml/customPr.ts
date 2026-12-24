import type { Candidate } from '../../core/candidates';
import { findHits, type CompiledRules } from '../../core/matcher';
import { CLASSIFICATION_NAME_RE } from './metadata';
import type { OoxmlPackage } from './package';
import { sheets, workbookPath } from './xlsx';

/** `<customPr name="…" r:id="…"/>` inside a worksheet's `<customProperties>` block. */
const BLOCK_RE = /<customProperties\b[^>]*>[\s\S]*?<\/customProperties>/;
const ITEM_RE = /<customPr\b[^>]*?\/>/g;
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/**
 * The value of a sheet-level custom property is an opaque binary part (`xl/customProperty1.bin`). Excel and VBA's
 * `Worksheet.CustomProperties.Add` store the value as UTF-16LE text; fall back to UTF-8 for other producers.
 */
export function decodeCustomProperty(bytes: Uint8Array): string {
  let text: string | null = null;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = null;
  }
  // valid UTF-8 without NULs is UTF-8; UTF-16LE ASCII has a NUL in every other byte, UTF-16LE CJK is rarely valid UTF-8
  if (text === null || text.includes('\u0000')) text = new TextDecoder('utf-16le').decode(bytes.subarray(0, bytes.length & ~1));
  return text.replace(/\u0000+$/, '');
}

function attr(tag: string, name: string): string {
  const m = new RegExp(`\\b${name}="([^"]*)"`).exec(tag);
  return m ? m[1]!.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : '';
}

/**
 * Worksheet-level custom properties (Excel `Worksheet.CustomProperties`, used by some labelling add-ins and VBA
 * tools). A property is a finding when its name looks like a classification property or its name or value contains
 * a keyword. Removing it deletes the `customPr` element, its relationship and the binary part. Worksheets are not
 * parsed as a whole (they can be huge): the block is located by text and removed as a byte range.
 */
export function scanSheetCustomProperties(pkg: OoxmlPackage, compiled: CompiledRules): Candidate[] {
  const out: Candidate[] = [];
  const wb = workbookPath(pkg);
  if (!wb) return out;
  for (const sh of sheets(pkg, wb)) {
    const xml = pkg.text(sh.path) ?? '';
    const block = BLOCK_RE.exec(xml);
    if (!block) continue;
    const items = Array.from(block[0].matchAll(ITEM_RE));
    for (const m of items) {
      const name = attr(m[0], 'name');
      const rId = attr(m[0], 'r:id');
      const part = rId ? pkg.relTarget(sh.path, rId) : undefined;
      const bytes = part ? pkg.bytes(part) : undefined;
      const value = bytes ? decodeCustomProperty(bytes) : '';
      const label = CLASSIFICATION_NAME_RE.test(name);
      const hits = findHits(`${name} ${value}`, compiled);
      if (!label && !hits.length) continue;
      const shown = value.length > 80 ? `${value.slice(0, 77)}…` : value;
      const blockStart = block.index;
      const blockEnd = block.index + block[0].length;
      out.push({
        finding: {
          id: `${sh.path}#customPr:${name || m.index}`,
          kind: 'metadata',
          location: label ? 'label' : 'property',
          matchText: label ? `${name} = ${shown}` : hits[0]!.text,
          context: { before: '工作表自訂屬性 ', match: `${name} = ${shown}`, after: '' },
          where: `${sh.name}・工作表自訂屬性「${name}」`,
          page: sh.index,
          part: part ?? sh.path,
          confidence: 'high',
          removable: true,
          defaultSelected: true,
          note: '工作表層級的自訂屬性（Excel 介面看不到，以二進位資料存在檔案內），將連同資料一起刪除',
        },
        remove: () => {
          // the small <customProperties> block is edited as its own fragment; every property shares it
          const frag = pkg.fragment(sh.path, blockStart, blockEnd);
          for (const el of Array.from(frag.el.children)) {
            if (el.localName === 'customPr' && el.getAttributeNS(R_NS, 'id') === rId && el.getAttribute('name') === name) el.parentNode?.removeChild(el);
          }
          if (frag.el.children.length === 0) frag.remove();
          else frag.touch();
          if (rId) pkg.removeRel(sh.path, rId);
          if (part && !pkg.isReferenced(part)) pkg.removePart(part);
        },
      });
    }
  }
  return out;
}
