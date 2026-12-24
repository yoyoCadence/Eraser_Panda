import { PDFDocument, PDFName } from 'pdf-lib';
import { describe, expect, it } from 'vitest';
import { cutName, dateStamp, outputFileName, scanFileName } from '../src/core/fileName';
import { DEFAULT_RULES } from '../src/core/rules';
import { sanitizeSettings } from '../src/core/settings';
import { pdfHandler } from '../src/formats/pdf/handler';
import { cleanDoc, initialSelection, scanWithName, unreviewedWarnings, type DocState } from '../src/ui/engine';

const rules = [...DEFAULT_RULES];

describe('labels in the file name', () => {
  it('are findings with stable ids', () => {
    const f = scanFileName('ACME_Confidential_Q3 plan (機密).pdf', rules);
    expect(f.map((x) => x.matchText)).toEqual(['Confidential', '機密']);
    expect(f[0]).toMatchObject({ id: 'filename#5-17', where: '檔案名稱', removable: true, defaultSelected: true });
    expect(scanFileName('Quarterly secretary notes.pdf', rules)).toEqual([]); // whole-word: "secretary" ≠ "secret"
    expect(scanFileName(undefined, rules)).toEqual([]);
  });

  it('are cut out of the output name with the separators tidied', () => {
    expect(cutName('ACME_Confidential_Q3', [[5, 17]])).toBe('ACME_Q3');
    expect(cutName('Confidential - Plan (機密)', [[0, 12], [21, 23]])).toBe('Plan');
    expect(cutName('Plan [Secret]', [[6, 12]])).toBe('Plan');
    // offsets are UTF-16: an emoji before the label must not shift the cut
    const emoji = '📄_Confidential_report';
    const hit = scanFileName(`${emoji}.pdf`, rules);
    expect(outputFileName(`${emoji}.pdf`, hit, new Set(hit.map((x) => x.id)), '')).toBe('📄_report.pdf');
    const name = 'ACME_Confidential_Q3.pdf';
    const f = scanFileName(name, rules);
    expect(outputFileName(name, f, new Set(f.map((x) => x.id)))).toBe('ACME_Q3_clean.pdf');
    expect(outputFileName(name, f, new Set(), '')).toBe(name); // kept as an exception, no suffix
    expect(outputFileName('機密.docx', scanFileName('機密.docx', rules), new Set(['filename#0-2']), '')).toBe('document.docx');
    expect(outputFileName('a.txt', [], new Set(), '_out/../x:')).toBe('a_out..x.txt'); // no path / reserved characters
  });

  it('the suffix setting is sanitised on import', () => {
    expect(sanitizeSettings({ outputSuffix: '_ok' }).outputSuffix).toBe('_ok');
    expect(sanitizeSettings({ outputSuffix: '../evil' }).outputSuffix).toBe('..evil');
    expect(sanitizeSettings({}).outputSuffix).toBe('_clean');
  });

  it('cleaning removes them from the name and verification checks the output name', async () => {
    const ctx = { rules };
    const name = 'Confidential_report.txt';
    const bytes = new TextEncoder().encode('Budget - Confidential\n');
    const result = await scanWithName('text', bytes, { ...ctx, fileName: name });
    expect(result.findings.map((f) => f.where)).toContain('檔案名稱');
    // classification labels are pre-selected for removal like everything else; they only carry the notice flag
    const selected = initialSelection(result);
    expect([...selected].sort()).toEqual(result.findings.filter((f) => f.removable).map((f) => f.id).sort());
    expect(result.findings.every((f) => f.requiresReview)).toBe(true);
    const doc: DocState = { key: 'k', name, size: bytes.length, status: 'ready', bytes, format: 'text', result, selected, regions: [] };
    const out = await cleanDoc(doc, ctx);
    expect(out.name).toBe('report_clean.txt');
    expect(out.residual).toBe(0);
    // keep the file-name label as an exception: it stays in the name, and is not counted as a residual
    const kept = await cleanDoc({ ...doc, selected: new Set([...doc.selected].filter((id) => !id.startsWith('filename#'))) }, ctx);
    expect(kept.name).toBe('Confidential_report_clean.txt');
    expect(kept.residual).toBe(0);
    expect(kept.report.kept.map((f) => f.where)).toContain('檔案名稱');
  });
});

describe('PDF page thumbnails', () => {
  it('are reported and removed together with their image data', async () => {
    const doc = await PDFDocument.create();
    const c = doc.context;
    for (let i = 0; i < 2; i++) {
      const page = doc.addPage([200, 200]);
      const thumb = c.register(c.flateStream(new Uint8Array(30), { Width: 10, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
      page.node.set(PDFName.of('Thumb'), thumb);
    }
    doc.addPage([200, 200]);
    const input = await doc.save({ useObjectStreams: false });
    const { findings } = await pdfHandler.scan(input, { rules });
    const t = findings.find((f) => f.id === 'pages#thumb')!;
    expect(t).toMatchObject({ where: '2 頁的內嵌縮圖', removable: true, defaultSelected: true });
    const out = await pdfHandler.apply(input, { rules }, new Set([t.id]));
    const after = await PDFDocument.load(out);
    expect(after.getPages().some((p) => p.node.get(PDFName.of('Thumb')))).toBe(false);
    expect(Buffer.from(out).toString('latin1')).not.toMatch(/\/Width 10/); // the thumbnail images were garbage-collected
    expect((await pdfHandler.scan(out, { rules })).findings.some((f) => f.id === 'pages#thumb')).toBe(false);
  });

  it('the classification notice lists each pre-selected marking once', async () => {
    const name = 'Confidential_report.txt';
    const bytes = new TextEncoder().encode('Budget - Confidential\n');
    const result = await scanWithName('text', bytes, { rules, fileName: name });
    const doc: DocState = { key: 'k', name, size: bytes.length, status: 'ready', bytes, format: 'text', result, selected: initialSelection(result), regions: [] };
    const pending = unreviewedWarnings(doc);
    expect(pending.length).toBe(result.findings.filter((f) => f.removable).length);
    expect(pending.length).toBeGreaterThan(0);
    // seen once → not shown again; report-only hits are never "selected for removal", so never in the notice
    expect(unreviewedWarnings({ ...doc, reviewedWarnings: new Set(pending.map((f) => f.id)) })).toEqual([]);
    const reportOnly = { ...result, findings: result.findings.map((f) => ({ ...f, removable: false })) };
    expect(unreviewedWarnings({ ...doc, result: reportOnly })).toEqual([]);
  });
});

describe('report file name date', () => {
  it('uses the local calendar date, not the UTC one', () => {
    // 07:30 on 25 Dec 2026 local time; in Taipei that is still 24 Dec in UTC
    expect(dateStamp(new Date(2026, 11, 25, 7, 30))).toBe('20261225');
    expect(dateStamp(new Date(2026, 0, 5, 0, 0))).toBe('20260105');
  });
});
