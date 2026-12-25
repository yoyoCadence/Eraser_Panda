import type { Candidate } from '../../core/candidates';
import { findHits, type CompiledRules } from '../../core/matcher';
import type { OoxmlPackage } from './package';

const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PRINTER_REL = /\/printerSettings$/;

/**
 * The printer a Windows DEVMODE (printerSettings*.bin) was made for: dmDeviceName, 32 UTF-16 characters at the
 * start, followed by dmSpecVersion. Returns '' when the part is not a DEVMODE (Mac Office writes an XML plist).
 */
export function devmodePrinterName(bytes: Uint8Array): string {
  if (bytes.length < 156) return '';
  const name = new TextDecoder('utf-16le').decode(bytes.subarray(0, 64));
  const end = name.indexOf('\u0000');
  const value = (end < 0 ? name : name.slice(0, end)).trim();
  return /^[\p{L}\p{N}\p{P}\p{S} ]+$/u.test(value) ? value : '';
}

/** Readable text in a printer settings part, for keyword matching: the DEVMODE name, or the plist text. */
function printerText(bytes: Uint8Array): string {
  const name = devmodePrinterName(bytes);
  if (name) return name;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  return text.startsWith('<?xml') || text.includes('<plist') ? text.replace(/<[^>]+>/g, ' ') : '';
}

/**
 * Printer settings parts (`…/printerSettings/printerSettings1.bin`). Excel, Word and PowerPoint on Windows store the
 * DEVMODE of the printer last used for the file, whose name often carries a server, office or department name.
 * One finding per package, removing every printer settings part with its relationships and the `r:id` that pointed
 * at it (`<pageSetup r:id>` in sheets, `<w:printerSettings>` in Word settings). Office falls back to the default
 * printer.
 */
export function scanPrinterSettings(pkg: OoxmlPackage, compiled: CompiledRules): Candidate[] {
  const refs: Array<{ source: string; id: string; target: string }> = [];
  for (const relsPath of pkg.paths.filter((p) => p.endsWith('.rels'))) {
    const source = relsPath === '_rels/.rels' ? '' : relsPath.replace(/_rels\/([^/]+)\.rels$/, '$1');
    for (const r of pkg.rels(source)) if (!r.external && PRINTER_REL.test(r.type) && pkg.has(r.target)) refs.push({ source, id: r.id, target: r.target });
  }
  const parts = [...new Set(refs.map((r) => r.target))].sort();
  if (!parts.length) return [];
  const names = [...new Set(parts.map((p) => devmodePrinterName(pkg.bytes(p)!)).filter(Boolean))];
  const hit = parts.map((p) => findHits(printerText(pkg.bytes(p)!), compiled)[0]).find(Boolean);
  const label = names.length ? names.join('、') : '印表機設定';
  return [
    {
      finding: {
        id: `printerSettings#identity`,
        kind: 'metadata',
        location: 'property',
        matchText: hit ? hit.text : label,
        context: { before: '印表機：', match: label, after: parts.length > 1 ? `（${parts.length} 份設定）` : '' },
        where: '列印設定',
        part: parts[0],
        confidence: hit ? 'high' : names.length ? 'medium' : 'low',
        removable: true,
        defaultSelected: !!(hit || names.length),
        note: names.length
          ? '最後使用的印表機名稱（常含伺服器、辦公室或部門名稱），去識別化建議清除；Office 會改用預設印表機'
          : '列印設定檔，沒有讀到印表機名稱；可一併清除，Office 會改用預設印表機',
      },
      remove: () => {
        for (const ref of refs) {
          if (ref.source) unlink(pkg, ref.source, ref.id);
          pkg.removeRel(ref.source, ref.id);
        }
        for (const p of parts) if (!pkg.isReferenced(p)) pkg.removePart(p);
      },
    },
  ];
}

/** Excel sheet parts are never parsed whole (they can be huge and are edited through fragments). */
const SHEET_CT = /(spreadsheetml\.(worksheet|chartsheet|dialogsheet)|ms-excel\.(intl)?macrosheet)\+xml$/;
const SHEET_PATH = /^xl\/(worksheets|chartsheets|dialogsheets|macrosheets)\//;

/** Remove what points at relationship `id` in `source`: the r:id attribute, or a `printerSettings` element. */
function unlink(pkg: OoxmlPackage, source: string, id: string): void {
  const ct = pkg.contentType(source) ?? '';
  if (SHEET_CT.test(ct) || SHEET_PATH.test(source)) {
    // edit each <pageSetup> as a fragment: the sheet's own, and those of its custom views, which come first
    const xml = pkg.text(source) ?? '';
    for (const m of xml.matchAll(/<pageSetup\b[^>]*>/g)) {
      const at = m.index ?? 0;
      const end = m[0].endsWith('/>') ? at + m[0].length : xml.indexOf('</pageSetup>', at) + '</pageSetup>'.length;
      if (end < at) continue;
      const frag = pkg.fragment(source, at, end);
      if (frag.el.getAttributeNS(R_NS, 'id') !== id) continue;
      frag.el.removeAttributeNS(R_NS, 'id');
      frag.touch();
    }
    return;
  }
  const doc = pkg.xml(source);
  if (!doc) return;
  let changed = false;
  for (const el of Array.from(doc.getElementsByTagName('*'))) {
    if (el.getAttributeNS(R_NS, 'id') !== id) continue;
    if (el.localName === 'printerSettings') el.parentNode?.removeChild(el);
    else el.removeAttributeNS(R_NS, 'id');
    changed = true;
  }
  if (changed) pkg.markDirty(source);
}
