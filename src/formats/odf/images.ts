import type { Candidate } from '../../core/candidates';
import { sameLogo } from '../../core/image';
import type { LocationKind, ScanContext } from '../../core/types';
import { contentKey, describeMedia } from '../ooxml/images';
import type { OdfFormat } from './collect';
import { ODF, type OdfPackage } from './package';

interface Use {
  part: string;
  /** the draw:frame (or its enclosing group / anchor) to delete */
  frame: Element;
  location: LocationKind;
  where: string;
  page?: number;
  /** a placement that repeats on every page: page header / footer, presentation master */
  strong: boolean;
  /** pages / sheets this use belongs to (for the "repeated" heuristic) */
  place: string;
}

function ancestor(el: Element, ns: string, local: string): Element | null {
  for (let p = el.parentElement; p; p = p.parentElement) if (p.namespaceURI === ns && p.localName === local) return p;
  return null;
}

/** Where a picture frame sits, for logo scoring. */
function roleOf(frame: Element, part: string, format: OdfFormat, pages: Map<Element, number>): Omit<Use, 'frame' | 'part'> | null {
  for (let p = frame.parentElement; p; p = p.parentElement) {
    if (p.namespaceURI === ODF.style && /^(header|header-left|header-first)$/.test(p.localName)) return { location: 'header', where: '頁首', strong: true, place: 'header' };
    if (p.namespaceURI === ODF.style && /^(footer|footer-left|footer-first)$/.test(p.localName)) return { location: 'footer', where: '頁尾', strong: true, place: 'footer' };
    if (p.namespaceURI === ODF.presentation && p.localName === 'notes') return null;
    if (p.namespaceURI === ODF.style && p.localName === 'master-page') {
      const name = p.getAttributeNS(ODF.style, 'name') ?? '';
      return { location: 'master', where: format === 'odp' ? '投影片母片' : '頁面樣式', strong: format === 'odp', place: `master:${name}` };
    }
    if (p.namespaceURI === ODF.draw && p.localName === 'page') {
      const n = pages.get(p);
      return { location: 'body', where: n ? `第 ${n} 張投影片` : '投影片', page: n, strong: false, place: `page:${n ?? '?'}` };
    }
    if (format === 'ods' && p.namespaceURI === ODF.table && p.localName === 'table' && p.parentElement?.namespaceURI === ODF.office) {
      const n = pages.get(p);
      return { location: 'body', where: `工作表「${p.getAttributeNS(ODF.table, 'name') ?? ''}」`, page: n, strong: false, place: `sheet:${n ?? '?'}` };
    }
  }
  if (part === 'content.xml') return { location: 'body', where: '內文', strong: false, place: 'body' };
  return null;
}

/**
 * Logo candidates in an OpenDocument package, grouped by picture content (one finding removes every use):
 * pictures in page headers / footers and on presentation masters, pictures repeated on 2+ slides or sheets, and any
 * picture matching an uploaded logo sample. The picture file goes too once nothing refers to it any more.
 */
