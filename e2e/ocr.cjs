/* E2E for automatic OCR in the single HTML build: npm run build && npm run e2e:ocr. */
const { chromium } = require('playwright');
const { PDFDocument } = require('pdf-lib');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const html = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'dist', 'index.html');
const fixture = path.join(root, 'tests', 'fixtures', 'scanned_noocr.pdf');
if (!fs.existsSync(html)) {
  console.error(`Missing ${html} — run npm run build or npm run release first`);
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

  await page.goto(pathToFileURL(html).href);
  check('single HTML opens as Eraser Panda', await page.title() === 'Eraser Panda' && await page.getByTestId('dropzone').isVisible());

  const mixed = await PDFDocument.load(fs.readFileSync(fixture));
  mixed.addPage().drawText('SECRET');
  const t0 = Date.now();
  await page.getByTestId('file-input').setInputFiles({
    name: 'mixed.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await mixed.save()),
  });
  const progress = page.getByTestId('scan-progress').filter({ hasText: '辨識掃描頁（OCR） 1 / 1' });
  await progress.waitFor();
  await page.getByTestId('findings-panel').waitFor({ timeout: 60000 });
  check('OCR runs automatically only for the image page', await page.locator('[data-finding-id^="ocr:p1:"]').count() > 0 && await page.locator('[data-finding-id^="ocr:p2:"]').count() === 0);
  const classification = page.getByTestId('classification-dialog');
  await classification.waitFor();
  check('new OCR classification findings show the notice and start checked', await page.locator('[data-requires-review="true"]').count() > 0 && await page.locator('[data-requires-review="true"] input:not(:checked)').count() === 0);
  await page.getByTestId('classification-ok').click();
  const panel = await page.getByTestId('findings-panel').innerText();
  check('OCR finds the English label', panel.includes('CONFIDENTIAL'), `${Date.now() - t0} ms`);
  check('OCR finds the Chinese label', panel.includes('機密'), panel.slice(0, 300));
  check('finds the label in the digital page through its text layer', await page.locator('[data-finding-id^="p2:"]').filter({ hasText: 'SECRET' }).count() > 0 || /SECRET.*第 2 頁/s.test(panel));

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
