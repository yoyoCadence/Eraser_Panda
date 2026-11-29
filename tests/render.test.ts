import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RULES } from '../src/core/rules';
import { pdfHandler } from '../src/formats/pdf/handler';
import { workerSource } from '../src/formats/pdf/workerPatch';

describe('pdf.js worker patch (black-and-white scans must decode offline)', () => {
  it('finds exactly one decoder loader in the bundled pdf.js worker and redirects it', () => {
    const code = readFileSync('node_modules/pdfjs-dist/build/pdf.worker.min.mjs', 'utf8');
    const out = workerSource(code, { 'jbig2_nowasm_fallback.js': 'blob:x/1', 'openjpeg_nowasm_fallback.js': 'blob:x/2' });
    expect(out).toContain('globalThis.__epDecoders[this._noWasmFilename]');
    expect(out).not.toMatch(/\$\{this\._noWasmFilename\}/);
    expect(out.startsWith('globalThis.__epDecoders = {"jbig2_nowasm_fallback.js":"blob:x/1"')).toBe(true);
  });

  it('fails loudly if a pdf.js upgrade changes the loader', () => {
    expect(() => workerSource('class WasmImage{}', {})).toThrow(/pdfjs-dist changed/);
  });
});

describe('scans whose image format cannot be erased here', () => {
  it('say so honestly instead of claiming the label is gone from the picture', async () => {
    // CCITT G4 needs the browser's decoder; unit tests have none
    const { findings, warnings } = await pdfHandler.scan(new Uint8Array(readFileSync('tests/fixtures/scanned_bw.pdf')), { rules: [...DEFAULT_RULES] });
    expect(warnings.join()).toMatch(/影像格式無法在此清除/);
    expect(findings.find((f) => f.matchText === 'CONFIDENTIAL')!.note).toMatch(/請用「框選」清除/);
  });
});
