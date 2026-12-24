import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import { parseXml, serializeXml } from '../ooxml/xml';

/** Namespace URIs used across OpenDocument parts (ODF 1.2 / 1.3). */
export const ODF = {
  office: 'urn:oasis:names:tc:opendocument:xmlns:office:1.0',
  text: 'urn:oasis:names:tc:opendocument:xmlns:text:1.0',
  table: 'urn:oasis:names:tc:opendocument:xmlns:table:1.0',
  draw: 'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0',
  style: 'urn:oasis:names:tc:opendocument:xmlns:style:1.0',
  presentation: 'urn:oasis:names:tc:opendocument:xmlns:presentation:1.0',
  meta: 'urn:oasis:names:tc:opendocument:xmlns:meta:1.0',
  dc: 'http://purl.org/dc/elements/1.1/',
  manifest: 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0',
  xlink: 'http://www.w3.org/1999/xlink',
  chart: 'urn:oasis:names:tc:opendocument:xmlns:chart:1.0',
  /** LibreOffice extensions: Impress writes slide comments as officeooo:annotation */
  officeooo: 'http://openoffice.org/2009/office',
} as const;

/** Fixed zip timestamp → byte-identical output for identical input (reproducible, testable). */
const ZIP_MTIME = new Date('2000-01-01T00:00:00Z');

/**
 * An OpenDocument package (odt / ods / odp) loaded in memory.
 *
 * Like the OOXML package, parts are parsed lazily and only parts marked dirty are re-serialised; every other part
 * keeps its original bytes. On save the `mimetype` entry is written first and uncompressed, as the ODF spec requires
 * (applications identify the format from those fixed first bytes).
 */
export class OdfPackage {
  private readonly files: Map<string, Uint8Array>;
  private readonly docs = new Map<string, { doc: Document; text: string }>();
  private readonly dirty = new Set<string>();

  constructor(bytes: Uint8Array) {
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipSync(bytes);
    } catch {
      throw new Error('檔案已損毀或不是有效的 OpenDocument 文件（ZIP 解壓失敗）。');
    }
    this.files = new Map(Object.entries(entries));
  }

  get paths(): string[] {
    return [...this.files.keys()];
  }

  has(path: string): boolean {
    return this.files.has(path);
  }

  bytes(path: string): Uint8Array | undefined {
    return this.files.get(path);
  }

  text(path: string): string | undefined {
    const b = this.files.get(path);
    return b ? strFromU8(b) : undefined;
  }

  xml(path: string): Document | undefined {
    const cached = this.docs.get(path);
    if (cached) return cached.doc;
    const text = this.text(path);
    if (text === undefined) return undefined;
    const doc = parseXml(text, path);
    this.docs.set(path, { doc, text });
    return doc;
  }

  /** Like `xml`, but undefined for a part that is missing or does not parse (a broken part is warned about once, by the text scan). */
  tryXml(path: string): Document | undefined {
    try {
      return this.xml(path);
    } catch {
      return undefined;
    }
  }

  markDirty(path: string): void {
    if (!this.docs.has(path)) throw new Error(`markDirty on unparsed part ${path}`);
    this.dirty.add(path);
  }

  /** The package's media type, from the `mimetype` entry (or the manifest's root entry). */
  mediaType(): string {
    const direct = this.text('mimetype')?.trim();
    if (direct) return direct;
    const manifest = this.xml('META-INF/manifest.xml');
    for (const el of Array.from(manifest?.getElementsByTagNameNS(ODF.manifest, 'file-entry') ?? [])) {
      if (el.getAttributeNS(ODF.manifest, 'full-path') === '/') return el.getAttributeNS(ODF.manifest, 'media-type') ?? '';
    }
    return '';
  }

  /** Delete a part and its manifest entry. */
  removePart(path: string): void {
    if (!this.files.has(path)) return;
    this.files.delete(path);
    this.docs.delete(path);
    this.dirty.delete(path);
    const manifestPath = 'META-INF/manifest.xml';
    const manifest = this.xml(manifestPath);
    if (!manifest) return;
    for (const el of Array.from(manifest.getElementsByTagNameNS(ODF.manifest, 'file-entry'))) {
      if (el.getAttributeNS(ODF.manifest, 'full-path') === path) {
        el.parentNode?.removeChild(el);
        this.markDirty(manifestPath);
      }
    }
  }

  save(): Uint8Array {
    const out: Zippable = {};
    const write = (path: string, data: Uint8Array) => {
      let bytes = data;
      if (this.dirty.has(path)) {
        const { doc, text } = this.docs.get(path)!;
        bytes = strToU8(serializeXml(doc, text, '\n'));
      }
      const stored = path === 'mimetype' || /\.(png|jpe?g|gif|svgz|wmf|emf|mp4|m4a|mp3|zip)$/i.test(path);
      out[path] = [bytes, { level: stored ? 0 : 6, mtime: ZIP_MTIME }];
    };
    // mimetype first (object key order is zip order)
    const mimetype = this.files.get('mimetype');
    if (mimetype) write('mimetype', mimetype);
    for (const [path, data] of this.files) if (path !== 'mimetype') write(path, data);
    return zipSync(out);
  }
}

/** ODF media types this tool handles, mapped to its format ids (templates included). */
export function odfFormatOf(mediaType: string): 'odt' | 'ods' | 'odp' | null {
  const m = /^application\/vnd\.oasis\.opendocument\.(text|spreadsheet|presentation)(-template)?$/.exec(mediaType.trim());
  if (!m) return null;
  return m[1] === 'text' ? 'odt' : m[1] === 'spreadsheet' ? 'ods' : 'odp';
}

/** An encrypted ODF package lists encryption data for its parts in the manifest. */
export function isEncryptedOdf(pkg: OdfPackage): boolean {
  const manifest = pkg.text('META-INF/manifest.xml') ?? '';
  return /encryption-data/.test(manifest);
}
