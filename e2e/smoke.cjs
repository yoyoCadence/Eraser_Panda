/* End-to-end test against the built single-file HTML, opened via file:// exactly like an end user would.
 * Run: npm run build && npm run e2e        (SCREENSHOTS=dir to save screenshots)
 * Requires the `playwright` package (pre-installed in the dev container; CI installs it). */
const { chromium } = require('playwright');
const { unzipSync, strFromU8 } = require('fflate');
const path = require('path');
const fs = require('fs');

const root = path.resolve(__dirname, '..');
const html = path.join(root, 'dist', 'index.html');
const fixtures = path.join(root, 'tests', 'fixtures');
const shots = process.env.SCREENSHOTS;
if (!fs.existsSync(html)) {
  console.error('dist/index.html missing — run `npm run build` first');
  process.exit(1);
}

/** Decoded content stream text of every page (pdf-lib, Flate). */
async function PDFDocumentLoadPages(bytes) {
  const { PDFDocument, PDFName, PDFArray, PDFRawStream, decodePDFRawStream } = require('pdf-lib');
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((p) => {
    const c = p.node.get(PDFName.of('Contents'));
    const refs = c instanceof PDFArray ? c.asArray() : [c];
    return refs
      .map((r) => doc.context.lookup(r))
      .map((s) => (s instanceof PDFRawStream ? Buffer.from(s.dict.get(PDFName.of('Filter')) ? decodePDFRawStream(s).decode() : s.contents).toString('latin1') : ''))
      .join('\n');
  });
}

