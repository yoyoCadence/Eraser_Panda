import { applyCandidates, unitCandidates, type Candidate, type TextUnit } from '../../core/candidates';
import { compileRules, findHits, type CompiledRules } from '../../core/matcher';
import { buildPreview } from '../../core/preview';
import { UserFacingError, type FormatHandler, type ScanContext, type ScanResult } from '../../core/types';
import { collectPart, formulaCells, type OdfFormat } from './collect';
import { scanOdfExtras } from './extras';
import { scanOdfImages } from './images';
import { scanOdfAuthors, scanOdfMetadata } from './metadata';
import { ODF, OdfPackage, isEncryptedOdf, odfFormatOf } from './package';

const FORMAT_NAME: Record<OdfFormat, string> = { odt: 'OpenDocument 文字文件', ods: 'OpenDocument 試算表', odp: 'OpenDocument 簡報' };

interface Collected {
  pkg: OdfPackage;
  candidates: Candidate[];
  warnings: string[];
  pageCount?: number;
  preview: ScanResult['preview'];
  /** cleanup after applying: drop the stale picture of an embedded object whose text was changed */
  finalizers: Array<() => void>;
}

/** content.xml / styles.xml of the document and of every embedded object (charts, formulas …), in a stable order. */
function textParts(pkg: OdfPackage): string[] {
  const root = ['styles.xml', 'content.xml'].filter((p) => pkg.has(p));
  const objects = pkg.paths
    .filter((p) => /^[^/]+\/(styles|content)\.xml$/.test(p) && !p.startsWith('META-INF/') && !p.startsWith('Configurations2/'))
    .sort((a, b) => a.localeCompare(b));
  return [...root, ...objects];
}

