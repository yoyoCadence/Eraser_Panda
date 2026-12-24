import type { Candidate, TextUnit } from '../../core/candidates';
import { findHits, type CompiledRules } from '../../core/matcher';
import { CLASSIFICATION_NAME_RE } from '../ooxml/metadata';
import { ODF, type OdfPackage } from './package';

const MSIP_RE = /^MSIP_Label_([0-9a-f-]{36})_(\w+)$/i;
/** LibreOffice's own classification (TSCP / BAILS) stores its labels as user-defined properties named `urn:bails:…`. */
const BAILS_RE = /^urn:bails:/i;

const META_TEXT: Array<[string, string, string]> = [
  [ODF.dc, 'title', '標題'],
  [ODF.dc, 'subject', '主旨'],
  [ODF.meta, 'keyword', '關鍵字'],
  [ODF.dc, 'description', '註解/描述'],
];

const IDENTITY: Array<[string, string, string]> = [
  [ODF.meta, 'initial-creator', '作者'],
  [ODF.dc, 'creator', '上次修改者'],
  [ODF.meta, 'printed-by', '上次列印者'],
];

export interface OdfMetadataScan {
  units: TextUnit[];
  candidates: Candidate[];
}

/** Document properties (meta.xml), classification labels stored as custom properties, and the page-1 thumbnail. */
export function scanOdfMetadata(pkg: OdfPackage, compiled: CompiledRules, prefix = ''): OdfMetadataScan {
  const units: TextUnit[] = [];
  const candidates: Candidate[] = [];
  const path = `${prefix}meta.xml`;
  const doc = pkg.tryXml(path);
  const markDirty = () => pkg.markDirty(path);

  if (doc) {
    let i = 0;
    for (const [ns, local, label] of META_TEXT) {
      for (const el of Array.from(doc.getElementsByTagNameNS(ns, local))) {
        if (el.parentElement?.namespaceURI !== ODF.office) continue;
        const text = el.textContent ?? '';
        units.push({
          part: path,
          key: `${local}${i++}`,
          location: 'property',
          kind: 'metadata',
          where: `文件屬性：${label}`,
          segments: [{ text }],
          refs: [null],
          write: ([t]) => {
            if (t === undefined || t === text) return;
            el.textContent = t;
            markDirty();
          },
        });
      }
    }

    for (const [ns, local, label] of IDENTITY) {
      const el = Array.from(doc.getElementsByTagNameNS(ns, local)).find((e) => e.parentElement?.namespaceURI === ODF.office);
      const value = el?.textContent?.trim();
      if (!el || !value) continue;
      candidates.push({
        finding: {
          id: `${path}#identity:${local}`,
          kind: 'metadata',
          location: 'property',
          matchText: value,
          context: { before: `${label}：`, match: value, after: '' },
          where: `文件屬性：${label}`,
          part: path,
          confidence: 'medium',
          removable: true,
          defaultSelected: true,
          note: '身分資訊（作者），去識別化建議清除',
        },
        remove: () => {
          el.textContent = '';
          markDirty();
        },
      });
    }

    // ---- the template the document was made from: its path often holds the user name or a company share ----
    for (const tpl of Array.from(doc.getElementsByTagNameNS(ODF.meta, 'template'))) {
      const href = tpl.getAttributeNS(ODF.xlink, 'href') ?? '';
      const title = tpl.getAttributeNS(ODF.xlink, 'title') ?? '';
      const shown = [title, href].filter(Boolean).join(' — ');
      if (!shown) continue;
      const hit = findHits(href, compiled).length > 0 || findHits(title, compiled).length > 0;
      candidates.push({
        finding: {
          id: `${path}#template`,
          kind: 'metadata',
          location: 'property',
          matchText: shown,
          context: { before: '範本：', match: shown, after: '' },
          where: '文件屬性：範本',
          part: path,
          confidence: hit ? 'high' : 'medium',
          removable: true,
          defaultSelected: true,
          note: '建立文件時使用的範本路徑，常含使用者名稱或公司伺服器位置。清除後文件不再連結範本，內容不受影響。',
        },
        remove: () => {
          tpl.parentNode?.removeChild(tpl);
          markDirty();
        },
      });
    }

    // ---- user-defined properties (File → Properties → Custom Properties) ----
    const msip = new Map<string, Element[]>();
    for (const prop of Array.from(doc.getElementsByTagNameNS(ODF.meta, 'user-defined'))) {
      const name = prop.getAttributeNS(ODF.meta, 'name') ?? '';
      const value = prop.textContent ?? '';
      const m = MSIP_RE.exec(name);
      if (m) {
        const g = m[1]!.toLowerCase();
        if (!msip.has(g)) msip.set(g, []);
        msip.get(g)!.push(prop);
        continue;
      }
      // Office's Company / Manager properties arrive here when a .docx is saved as ODF
      const identity = /^(Company|Manager)$/i.test(name) ? (name.toLowerCase() === 'company' ? '公司' : '管理者') : '';
      if (identity && value.trim()) {
        candidates.push({
          finding: {
            id: `${path}#identity:${name}`,
            kind: 'metadata',
            location: 'property',
            matchText: value.trim(),
            context: { before: `${identity}：`, match: value.trim(), after: '' },
            where: `自訂屬性：${name}`,
            part: path,
            confidence: 'medium',
            removable: true,
            defaultSelected: true,
            note: '身分資訊（公司 / 管理者），去識別化建議清除',
          },
          remove: () => {
            prop.parentNode?.removeChild(prop);
            markDirty();
          },
        });
        continue;
      }
      const isLabel = CLASSIFICATION_NAME_RE.test(name) || BAILS_RE.test(name);
      const hit = findHits(name, compiled).length > 0 || findHits(value, compiled).length > 0;
      if (!isLabel && !hit) continue;
      candidates.push({
        finding: {
          id: `${path}#prop:${name}`,
          kind: 'metadata',
          location: isLabel ? 'label' : 'property',
          matchText: `${name} = ${value}`,
          context: { before: '自訂屬性 ', match: `${name} = ${value}`, after: '' },
          where: `自訂屬性：${name}`,
          part: path,
          confidence: 'high',
          removable: true,
          defaultSelected: true,
          note: isLabel ? '分級 / 敏感度屬性（屬性名稱即為標籤）' : undefined,
        },
        remove: () => {
          prop.parentNode?.removeChild(prop);
          markDirty();
        },
      });
    }
    for (const [guid, group] of msip) {
      const nameProp = group.find((p) => /_Name$/i.test(p.getAttributeNS(ODF.meta, 'name') ?? ''));
      const labelName = nameProp?.textContent?.trim();
      const text = labelName ? `敏感度標籤「${labelName}」` : `敏感度標籤 ${guid}`;
      candidates.push({
        finding: {
          id: `${path}#msip:${guid}`,
          kind: 'metadata',
          location: 'label',
          matchText: text,
          context: { before: 'Microsoft Purview ', match: text, after: `（${group.length} 個 MSIP_Label 屬性）` },
          where: '自訂屬性：MSIP_Label_*',
          part: path,
          confidence: 'high',
          removable: true,
          defaultSelected: true,
          note: 'Microsoft Purview / AIP 敏感度標籤 metadata（從 Office 檔轉存時保留下來的）',
        },
        remove: () => {
          for (const p of group) p.parentNode?.removeChild(p);
          markDirty();
        },
      });
    }
  }

  // ---- thumbnail: a rendered image of page 1 — shows labels and logos as pixels ----
  const thumb = `${prefix}Thumbnails/thumbnail.png`;
  if (!prefix && pkg.has(thumb)) {
    candidates.push({
      finding: {
        id: `${thumb}#thumbnail`,
        kind: 'image',
        location: 'property',
        matchText: '文件縮圖',
        context: { before: '', match: '文件縮圖', after: '（第一頁的預覽圖片）' },
        where: thumb,
        part: thumb,
        confidence: 'high',
        removable: true,
        defaultSelected: true,
        note: '縮圖是第一頁的截圖，可能以圖片形式保留標籤字眼與 Logo，建議移除（LibreOffice 下次儲存時會自動重建）',
      },
      remove: () => pkg.removePart(thumb),
    });
  }

  return { units, candidates };
}

