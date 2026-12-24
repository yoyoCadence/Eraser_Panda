import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { beforeAll, describe, expect, it } from 'vitest';
import { detectFormat } from '../src/core/fileType';
import { compileRules } from '../src/core/matcher';
import { DEFAULT_RULES } from '../src/core/rules';
import type { FormatHandler, ScanContext } from '../src/core/types';
import { odpHandler, odsHandler, odtHandler } from '../src/formats/odf/handler';
import { rawScan } from '../src/verify/raw';

const ctx: ScanContext = { rules: [...DEFAULT_RULES] };
const compiled = compileRules(ctx.rules);
const load = (name: string) => new Uint8Array(readFileSync(`tests/fixtures/${name}`));
const parts = (bytes: Uint8Array) => unzipSync(bytes);
const part = (bytes: Uint8Array, path: string) => {
  const p = parts(bytes)[path];
  return p ? strFromU8(p) : undefined;
};

async function cleanAll(h: FormatHandler, bytes: Uint8Array) {
  const scan = await h.scan(bytes, ctx);
  const ids = new Set(scan.findings.filter((f) => f.removable).map((f) => f.id));
  const out = await h.apply(bytes, ctx, ids);
  return { scan, out, rescan: await h.scan(out, ctx) };
}

/** Local-file-header order and compression method, straight from the zip bytes. */
function zipEntries(bytes: Uint8Array): Array<{ name: string; method: number }> {
  const out: Array<{ name: string; method: number }> = [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let i = 0;
  while (i + 30 <= bytes.length && dv.getUint32(i, true) === 0x04034b50) {
    const method = dv.getUint16(i + 8, true);
    const size = dv.getUint32(i + 18, true);
    const nameLen = dv.getUint16(i + 26, true);
    const extra = dv.getUint16(i + 28, true);
    out.push({ name: new TextDecoder().decode(bytes.subarray(i + 30, i + 30 + nameLen)), method });
    i += 30 + nameLen + extra + size;
  }
  return out;
}

let soffice = false;
beforeAll(() => {
  try {
    execFileSync('soffice', ['--version'], { stdio: 'ignore', timeout: 30000 });
    soffice = true;
  } catch {
    soffice = false;
  }
  mkdirSync('tests/output', { recursive: true });
});

/** LibreOffice can still open the cleaned file (converting it proves it parses). */
function assertOpens(bytes: Uint8Array, ext: string) {
  if (!soffice) return;
  const dir = mkdtempSync(join(tmpdir(), 'odf-'));
  try {
    writeFileSync(join(dir, `in.${ext}`), bytes);
    execFileSync('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', dir, join(dir, `in.${ext}`)], { stdio: 'pipe', timeout: 120000 });
    expect(readFileSync(join(dir, 'in.pdf')).length).toBeGreaterThan(500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe.each([
  ['sample.odt', odtHandler, 'odt'],
  ['sample.ods', odsHandler, 'ods'],
  ['sample.odp', odpHandler, 'odp'],
] as const)('%s', (name, handler, ext) => {
  it('is detected by its mimetype entry, whatever the extension says', () => {
    expect(detectFormat(name, load(name))).toEqual({ ok: true, format: ext });
  });

  it('finding ids are unique and stable across scans', async () => {
    const a = await handler.scan(load(name), ctx);
    const b = await handler.scan(load(name), ctx);
    const ids = a.findings.map((f) => f.id);
    expect(ids.length).toBeGreaterThan(5);
    expect(new Set(ids).size).toBe(ids.length);
    expect(b.findings.map((f) => f.id)).toEqual(ids);
  });

  it('leaves nothing removable behind, and no hit in the raw parts except report-only ones', async () => {
    const { rescan, out } = await cleanAll(handler, load(name));
    expect(rescan.findings.filter((f) => f.removable)).toEqual([]);
    const reportOnly = new Set(rescan.findings.map((f) => f.matchText.toLowerCase()));
    const raw = rawScan(ext, out, compiled).filter((h) => ![...reportOnly].some((t) => t.includes(h.text.toLowerCase())));
    expect(raw).toEqual([]);
    writeFileSync(`tests/output/clean.${ext}`, out);
    assertOpens(out, ext);
  }, 180000);

  it('keeps every part byte-identical when nothing is selected', async () => {
    const input = load(name);
    const out = await handler.apply(input, ctx, new Set());
    const a = parts(input);
    const b = parts(out);
    expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
    for (const k of Object.keys(a)) expect(b[k], k).toEqual(a[k]);
  });

  it('writes mimetype first and uncompressed, and keeps the manifest in step with removed parts', async () => {
    const { out } = await cleanAll(handler, load(name));
    const entries = zipEntries(out);
    expect(entries[0]).toEqual({ name: 'mimetype', method: 0 });
    const p = parts(out);
    expect(p['Thumbnails/thumbnail.png']).toBeUndefined();
    const manifest = strFromU8(p['META-INF/manifest.xml']!);
    expect(manifest).not.toMatch(/thumbnail\.png/);
    for (const m of manifest.matchAll(/manifest:full-path="([^"]+)"/g)) {
      const path = m[1]!;
      if (path === '/' || path.endsWith('/')) continue;
      expect(p[path], `manifest lists ${path}`).toBeDefined();
    }
  });

  it('cleans the metadata: labels and identity go, unrelated properties stay', async () => {
    const { out } = await cleanAll(handler, load(name));
    const meta = part(out, 'meta.xml')!;
    expect(meta).not.toMatch(/MSIP_Label|Classification|Restricted|Jane Doe|ACME Corp/);
    expect(meta).toMatch(/meta:name="Project"/);
    expect(meta).toMatch(/Apollo/);
  });
});

describe('odt specifics', () => {
  it('finds labels in every hiding place', async () => {
    const { findings } = await odtHandler.scan(load('sample.odt'), ctx);
    const by = (loc: string) => findings.filter((f) => f.location === loc && f.kind !== 'image').map((f) => f.matchText);
    expect(by('header')).toEqual(['Confidential']);
    expect(by('watermark')).toEqual(['CONFIDENTIAL']);
    expect(by('footer')).toEqual(['Restricted', 'Internal Use Only']);
    expect(by('textbox')).toEqual(['Internal Only']);
    expect(by('comment')).toEqual(['Do not distribute']);
    expect(findings.find((f) => f.matchText === 'Sensitive')?.note).toMatch(/修訂/);
    expect(findings.find((f) => f.matchText === 'STRICTLY CONFIDENTIAL')?.confidence).toBe('high');
    expect(findings.some((f) => /Secretary/.test(f.matchText))).toBe(false);
    expect(findings.find((f) => f.id.endsWith('#people'))?.matchText).toMatch(/Reviewer/);
  });

  it('removes the watermark shape, cuts text and keeps unrelated text', async () => {
    const { out } = await cleanAll(odtHandler, load('sample.odt'));
    const styles = part(out, 'styles.xml')!;
    expect(styles).not.toMatch(/PowerPlusWaterMarkObject|CONFIDENTIAL|Restricted|Internal Use Only/);
    expect(styles).toMatch(/ACME/);
    const content = part(out, 'content.xml')!;
    expect(content).toMatch(/The Secretary approved the budget\./);
    expect(content).not.toMatch(/Top Secret|Sensitive|公司機密|Reviewer/);
    expect(content).toMatch(/This document contains information about the plan\./);
  });

  it('touches only the parts that changed', async () => {
    const input = load('sample.odt');
    const scan = await odtHandler.scan(input, ctx);
    const header = scan.findings.find((f) => f.location === 'header')!;
    const out = await odtHandler.apply(input, ctx, new Set([header.id]));
    const a = parts(input);
    const b = parts(out);
    for (const k of Object.keys(a)) if (k !== 'styles.xml') expect(b[k], k).toEqual(a[k]);
    expect(strFromU8(b['styles.xml']!)).not.toMatch(/ACME Confidential/);
  });
});

describe('logo pictures', () => {
  it.each([
    ['sample.odt', odtHandler, '頁首'],
    ['sample.ods', odsHandler, '共 2 處'],
    ['sample.odp', odpHandler, '共 2 處'],
  ] as const)('%s: finds the logo and removes every use and the picture file', async (name, handler, where) => {
    const input = load(name);
    const { scan, out } = await cleanAll(handler, input);
    const logos = scan.findings.filter((f) => f.id.endsWith('#logo'));
    expect(logos).toHaveLength(1);
    expect(logos[0]!.where).toContain(where);
    expect(logos[0]!.thumbnail).toMatch(/^data:image\/png/);
    const media = logos[0]!.part!;
    const p = parts(out);
    expect(p[media]).toBeUndefined();
    for (const k of ['content.xml', 'styles.xml', 'META-INF/manifest.xml']) expect(strFromU8(p[k]!), k).not.toContain(media);
  });

  it('one finding removes every use of the picture, a plain body copy included', async () => {
    const input = load('sample.odt');
    const z = parts(input);
    const logo = (await odtHandler.scan(input, ctx)).findings.find((f) => f.id.endsWith('#logo'))!.part!;
    // the same picture also placed in the body, where it is not a logo candidate by itself
    z['content.xml'] = strToU8(
      strFromU8(z['content.xml']!).replace(
        '</office:text>',
        `<text:p><draw:frame draw:name="Again"><draw:image xlink:href="${logo}" xlink:type="simple"/></draw:frame></text:p></office:text>`,
      ),
    );
    const doc = zipSync(z);
    const scan = await odtHandler.scan(doc, ctx);
    const f = scan.findings.find((x) => x.id.endsWith('#logo'))!;
    expect(f.where).toContain('共 2 處');
    const out = await odtHandler.apply(doc, ctx, new Set([f.id]));
    expect(parts(out)[logo]).toBeUndefined();
    expect(strFromU8(parts(out)['content.xml']!)).not.toContain(logo);
  });

  it('keeps the picture file while something else still refers to it', async () => {
    const z = parts(load('sample.odt'));
    const logo = (await odtHandler.scan(load('sample.odt'), ctx)).findings.find((f) => f.id.endsWith('#logo'))!.part!;
    z['styles.xml'] = strToU8(strFromU8(z['styles.xml']!).replace('<office:styles>', `<office:styles><draw:fill-image draw:name="Bg" xlink:href="${logo}" xlink:type="simple"/>`));
    const doc = zipSync(z);
    const f = (await odtHandler.scan(doc, ctx)).findings.find((x) => x.id.endsWith('#logo'))!;
    const out = await odtHandler.apply(doc, ctx, new Set([f.id]));
    expect(parts(out)[logo]).toEqual(parts(doc)[logo]);
    expect(strFromU8(parts(out)['styles.xml']!)).not.toMatch(/draw:name="Image2"/);
  });

  it('matches a logo sample even where the heuristics would not flag it', async () => {
    const { logoHash, pngDecode } = await import('../src/core/image');
    const photo = logoHash(pngDecode(new Uint8Array(readFileSync('tests/fixtures/photo.png')))!);
    const { findings } = await odtHandler.scan(load('sample.odt'), { ...ctx, logoHashes: [photo] });
    expect(findings.filter((f) => f.matchText === 'Logo（符合樣本）')).toHaveLength(1);
  });
});

describe('ods specifics', () => {
  it('reports sheet names and formulas without changing them', async () => {
    const { findings } = await odsHandler.scan(load('sample.ods'), ctx);
    const sheet = findings.find((f) => f.location === 'sheetName');
    expect(sheet?.matchText).toBe('Secret Data');
    expect(sheet?.removable).toBe(false);
    const formula = findings.filter((f) => f.location === 'formula');
    expect(formula.map((f) => [f.where, f.matchText, f.removable])).toEqual([['Data!C1', 'Internal Use Only', false]]);
    expect(findings.find((f) => f.matchText === 'Highly Sensitive')?.where).toBe('Data!B2');
    const { out } = await cleanAll(odsHandler, load('sample.ods'));
    const content = part(out, 'content.xml')!;
    expect(content).toMatch(/table:name="Secret Data"/);
    expect(content).toMatch(/table:formula="of:=IF\(\[\.A2\]&gt;0;&quot;Internal Use Only&quot;/);
  });
});

describe('odp specifics', () => {
  it('cleans the chart object and drops its stale rendered picture', async () => {
    const input = load('sample.odp');
    expect(parts(input)['ObjectReplacements/Object 1']).toBeDefined();
    const { scan, out } = await cleanAll(odpHandler, input);
    expect(scan.findings.filter((f) => f.location === 'chart').map((f) => f.matchText)).toEqual(['Secret', 'Confidential']);
    expect(scan.findings.filter((f) => f.location === 'notes').map((f) => f.matchText)).toEqual(['Internal only', 'do not distribute']);
    const p = parts(out);
    expect(p['ObjectReplacements/Object 1']).toBeUndefined();
    expect(strFromU8(p['content.xml']!)).not.toMatch(/ObjectReplacements/);
    expect(strFromU8(p['META-INF/manifest.xml']!)).not.toMatch(/ObjectReplacements/);
    expect(strFromU8(p['Object 1/content.xml']!)).not.toMatch(/Secret|Confidential/);
  });

  it('keeps the rendered picture when the chart was left alone', async () => {
    const input = load('sample.odp');
    const scan = await odpHandler.scan(input, ctx);
    const ids = new Set(scan.findings.filter((f) => f.removable && f.location !== 'chart').map((f) => f.id));
    const out = await odpHandler.apply(input, ctx, ids);
    expect(parts(out)['ObjectReplacements/Object 1']).toEqual(parts(input)['ObjectReplacements/Object 1']);
  });
});

/** sample.odt with a saved older version (File → Versions) and a named office printer, as LibreOffice stores them. */
function withVersionAndPrinter(): Uint8Array {
  const p = parts(load('sample.odt'));
  p['Versions/Version1'] = load('sample.odt');
  p['VersionList.xml'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8"?><VL:version-list xmlns:VL="http://openoffice.org/2001/versions" xmlns:dc="http://purl.org/dc/elements/1.1/">' +
      '<VL:version-entry VL:title="Version1" VL:comment="draft" VL:creator="Jane Doe" dc:creator="Jane Doe" VL:date-time="2026-12-01T10:00:00"/></VL:version-list>',
  );
  p['META-INF/manifest.xml'] = strToU8(
    strFromU8(p['META-INF/manifest.xml']!).replace('</manifest:manifest>', ' <manifest:file-entry manifest:full-path="Versions/Version1" manifest:media-type=""/>\n</manifest:manifest>'),
  );
  p['settings.xml'] = strToU8(strFromU8(p['settings.xml']!).replace(/>Generic Printer</, '>\\\\ACME-FS01\\Finance-3F<'));
  return zipSync(p);
}

describe('saved versions and printer settings', () => {
  it('finds the saved versions and the printer, and removes them with their manifest entries', async () => {
    const compiled = compileRules(ctx.rules);
    const input = withVersionAndPrinter();
    expect(rawScan('odt', input, compiled).some((h) => h.where.startsWith('Versions/Version1!'))).toBe(true);
    const { scan, out, rescan } = await cleanAll(odtHandler, input);
    const versions = scan.findings.find((f) => f.id === 'Versions/#versions')!;
    expect(versions.matchText).toBe('已儲存的舊版本（1 個）');
    expect(scan.findings.find((f) => f.id === 'settings.xml#identity:printer')?.matchText).toBe('\\\\ACME-FS01\\Finance-3F');
    expect(rescan.findings.filter((f) => f.removable)).toEqual([]);
    const p = parts(out);
    expect(Object.keys(p).filter((k) => k.startsWith('Versions/') || k === 'VersionList.xml')).toEqual([]);
    expect(strFromU8(p['META-INF/manifest.xml']!)).not.toMatch(/Versions/);
    const settings = strFromU8(p['settings.xml']!);
    expect(settings).not.toMatch(/ACME-FS01|PrinterName|PrinterSetup/);
    expect(settings).toMatch(/PrinterIndependentLayout/); // other settings stay
    expect(rawScan('odt', out, compiled)).toEqual([]);
    assertOpens(out, 'odt');
  }, 180000);

  it('does not flag the neutral printer LibreOffice writes by default', async () => {
    const { findings } = await odtHandler.scan(load('sample.odt'), ctx);
    expect(findings.some((f) => f.id === 'settings.xml#identity:printer')).toBe(false);
    expect(findings.some((f) => f.id === 'Versions/#versions')).toBe(false);
  });

  it('warns that a signed document loses its signature', async () => {
    const p = parts(load('sample.odt'));
    p['META-INF/documentsignatures.xml'] = strToU8('<document-signatures xmlns="urn:oasis:names:tc:opendocument:xmlns:digitalsignature:1.0"/>');
    const { warnings } = await odtHandler.scan(zipSync(p), ctx);
    expect(warnings.join()).toMatch(/數位簽章/);
  });
});

describe('detection', () => {
  it('refuses an encrypted OpenDocument file', () => {
    const p = parts(load('sample.odt'));
    p['META-INF/manifest.xml'] = strToU8(
      strFromU8(p['META-INF/manifest.xml']!).replace(
        'manifest:full-path="content.xml"',
        'manifest:full-path="content.xml"><manifest:encryption-data manifest:checksum-type="SHA1/1K" manifest:checksum="x"/></manifest:file-entry><manifest:file-entry manifest:media-type="" manifest:full-path="dummy.xml"',
      ),
    );
    const r = detectFormat('x.odt', zipSync(p));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('encrypted-office');
  });

  it('treats a template (.ott) like the document kind', () => {
    const p = parts(load('sample.odt'));
    p['mimetype'] = strToU8('application/vnd.oasis.opendocument.text-template');
    expect(detectFormat('x.odt', zipSync(p))).toEqual({ ok: true, format: 'odt' });
  });

  it('rejects a zip whose mimetype is some other OpenDocument kind', () => {
    const p = parts(load('sample.odt'));
    p['mimetype'] = strToU8('application/vnd.oasis.opendocument.graphics');
    expect(detectFormat('x.odt', zipSync(p)).ok).toBe(false);
  });
});