const results = [];
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 860 } });
  const page = await context.newPage();
  const errors = [];
  const requests = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('request', (r) => {
    const u = r.url();
    if (!u.startsWith('file:') && !u.startsWith('data:') && !u.startsWith('blob:')) requests.push(u);
  });

  await page.goto('file://' + html);
  await page.getByTestId('dropzone').waitFor();
  check('the tab, heading and footer use 呼Panda', await page.title() === '呼Panda' &&
    (await page.getByRole('heading', { level: 1 }).innerText()).trim() === '呼Panda' &&
    (await page.locator('.appfoot').innerText()).startsWith('呼Panda v'));
  check('the header, drop zone and browser tab share the new offline panda mark', await page.evaluate(() => {
    const mark = document.querySelector('.brand-mark');
    return mark.src.startsWith('data:image/png;') && mark.src === document.querySelector('.dz-icon').src &&
      mark.src === document.querySelector('link[rel="icon"]').href;
  }));
  const reviewCheckboxes = () => page.locator('[data-requires-review="true"] input[type=checkbox]');
  const acknowledgeWarnings = async () => {
    if (await page.locator('[data-requires-review="true"]').count()) await page.getByTestId('classification-ok').click();
  };
  if (shots) await page.screenshot({ path: path.join(shots, '1-landing.png') });

  // ---- folder picker: supported files only; lock / hidden / unsupported files are skipped with a notice ----
  const folder = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ep-folder-'));
  fs.copyFileSync(path.join(fixtures, 'sample.xlsx'), path.join(folder, 'budget.xlsx'));
  fs.writeFileSync(path.join(folder, '~$budget.xlsx'), 'lock');
  fs.writeFileSync(path.join(folder, '.DS_Store'), 'x');
  fs.copyFileSync(path.join(fixtures, 'logo.png'), path.join(folder, 'logo.png'));
  await page.getByTestId('folder-input').setInputFiles(folder);
  await page.locator('.filelist li', { hasText: 'budget.xlsx' }).waitFor();
  check('folder: supported file added', (await page.locator('.filelist li').count()) === 1);
  check('folder: skipped files reported', (await page.getByTestId('notice').innerText()).includes('3 個檔案未加入'));
  await page.getByTestId('findings-panel').waitFor();
  await acknowledgeWarnings();
  await page.locator('.filelist li', { hasText: 'budget.xlsx' }).locator('.file-x').click();

  // ---- legacy format gets an actionable message ----
  await page.getByTestId('file-input').setInputFiles([
    { name: 'old.doc', mimeType: 'application/msword', buffer: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]) },
  ]);
  await page.getByTestId('doc-error').waitFor();
  check('legacy .doc explains how to fix', (await page.getByTestId('doc-error').innerText()).includes('另存新檔'));

  // ---- real Word document: scan → findings ----
  await page.getByTestId('file-input').setInputFiles(path.join(fixtures, 'sample.docx'));
  await page.locator('.filelist li', { hasText: 'sample.docx' }).locator('.file-btn').click();
  await page.getByTestId('findings-panel').waitFor();
  const classification = page.getByTestId('classification-dialog');
  await classification.waitFor();
  if (shots) await page.screenshot({ path: path.join(shots, '9-classification.png') });
  await page.keyboard.press('Escape');
  check('classification prompt requires confirmation', await classification.isVisible());
  check('classification prompt says the items are pre-selected for removal', (await classification.innerText()).includes('已預設勾選清除'));
  const reviewUnchecked = () => page.locator('[data-requires-review="true"] input:not(:checked)').count();
  check('classification items start checked', await reviewCheckboxes().count() > 0 && await reviewUnchecked() === 0);
  await acknowledgeWarnings();
  // no special cases: 全選 and the group checkbox cover classification items like any other finding
  await page.getByRole('button', { name: '全不選', exact: true }).click();
  await page.getByRole('button', { name: '全選', exact: true }).click();
  check('select all includes classification items', await reviewUnchecked() === 0);
  const reviewGroup = page.locator('details.group', { has: page.locator('[data-requires-review="true"]') }).first();
  const groupBox = reviewGroup.locator('summary input[type=checkbox]');
  await groupBox.uncheck();
  check('group checkbox clears classification items', await reviewGroup.locator('[data-requires-review="true"] input:checked').count() === 0);
  await groupBox.check();
  check('group checkbox selects classification items', await reviewGroup.locator('[data-requires-review="true"] input:not(:checked)').count() === 0);
  const list = page.getByRole('region', { name: '標註清單' });
  await list.focus();
  await page.keyboard.press('ArrowDown');
  const firstId = await page.locator('[data-finding-id]:focus').getAttribute('data-finding-id');
  await page.keyboard.press('ArrowDown');
  const activeRow = page.locator('[data-finding-id]:focus');
  check('Arrow Down moves to the next finding', (await activeRow.getAttribute('data-finding-id')) !== firstId);
  const activeCheckbox = activeRow.getByRole('checkbox');
  const initiallyChecked = await activeCheckbox.isChecked();
  await page.keyboard.press('Enter');
  check('Enter toggles the focused finding', (await activeCheckbox.isChecked()) !== initiallyChecked);
  await page.keyboard.press('Enter');
  check('pressing Enter again restores the check state', (await activeCheckbox.isChecked()) === initiallyChecked);
  check('finding checkboxes have a larger click target', (await activeCheckbox.boundingBox()).width >= 21);
  const panelText = await page.getByTestId('findings-panel').innerText();
  check('lists header label', panelText.includes('頁首 1'));
  check('lists Purview label metadata', panelText.includes('敏感度標籤「Confidential」'));
  check('lists watermark', panelText.includes('浮水印'));
  check('lists header logo with thumbnail', panelText.includes('可能是 Logo') && (await page.locator('[data-group="logo"] img.thumb').count()) > 0);
  check('structured preview shows the header block', (await page.getByTestId('text-preview').innerText()).includes('頁首 1'));
  await page.locator('[data-group="hf"] li', { hasText: '頁尾 1' }).first().locator('button.locate').click();
  await page.waitForTimeout(300);
  check('locate flashes the hit in the text preview', (await page.locator('[data-testid=text-preview] mark.flash').count()) === 1);
  if (shots) await page.screenshot({ path: path.join(shots, '2-findings.png'), fullPage: true });

  // ---- mark one exception (the header label), then clean ----
  const headerRow = page.locator('[data-group="hf"] li', { hasText: '頁首 1' }).first();
  await headerRow.locator('input[type=checkbox]').uncheck();
  await page.getByTestId('clean-one').click();
  await page.getByTestId('confirm-dialog').waitFor();
  check('first clean asks for confirmation', await page.getByTestId('confirm-dialog').isVisible());
  await page.getByTestId('confirm-dialog').locator('input[type=checkbox]').check();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('confirm-ok').click()]);
  check('download is named *_clean.docx', download.suggestedFilename() === 'sample_clean.docx', download.suggestedFilename());
  const out = fs.readFileSync(await download.path());
  const parts = unzipSync(new Uint8Array(out));
  const all = Object.entries(parts)
    .filter(([k]) => k.endsWith('.xml'))
    .map(([, v]) => strFromU8(v))
    .join('\n');
  check('watermark removed', !all.includes('PowerPlusWaterMarkObject'));
  check('MSIP labels removed', !all.includes('MSIP_Label'));
  check('exception kept (header label)', strFromU8(parts['word/header1.xml']).includes('Confi'));
  check('body label removed', !strFromU8(parts['word/document.xml']).includes('STRICTLY'));
  await page.getByTestId('clean-result').waitFor();
  const resultText = await page.getByTestId('clean-result').innerText();
  check('verification reports 0 residual', /重新掃描殘留\s*0/.test(resultText), resultText);
  check('raw residual shown (exception kept → expected)', /原始位元組殘留\s*\d/.test(resultText), resultText);
  const [reportDl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('report-csv').click()]);
  check('the audit report download uses 呼Panda', /^呼Panda_report_.*\.csv$/.test(reportDl.suggestedFilename()));
  const csv = fs.readFileSync(await reportDl.path(), 'utf8');
  check('audit report lists removed + kept items without document content', csv.includes('已移除') && csv.includes('保留（例外）') && !csv.includes('information about the plan'), csv.slice(0, 200));
  if (shots) await page.screenshot({ path: path.join(shots, '3-cleaned.png'), fullPage: true });

  // ---- custom keyword + logo sample trigger a re-scan ----
  await page.getByTestId('open-settings').click();
  await page.getByTestId('logo-input').setInputFiles(path.join(fixtures, 'photo.png'));
  await page.locator('.logo-chip').first().waitFor();
  await page.getByTestId('custom-words').fill('Apollo');
  await page.getByTestId('settings-save').click();
  await page.getByTestId('file-input').setInputFiles(path.join(fixtures, 'sample.pptx'));
  await page.locator('.filelist li', { hasText: 'sample.pptx' }).locator('.file-btn').click();
  await page.getByTestId('findings-panel').waitFor();
  await page.waitForFunction(() => document.querySelector('[data-testid=findings-panel]')?.textContent?.includes('Apollo'));
  await acknowledgeWarnings();
  check('custom keyword found', (await page.getByTestId('findings-panel').innerText()).includes('Apollo'));
  await page.locator('.filelist li', { hasText: 'sample.docx' }).locator('.file-btn').click();
  await page.waitForFunction(() => document.querySelector('[data-testid=findings-panel]')?.textContent?.includes('Logo（符合樣本）'), null, { timeout: 15000 });
  check('logo sample matches an ordinary picture', true);
  const stillKept = await page.locator('[data-group="hf"] li', { hasText: '頁首 1' }).first().locator('input[type=checkbox]').isChecked();
  check('exception survives the re-scan after a settings change', stillKept === false);
  if (shots) await page.screenshot({ path: path.join(shots, '6-logo.png'), fullPage: false });

  // ---- batch: ZIP of every cleanable file ----
  const [zipDl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('clean-all').click()]);
  check('the batch ZIP download uses 呼Panda', /^呼Panda_clean_\d{8}\.zip$/.test(zipDl.suggestedFilename()));
  const zip = unzipSync(new Uint8Array(fs.readFileSync(await zipDl.path())));
  check('ZIP contains both cleaned files', Object.keys(zip).sort().join(',') === 'sample_clean.docx,sample_clean.pptx', Object.keys(zip).join(','));

  // ---- batch: files never opened get ONE combined classification notice before export ----
  const settled = () => page.waitForFunction(() => ![...document.querySelectorAll('.filelist li')].some((li) => /reading|scanning/.test(li.className)));
  await page.getByTestId('file-input').setInputFiles([
    { name: 'memo_a.txt', mimeType: 'text/plain', buffer: Buffer.from('Confidential memo\n') },
    { name: 'memo_b.txt', mimeType: 'text/plain', buffer: Buffer.from('Internal Use Only\n') },
  ]);
  await page.locator('.filelist li', { hasText: 'memo_b.txt' }).waitFor();
  await settled();
  let gateDownload = false;
  const onGateDl = () => (gateDownload = true);
  page.on('download', onGateDl);
  await page.getByTestId('clean-all').click();
  await classification.waitFor();
  const gateFiles = await page.getByTestId('classification-files').innerText();
  check('batch notice lists every unopened file with markings (and only those)', gateFiles.includes('memo_a.txt') && gateFiles.includes('memo_b.txt') && !gateFiles.includes('sample'), gateFiles);
  check('batch notice says the items are pre-selected for removal', (await classification.innerText()).includes('已預設勾選清除'));
  await page.getByTestId('classification-back').click();
  await classification.waitFor({ state: 'hidden' });
  await page.waitForTimeout(300);
  page.off('download', onGateDl);
  check('返回檢查 downloads nothing and opens the first listed file', !gateDownload && (await page.locator('.filelist li.active').innerText()).includes('memo_a.txt'));
  check('the opened file does not ask again', !(await classification.isVisible()));
  await page.getByTestId('file-input').setInputFiles([{ name: 'memo_c.txt', mimeType: 'text/plain', buffer: Buffer.from('Confidential\n') }]);
  await page.locator('.filelist li', { hasText: 'memo_c.txt' }).waitFor();
  await settled();
  await page.getByTestId('clean-all').click();
  await classification.waitFor();
  const gateFiles2 = await page.getByTestId('classification-files').innerText();
  check('second batch notice lists only the file not yet seen', gateFiles2.includes('memo_c.txt') && !gateFiles2.includes('memo_a.txt'), gateFiles2);
  const [gateZipDl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('classification-ok').click()]);
  const gateZip = unzipSync(new Uint8Array(fs.readFileSync(await gateZipDl.path())));
  const memos = ['memo_a_clean.txt', 'memo_b_clean.txt', 'memo_c_clean.txt'];
  check('確定清除 continues the export with the markings removed', memos.every((n) => gateZip[n] && !/Confidential|Internal Use Only/.test(strFromU8(gateZip[n]))), Object.keys(gateZip).join(','));
  for (const n of ['memo_a.txt', 'memo_b.txt', 'memo_c.txt']) await page.locator('.filelist li', { hasText: n }).locator('.file-x').click();

  // ---- PDF: metadata/annotation findings, rendered preview, locate, clean ----
  await page.getByTestId('file-input').setInputFiles(path.join(fixtures, 'office.pdf'));
  await page.locator('.filelist li', { hasText: 'office.pdf' }).locator('.file-btn').click();
  await page.getByTestId('findings-panel').waitFor();
  await page.waitForFunction(() => document.querySelector('[data-testid=findings-panel]')?.textContent?.includes('圖章'));
  await acknowledgeWarnings();
  const canvas = page.locator('[data-testid=pdf-preview] canvas').first();
  await canvas.waitFor({ timeout: 15000 });
  const painted = await canvas.evaluate((c) => {
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let dark = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 128) dark++;
    return dark;
  });
  check('PDF page renders under file:// + CSP', painted > 100, `dark pixels ${painted}`);
  await page.locator('[data-finding-id="p1#annot:0"] button.locate').click();
  await page.waitForTimeout(300);
  check('locate highlights the stamp', await page.locator('.hl.flash').count() > 0);
  if (shots) await page.screenshot({ path: path.join(shots, '5-pdf.png') });
  const [pdfDl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('clean-one').click()]);
  const pdfOut = fs.readFileSync(await pdfDl.path()).toString('latin1');
  check('PDF download named *_clean.pdf', pdfDl.suggestedFilename() === 'office_clean.pdf', pdfDl.suggestedFilename());
  check('PDF MSIP / stamp removed', !/MSIP_Label|\/Stamp/.test(pdfOut));
  await page.getByTestId('view-clean').click();
  await page.locator('[data-testid=pdf-preview] canvas').first().waitFor({ timeout: 15000 });
  check('cleaned PDF previews', true);

  // ---- PDF regions: logo highlighted on every page; draw a box, apply it to pages 2–4, clean with a progress overlay ----
  const regionPdf = await (async () => {
    const { PDFDocument, PDFName } = require('pdf-lib');
    const doc = await PDFDocument.create();
    const c = doc.context;
    const font = c.register(c.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }));
    const px = [];
    for (let i = 0; i < 32 * 16; i++) px.push(((i % 32 >> 2) + (i >> 7)) % 2 ? 40 : 220);
    const img = c.register(c.flateStream(new Uint8Array(px), { Type: 'XObject', Subtype: 'Image', Width: 32, Height: 16, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
    for (let p = 1; p <= 4; p++) {
      const page = doc.addPage([842, 595]);
      const content = [
        p === 4 ? 'q 90 0 0 40 350 430 cm /Logo Do Q' : 'q 90 0 0 40 30 530 cm /Logo Do Q',
        'q 0.1 0.3 0.7 rg 700 540 110 30 re f Q',
        'q BT /F1 9 Tf 1 1 1 rg 740 550 Td (ACME) Tj ET Q',
        'BT /F1 6 Tf 740 526 Td (RESIZE) Tj ET',
        `BT /F1 12 Tf 60 300 Td (Body line ${p}) Tj ET`,
      ].join('\n');
      page.node.set(PDFName.of('Contents'), c.register(c.stream(content)));
      page.node.set(PDFName.of('Resources'), c.obj({ Font: { F1: font }, XObject: { Logo: img } }));
    }
    return Buffer.from(await doc.save({ useObjectStreams: false }));
  })();
  await page.getByTestId('file-input').setInputFiles([{ name: 'sheet.pdf', mimeType: 'application/pdf', buffer: regionPdf }]);
  await page.locator('.filelist li', { hasText: 'sheet.pdf' }).locator('.file-btn').click();
  await page.getByTestId('findings-panel').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid=pdf-preview] .pdf-page').length === 4);
  const logoPerPage = await page.$$eval('[data-testid=pdf-preview] .pdf-page', (ps) => ps.map((p) => p.querySelectorAll('.hl').length));
  check('shared logo is highlighted on every page', logoPerPage.every((n) => n >= 1), logoPerPage.join(','));
  const logoRow = page.locator('[data-group="logo"] li').first();
  check('logo row names every page', (await logoRow.innerText()).includes('第 1–4 頁'));
  await logoRow.locator('button.locate').click();
  await page.getByRole('button', { name: '下一標註頁' }).click();
  await page.locator('.pdf-page[data-page="2"] .hl.flash').waitFor();
  check('next locates the same finding on another page', (await page.getByTestId('annotation-page').innerText()).includes('第 2 頁'));
  await page.getByRole('button', { name: '上一標註頁' }).click();
  check('previous goes back to the first marked page', (await page.getByTestId('annotation-page').innerText()).includes('第 1 頁'));

  await page.locator('.pdf-page[data-page="3"] .hl').click();
  const pending = page.getByTestId('pending-bar');
  const dragCorner = async (pdfPage, corner, dx, dy) => {
    const grip = pdfPage.locator(`[data-resize="${corner}"]`);
    await grip.scrollIntoViewIfNeeded();
    const b = await grip.boundingBox();
    const x = b.x + b.width / 2;
    const y = b.y + b.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 5 });
    await page.mouse.up();
  };
  check('a clicked automatic box opens its editor on the clicked page', (await pending.innerText()).includes('編輯自動標註') && await page.getByTestId('pending-from').inputValue() === '3');
  await page.keyboard.press('Escape');

  await page.getByTestId('draw-toggle').click();
  const p2 = page.locator('.pdf-page[data-page="2"]');
  await p2.scrollIntoViewIfNeeded();
  const bb = await p2.boundingBox();
  // the blue box (x 700–810, y 540–570 of 842×595) → normalised x .83–.96, y .04–.09
  await page.mouse.move(bb.x + bb.width * 0.82, bb.y + bb.height * 0.03);
  await page.mouse.down();
  await page.mouse.move(bb.x + bb.width * 0.9, bb.y + bb.height * 0.07, { steps: 5 });
  await page.mouse.move(bb.x + bb.width * 0.975, bb.y + bb.height * 0.105, { steps: 5 });
  await page.mouse.up();
  await page.getByTestId('pending-bar').waitFor();
  check('drawing defaults the range to the page drawn on', (await page.getByTestId('pending-from').inputValue()) === '2' && (await page.getByTestId('pending-to').inputValue()) === '2');
  await page.getByTestId('pending-to').fill('4');
  check('pending region previewed on pages 2–4', (await page.getByTestId('pending-region').count()) === 3);
  await page.getByTestId('pending-add').click();
  await page.getByTestId('region-row').waitFor();
  await page.waitForSelector('[data-testid=rescanning]', { state: 'detached' });
  const regionText = await page.getByTestId('region-row').innerText();
  check('region lists what it removes', regionText.includes('12 個字') && regionText.includes('3 個向量圖形') && regionText.includes('ACME'), regionText);
  check('region drawn on pages 2–4 only', (await page.locator('.region-box[data-region]').count()) === 3);
  const suggestion = page.getByTestId('logo-search');
  await suggestion.getByRole('button', { name: '一起加入' }).waitFor();
  check('drawing suggests matching vector artwork on other pages before marking it', await page.getByTestId('logo-match').count() === 1 && await page.getByTestId('region-row').count() === 1);
  await suggestion.getByRole('button', { name: '略過' }).click();
  const p3 = page.locator('.pdf-page[data-page="3"]');
  const manual = p3.locator('[data-region]');
  const regionId = await manual.getAttribute('data-region');
  await manual.click();
  check('a manual box reopens the editor with its existing range', (await pending.innerText()).includes('編輯框選區域') && await page.getByTestId('pending-from').inputValue() === '2');
  const pendingOn3 = p3.getByTestId('pending-region');
  const initialHeight = await pendingOn3.evaluate((el) => Number.parseFloat(el.style.height));
  await dragCorner(p3, 'se', 3, 8);
  const resizedHeight = await pendingOn3.evaluate((el) => Number.parseFloat(el.style.height));
  check('dragging the manual corner directly resizes the box on every page', resizedHeight > initialHeight &&
    await p2.getByTestId('pending-region').evaluate((el) => Number.parseFloat(el.style.height)) === resizedHeight);
  if (shots) await page.screenshot({ path: path.join(shots, '7-resize.png') });
  await page.getByTestId('pending-to').fill('3');
  await page.getByTestId('pending-add').click();
  await page.waitForSelector('[data-testid=rescanning]', { state: 'detached' });
  check('saving an edited range updates the existing region', await page.locator('.region-box[data-region]').count() === 2 && await page.getByTestId('region-row').count() === 1);
  check('saving resized geometry keeps the existing region id', await manual.getAttribute('data-region') === regionId &&
    await manual.evaluate((el) => Number.parseFloat(el.style.height)) === resizedHeight);
  await page.getByRole('button', { name: '編輯區域 1' }).click();
  await page.getByTestId('pending-to').fill('4');
  await page.getByTestId('pending-add').click();
  await page.waitForSelector('[data-testid=rescanning]', { state: 'detached' });
  if (shots) await page.screenshot({ path: path.join(shots, '7-region.png') });

  const overlaySeen = page.waitForSelector('[data-testid=busy-overlay]', { state: 'attached', timeout: 10000 }).then(
    () => true,
    () => false,
  );
  const regionDl = page.waitForEvent('download');
  await page.getByTestId('clean-one').click();
  if (await page.getByTestId('confirm-dialog').isVisible()) await page.getByTestId('confirm-ok').click();
  const regionOut = await PDFDocumentLoadPages(fs.readFileSync(await (await regionDl).path()));
  check('progress overlay shown while cleaning', await overlaySeen);
  await page.getByTestId('clean-result').waitFor();
  check('progress overlay closes when done', (await page.getByTestId('busy-overlay').count()) === 0);
  check('page 1 keeps the box (outside the range)', regionOut[0].includes('700 540 110 30 re') && regionOut[0].includes('(ACME)'));
  check('pages 2–4: box and its text removed', regionOut.slice(1).every((t) => !t.includes('700 540 110 30 re') && !t.includes('ACME') && !t.includes('41434d45')));
  check('only the resized pages lose the text newly inside the box',
    regionOut[0].includes('(RESIZE)') && regionOut.slice(1).every((t) => !t.includes('RESIZE') && !t.includes('524553495a45')));
  check('pages 2–4: body text kept', regionOut.every((t, i) => t.includes(`(Body line ${i + 1})`)));

  // Hold a report digest so the export overlaps real preview edits regardless of machine speed.
  await page.evaluate(() => {
    const subtle = window.crypto.subtle;
    const digest = subtle.digest;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    subtle.digest = async (...args) => {
      await gate;
      return digest.apply(subtle, args);
    };
    window.releaseTestDigest = () => {
      subtle.digest = digest;
      release();
      delete window.releaseTestDigest;
    };
    const scenes = {};
    let eraseArtwork;
    const observer = new MutationObserver(() => {
      const panda = document.querySelector('[data-testid="progress-panda"]');
      if (panda && !(panda.dataset.phase in scenes)) {
        const figure = panda.querySelector('.panda-figure, .panda-scrub-eraser');
        const step = document.querySelector('.busy-steps [aria-current="step"]');
        if (!figure) return;
        const style = getComputedStyle(figure);
        const scene = {
          motion: style.animationName,
          row: Number.parseFloat(style.getPropertyValue('--panda-row')),
          duration: style.animationDuration,
          step: step?.textContent,
        };
        scenes[panda.dataset.phase] = scene;
        if (panda.dataset.phase === 'remove') {
          const keyframes = figure.getAnimations()[0]?.effect.getKeyframes() ?? [];
          const positions = keyframes.map(({ transform }) => new DOMMatrixReadOnly(transform));
          const scuff = panda.querySelector('.panda-scuff');
          const pivotY = Number.parseFloat(style.transformOrigin.split(' ')[1]);
          scene.onGround = Math.abs(figure.offsetTop + pivotY - scuff.offsetTop - scuff.offsetHeight / 2) < 1;
          scene.wipes = positions.length === 3 && positions.every(({ m42 }) => m42 === 0) &&
            positions[0].m41 === positions[2].m41 && positions[1].m41 > positions[0].m41;
          const layers = Array.from(panda.querySelectorAll('img'));
          eraseArtwork = Promise.all(layers.map((img) =>
            img.decode().then(() => img.src.startsWith('data:image/webp;') && img.naturalWidth > 0),
          )).then((decoded) => decoded.length === 2 && decoded.every(Boolean), () => false);
        }
      }
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-phase'] });
    window.readTestPandaScenes = async () => {
      observer.disconnect();
      delete window.readTestPandaScenes;
      return { scenes, eraseArtwork: await eraseArtwork };
    };
  });
  let cancelledDownload = false;
  const trackCancelledDownload = () => { cancelledDownload = true; };
  page.on('download', trackCancelledDownload);
  await page.getByTestId('clean-one').click();
  await page.waitForFunction(() => /^\d\d:\d\d:(?!00)\d\d$/.test(document.querySelector('[data-testid=export-elapsed]')?.textContent ?? ''));
  const panda = page.getByTestId('progress-panda');
  const { scenes, eraseArtwork } = await page.evaluate(() => window.readTestPandaScenes());
  const expectedScenes = {
    remove: ['panda-wipe', 0, '0.94s', '移除選取的項目'],
    rescan: ['panda-frames', 0, '2s', '重新掃描輸出檔'],
    bytes: ['panda-frames', -100 / 3, '1.4s', '檢查原始位元組'],
    report: ['panda-frames', -200 / 3, '2.4s', '產生處理報告'],
  };
  check('panda changes its motion and timing with each actual export step', Object.entries(expectedScenes).every(([phase, [motion, row, duration, step]]) =>
    scenes[phase]?.motion === motion && Math.abs(scenes[phase].row - row) < 0.001 && scenes[phase]?.duration === duration &&
    scenes[phase]?.step.includes(step)), JSON.stringify(scenes));
  check('the tilted eraser moves back and forth with its corner on the ground', eraseArtwork && scenes.remove?.wipes && scenes.remove?.onGround, scenes.remove);
  check('the animation sprite is embedded and fully decoded', await panda.locator('.panda-figure').evaluate((el) =>
    el.src.startsWith('data:image/webp;') && el.naturalWidth === 768 && el.naturalHeight === 768));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  check('panda respects reduced motion', await panda.evaluate((el) => el.getAnimations({ subtree: true }).length === 0));
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 390, height: 800 });
  check('progress card fits on a phone and the cancel control stays visible',
    await page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth) &&
    await page.getByTestId('cancel-export').isVisible());
  if (shots) await page.screenshot({ path: path.join(shots, '8-export-mobile.png') });
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.getByTestId('draw-toggle').click();
  const p1 = page.locator('.pdf-page[data-page="1"]');
  await p1.scrollIntoViewIfNeeded();
  const firstBox = await p1.boundingBox();
  await page.mouse.move(firstBox.x + firstBox.width * 0.06, firstBox.y + firstBox.height * 0.46);
  await page.mouse.down();
  await page.mouse.move(firstBox.x + firstBox.width * 0.28, firstBox.y + firstBox.height * 0.53, { steps: 5 });
  await page.mouse.up();
  check('can select on another PDF page while export is running', await page.getByTestId('pending-from').inputValue() === '1');
  await page.getByTestId('pending-add').click();
  await page.getByTestId('region-row').nth(1).waitFor();
  if (shots) await page.screenshot({ path: path.join(shots, '8-export.png') });
  await page.getByTestId('cancel-export').click();
  await page.locator('[data-testid="progress-panda"][data-phase="pause"]').waitFor();
  check('panda pauses while export cancellation is pending', await panda.evaluate((el) => el.getAnimations({ subtree: true }).length === 0));
  await page.evaluate(() => window.releaseTestDigest());
  await page.waitForFunction(() => document.querySelector('[data-testid=export-result]')?.textContent.includes('已取消匯出'));
  page.off('download', trackCancelledDownload);
  check('cancelled export sends no file and keeps the new region', !cancelledDownload && await page.getByTestId('region-row').count() === 2);

  const [retryDl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('clean-one').click()]);
  check('retry names the new download separately', retryDl.suggestedFilename() === 'sheet_clean (2).pdf', retryDl.suggestedFilename());
  const retryText = await PDFDocumentLoadPages(fs.readFileSync(await retryDl.path()));
  check('new region is applied on the next export', !retryText[0].includes('(Body line 1)') && retryText[1].includes('(Body line 2)'));
  const completion = page.getByTestId('export-result');
  await completion.waitFor();
  check('completed export displays elapsed and completion time', /耗時 \d\d:\d\d:\d\d.*完成時間/s.test(await completion.innerText()) && Number.isFinite(Date.parse(await completion.locator('time').getAttribute('datetime'))));

  // Replace one automatic annotation with an editable box, then review and accept its visually similar copies.
  await page.locator('.pdf-page[data-page="2"] .hl').click();
  const logoBox = await p2.boundingBox();
  const autoDraft = p2.getByTestId('pending-region');
  const logoWidth = await autoDraft.evaluate((el) => Number.parseFloat(el.style.width));
  await dragCorner(p2, 'nw', -logoBox.width * 0.008, -logoBox.height * 0.008);
  await dragCorner(p2, 'se', logoBox.width * 0.008, logoBox.height * 0.010);
  check('the automatic box can be resized before saving a manual region',
    await autoDraft.evaluate((el) => Number.parseFloat(el.style.width)) > logoWidth);
  await page.getByTestId('pending-add').click();
  await suggestion.getByRole('button', { name: '一起加入' }).waitFor();
  await page.waitForSelector('[data-testid=rescanning]', { state: 'detached' });
  check('saving an edited automatic box leaves the new region selected', !(await logoRow.getByRole('checkbox').isChecked()) && await page.getByTestId('region-row').last().getByRole('checkbox').isChecked());
  check('a matching Logo can be found at a different position', await page.locator('.pdf-page[data-page="4"]').getByTestId('logo-match').count() === 1);
  await suggestion.getByRole('button', { name: '查看候選區域' }).click();
  if (shots) await page.screenshot({ path: path.join(shots, '9-similar-logos.png') });
  await suggestion.getByRole('button', { name: '一起加入' }).click();
  await page.waitForSelector('[data-testid=rescanning]', { state: 'detached' });
  check('accepted logos become removal regions on the matching pages', await page.locator('.pdf-page[data-page="4"] [data-region]').count() === 2 && await page.getByTestId('logo-match').count() === 0);
  const [logosDl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('clean-one').click()]);
  const cleanLogos = await PDFDocumentLoadPages(fs.readFileSync(await logosDl.path()));
  check('accepted logo regions remove the actual image on each page', cleanLogos.every((content) => !content.includes('/Logo Do')));

  // The source has no embedded image. Look for the same shape elsewhere, including inside a full-page scan.
  const movedLogoPdf = await (async () => {
    const { PDFDocument, PDFName, rgb } = require('pdf-lib');
    const doc = await PDFDocument.create();
    const width = 600, height = 420;
    const marks = [[0, .17, .16, .70], [.25, 0, .48, .15], [.25, .35, .32, .22], [.61, .74, .39, .26], [.79, .06, .13, .44]];
    function rectangles(page, x, y, scale, mirror = false) {
      for (const [u, v, a, b] of marks) {
        const w = 112 * scale;
        const h = 58 * scale;
        page.drawRectangle({ x: x + (mirror ? 1 - u - a : u) * w, y: height - y - (v + b) * h, width: a * w, height: b * h, color: rgb(.14, .14, .14) });
      }
    }
    const first = doc.addPage([width, height]);
    rectangles(first, 60, 50, 1);
    const vectors = doc.addPage([width, height]);
    rectangles(vectors, 355, 230, 1.35);
    rectangles(vectors, 44, 155, .86);
    const scan = doc.addPage([width, height]);
    const pixels = new Uint8Array(width * height).fill(248);
    for (const [u, v, a, b] of marks) {
      const x = Math.round(185 + u * 83);
      const y = Math.round(302 + v * 43);
      for (let row = y; row < y + Math.round(b * 43); row++) {
        pixels.fill(48, row * width + x, row * width + x + Math.round(a * 83));
      }
    }
    const raster = doc.context.register(doc.context.flateStream(pixels, { Type: 'XObject', Subtype: 'Image', Width: width, Height: height, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
    scan.drawText('Index', { x: 20, y: 18, size: 10 });
    scan.node.setXObject(PDFName.of('Scan'), raster);
    doc.context.lookup(scan.node.Contents()).insert(0, doc.context.register(doc.context.stream('q 600 0 0 420 0 0 cm /Scan Do Q')));
    rectangles(doc.addPage([width, height]), 350, 225, 1.35, true);
    return Buffer.from(await doc.save({ useObjectStreams: false }));
  })();
  await page.getByTestId('file-input').setInputFiles([{ name: 'moved-logos.pdf', mimeType: 'application/pdf', buffer: movedLogoPdf }]);
  const movedLogoRow = page.locator('.filelist li', { hasText: 'moved-logos.pdf' });
  await movedLogoRow.locator('.file-btn').click();
  await page.getByTestId('draw-toggle').waitFor();
  const samplePage = page.locator('.pdf-page[data-page="1"]');
  await samplePage.locator('canvas').waitFor();
  await page.getByTestId('draw-toggle').click();
  const sampleLayer = samplePage.getByTestId('draw-layer');
  await sampleLayer.scrollIntoViewIfNeeded();
  const sampleRect = await sampleLayer.boundingBox();
  await page.mouse.move(sampleRect.x + sampleRect.width * 0.088, sampleRect.y + sampleRect.height * 0.10);
  await page.mouse.down();
  await page.mouse.move(sampleRect.x + sampleRect.width * 0.305, sampleRect.y + sampleRect.height * 0.275, { steps: 4 });
  await page.mouse.up();
  await page.getByTestId('pending-add').click();
  const movedSearch = page.getByTestId('logo-search');
  await movedSearch.waitFor();
  await page.waitForFunction(() => {
    const status = document.querySelector('[data-testid="logo-search"] [role="status"]');
    return status && /找到|沒有可加入|搜尋失敗/.test(status.textContent);
  });
  const visualHits = await page.getByTestId('logo-match').evaluateAll((items) => items.map((item) => ({
    page: item.closest('[data-page]').dataset.page,
    x: parseFloat(item.style.left) + parseFloat(item.style.width) / 2,
    y: parseFloat(item.style.top) + parseFloat(item.style.height) / 2,
  })));
  const movedPages = visualHits.map((hit) => hit.page);
  check('whole-page matching finds two moved vector marks and one scanned mark while rejecting a mirrored decoy',
    movedPages.join(',') === '2,2,3', movedPages.join(','));
  check('the suggestions surround the shifted artwork on the preview',
    [['2', 72, 64], ['2', 15, 43], ['3', 38, 77]].every(([p, x, y]) =>
      visualHits.some((hit) => hit.page === p && Math.abs(hit.x - x) < 3 && Math.abs(hit.y - y) < 3)),
    JSON.stringify(visualHits));
  check('moved visual matches require explicit acceptance', await page.getByTestId('region-row').count() === 1);
  if (await movedSearch.getByRole('button', { name: '一起加入' }).isVisible()) {
    await movedSearch.getByRole('button', { name: '一起加入' }).click();
    await page.getByTestId('rescanning').waitFor({ state: 'hidden' });
    check('accepted visual matches become three additional regions', await page.getByTestId('region-row').count() === 4);
  }
  await movedLogoRow.locator('.file-x').click();

  // ---- scanned PDFs: B/W (CCITT G4) previews; the label is erased from the PIXELS; a box erases a body line ----
  /** fraction of dark pixels in a normalised rect of page 1's canvas */
  const darkness = (r) =>
    page.evaluate((r) => {
      const c = document.querySelector('[data-testid=pdf-preview] .pdf-page[data-page="1"] canvas');
      const d = c.getContext('2d').getImageData(Math.round(r[0] * c.width), Math.round(r[1] * c.height), Math.round(r[2] * c.width), Math.round(r[3] * c.height)).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] < 110) n++;
      return n / (d.length / 4);
    }, r);
  const freshCanvas = async () => {
    await page.waitForTimeout(300);
    await page.locator('[data-testid=pdf-preview] .pdf-page[data-page="1"] canvas').waitFor({ timeout: 15000 });
    await page.waitForTimeout(500);
  };
  // fixtures/scanned_*.pdf: 1240×1754 scan; CONFIDENTIAL inside a frame, a body line below, invisible OCR layer
  const LABEL = [140 / 1240, 150 / 1754, 400 / 1240, 50 / 1754];
  const BODY = [140 / 1240, 420 / 1754, 420 / 1240, 36 / 1754];
  const FRAME = [108 / 1240, 140 / 1754, 6 / 1240, 70 / 1754]; // left edge of the frame
  for (const f of ['scanned_bw.pdf', 'scanned_jpeg.pdf']) {
    await page.getByTestId('file-input').setInputFiles(path.join(fixtures, f));
    await page.locator('.filelist li', { hasText: f }).locator('.file-btn').click();
    await page.getByTestId('findings-panel').waitFor();
    await acknowledgeWarnings();
      await freshCanvas();
    const before = { label: await darkness(LABEL), body: await darkness(BODY), frame: await darkness(FRAME) };
    check(`${f}: scan renders in the preview`, before.label > 0.02 && before.body > 0.02, JSON.stringify(before));
    if (f === 'scanned_jpeg.pdf') {
      // box the body line (no label there — the user simply wants it gone)
      await page.getByTestId('draw-toggle').click();
      const bb = await page.locator('.pdf-page[data-page="1"]').boundingBox();
      await page.mouse.move(bb.x + bb.width * (130 / 1240), bb.y + bb.height * (410 / 1754));
      await page.mouse.down();
      await page.mouse.move(bb.x + bb.width * (570 / 1240), bb.y + bb.height * (465 / 1754), { steps: 5 });
      await page.mouse.up();
      await page.getByTestId('pending-add').click();
      await page.getByTestId('region-row').waitFor();
      await page.waitForSelector('[data-testid=rescanning]', { state: 'detached' });
      check('box on a scan erases pixels', (await page.getByTestId('region-row').innerText()).includes('清除 1 張影像中框內的像素'));
    }
    const dl = page.waitForEvent('download');
    await page.getByTestId('clean-one').click();
    if (await page.getByTestId('confirm-dialog').isVisible()) await page.getByTestId('confirm-ok').click();
    await dl;
    await page.getByTestId('clean-result').waitFor();
    check(`${f}: verification passes`, /重新掃描殘留\s*0/.test(await page.getByTestId('clean-result').innerText()));
    await page.getByTestId('view-clean').click();
    await freshCanvas();
    const after = { label: await darkness(LABEL), body: await darkness(BODY), frame: await darkness(FRAME) };
    check(`${f}: label erased from the image (OCR layer located it)`, after.label === 0, JSON.stringify(after));
    check(`${f}: frame around the label kept`, Math.abs(after.frame - before.frame) < 0.02, JSON.stringify({ before, after }));
    if (f === 'scanned_jpeg.pdf') check('boxed body line erased', after.body === 0, JSON.stringify(after));
    else check(`${f}: body text untouched`, Math.abs(after.body - before.body) < 0.005, JSON.stringify({ before, after }));
  }

  // ---- colour scan: a red rubber stamp printed over text is found on both pages; only the red ink is erased ----
  /** red / dark pixel fractions in a normalised rect of page 1's canvas */
  const inkIn = (r) =>
    page.evaluate((r) => {
      const c = document.querySelector('[data-testid=pdf-preview] .pdf-page[data-page="1"] canvas');
      const d = c.getContext('2d').getImageData(Math.round(r[0] * c.width), Math.round(r[1] * c.height), Math.round(r[2] * c.width), Math.round(r[3] * c.height)).data;
      let red = 0;
      let dark = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i] >= 110 && d[i] - d[i + 1] >= 45 && d[i] - d[i + 2] >= 35) red++;
        if (d[i] < 90 && d[i + 1] < 90 && d[i + 2] < 90) dark++;
      }
      return { red: red / (d.length / 4), dark: dark / (d.length / 4) };
    }, r);
  const STAMP_AREA = [560 / 1240, 370 / 1754, 330 / 1240, 210 / 1754];
  await page.getByTestId('file-input').setInputFiles(path.join(fixtures, 'scanned_color.pdf'));
  await page.locator('.filelist li', { hasText: 'scanned_color.pdf' }).locator('.file-btn').click();
  await page.getByTestId('findings-panel').waitFor();
  await acknowledgeWarnings();
  await page.waitForFunction(() => document.querySelector('[data-group="stamp"]')?.textContent?.includes('第 1–2 頁'), null, { timeout: 30000 });
  check('red stamp found on both pages', (await page.locator('[data-group="stamp"] li').count()) === 1);
  check('stamp pre-selected (same place on 2 pages)', await page.locator('[data-group="stamp"] li input[type=checkbox]').isChecked());
  await freshCanvas();
  const stampBefore = await inkIn(STAMP_AREA);
  const detailSeen = page.waitForSelector('[data-testid=busy-detail]', { state: 'attached', timeout: 20000 }).then(
    () => true,
    () => false,
  );
  const colorDl = page.waitForEvent('download');
  await page.getByTestId('clean-one').click();
  if (await page.getByTestId('confirm-dialog').isVisible()) await page.getByTestId('confirm-ok').click();
  await colorDl;
  await page.getByTestId('clean-result').waitFor();
  check('per-image progress shown while erasing scans', await detailSeen);
  await page.getByTestId('view-clean').click();
  await freshCanvas();
  const stampAfter = await inkIn(STAMP_AREA);
  check('stamp: red ink erased', stampBefore.red > 0.03 && stampAfter.red < 0.001, JSON.stringify({ stampBefore, stampAfter }));
  // Text under the stamp vs. the same words five lines lower that were never stamped (both on the CLEANED page: the
  // stamped original is no fair baseline — ink darkens text edges once the preview is scaled down)
  const unstamped = await inkIn([STAMP_AREA[0], STAMP_AREA[1] + (5 * 52) / 1754, STAMP_AREA[2], STAMP_AREA[3]]);
  // coarse guard against wiping the text (≈0); the exact ground-truth comparison is in tests/stamps.test.ts
  check('stamp: black text under it kept', stampAfter.dark > unstamped.dark * 0.65, JSON.stringify({ stampAfter, unstamped }));
  check('stamp: verification passes', /重新掃描殘留\s*0/.test(await page.getByTestId('clean-result').innerText()));

  // ---- an image pdf.js cannot decode must NEVER be written back as a blank picture ----
  const badPdf = await (async () => {
    const { PDFDocument, PDFName, PDFRawStream } = require('pdf-lib');
    const doc = await PDFDocument.create();
    const c = doc.context;
    const junk = new Uint8Array(400).map((_, i) => (i * 37 + 11) & 255); // corrupt JBIG2 data
    const img = c.register(PDFRawStream.of(c.obj({ Type: 'XObject', Subtype: 'Image', Width: 600, Height: 800, ColorSpace: 'DeviceGray', BitsPerComponent: 1, Filter: 'JBIG2Decode', Length: junk.length }), junk));
    const pg = doc.addPage([600, 800]);
    pg.node.set(PDFName.of('Contents'), c.register(c.flateStream('q 600 0 0 800 0 0 cm /I Do Q')));
    pg.node.set(PDFName.of('Resources'), c.obj({ XObject: { I: img } }));
    return Buffer.from(await doc.save());
  })();
  await page.getByTestId('file-input').setInputFiles([{ name: 'broken_scan.pdf', mimeType: 'application/pdf', buffer: badPdf }]);
  await page.locator('.filelist li', { hasText: 'broken_scan.pdf' }).locator('.file-btn').click();
  await page.getByTestId('findings-panel').waitFor();
  await acknowledgeWarnings();
  await page.getByTestId('draw-toggle').click();
  const badBox = await page.locator('.pdf-page[data-page="1"]').boundingBox();
  await page.mouse.move(badBox.x + badBox.width * 0.1, badBox.y + badBox.height * 0.1);
  await page.mouse.down();
  await page.mouse.move(badBox.x + badBox.width * 0.4, badBox.y + badBox.height * 0.3, { steps: 5 });
  await page.mouse.up();
  await page.getByTestId('pending-add').click();
  await page.getByTestId('region-row').waitFor();
  await page.waitForSelector('[data-testid=rescanning]', { state: 'detached' });
  let badDownload = false;
  const onDl = () => (badDownload = true);
  page.on('download', onDl);
  await page.getByTestId('clean-one').click();
  if (await page.getByTestId('confirm-dialog').isVisible()) await page.getByTestId('confirm-ok').click();
  const refused = await page.getByTestId('clean-error').waitFor({ timeout: 30000 }).then(
    () => true,
    () => false,
  );
  page.off('download', onDl);
  check('undecodable scan: cleaning refuses instead of writing a blank image', refused && !badDownload, refused ? await page.getByTestId('clean-error').innerText() : 'no error shown');

  // ---- a label in the FILE NAME is removed from the download's name ----
  await page.getByTestId('file-input').setInputFiles([{ name: 'ACME_Confidential_notes.txt', mimeType: 'text/plain', buffer: Buffer.from('meeting notes\n') }]);
  await page.locator('.filelist li', { hasText: 'ACME_Confidential_notes.txt' }).locator('.file-btn').click();
  await page.getByTestId('findings-panel').waitFor();
  await acknowledgeWarnings();
  check('a file with only classification findings is ready to export after the notice', await page.getByTestId('clean-one').isEnabled());
  check('file name label listed', (await page.getByTestId('findings-panel').innerText()).includes('檔案名稱'));
  const [nameDl] = await Promise.all([page.waitForEvent('download'), page.getByTestId('clean-one').click()]);
  check('download name drops the label', nameDl.suggestedFilename() === 'ACME_notes_clean.txt', nameDl.suggestedFilename());
  check('page has no links to the outside', (await page.locator('a[href^="http"]').count()) === 0);

  // ---- mobile layout has no horizontal scroll ----
  await page.setViewportSize({ width: 390, height: 800 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('no horizontal scroll at phone width', overflow <= 0, `overflow ${overflow}px`);
  if (shots) await page.screenshot({ path: path.join(shots, '4-mobile.png'), fullPage: true });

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
