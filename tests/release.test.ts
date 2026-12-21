import { createHash } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';

const file = '呼Panda.html';
const html = `release/${file}`;

describe('standalone release', () => {
  it('ships one HTML entry point', () => {
    expect(readdirSync('release').filter((name) => name.endsWith('.html'))).toEqual([file]);
    expect(readFileSync(html, 'utf8')).toContain('<title>呼Panda</title>');
  });

  it('ships a checksum that matches it (security reviewers verify the download against it)', () => {
    const hash = createHash('sha256').update(readFileSync(html)).digest('hex');
    expect(readFileSync(`${html}.sha256`, 'utf8')).toBe(`${hash}  ${file}\n`);
  });

  it('keeps the network lock: CSP blocks every connection and form submission', () => {
    const page = readFileSync(html, 'utf8');
    const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(page)?.[1] ?? '';
    expect(csp.split('; ')).toEqual([
      "default-src 'none'",
      "script-src 'unsafe-inline' blob: 'wasm-unsafe-eval'",
      "style-src 'unsafe-inline'",
      'img-src data: blob:',
      'font-src data: blob:',
      'worker-src blob:',
      "connect-src 'none'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
    ]);
    expect(page).not.toMatch(/<a [^>]*href="https?:/);
  });
});
