import type { Candidate } from '../../core/candidates';
import { findHits, type CompiledRules } from '../../core/matcher';
import type { OdfPackage } from './package';

const CONFIG = 'urn:oasis:names:tc:opendocument:xmlns:config:1.0';

/** Printer names LibreOffice writes when no real printer was chosen: not identifying. */
const NEUTRAL_PRINTERS = /^(generic printer|)$/i;

/**
 * Parts of an OpenDocument package outside the document text that can still carry labels or identity:
 *  - saved versions (File → Versions): complete older copies of the document under `Versions/`;
 *  - the printer the document was last set up for (settings.xml), often a named office or department printer;
 *  - any other settings.xml value that contains a keyword (reported only);
 *  - digital signatures, which any change invalidates (warning).
 */
export function scanOdfExtras(pkg: OdfPackage, compiled: CompiledRules): { candidates: Candidate[]; warnings: string[] } {
  const candidates: Candidate[] = [];
  const warnings: string[] = [];

  // ---- saved versions ----
  const versions = pkg.paths.filter((p) => p.startsWith('Versions/') && !p.endsWith('/'));
  if (versions.length || pkg.has('VersionList.xml')) {
    candidates.push({
      finding: {
        id: 'Versions/#versions',
        kind: 'metadata',
        location: 'property',
        matchText: `已儲存的舊版本（${versions.length} 個）`,
        context: { before: '', match: `已儲存的舊版本（${versions.length} 個）`, after: '' },
        where: '檔案 → 版本',
        part: 'Versions/',
        confidence: 'high',
        removable: true,
        defaultSelected: true,
        note: '每個舊版本都是文件的完整副本，清除目前內容後舊版本裡仍保有原本的標籤與內容；將刪除全部舊版本',
      },
      remove: () => {
        for (const p of versions) pkg.removePart(p);
        pkg.removePart('VersionList.xml');
      },
    });
  }

  // ---- settings.xml: printer and other values ----
  const settings = pkg.has('settings.xml') ? pkg.xml('settings.xml') : undefined;
  if (settings) {
    const items = Array.from(settings.getElementsByTagNameNS(CONFIG, 'config-item'));
    const byName = (name: string) => items.filter((el) => el.getAttributeNS(CONFIG, 'name') === name);
    const printer = byName('PrinterName').map((el) => (el.textContent ?? '').trim()).find((v) => !NEUTRAL_PRINTERS.test(v));
    if (printer) {
      candidates.push({
        finding: {
          id: 'settings.xml#identity:printer',
          kind: 'metadata',
          location: 'property',
          matchText: printer,
          context: { before: '印表機：', match: printer, after: '' },
          where: '文件設定：印表機',
          part: 'settings.xml',
          confidence: 'medium',
          removable: true,
          defaultSelected: true,
          note: '最後設定的印表機名稱（常含公司、部門或伺服器名稱），去識別化建議清除；開啟時會改用預設印表機',
        },
        remove: () => {
          for (const el of [...byName('PrinterName'), ...byName('PrinterSetup')]) el.parentNode?.removeChild(el);
          pkg.markDirty('settings.xml');
        },
      });
    }
    items.forEach((el, i) => {
      const name = el.getAttributeNS(CONFIG, 'name') ?? '';
      if (name === 'PrinterName' || name === 'PrinterSetup') return;
      const value = el.textContent ?? '';
      const hit = findHits(value, compiled)[0];
      if (!hit) return;
      candidates.push({
        finding: {
          id: `settings.xml#item:${i}`,
          kind: 'metadata',
          location: 'property',
          matchText: hit.text,
          context: { before: `${name} = `, match: value.length > 80 ? `${value.slice(0, 77)}…` : value, after: '' },
          where: `文件設定：${name}`,
          part: 'settings.xml',
          confidence: 'low',
          removable: false,
          defaultSelected: false,
          note: '文件的檢視或列印設定，畫面上看不到；若需移除請在 LibreOffice 中調整對應設定後另存',
        },
      });
    });
  }

  // ---- signatures ----
  if (pkg.paths.some((p) => /^META-INF\/(documentsignatures|macrosignatures|packagesignatures)\.xml$/.test(p))) {
    warnings.push('文件有數位簽章；清除任何內容後簽章都會失效，需要時請重新簽署。');
  }
  return { candidates, warnings };
}

