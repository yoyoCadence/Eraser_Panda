/* E2E for the OCR edition (dist-ocr/index.html): Tesseract runs offline in the page, finds labels on a scan that has
 * no text layer, and the clean erases them from the image. Run: npm run build:ocr && npm run e2e:ocr */
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const root = path.resolve(__dirname, '..');
const html = path.join(root, 'dist-ocr', 'index.html');
const fixture = path.join(root, 'tests', 'fixtures', 'scanned_noocr.pdf');
if (!fs.existsSync(html)) {
  console.error('dist-ocr/index.html missing — run `npm run build:ocr` first');
  process.exit(1);
}
const results = [];
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });

(async () => {
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } })).newPage();
  const errors = [];
  const requests = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('request', (r) => !/^(file|data|blob):/.test(r.url()) && requests.push(r.url()));

  const source = fs.readFileSync(html, 'utf8');
  const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(source)?.[1] ?? '';
  check('CSP allows WebAssembly (and only that more)', csp.includes("'wasm-unsafe-eval'") && csp.includes("connect-src 'none'") && !/https?:/.test(csp), csp);

  await page.goto('file://' + html);
  await page.getByTestId('file-input').setInputFiles(fixture);
  await page.getByTestId('findings-panel').waitFor();
  await page.getByTestId('ocr-bar').waitFor();
  check('offers OCR for the page without a text layer', (await page.getByTestId('ocr-bar').innerText()).includes('第 1 頁'));

  const t0 = Date.now();
  await page.getByTestId('ocr-run').click();
  await page.waitForSelector('[data-testid=busy-overlay]', { state: 'detached', timeout: 120000 });
  await page.waitForFunction(() => document.querySelector('[data-testid=findings-panel]')?.textContent?.includes('掃描影像（OCR）'), null, { timeout: 60000 });
  const classification = page.getByTestId('classification-dialog');
  await classification.waitFor();
  check('new OCR classification findings require acknowledgement and start unchecked', await page.locator('[data-requires-review="true"] input:checked').count() === 0);
  await page.getByTestId('classification-ok').click();
  for (const box of await page.locator('[data-requires-review="true"] input[type=checkbox]').all()) await box.check();
  const panel = await page.getByTestId('findings-panel').innerText();
  check('OCR finds the English label', panel.includes('CONFIDENTIAL'), `${Date.now() - t0} ms`);
  check('OCR finds the Chinese label', panel.includes('機密'), panel.slice(0, 300));
  check('OCR is not offered again for the same page', (await page.getByTestId('ocr-bar').count()) === 0);

  /** fraction of dark pixels in a normalised rect of page 1's canvas */
  const darkness = (r) =>
    page.evaluate((r) => {
      const c = document.querySelector('[data-testid=pdf-preview] .pdf-page[data-page="1"] canvas');
      const d = c.getContext('2d').getImageData(Math.round(r[0] * c.width), Math.round(r[1] * c.height), Math.round(r[2] * c.width), Math.round(r[3] * c.height)).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] < 110) n++;
      return n / (d.length / 4);
    }, r);
  const fresh = async () => {
    await page.waitForTimeout(400);
    await page.locator('[data-testid=pdf-preview] .pdf-page[data-page="1"] canvas').waitFor({ timeout: 15000 });
    await page.waitForTimeout(600);
  };
  const LABEL = [130 / 1240, 110 / 1754, 470 / 1240, 80 / 1754];
  const BODY = [130 / 1240, 350 / 1754, 700 / 1240, 120 / 1754];
  await fresh();
  const before = { label: await darkness(LABEL), body: await darkness(BODY) };
  const dl = page.waitForEvent('download');
  await page.getByTestId('clean-one').click();
  if (await page.getByTestId('confirm-dialog').waitFor({ timeout: 3000 }).then(() => true, () => false)) {
    await page.getByTestId('confirm-dialog').locator('input[type=checkbox]').check();
    await page.getByTestId('confirm-ok').click();
  }
  await dl;
  await page.getByTestId('clean-result').waitFor();
  check('verification passes (OCR words re-checked against the pixels)', /重新掃描殘留\s*0/.test(await page.getByTestId('clean-result').innerText()), await page.getByTestId('clean-result').innerText());
  await page.getByTestId('view-clean').click();
  await fresh();
  const after = { label: await darkness(LABEL), body: await darkness(BODY) };
  check('label erased from the scan', before.label > 0.05 && after.label === 0, JSON.stringify({ before, after }));
  check('body text untouched', Math.abs(after.body - before.body) < 0.005, JSON.stringify({ before, after }));

  check('no console errors', errors.length === 0, errors.join(' | '));
  check('no network requests', requests.length === 0, requests.join(' | '));
  await browser.close();
  let failed = 0;
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? `  (${r.detail})` : ''}`);
    if (!r.ok) failed++;
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
