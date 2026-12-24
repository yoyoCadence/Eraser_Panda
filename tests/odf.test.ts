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
    const by = (loc: string) => findings.filter((f) => f.location === loc).map((f) => f.matchText);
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
