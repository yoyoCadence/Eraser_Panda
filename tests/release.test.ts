import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { describe, expect, it } from 'vitest';

const html = 'release/EraserPanda.html';
const sum = 'release/EraserPanda.html.sha256';

describe('release file', () => {
  it('ships a checksum that matches it (security reviewers verify the download against it)', () => {
    if (!existsSync(html)) return;
    expect(existsSync(sum)).toBe(true);
    const hash = createHash('sha256').update(readFileSync(html)).digest('hex');
    expect(readFileSync(sum, 'utf8')).toBe(`${hash}  EraserPanda.html\n`);
  });

  it('keeps the network lock: CSP blocks every connection and form submission', () => {
    if (!existsSync(html)) return;
    const page = readFileSync(html, 'utf8');
    const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(page)?.[1] ?? '';
    for (const d of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "object-src 'none'", "base-uri 'none'"]) expect(csp).toContain(d);
    expect(csp).not.toMatch(/https?:/);
    expect(page).not.toMatch(/<a [^>]*href="https?:/);
  });
});
