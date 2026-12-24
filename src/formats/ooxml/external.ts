import type { Candidate } from '../../core/candidates';
import { findHits, type CompiledRules } from '../../core/matcher';
import type { OoxmlPackage } from './package';

const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const TEMPLATE_REL = /\/attachedTemplate$/;

const decodeTarget = (t: string) => {
  try {
    return decodeURIComponent(t);
  } catch {
    return t;
  }
};

/**
 * Relationships that point outside the file:
 *  - Word's attached template (`w:attachedTemplate`), whose path usually holds the author's Windows user name or a
 *    company file server (`C:\Users\jdoe\…\Normal.dotm`, `\\corp\templates\…`). Identity information: removed with
 *    its relationship; Word then uses Normal.
 *  - any other external target (hyperlink, linked workbook, linked image) whose address contains a keyword:
 *    reported only, because rewriting a link or a formula's source changes what the document does.
 */
export function scanExternalTargets(pkg: OoxmlPackage, compiled: CompiledRules): Candidate[] {
  const out: Candidate[] = [];
  for (const relsPath of pkg.paths.filter((p) => p.endsWith('.rels')).sort()) {
    const source = relsPath === '_rels/.rels' ? '' : relsPath.replace(/_rels\/([^/]+)\.rels$/, '$1');
    for (const r of pkg.rels(source)) {
      if (!r.external || !r.target) continue;
      const shown = decodeTarget(r.target);
      const hit = findHits(shown, compiled)[0];
      if (TEMPLATE_REL.test(r.type) && source) {
        out.push({
          finding: {
            id: `${source}#template:${r.id}`,
            kind: 'metadata',
            location: 'property',
            matchText: hit ? hit.text : shown,
            context: { before: '範本：', match: shown, after: '' },
            where: '文件範本路徑',
            part: source,
            confidence: hit ? 'high' : 'medium',
            removable: true,
            defaultSelected: true,
            note: '附加範本的完整路徑，常含 Windows 使用者名稱或公司檔案伺服器名稱，去識別化建議清除；Word 會改用 Normal 範本',
          },
          remove: () => {
            const doc = pkg.xml(source);
            if (doc) {
              for (const el of Array.from(doc.getElementsByTagName('*'))) {
                if (el.localName === 'attachedTemplate' && el.getAttributeNS(R_NS, 'id') === r.id) el.parentNode?.removeChild(el);
              }
              pkg.markDirty(source);
            }
            pkg.removeRel(source, r.id);
          },
        });
        continue;
      }
      if (!hit) continue;
      out.push({
        finding: {
          id: `${relsPath}#external:${r.id}`,
          kind: 'text',
          location: 'other',
          matchText: hit.text,
          context: { before: '外部連結：', match: shown.length > 120 ? `${shown.slice(0, 117)}…` : shown, after: '' },
          where: `外部連結（${source || '套件'}）`,
          part: relsPath,
          confidence: 'medium',
          removable: false,
          defaultSelected: false,
          note: '超連結、連結的活頁簿或圖片的位址含有字眼。改寫位址會改變文件的行為，請在 Office 中編輯或移除該連結',
        },
      });
    }
  }
  return out;
}
