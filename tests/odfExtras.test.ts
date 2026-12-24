import { readFileSync } from 'node:fs';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { compileRules } from '../src/core/matcher';
import { DEFAULT_RULES } from '../src/core/rules';
import type { FormatHandler, ScanContext } from '../src/core/types';
import { odpHandler, odtHandler } from '../src/formats/odf/handler';
import { rawScan } from '../src/verify/raw';

const ctx: ScanContext = { rules: [...DEFAULT_RULES] };
const load = (name: string) => new Uint8Array(readFileSync(`tests/fixtures/${name}`));
const part = (bytes: Uint8Array, path: string) => strFromU8(unzipSync(bytes)[path]!);

async function cleanAll(h: FormatHandler, bytes: Uint8Array, c: ScanContext = ctx) {
  const scan = await h.scan(bytes, c);
  const ids = new Set(scan.findings.filter((f) => f.removable).map((f) => f.id));
  return { scan, out: await h.apply(bytes, c, ids) };
}

describe('Impress footers, comments, slide names, links and the template path', () => {
  it('finds them and cleans what can be cleaned', async () => {
    const { scan, out } = await cleanAll(odpHandler, load('extras.odp'));
    const where = (w: string) => scan.findings.filter((f) => f.where.includes(w));
    expect(where('投影片頁尾')[0]?.location).toBe('footer');
    expect(where('投影片日期欄位')).toHaveLength(1);
    expect(where('第 1 張投影片的名稱')[0]?.removable).toBe(true);
    const link = where('連結位址')[0]!;
    expect(link.removable).toBe(false);
    expect(scan.findings.find((f) => f.id === 'authors#people')?.matchText).toBe('Jane Doe');
    const template = scan.findings.find((f) => f.id === 'meta.xml#template')!;
    expect(template.matchText).toContain('jdoe');
    expect(template.confidence).toBe('high'); // the title says Confidential

    const content = part(out, 'content.xml');
    expect(content).not.toMatch(/Confidential ACME footer|Secret date|Secret Roadmap|Jane Doe/);
    expect(content).toContain('https://intranet.acme/secret-project'); // report only
    expect(content).toContain('<officeooo:annotation'); // the comment itself stays
    expect(part(out, 'meta.xml')).not.toContain('meta:template');
  });

  it('files the slide comment text as a comment, not as slide text', async () => {
    const z = unzipSync(load('extras.odp'));
    z['content.xml'] = strToU8(strFromU8(z['content.xml']!).replace('Looks fine', 'Confidential remark'));
    const { findings } = await odpHandler.scan(zipSync(z), ctx);
    expect(findings.find((f) => f.matchText === 'Confidential')?.where).toBe('第 1 張投影片的註解');
  });

  it('leaves slide names alone when a custom show points at them', async () => {
    const z = unzipSync(load('extras.odp'));
    z['content.xml'] = strToU8(
      strFromU8(z['content.xml']!).replace('</office:presentation>', '<presentation:settings><presentation:show presentation:name="Short" presentation:pages="Secret Roadmap"/></presentation:settings></office:presentation>'),
    );
    const { findings } = await odpHandler.scan(zipSync(z), ctx);
    const name = findings.find((f) => f.where.includes('投影片的名稱'))!;
    expect(name.removable).toBe(false);
  });
});

describe('Writer fields that keep their text in attributes', () => {
  it('cuts the conditional and hidden texts too', async () => {
    const { scan, out } = await cleanAll(odtHandler, load('extras.odt'));
    expect(scan.findings.filter((f) => f.where.includes('條件文字欄位')).length).toBeGreaterThanOrEqual(2);
    expect(scan.findings.some((f) => f.where.includes('隱藏文字欄位'))).toBe(true);
    const content = part(out, 'content.xml');
    expect(content).not.toMatch(/Confidential|Secret/);
    expect(content).toContain('text:string-value-if-true=');
  });
});

it.each([
  ['extras.odt', odtHandler, 'odt'],
  ['extras.odp', odpHandler, 'odp'],
] as const)('%s: no hit left in the raw parts except report-only ones', async (name, handler, ext) => {
  const { out } = await cleanAll(handler, load(name));
  const rescan = await handler.scan(out, ctx);
  expect(rescan.findings.filter((f) => f.removable)).toEqual([]);
  const reportOnly = rescan.findings.map((f) => `${f.matchText} ${f.context?.match ?? ""}`.toLowerCase());
  const raw = rawScan(ext, out, compileRules(ctx.rules)).filter((h) => !reportOnly.some((t) => t.includes(h.text.toLowerCase())));
  expect(raw).toEqual([]);
});

describe('robustness', () => {
  it('scans and cleans despite an empty settings part and a broken embedded object', async () => {
    const z = unzipSync(load('sample.odt'));
    z['Configurations2/accelerator/current.xml'] = new Uint8Array(0);
    z['Object 9/content.xml'] = strToU8('<office:document-content');
    const doc = zipSync(z);
    const scan = await odtHandler.scan(doc, ctx);
    expect(scan.warnings.some((w) => w.includes('Object 9/content.xml'))).toBe(true);
    const logo = scan.findings.find((f) => f.id.endsWith('#logo'))!;
    const out = await odtHandler.apply(doc, ctx, new Set([logo.id]));
    expect(unzipSync(out)[logo.part!]).toBeUndefined();
  });

  it('removes the other picture of a frame that holds the logo twice', async () => {
    const input = load('sample.odt');
    const z = unzipSync(input);
    const logo = (await odtHandler.scan(input, ctx)).findings.find((f) => f.id.endsWith('#logo'))!.part!;
    // LibreOffice stores an SVG logo with a PNG fallback in the same frame
    z['Pictures/copy.svg'] = strToU8('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>');
    z['styles.xml'] = strToU8(strFromU8(z['styles.xml']!).replace(new RegExp(`(<draw:image[^>]*xlink:href="${logo}"[^>]*/>)`), '<draw:image xlink:href="Pictures/copy.svg" xlink:type="simple"/>$1'));
    const doc = zipSync(z);
    expect(part(doc, 'styles.xml')).toContain('Pictures/copy.svg');
    const f = (await odtHandler.scan(doc, ctx)).findings.find((x) => x.part === logo)!;
    const out = await odtHandler.apply(doc, ctx, new Set([f.id]));
    expect(unzipSync(out)['Pictures/copy.svg']).toBeUndefined();
    expect(unzipSync(out)[logo]).toBeUndefined();
  });

  it('describes a picture in a Writer table as body text, not as a sheet', async () => {
    const { logoHash, pngEncode } = await import('../src/core/image');
    // a picture of its own, so it is not grouped with the pictures already in the document
    const pixels = { w: 32, h: 16, data: new Uint8ClampedArray(32 * 16 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 37) % 256)) };
    const photo = pngEncode(pixels);
    const z = unzipSync(load('sample.odt'));
    z['Pictures/photo.png'] = new Uint8Array(photo);
    z['content.xml'] = strToU8(
      strFromU8(z['content.xml']!).replace(
        '</office:text>',
        '<table:table table:name="Table1"><table:table-row><table:table-cell><text:p><draw:frame draw:name="T"><draw:image xlink:href="Pictures/photo.png" xlink:type="simple"/></draw:frame></text:p></table:table-cell></table:table-row></table:table></office:text>',
      ),
    );
    const { findings } = await odtHandler.scan(zipSync(z), { ...ctx, logoHashes: [logoHash(pixels)] });
    const f = findings.find((x) => x.part === 'Pictures/photo.png')!;
    expect(f.where).toBe('內文');
    expect(f.page).toBeUndefined();
  });
});