/**
 * Names of comment and tracked-change authors: `dc:creator` (and LibreOffice's `meta:creator-initials`) inside
 * office:annotation (officeooo:annotation on Impress slides) and office:change-info. One finding per document; removal replaces every name with "Author".
 */
export function scanOdfAuthors(pkg: OdfPackage, parts: readonly string[]): Candidate[] {
  const names = new Set<string>();
  const edits: Array<() => void> = [];
  for (const path of parts) {
    const doc = pkg.tryXml(path);
    if (!doc) continue;
    for (const el of [...Array.from(doc.getElementsByTagNameNS(ODF.dc, 'creator')), ...Array.from(doc.getElementsByTagNameNS(ODF.meta, 'creator-initials'))]) {
      const owner = el.parentElement;
      const annotation = owner?.localName === 'annotation' && (owner.namespaceURI === ODF.office || owner.namespaceURI === ODF.officeooo);
      if (!owner || (!annotation && !(owner.namespaceURI === ODF.office && owner.localName === 'change-info'))) continue;
      const value = el.textContent ?? '';
      const replacement = el.localName === 'creator-initials' ? 'A' : 'Author';
      if (!value || value === replacement) continue;
      if (el.localName === 'creator') names.add(value);
      edits.push(() => {
        el.textContent = replacement;
        pkg.markDirty(path);
      });
    }
  }
  if (!names.size) return [];
  const list = [...names];
  const text = list.slice(0, 3).join('、') + (list.length > 3 ? ` 等 ${list.length} 人` : '');
  return [
    {
      finding: {
        id: 'authors#people',
        kind: 'metadata',
        location: 'property',
        matchText: text,
        context: { before: '註解 / 修訂作者：', match: text, after: '' },
        where: '註解 / 追蹤修訂作者',
        confidence: 'medium',
        removable: true,
        defaultSelected: true,
        note: '身分資訊：作者名稱將改為「Author」',
      },
      remove: () => edits.forEach((e) => e()),
    },
  ];
}
