import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';

const EDITIONS = [
  { file: 'EraserPanda.html', wasm: false },
  { file: 'EraserPanda-OCR.html', wasm: true },
];

describe.each(EDITIONS)('release/$file', ({ file, wasm }) => {
  const html = `release/${file}`;
  const sum = `${html}.sha256`;

  it('ships a checksum that matches it (security reviewers verify the download against it)', () => {
    if (!existsSync(html)) return;
    expect(existsSync(sum)).toBe(true);
    const hash = createHash('sha256').update(readFileSync(html)).digest('hex');
    expect(readFileSync(sum, 'utf8')).toBe(`${hash}  ${file}\n`);
  });

  it('keeps the network lock: CSP blocks every connection and form submission', () => {
    if (!existsSync(html)) return;
    const page = readFileSync(html, 'utf8');
    const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(page)?.[1] ?? '';
    for (const d of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "object-src 'none'", "base-uri 'none'"]) expect(csp).toContain(d);
    expect(csp).not.toMatch(/https?:/);
    expect(page).not.toMatch(/<a [^>]*href="https?:/);
    // WebAssembly is allowed ONLY in the OCR edition (Tesseract); the standard edition's CSP never changes
    expect(csp.includes("'wasm-unsafe-eval'")).toBe(wasm);
  });
});
