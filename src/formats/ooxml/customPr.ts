import type { Candidate } from '../../core/candidates';
import { findHits, type CompiledRules } from '../../core/matcher';
import { CLASSIFICATION_NAME_RE } from './metadata';
import type { OoxmlPackage } from './package';
import { sheets, workbookPath } from './xlsx';

/** The `<customProperties>` block of a worksheet; its `<customPr>` items are read from the parsed fragment. */
const BLOCK_RE = /<customProperties\b[^>]*>[\s\S]*?<\/customProperties>/;
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PLAUSIBLE = /^[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}\t\r\n]*$/u;

/** Both readings of a value part: UTF-16LE (what Excel writes) and UTF-8, each when the bytes allow it. */
export function customPropertyReadings(bytes: Uint8Array): { utf16?: string; utf8?: string } {
  const out: { utf16?: string; utf8?: string } = {};
  if (bytes.length % 2 === 0 || bytes[bytes.length - 1] === 0) {
    const t = new TextDecoder('utf-16le', { fatal: true });
    try {
      const v = t.decode(bytes.subarray(0, bytes.length & ~1)).replace(/\u0000+$/, '');
      if (PLAUSIBLE.test(v)) out.utf16 = v;
    } catch {
      // unpaired surrogate: not UTF-16
    }
  }
  try {
    const v = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\u0000+$/, '');
    if (!v.includes('\u0000')) out.utf8 = v;
  } catch {
    // not UTF-8
  }
  return out;
}

/**
 * The value of a sheet-level custom property is an opaque binary part (`xl/customProperty1.bin`). Excel and VBA's
 * `Worksheet.CustomProperties.Add` store it as UTF-16LE, which is preferred whenever it reads as text: many CJK
 * characters are also valid UTF-8 byte pairs (中 is 2D 4E, "-N"). Other producers' UTF-8 is the fallback.
 */
export function decodeCustomProperty(bytes: Uint8Array): string {
  const r = customPropertyReadings(bytes);
  return r.utf16 ?? r.utf8 ?? new TextDecoder('utf-16le').decode(bytes.subarray(0, bytes.length & ~1)).replace(/\u0000+$/, '');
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
    const blockStart = block.index;
    const blockEnd = block.index + block[0].length;
    // the small block is parsed on its own (worksheets are never parsed whole); removal edits the same fragment
    const frag = pkg.fragment(sh.path, blockStart, blockEnd);
    const items = Array.from(frag.el.children).filter((el) => el.localName === 'customPr');
    for (const [i, item] of items.entries()) {
      const name = item.getAttribute('name') ?? '';
      const rId = item.getAttributeNS(R_NS, 'id') ?? '';
      const part = rId ? pkg.relTarget(sh.path, rId) : undefined;
      const bytes = part ? pkg.bytes(part) : undefined;
      const readings = bytes ? customPropertyReadings(bytes) : {};
      const value = bytes ? decodeCustomProperty(bytes) : '';
      const label = CLASSIFICATION_NAME_RE.test(name);
      // both readings are searched: an ambiguous value is found whichever encoding its producer used
      const hits = findHits([name, value, readings.utf16, readings.utf8].filter(Boolean).join(' '), compiled);
      if (!label && !hits.length) continue;
      const shown = value.length > 80 ? `${value.slice(0, 77)}…` : value;
      out.push({
        finding: {
          id: `${sh.path}#customPr:${name || i}`,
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
          item.parentNode?.removeChild(item);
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