async function collect(pkg: OdfPackage, format: OdfFormat, compiled: CompiledRules, ctx: ScanContext): Promise<Collected> {
  const warnings: string[] = [];
  const finalizers: Array<() => void> = [];
  const parts = textParts(pkg);
  let units: TextUnit[] = [];
  for (const part of parts) {
    try {
      units.push(...collectPart(pkg, part, format));
    } catch {
      warnings.push(`${part} 無法解析，未檢查。`);
    }
  }
  const meta = scanOdfMetadata(pkg, compiled);
  units = [...units, ...meta.units];
  const extras = scanOdfExtras(pkg, compiled);
  warnings.push(...extras.warnings);
  const candidates: Candidate[] = [
    ...unitCandidates(units, compiled),
    ...(await scanOdfImages(pkg, format, ctx)),
    ...meta.candidates,
    ...scanOdfAuthors(pkg, parts),
    ...extras.candidates,
  ];

  // ---- spreadsheet: sheet names and formula text are reported, not changed ----
  let pageCount: number | undefined;
  const content = pkg.has('content.xml') ? pkg.xml('content.xml') : undefined;
  if (format === 'ods' && content) {
    const sheets = Array.from(content.getElementsByTagNameNS(ODF.table, 'table')).filter((t) => t.parentElement?.namespaceURI === ODF.office);
    pageCount = sheets.length || undefined;
    sheets.forEach((t, i) => {
      const name = t.getAttributeNS(ODF.table, 'name') ?? '';
      if (!findHits(name, compiled).length) return;
      candidates.push({
        finding: {
          id: `content.xml#sheet:${i + 1}`,
          kind: 'text',
          location: 'sheetName',
          matchText: name,
          context: { before: '工作表名稱「', match: name, after: '」' },
          where: `工作表 ${i + 1}`,
          page: i + 1,
          part: 'content.xml',
          confidence: 'high',
          removable: false,
          defaultSelected: false,
          note: '工作表名稱會被公式、圖表參照，自動改名可能破壞試算表。請在 LibreOffice / Excel 中手動重新命名。',
        },
      });
    });
    for (const { el, formula, key } of formulaCells(pkg, 'content.xml')) {
      const hits = findHits(formula, compiled);
      // when the displayed result already matched, that finding (report-only, with the same advice) covers the cell
      if (!hits.length || findHits(el.textContent ?? '', compiled).length) continue;
      candidates.push({
        finding: {
          id: `content.xml#${key}`,
          kind: 'text',
          location: 'formula',
          matchText: hits[0]!.text,
          context: { before: '公式 ', match: formula.length > 120 ? `${formula.slice(0, 117)}…` : formula, after: '' },
          where: '公式',
          part: 'content.xml',
          confidence: 'high',
          removable: false,
          defaultSelected: false,
          note: '公式中的文字請在 LibreOffice / Excel 中手動修改，自動改寫可能改變計算結果。',
        },
      });
    }
  } else if (format === 'odp' && content) {
    pageCount = content.getElementsByTagNameNS(ODF.draw, 'page').length || undefined;
  }

  // ---- embedded objects keep a rendered picture (ObjectReplacements/<name>) that still shows the old text ----
  const objects = new Set(parts.filter((p) => p.includes('/')).map((p) => p.slice(0, p.indexOf('/'))));
  for (const name of objects) {
    const replacement = `ObjectReplacements/${name}`;
    if (!pkg.has(replacement)) continue;
    const mine = candidates.filter((c) => c.span?.unit.part.startsWith(`${name}/`) || c.finding.part?.startsWith(`${name}/`));
    if (!mine.length) continue;
    finalizers.push(() => {
      if (!mine.some((c) => c.touched)) return;
      pkg.removePart(replacement);
      for (const part of ['content.xml', 'styles.xml']) {
        const doc = pkg.has(part) ? pkg.xml(part) : undefined;
        if (!doc) continue;
        for (const img of Array.from(doc.getElementsByTagNameNS(ODF.draw, 'image'))) {
          const href = (img.getAttributeNS(ODF.xlink, 'href') ?? '').replace(/^\.\//, '');
          if (href === replacement) {
            img.parentNode?.removeChild(img);
            pkg.markDirty(part);
          }
        }
      }
    });
  }

  if (pkg.paths.some((p) => p.startsWith('Basic/') || p.startsWith('Scripts/'))) warnings.push('文件含有巨集，巨集程式碼內的字串不會被檢查。');

  const preview = buildPreview(units, candidates, format === 'odp' ? 3 : 1);
  return { pkg, candidates, warnings, pageCount, preview, finalizers };
}

function open(input: Uint8Array, id: OdfFormat): OdfPackage {
  const pkg = new OdfPackage(input);
  if (isEncryptedOdf(pkg)) throw new UserFacingError('此 OpenDocument 檔案已加密（設有密碼）。請先在 LibreOffice 中移除密碼後再試。');
  const actual = odfFormatOf(pkg.mediaType());
  if (actual !== id) throw new UserFacingError(`這不是${FORMAT_NAME[id]}。`);
  return pkg;
}

export function createOdfHandler(id: OdfFormat): FormatHandler {
  return {
    id,
    async scan(input: Uint8Array, ctx: ScanContext): Promise<ScanResult> {
      const c = await collect(open(input, id), id, compileRules(ctx.rules), ctx);
      return { format: id, findings: c.candidates.map((x) => x.finding), warnings: c.warnings, pageCount: c.pageCount, preview: c.preview };
    },
    async apply(input: Uint8Array, ctx: ScanContext, removeIds: ReadonlySet<string>): Promise<Uint8Array> {
      const c = await collect(open(input, id), id, compileRules(ctx.rules), ctx);
      const selected = c.candidates.filter((x) => x.finding.removable && removeIds.has(x.finding.id));
      for (const s of selected) s.touched = true;
      applyCandidates(selected);
      for (const f of c.finalizers) f();
      return c.pkg.save();
    },
  };
}

export const odtHandler = createOdfHandler('odt');
export const odsHandler = createOdfHandler('ods');
export const odpHandler = createOdfHandler('odp');
