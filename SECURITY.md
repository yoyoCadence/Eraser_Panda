# 給資安審查者：如何自行驗證 Eraser Panda

這份文件寫給要核准（或拒絕）本工具的資安 / 法遵人員。每一項都附上**你自己就能做的檢查方法**，不需要相信作者的說法。

## 1. 這個工具做什麼、不做什麼

- **做**：在使用者電腦上，把**已獲准外傳**的文件中的分級標籤字眼（Confidential、機密…）、Microsoft Purview 敏感度標籤 metadata（`MSIP_Label_*`）、公司 Logo、作者 / 公司等身分資訊移除，另存成新檔。原檔不會被修改。
- **不做**：判斷文件能不能外傳。工具假設使用者已取得授權；處理前會跳出一次性確認提醒。
- **不做**：規避以內容為基礎的偵測（EDM 精確比對、文件指紋、可訓練分類器、個資偵測）。被這類規則擋下，代表內容本身敏感，正確做法是申請例外。
- **不能處理**：Purview / RMS **加密**的檔案、有密碼的 PDF。工具會拒絕，並請使用者先在 Office 中依公司流程處理。

> 從資安角度看，這是一個「標籤移除器」，外觀和外洩工具一樣。它的正當性取決於**誰、在什麼授權下**使用，這是流程問題，不是技術能保證的。建議核准時一併規定：使用前須取得授權，並保留處理報告（見第 5 節）。

## 2. 檔案不會離開電腦

工具是單一 HTML 檔，用瀏覽器以 `file://` 開啟。所有程式碼、樣式、字型都內嵌在這個檔案裡，**沒有伺服器**。

### 2.1 內容安全政策（CSP）

檔案開頭的 `<meta http-equiv="Content-Security-Policy">`：

```
default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline';
img-src data: blob:; font-src data: blob:; worker-src blob:;
connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'
```

- `connect-src 'none'`：瀏覽器禁止頁面發出 `fetch`、`XMLHttpRequest`、WebSocket、`sendBeacon`。
- `form-action 'none'`：禁止送出表單。
- `default-src 'none'` 加上只允許 `data:` / `blob:`：不能從任何網址載入腳本、圖片或字型。
- 頁面上沒有任何指向外部網址的連結。

**自行檢查：** 用文字編輯器打開 `EraserPanda.html`，第 10–13 行即是上面這段設定。

### 2.2 內嵌的函式庫

PDF 預覽用的 pdf.js（Apache-2.0）和 PDF 處理用的 pdf-lib（MIT）原始碼中，含有 `fetch` / `XMLHttpRequest`（用來載入遠端 PDF 的功能）。本工具不使用這些功能；就算被觸發，也會被上述 CSP 擋下。

### 2.3 實測方法（擇一）

1. **斷網測試**：拔掉網路線或關閉 Wi-Fi，再用工具處理文件。功能完全正常，代表它不需要網路。
2. **開發者工具**：在 Chrome / Edge 按 F12 →「Network（網路）」分頁 → 處理幾份文件。清單中只會出現 `file:`、`data:`、`blob:` 開頭的項目，沒有任何 `http(s)://`。
3. **自動化測試**：從原始碼執行 `npm ci && npm run build && npm run e2e`。測試會用無頭 Chrome 處理 Word / Excel / PowerPoint / PDF，並在偵測到任何對外請求時失敗（檢查項目「no network requests」）。

### 2.4 OCR 版（`EraserPanda-OCR.html`）的差異

OCR 版多了離線的文字辨識（Tesseract.js，Apache-2.0；英文 / 繁體中文模型，MIT），用來找出**沒有文字層的掃描頁**上的標籤。與標準版唯一的安全設定差異：

```
script-src 'unsafe-inline' blob: 'wasm-unsafe-eval'
```

- `'wasm-unsafe-eval'` 允許執行 WebAssembly（OCR 引擎是 WebAssembly 程式）。它**不允許任何網路連線**：`connect-src 'none'` 與其他限制完全相同。
- OCR 引擎、worker、語言模型都內嵌在同一個 HTML，以 `blob:` 位址或直接傳入的 bytes 交給 worker，不從任何網址下載。
- 自動化測試（`npm run build:ocr && npm run e2e:ocr`）實際執行 OCR 並檢查零網路請求；單元測試檢查標準版的 CSP **沒有** `'wasm-unsafe-eval'`、OCR 版有。
- 不需要 OCR 時請使用標準版。

## 3. 你拿到的檔案就是審查過的檔案

單一 HTML 檔很容易被複製、轉傳、修改。CSP 也寫在同一個檔案裡，被改過的副本可以把 CSP 和上傳程式一起加進去。所以**只信任雜湊值相符的檔案**。

- 每次發佈，`release/EraserPanda.html.sha256`（OCR 版為 `release/EraserPanda-OCR.html.sha256`）都會記錄該版本的 SHA-256，單元測試會檢查兩者一致。
- 驗證方式：
  - Windows：`certutil -hashfile EraserPanda.html SHA256`
  - macOS / Linux：`shasum -a 256 EraserPanda.html`
  - 把結果和 `EraserPanda.html.sha256` 的內容（或你核准時記下的值）比對。不一致就不要使用。
- 建議：核准時記下雜湊值，公司內部只從核准的位置發放該檔案。

## 4. 瀏覽器中會儲存什麼

只使用瀏覽器的 `localStorage`，而且只存在這台電腦、這個瀏覽器：

| 內容 | 用途 |
|---|---|
| 關鍵字設定：啟用的語言、使用者自訂字眼、正規表示式 | 下次開啟沿用 |
| 使用者上傳的 Logo 樣本：檔名、感知雜湊、縮圖 | 比對文件中的 Logo |
| 輸出檔名後綴 | 下次開啟沿用 |
| 「不再提醒」的確認旗標 | 只提醒一次 |

**文件內容不會被儲存**。關閉分頁後，處理過的文件只存在於使用者下載的檔案中。

**自行檢查：** F12 →「Application（應用程式）」→ Local Storage。

## 5. 處理報告（稽核紀錄）

清除後可下載 CSV / JSON 報告，內容是：
- 原檔名、輸出檔名、處理時間；
- 原檔與輸出檔的 SHA-256，可用來對應實際外傳的檔案；
- 每一項**被移除、被保留、需手動處理**的標籤字眼與位置。

報告**刻意不含**文件的其他內容，避免報告本身外洩。代價是：使用者**手動框選**的區域，報告只會記錄「框選區域・第 3–10 頁」，**不會記錄框內原本是什麼**。若公司需要可追溯框選內容，請要求使用者自行保留清除前後的對照。

注意：報告會含原始**檔名**；若檔名本身敏感，報告也應依內部文件處理。

## 6. 授權與供應鏈

- 只使用寬鬆授權（MIT / Apache-2.0 / BSD）的套件，清單見 `package.json`。
- 打包時所有相依套件都內嵌進單一 HTML，執行時不會再下載任何東西。
- 原始碼、需求、測試都在本 repository；每次變更都經過 Pull Request 與 CI（型別檢查、單元測試、E2E 零網路測試）。

## 7. 回報問題

發現安全問題（例如任何可能讓頁面連網，或讓文件內容寫進報告的情況），請在本 repository 開 issue，**不要附上真實的文件內容**。