export async function scanOdfImages(pkg: OdfPackage, format: OdfFormat, ctx: ScanContext): Promise<Candidate[]> {
  const uses = new Map<string, Use[]>();
  for (const part of ['styles.xml', 'content.xml']) {
    const doc = pkg.tryXml(part);
    if (!doc) continue;
    const pages = new Map<Element, number>();
    Array.from(doc.getElementsByTagNameNS(ODF.draw, 'page')).forEach((p, i) => pages.set(p, i + 1));
    Array.from(doc.getElementsByTagNameNS(ODF.table, 'table'))
      .filter((t) => t.parentElement?.namespaceURI === ODF.office)
      .forEach((t, i) => pages.set(t, i + 1));
    for (const img of Array.from(doc.getElementsByTagNameNS(ODF.draw, 'image'))) {
      const href = (img.getAttributeNS(ODF.xlink, 'href') ?? '').replace(/^\.\//, '');
      if (!href.startsWith('Pictures/') || !pkg.has(href)) continue;
      const frame = ancestor(img, ODF.draw, 'frame');
      // a frame holding an embedded object shows this picture only as the object's fallback rendering
      if (!frame || frame.getElementsByTagNameNS(ODF.draw, 'object').length) continue;
      const role = roleOf(frame, part, format, pages);
      if (!role) continue;
      uses.set(href, [...(uses.get(href) ?? []), { ...role, part, frame }]);
    }
  }

  // same picture stored under several names counts as one
  const groups = new Map<string, { media: string[]; uses: Use[] }>();
  for (const [media, list] of uses) {
    const key = contentKey(pkg.bytes(media)!);
    const g = groups.get(key) ?? { media: [], uses: [] };
    g.media.push(media);
    g.uses.push(...list);
    groups.set(key, g);
  }

  const out: Candidate[] = [];
  for (const { media: mediaList, uses: list } of groups.values()) {
    const media = mediaList.sort()[0]!;
    const strong = list.some((u) => u.strong);
    const places = new Set(list.map((u) => u.place));
    const repeated = places.size >= 2 && format !== 'odt';
    const info = await describeMedia(pkg.bytes(media), media, ctx);
    const sample = !!info.hash && !!ctx.logoHashes?.some((h) => sameLogo(h, info.hash!));
    if (!strong && !repeated && !sample) continue;
    const primary = list.find((u) => u.strong) ?? list[0]!;
    const reasons = [
      sample ? '與你上傳的 Logo 樣本相符' : '',
      strong ? (format === 'odp' ? '位於投影片母片（每張投影片都會出現）' : '位於頁首 / 頁尾') : '',
      repeated ? `在 ${places.size} 處重複使用` : '',
    ].filter(Boolean);
    const label = sample ? 'Logo（符合樣本）' : '可能是 Logo 的圖片';
    out.push({
      finding: {
        id: `${media}#logo`,
        kind: 'image',
        location: primary.location,
        matchText: label,
        context: { before: '', match: label, after: ` ${media.slice(media.lastIndexOf('/') + 1)}` },
        where: `${primary.where}${list.length > 1 ? `（共 ${list.length} 處）` : ''}`,
        page: primary.page,
        part: media,
        thumbnail: info.thumb,
        confidence: 'high',
        removable: true,
        defaultSelected: true,
        note: `${reasons.join('、')}；${list.length > 1 ? `將移除全部 ${list.length} 處` : '圖片將被移除'}`,
      },
      remove: () => {
        // a frame can hold the same logo twice (LibreOffice keeps an SVG with a PNG fallback): drop every picture in it
        const pictures = new Set(mediaList);
        for (const u of list) {
          for (const img of Array.from(u.frame.getElementsByTagNameNS(ODF.draw, 'image'))) {
            const href = (img.getAttributeNS(ODF.xlink, 'href') ?? '').replace(/^\.\//, '');
            if (href.startsWith('Pictures/')) pictures.add(href);
          }
          u.frame.parentNode?.removeChild(u.frame);
          pkg.markDirty(u.part);
        }
        for (const m of pictures) if (pkg.has(m) && !stillReferenced(pkg, m)) pkg.removePart(m);
      },
    });
  }
  return out;
}

/** Whether any XML part (root or embedded object) still refers to `path`. */
function stillReferenced(pkg: OdfPackage, path: string): boolean {
  for (const part of pkg.paths) {
    if (!part.endsWith('.xml') || part === 'META-INF/manifest.xml') continue;
    // a part that does not parse (an empty Configurations2 file, a broken object) is searched as raw text
    const doc = pkg.tryXml(part);
    const xml = doc ? new XMLSerializer().serializeToString(doc) : pkg.text(part) ?? '';
    if (xml.includes(`"${path}"`) || xml.includes(`"./${path}"`)) return true;
  }
  return false;
}
