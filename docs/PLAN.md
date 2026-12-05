# Eraser Panda — 實作計畫與進度 (Plan & Status)

> **接手的 agent 請先讀這份檔案與 `AGENTS.md`。** 每個里程碑完成 = 一個 PR，合併進 `main` 後再開下一個。
> 狀態：✅ 完成　🚧 進行中　⬜ 未開始

## 1. 技術架構

```
┌─────────────────────────── 單一 HTML（vite-plugin-singlefile 內嵌全部 JS/CSS）──────────────────────────┐
│ UI (Preact)                                                                                             │
│   DropZone → FileList → FindingsPanel（勾選/例外/一鍵全刪）→ Preview（處理前/後）→ Download / ZIP / Report │
├─────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ core/  （與格式無關）                                                                                    │
│   rules.ts      預設關鍵字庫 + 使用者規則（字串 / regex / 整字 / 大小寫）                                 │
│   normalize.ts  全形→半形、大小寫、空白折疊，並保留「正規化字元 → 原始字元」的索引對照                       │
│   matcher.ts    在一段文字上找出所有命中區間                                                               │
│   segments.ts   ★ 跨片段比對：多個片段（Word run / PDF 繪字指令）串接後比對，再把命中區間映射回各片段          │
│   types.ts      Finding / ScanResult / FormatHandler 介面                                                 │
├─────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ formats/ooxml  docx / xlsx / pptx：fflate 解壓 → DOMParser → 各 part 掃描/刪除 → 只重寫有變動的 part       │
│ formats/pdf    pdf-lib（物件模型/存檔）+ 自寫內容串流 lexer/直譯器（字型解碼、字寬補位、座標）             │
│                pdf.js 只負責畫面預覽渲染                                                                  │
│ formats/text   txt / csv / md                                                                            │
├─────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ verify/        對輸出檔重新掃描 + 原始位元組（含解壓串流）掃描 → 殘留報告                                    │
└─────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

### 核心介面（`src/core/types.ts`）

```ts
interface FormatHandler {
  id: 'docx' | 'xlsx' | 'pptx' | 'pdf' | 'text';
  scan(input: Uint8Array, rules: CompiledRules): Promise<ScanResult>;          // 找出所有 Finding
  apply(input: Uint8Array, rules: CompiledRules, removeIds: Set<string>): Promise<Uint8Array>; // 產出新檔
}
```

- `apply()` 會用同一份規則重新掃描，因此 Finding 的 `id` 必須是 **由位置決定的穩定 ID**（例如 `word/header1.xml#p3@12-24`），同一份輸入 + 同一份規則永遠得到同一組 ID。
- 原始檔只讀，不會被改寫；輸出一律是新的 `Uint8Array`。

### 關鍵設計決策

| 決策 | 選擇 | 理由 |
|------|------|------|
| PDF 刪字 | 自寫內容串流編輯（依字形解碼比對，移除字形並以 `TJ` 位移補位） | 真刪除、可處理旋轉浮水印；MuPDF 是 AGPL 且其「區域式」redaction 對斜放浮水印會誤刪內文 |
| PDF 預覽 | pdf.js（Apache-2.0），以 fake worker 內嵌執行 | `file://` 下無法載入外部 worker |
| Office 解析 | fflate + 原生 DOMParser | 輕量；未修改的 part 原 bytes 保留 |
| UI | Preact + TypeScript | 小（~4KB）、React 寫法人人會 |
| 打包 | Vite + vite-plugin-singlefile | 產出單一 HTML，可離線、可 `file://` |
| 網路 | CSP `connect-src 'none'` | 以技術手段保證檔案不外流 |
| 測試 | Vitest（happy-dom）+ Playwright E2E；fixtures 由 `scripts/` 產生 | 環境已有 LibreOffice / python-docx / openpyxl / reportlab |

## 2. 里程碑

| # | 里程碑 | 內容 | 狀態 |
|---|--------|------|------|
| M0 | 專案骨架 | 需求/計畫/交接文件、Vite+TS+Preact、單檔 HTML 打包、CSP、拖曳區、CI | ✅ |
| M1 | 比對核心 | 預設關鍵字庫、正規化、整字/regex、跨片段映射、穩定 ID | ✅ |
| M2 | OOXML 引擎 | docx/xlsx/pptx 全 part 文字掃描與刪除（含頁首頁尾、浮水印、文字方塊、註解、母片、圖表、Excel 頁首頁尾代碼與公式）；core/app/custom props、MSIP、LabelInfo、customXml；rels/Content_Types 清理 | ✅ |
| M3 | UI v1（Office 可用） | 檔案清單、發現清單（依類型/位置分組、勾選例外、一鍵全刪、只取消內文）、文字片段預覽、下載 `_clean` 檔 | ✅ |
| M4 | PDF 基礎 | pdf-lib 載入、Info/XMP/MSIP 移除、圖章/註解/書籤/表單、孤兒物件 GC、pdf.js 頁面預覽 | ✅ |
| M5 | PDF 內文刪除 | 內容串流 lexer/直譯器、字型解碼（ToUnicode、WinAnsi/Differences、CID）、命中字形移除 + 字寬補位、Form XObject、Watermark Artifact、座標 → 預覽高亮 | ✅ |
| M6 | Logo | PDF 圖片 XObject 定位與跨頁重複偵測、Office 頁首/母片圖片、上傳樣本感知雜湊比對、刪除並清理 | ✅ |
| M7 | 預覽強化 | PDF 高亮 + 處理前/後對照；docx/xlsx/pptx 結構化預覽 | ✅ |
| M8 | 信任與批次 | 輸出驗證（殘留 0）、稽核報告 JSON/CSV、多檔 ZIP、設定匯出/匯入 | ✅ |
| M9 | 強化與發佈 | Playwright E2E（含「零網路請求」）、效能、加密/舊格式/損毀檔訊息、身分資訊、`release/EraserPanda.html` | ✅ |
| v1.2 | 框選區域與進度 | PDF 預覽框選 + 頁面範圍真刪除、跨頁發現逐頁標示、清除進度視窗 | ✅ |
| v1.3 | 掃描件與信任 | 像素層級刪除（掃描頁）、黑白掃描預覽修正、檔名、誠實結果、頁面縮圖、資安審查文件 | ✅ |
| v1.4 | 紅色印章 | 彩色掃描的紅色印章偵測與「只除紅墨」清除、清除時逐張影像進度 | ✅ |
| v1.5 | OCR 版 | `EraserPanda-OCR.html`：沒有文字層的掃描頁以 Tesseract 離線辨識標籤並清除像素；標準版不變 | ✅ |

每個里程碑的細項與完成紀錄寫在下方「進度日誌」。

## 3. 進度日誌

### M0 專案骨架
- [x] `docs/REQUIREMENTS.md`、`docs/PLAN.md`、`AGENTS.md`
- [x] Vite + TS + Preact + 單檔打包（`dist/index.html` ≈ 28 KB）+ CSP `connect-src 'none'`
- [x] 拖曳區（整個視窗皆可放）/ 選檔；格式偵測以 magic bytes 為準（含舊格式、加密檔的人話錯誤訊息）
- [x] Vitest（happy-dom）+ `e2e/smoke.cjs`（file:// 開啟、零網路請求、零 console error）+ GitHub Actions CI

### M1 比對核心
- [x] `core/normalize.ts`：逐 code point NFKC + 大小寫摺疊 + 空白折疊 + 去除零寬字元，保留正規化 → 原始索引對照
- [x] `core/rules.ts`：預設字庫（英 / 繁 / 簡 / 日 / 韓），刻意排除 Internal、Private、General、Public、單字「密」等高誤判字；`userRule()` 自訂規則；穩定 rule id
- [x] `core/matcher.ts`：字面規則 → regex（片語內空白可有可無、CJK 字距空白容忍、整字邊界不含 CJK）；使用者 regex；重疊命中取聯集（最長規則命名）
- [x] `core/segments.ts`：跨片段比對（Word run / PDF 繪字指令）→ 每片段刪除區間；virtual 片段（推測空白）不參與刪除；上下文片段；`wholeUnit`（整段只有標籤 → 高信心）
- 已知取捨：英文整字比對下 `time-sensitive` 會命中 `sensitive`（連字號是邊界），交給使用者例外處理

### M2 OOXML 引擎（`src/formats/ooxml/`）
- [x] `package.ts`：fflate 解壓、延遲解析、**只重寫 dirty part**（其餘 bytes 原封不動，有測試）、rels 解析、`removePart()` 同步清 rels + Content_Types、固定 zip 時間戳（可重現輸出）
- [x] `units.ts`：TextUnit（一段可比對文字 + 各片段在 XML 的位置）→ Candidate（Finding + 刪除動作）；同一單元的多個刪除一次套用
- [x] `docx.ts`：內文 / 頁首 / 頁尾 / 註腳 / 章節附註 / 註解 / 建置組塊；跨 run 比對；文字方塊；追蹤修訂刪除文字（`w:delText`）；VML WordArt 浮水印（整個物件移除）；**欄位結果被改動時自動 unlink**（避免 DOCPROPERTY 重新帶回標籤或顯示錯誤）
- [x] `xlsx.ts`：共用字串（標示 Sheet!A1 位置）、inline 字串、**公式只動字串常值**（不碰 `'Sheet'!A1` 參照）、公式快取結果、頁首頁尾代碼解析（`&L &C &R &"字型" &12 &K &&`）、註解、討論串註解、繪圖文字、圖表、樞紐快取；工作表名稱 **只回報不改名**
- [x] `pptx.ts`：投影片 / 母片 / 版面配置 / 備忘稿 / 頁尾 placeholder / SmartArt / 註解 / 圖表
- [x] `drawingml.ts`：通用 a:p 段落、圖表標題與 strCache 快取字串
- [x] `metadata.ts`：core（標題/主旨/關鍵字/描述/類別/狀態）、**身分資訊**（作者/上次修改者/公司/管理者）、app.xml 其他文字、custom.xml（MSIP_Label_* 依 GUID 合併為一項、分級名稱屬性、命中字眼的屬性；無關屬性保留）、`docMetadata/LabelInfo.xml`、customXml（SharePoint 分級欄位）、**文件縮圖 thumbnail.jpeg**（第一頁截圖會留下標籤與 Logo）
- [x] `handler.ts`：**內嵌 Office 檔遞迴處理**（例如 PPT 圖表內嵌的 xlsx）；巨集 / OLE 內嵌物件 / Strict OOXML 警告
- [x] `core/segments.ts` 加入 `tidyRange()`：刪除後整理空白、分隔符號、括號、中文標點（`Restricted | Internal Use Only | Page 1` → `Page 1`）
- [x] 樣本產生器 `scripts/make_fixtures.py`（`npm run fixtures`）+ 測試：穩定 ID、清理後殘留 0、未選取時 bytes 完全相同、例外保留、python-docx/openpyxl/python-pptx 可開啟；另以 LibreOffice 轉 PDF 人工確認可開且標籤消失
- 已知缺口（之後處理）：Excel 工作表層級 customPr（二進位）、Word 欄位代碼 `instrText` 內的字串、註解作者 / people.xml 身分資訊、MIP 內容標記圖形（MSIPCMContentMarking）目前只刪文字不刪圖形、超大 xlsx 的 DOM 記憶體用量

### M3 UI v1（Office + 純文字可用）
- [x] 首頁：拖曳區 + 四步驟說明 + 責任聲明；工作區：左側檔案清單（狀態 / 發現數 / 移除）、右側發現面板
- [x] 發現依位置分組（敏感度標籤 / 浮水印 / 頁首頁尾母片 / 內文 / 其他 / 文件屬性 / 僅提示），群組三態勾選、上下文高亮、位置、信心度與說明標籤
- [x] 一鍵清除並下載 `*_clean.*`；全選 / 全不選 / **保留內文語句**；篩選；例外以刪除線虛框顯示
- [x] 清除後自動重新掃描輸出檔 →「驗證殘留 N」（M8 會再加原始 bytes 層級的驗證）
- [x] 多檔「全部清除並下載 ZIP」
- [x] 關鍵字設定：內建字庫依語言開關、個別停用、自訂字眼（公司名 / 專案代號）、自訂 regex（即時驗證）；存 localStorage（失敗時退回預設）；變更後自動重新掃描
- [x] 純文字 handler（txt / csv / md）：逐行比對、保留換行與 BOM；Big5 / GB18030 / Shift_JIS 解碼（輸出改 UTF-8 BOM 並提示）
- [x] E2E（file://）：舊格式訊息、docx 發現、例外保留、下載內容驗證、殘留 0、自訂字眼、ZIP、手機寬度無水平捲動、零網路、零 console error
- 暫時：PDF 顯示「開發中」（M4/M5 實作）

### M4 PDF 基礎（`src/formats/pdf/`）
- [x] `core/candidates.ts`：TextUnit / Candidate 模型自 OOXML 抽出為通用模組，PDF 共用
- [x] `pdfdoc.ts`：pdf-lib 載入（加密檔給出可行動的錯誤訊息）、字串編解碼、**GC：刪除所有自 trailer 不可達的物件**（增量更新舊版本、孤兒物件、舊 object stream）、旋轉感知的座標正規化
- [x] `metadata.ts`：Info 字典（標題等文字切除、作者 / Company 身分資訊、`MSIP_Label_*` 依 GUID 合併、分級名稱鍵）、XMP（含標籤 / 字眼 / 作者 → 整段移除）、PieceInfo
- [x] `structure.ts`：註解（標準分級圖章 `/Confidential` `/TopSecret`…、內容命中字眼的任何註解連同 Popup；附件註解）、書籤標題、文件附件（name tree）
- [x] `render.ts` + `ui/PdfPreview.tsx`：pdf.js worker 以 blob: 內嵌（file:// + CSP 下可用，E2E 驗證實際有畫出像素）；延遲渲染、高亮框、📍定位閃爍、點高亮框反查清單、原始 / 清除後切換
- [x] `verify/raw.ts`：原始位元組驗證器（PDF 每個串流依 `/Filter` 鏈解碼 Flate / ASCII85 / ASCIIHex；zip 逐 part 含巢狀；XML 實體與 PDF hex / UTF-16 字串展開）——測試證明增量更新殘留的 `CONFIDENTIAL` 在清理後消失
- [x] 樣本 `scripts/make_pdf_fixtures.py`：office.pdf（LibreOffice 匯出 + MSIP / XMP / 圖章 / 書籤 / 附件）、incremental.pdf、reportlab.pdf（標準字型、斜向浮水印、逐字繪製、CJK CID 字型、重複 Logo）
- ~~暫時警示~~（M5 已移除）
- 已知限制：加密 PDF（含僅有權限密碼者）目前直接拒絕 → M9 評估實作標準安全處理常式解密

### M5 PDF 頁面文字（`src/formats/pdf/content/`）
- [x] `lexer.ts`：內容串流 → 指令清單（含精確 byte 範圍）；字面 / hex 字串、陣列、字典、名稱 `#xx`、註解、inline image（BI…ID…EI）
- [x] `fonts.ts`：ToUnicode CMap（bfchar / bfrange 含偏移與陣列 / 連字）、WinAnsi / MacRoman / Standard + `/Differences`（字形名稱、`uniXXXX`、`uXXXX`）、Type0：Identity、UCS2 / UTF16 預定義 CMap、**Big5 / GBK / Shift_JIS / EUC-KR 預定義 CMap 以 TextDecoder 解碼**、內嵌 Encoding CMap（codespace / cid）；字寬：`/Widths`、`/W` `/DW`、Type3 `FontMatrix`、**標準 14 字型 AFM 字寬**（`scripts/gen_std_widths.py` 產生）
- [x] `interpret.ts`：q/Q、cm、BT/ET、Tf Tc Tw Tz TL Ts Td TD Tm T*、Tj TJ ' "、BDC/BMC/EMC（`/Artifact` Watermark / Header / Footer、OCG 名稱）、Form XObject 遞迴（共用表單只解析一次並記錄出現頁數）、圖片位置（M6 用）；每個字形的使用者空間四邊形
- [x] `textScan.ts`：依基線把字形串成「視覺行」（跨 BT 區塊、逐字繪製也能接起）、推測空白；位置分類（Artifact → 浮水印 / 頁首頁尾；斜向文字 → 浮水印；上下 10% → 頁首頁尾；共用表單 → 重複內容）；高亮框
- [x] 重寫：受影響的顯示指令改寫為 `TJ`，被刪字形以**精確字寬（含 Tc / Tw / Tz）位移補位** → 同行後續文字位置不變（測試誤差 < 0.01pt）；其他 bytes 原封不動；頁面內容寫成單一新串流、Form XObject 原地替換並保留字典
- [x] 註解外觀串流（AP）文字偵測：自訂圖章、浮水印註解
- [x] 測試：合成 PDF（TJ 字距拆字、' 與 " 運算子、Tc/Tz、Artifact 浮水印、跨頁共用 Form、inline image、註解保留）、LibreOffice 與 reportlab 真實輸出（pypdf strict 解析、文字抽取確認）
- 已知限制：**轉成向量外框的文字**（例如 LibreOffice 匯出的藝術字浮水印、「文字轉外框」）不是文字，無法偵測；Identity-H 字型缺 ToUnicode 時無法辨識（會警示）；直書字型補位為近似值；inline image 資料中剛好出現「空白 EI 空白」的極端情況

### M6 Logo
- [x] `core/image.ts`：PNG 編 / 解碼（不需 canvas，測試可用）、**dHash 感知雜湊 + 長寬比**（縮放、重新壓縮後仍可比對；透明背景先合成白底）、縮圖
- [x] PDF（`pdf/images.ts`）：圖片 XObject 解碼（Flate / ASCII85 等鏈、PNG predictor、RGB / Gray / CMYK / ICC / Indexed、1-bit、SMask 透明；JPEG 交給瀏覽器）；啟發式：**同一圖片出現在 2+ 頁（含共用 Form）→ 高**、頁首頁尾帶 → 中、封面頂部 → 低（不預選）、符合樣本 → 高；忽略整頁圖（掃描 / 背景）與極小圖；移除＝刪除所有 `Do` / inline image 指令 + 移除資源參照 → GC 連圖片資料一起清掉（測試確認輸出不再有 `/Subtype /Image`）
- [x] Office（`ooxml/images.ts`）：Word 頁首頁尾圖片與**圖片浮水印**、PowerPoint 母片 / 版面配置圖片與 2+ 張投影片重複的圖片、Excel 2+ 工作表重複圖片與**頁首頁尾圖片（`&G` + legacyDrawingHF VML）**；**依內容（bytes 雜湊）分組**（openpyxl / Office 會把同一 Logo 存成多個檔）；移除圖形元素（含 mc:AlternateContent）後清理無引用的 rels 與 media；一般圖片不誤判（測試）
- [x] UI：「Logo / 圖片」群組、縮圖、設定中**上傳 Logo 樣本**（瀏覽器計算雜湊，存 localStorage）、`ScanContext.decodeImage` 注入瀏覽器 JPEG 解碼
- 已知限制：EMF / WMF（Office 常見向量 Logo）無法產生縮圖或雜湊，只能靠位置啟發式；PDF 中以向量路徑繪製的 Logo 無法偵測

### M7 預覽
- [x] PDF：視覺預覽 + 文字 / 圖片 / 註解高亮框 + 原始 / 清除後切換（M4–M6 完成）
- [x] Office / 純文字：**結構化文字預覽**（`core/preview.ts`）—— 依投影片、頁首頁尾、工作表、內文分區，顯示命中段落與前後文（PPT 顯示整張投影片文字），所有命中處高亮；例外以虛線刪除線顯示；清單 📍 ↔ 預覽雙向定位
- 決策：不引入 docx-preview 等渲染器 —— 只支援 Word、體積大、且無法把 Finding 精確對應到渲染結果；結構化預覽直接來自引擎的文字單元，對應精確且三種格式通用

### M8 信任與批次
- [x] 清除後**雙重驗證**：重新結構化掃描殘留 + **原始位元組殘留**（`verify/raw.ts`，獨立於掃描器）；有殘留時列出位置與上下文；有保留項目時標示為預期
- [x] **稽核報告** CSV（UTF-8 BOM、CSV 注入防護）/ JSON：檔名、輸出檔名、時間、**原檔與輸出 SHA-256**、每一項已移除 / 保留 / 需手動處理的字眼與位置；**刻意不含文件其他內容**（報告本身不外洩）；報告不會被放進給外部的 ZIP
- [x] 多檔 ZIP（M3）
- [x] 設定**匯出 / 匯入**（JSON，匯入時嚴格 sanitize），讓團隊共用同一套字眼與 Logo 樣本
- [x] 首次清除前的**一次性確認**：提醒本工具不判斷可否外傳（可勾選不再提醒，存 localStorage）
- 實測：清除全部後原始位元組殘留只剩 Excel 工作表名稱（設計上只提示）

### M9 強化與發佈（v1.0.0）
- [x] **效能實測與修正**：5 萬列 Excel 原本在 DOM 解析時記憶體爆掉 → 工作表改為**片段策略**（`OoxmlPackage.fragment()`：只把命中的儲存格 / 頁首頁尾切成小 DOM，存檔時拼回原文字；共用字串參照用 regex）；原始位元組驗證分段掃描。實測：5 萬列 xlsx 掃描 1.4s / 清除 1.9s；200 頁 PDF 掃描 1.8s / 清除 2.0s（Node）
- [x] **註解 / 追蹤修訂作者去識別化**（Word `w:author`、`people.xml` 帳號 ID、Excel 註解作者 / persons、PowerPoint commentAuthors / authors）→ 改為「Author」
- [x] Word 欄位代碼（`w:instrText`）內的字眼
- [x] 強韌性測試：截斷 / 非 Office 的 zip、損毀 XML、權限密碼 PDF、截斷 PDF、畸形內容串流 —— 一律給出可行動訊息而非當機
- [x] 版本號 v1.0.0、頁尾、`npm run release` → **`release/EraserPanda.html`**（使用者直接下載這個檔）
- [x] README：截圖、功能表、信任機制、已知限制
- 決策（不做）：
  - **Web Worker**：引擎依賴 DOMParser，Worker 中不可用；改以片段策略控制記憶體、主執行緒分段讓出。若未來要做，需把 XML 層換成可在 Worker 執行的解析器並以同一套測試驗證
  - **解除 PDF 權限密碼**：技術上可行（標準安全處理常式），但屬於繞過文件保護，與本工具「只移除標籤」的定位不符；維持拒絕並建議「列印成 PDF」
  - **英文介面**：目標使用者為繁中，暫不做

### v1.1.0 程式碼審查與修正（bug hunting）
方法：逐模組審查 + 以**第二家產生器**（LibreOffice 重新存檔的 Office 檔、Tagged PDF）實測 + **種子化 fuzz 測試**（並以突變測試證明 fuzz 抓得到錯誤）。
- 🐛 **CSV / TSV 欄位錯位**：整理邏輯把 `,` `;` Tab 當成散文分隔符號一起刪 → `Plan,Confidential,2024` 變 `Plan,2024`。分隔資料（副檔名或內容判斷）改為只吸收空白
- 🐛 **使用者例外被靜默重設**：變更設定觸發重新掃描時，選取狀態回到預設 → 原本保留的例外會在下次清除時被刪。改為依 finding id 沿用使用者決定（單元 + E2E 測試）
- 🐛 **people.xml / authors.xml 帳號屬性被設成空字串**：改為移除 presenceInfo、填入 Office 自己用的占位值
- 🐛 清除失敗後檔案變成無法使用的錯誤項目 → 保留掃描結果並顯示錯誤，可重試
- 🐛 **Excel 表格欄位名稱**：只改儲存格會與 tableColumn/@name 及 `Tbl[欄位]` 參照不一致 → 損壞活頁簿。改為僅提示（`TextUnit.reportOnly`）
- 🐛 Word HYPERLINK 欄位被 unlink 而失去連結 → 靜態欄位保留
- 🐛 資料夾拖放變成「無副檔名」錯誤；`webkitdirectory=""` 在 Preact 中是 falsy 屬性（E2E 抓到）
- 📈 共用字串表改為逐項片段解析：15 萬字串的活頁簿掃描 2.5s→1.1s、清除 5.1s→2.0s、記憶體 +297MB→+25MB
- ➕ 新涵蓋：圖片 / 圖形**替代文字**、Excel **資料驗證下拉清單與提示**、**條件式格式規則**（整條移除，避免 `SEARCH("")` 套用全部）、Excel 定義名稱（名稱僅提示、值中字串清除）、PowerPoint 版面配置名稱、**PDF 表單欄位**（值 / 提示 / 選項，重建外觀）、**Tagged PDF 結構樹**（/Alt /ActualText）
- ➕ **掃描型 PDF 誠實告知**：OCR 隱形文字層可移除，但影像中的標籤無法移除 → 文件層級警示（避免「殘留 0」造成錯誤安全感）
- ➕ 拖曳 / 選擇整個資料夾（略過 `~$` 鎖定檔、隱藏檔、不支援格式並告知數量）
- ➕ 整字比對把 `_` 視為分隔（`ACME_Confidential_2024.docx`）
- 測試：97 → 131 單元測試（含 2 組 fuzz、LibreOffice 產生器矩陣、表單 / 結構樹 / 掃描 / 表格樣本），E2E 27 → 30 項

### v1.2.0 框選區域、跨頁標示、清除進度（使用者回饋）
使用者回饋三點：(1) 要能在預覽區直接框選要移除的區塊，並指定「第幾頁到第幾頁、同一位置都移除」；(2) 清除時沒有任何提示，不知道是否在跑；(3) 第 86、87 頁左上 / 右上的 Logo 在清單與預覽都沒標示，清除後卻被刪掉（目的達到，但必須看得到）。
- 🐛 **跨頁發現只標第一頁**：共用 Logo（同一個圖片物件畫在每一頁）與共用表單（頁首）的高亮框只算了第一次出現的位置 → 新增 `Finding.highlights`（每頁的位置）；清單位置改為「第 1–87 頁・頁首圖片」
  - `interpret.ts` 記錄每一次 Form XObject 的 `Do`（`formCalls`）與解譯時的矩陣（`formBase`）→ `placementsOf()` 把解譯座標換算到**每一個實際放置位置**（含巢狀表單、同一頁畫兩次、各頁位置不同）。舊的 `formUses` 對巢狀表單只記到第一頁，這也一併修正了「共 N 頁」的計數
  - Logo 改為**依圖片內容分組**（某些產生器每頁各嵌一份相同的 Logo → 以前變成 87 個「頁首圖片」各自判斷；現在是一項、高信心、87 頁都標示）
- ➕ **框選區域（PDF）**：`ScanContext.regions`（以顯示頁面 0..1 正規化的矩形 + 起訖頁）→ `formats/pdf/regions.ts` 每個區域產生一個 `region:<id>` 發現。判定（逐頁、在該頁自己的位置）：
  - 文字：字形中心在框內 → 移除字形並以字寬補位（同一行後面的字不動）
  - 圖片：一半以上在框內 → 移除該次放置；**只有一部分在框內的不動並提示**（例如掃描頁，圖片不能局部刪除）；所有放置都被刪除時，圖片資料一併從檔案移除
  - 向量圖形：路徑（含控制點）的外框 ≥ 90% 在框內才移除 → 橫跨框邊的表格線不會被誤刪；**裁切路徑（W / W*）永不移除**（會讓被裁掉的內容露出來）
  - 註解（圖章、文字方塊…）：一半以上在框內 → 移除；表單欄位 / 連結不動
  - 跨頁共用物件（表單）：只有在「每一個使用位置都在範圍內」時才改共用物件，否則保留並提示把範圍擴大 —— 避免刪到使用者沒選的頁面
  - 框內沒有可移除內容 → 不產生發現（驗證時就不會被算成殘留），清單仍顯示該區域與原因
  - 報告只寫「框選區域・第 3–10 頁」，**不寫框內文字**（框內文字只在畫面上作為確認用）
- ➕ UI：預覽上方「✂️ 框選要移除的區域」→ 在任一頁拖曳 → 設定「第 X 頁到第 Y 頁」（只有這頁 / 到最後一頁 / 全部頁面，範圍內各頁即時預覽）→ 加入；清單最上方「手動框選區域」可勾選例外、改頁面範圍、定位、刪除；區域變更時在背景重新掃描，預覽不重新載入（以掃描世代編號丟棄過期結果）
- ➕ 沒有任何發現的 PDF 也顯示預覽，才能框選（以前只顯示「沒有找到」）
- ➕ **清除進度視窗**：全螢幕遮罩、目前檔案、四個步驟（移除 → 重新掃描驗證 → 原始位元組驗證 → 報告）、批次「第 N / M 個檔案」與進度條；步驟之間等瀏覽器真的畫出一格再繼續（`requestAnimationFrame`，背景分頁以計時器備援）；轉圈是 transform 動畫，主執行緒忙碌時仍由合成器持續轉動
- 🐛 切換檔案時「原始 / 清除後」狀態沿用上一個檔案 → 新檔的高亮框被隱藏（E2E 抓到）
- 審查修正（PR 自動審查找到、已以測試證明）：
  - 🐛 Logo 合併只比對像素 bytes → 像素相同但遮罩（SMask）/ 色彩空間 / Decode 不同的圖片（外觀不同）會被當成同一個 Logo 一起刪 → 改為 `imageFingerprint()`：連同影響外觀的字典內容（被參照的遮罩、ICC 依內容）一起比對，`/Name` 等不影響外觀的鍵忽略
  - 🐛 背景重新掃描期間使用者改了勾選，掃描完成時被舊的勾選狀態蓋回 → 掃描完成時才讀取最新勾選
  - 🐛 框選區域剛加入、背景掃描還沒完成時按「全部清除並下載 ZIP」，會用舊的發現清單清除（漏掉新區域）→ 掃描中停用批次按鈕並在執行時再檢查一次
- 決策：**Office 不做框選** —— Word 沒有固定頁面（重新排版），結構化預覽也不是版面；Office 的固定位置內容（頁首頁尾、母片）原本就整區處理，其他字眼用自訂關鍵字
- 測試：131 → 144 單元測試（`tests/regions.test.ts`：區域只影響範圍內頁面、20 萬點路徑不爆堆疊且未框選時不追蹤路徑、共用 / 巢狀表單、部分重疊圖片、裁切路徑與表格線保留、字寬補位、空區域、穩定 id、旋轉頁座標互逆、跨頁高亮、同內容 Logo 合併、遮罩不同的圖片不合併、背景掃描保留使用者勾選）；E2E 30 → 41 項（逐頁 Logo 標示、拖曳框選、頁面範圍、進度視窗出現並關閉、輸出內容逐頁檢查）

### v1.3.0 掃描件、檔名、誠實的驗證結果、資安審查（使用者回饋：掃描件很多）
**剛需分析（使用者同意的順序）**：剛需 = 不做就會讓「已核准文件上傳不被誤擋」失敗的事。兩種失敗：清完仍被擋（使用者失去信任或改用其他手段）、使用工具本身變成事故。
- ➕ **檔名**：`ACME_Confidential_Q3.pdf` 以前清完是 `ACME_Confidential_Q3_clean.pdf` —— 內容乾淨、檔名還寫著 Confidential。檔名中的字眼現在是發現項目（`filename#…`，可例外），輸出檔名移除並整理分隔符號（`ACME_Q3_clean.pdf`）；驗證時也掃描輸出檔名；輸出後綴可在設定中修改（`_clean` 本身也可能引起注意）。改後綴不會觸發重新掃描
- ➕ **誠實的結果**：「殘留 0」只代表本工具找的東西清掉了。結果區分「已清除」與「上傳仍可能被擋：本工具沒有處理的部分」（文件層級警示、只能手動處理的項目、保留的例外），並說明 DLP 也可能比對內容本身
- ➕ **PDF 頁面縮圖 `/Thumb`**：整頁的小圖會留下標籤與 Logo（Office 的 thumbnail.jpeg 早已處理，PDF 沒有）
- ➕ **資安審查**：`SECURITY.md`（可自行驗證的檢查方法：CSP、斷網、開發者工具、E2E、雜湊、儲存內容、報告內容）；`npm run release` 同時寫出 `release/EraserPanda.html.sha256`，單元測試檢查兩者一致、CSP 完整、頁面沒有外部連結；頁尾的 GitHub 連結改為純文字（頁面上唯一能連網的元素）
- ➕ **像素層級刪除（掃描頁）** `formats/pdf/pixels.ts`：解碼影像 → 把範圍內的像素換成周圍紙張的顏色 → 重新編碼成**新的**影像物件，只讓受影響的那次放置指向它；原影像在沒有任何放置使用後被 GC 移除。不是蓋框
  - 範圍來源：(1) 掃描檔的 **OCR 隱形文字層**命中的字（字框加大邊距）；(2) 框選區域與影像部分重疊時（以前是「無法局部刪除」）
  - 解碼：引擎內（Flate / LZW / ASCII / RunLength，8-bit 或 1-bit，Gray / RGB / CMYK / Indexed / ICC，含 /ImageMask 與 /SMask）；瀏覽器 JPEG 全解析度；其餘（CCITT G4、JBIG2、JPEG 2000、/Decode）用 pdf.js 渲染只含該影像的單頁 PDF，一個像素對一個樣本
  - 編碼：黑白維持 1-bit、遮罩維持 /ImageMask、原本是 JPEG 的重新以 JPEG 編碼（q=0.92），其他 Flate；有 /SMask 時框內同時設為透明，連輪廓都不留
  - 安全：每個改寫的影像都重新解碼檢查「範圍內已是均勻紙色」，否則整個清除失敗並告知；pdf.js 解碼失敗會略過影像 → 預先塗上不可能出現的顏色，殘留就視為「無法解碼」，**絕不把空白當成結果**（否則會把整頁掃描清空）
  - 驗證：一般重新掃描看不出像素已清；驗證掃描（`ScanContext.verify`）會解碼影像，只有範圍內仍有內容時才算殘留
  - 只處理頁面內容直接畫的影像（共用表單會影響其他頁）；同一影像在多頁出現時，只有範圍內的頁面改畫清除後的副本
- 🐛 **黑白掃描在預覽中是空白的（v1.0 起）**：pdf.js 5 以另外的模組解碼 CCITT / JBIG2 / JPEG 2000，執行時從網址載入；`file://` + `connect-src 'none'` 下載不到 → 影像被略過。改為把兩個 JS 版解碼器內嵌，以 blob: URL 交給 worker（CSP 已允許 `script-src blob:`，不需要 WebAssembly、仍然不連網）；`workerPatch.ts` 有單元測試，pdfjs-dist 升級若改變載入方式會直接失敗。單檔 HTML 2.3MB → 2.8MB
- 審查修正（PR 自動審查找到、皆以先失敗後通過的測試證明）：
  - 🐛 **解碼失敗偵測失效**：pdf.js 繪製前會自己把畫布塗白，把預先塗上的偵測色蓋掉 → 無法解碼的影像會被當成空白寫回（整頁清空）。改由 pdf.js 的 `background` 參數塗偵測色。E2E 以損毀的 JBIG2 影像重現：修正前清除「成功」並寫回空白，修正後清除失敗並告知
  - 🐛 檔名含 emoji 時刪錯位置（比對用 UTF-16 位置、刪除用 code point）：`📄_Confidential_report` → `📄_Creport`。改以 UTF-16 位置切除
  - 🐛 有 `/Mask`（色鍵或遮罩）的影像重新編碼後失去透明度，影響框外範圍 → 不支援像素清除（照實提示）
- 樣本：`scanned_bw.pdf`（CCITT G4 黑白掃描）、`scanned_jpeg.pdf`（JPEG 灰階、米白紙色），都含與影像對齊的 OCR 文字層
- 決策：**OCR 引擎尚未加入**。多數掃描檔已有 OCR 文字層（可用 Ctrl+F 搜尋即是），先用它定位；沒有文字層的掃描件與印章、手寫用框選。Tesseract.js 另做試做（檔案大小約 +15–35MB、CSP 需加 `wasm-unsafe-eval`，建議另出 OCR 版 HTML），由使用者看數據決定
- 決策：**工程數據驗證是另一個工具**。容錯完全不同（找標籤漏抓可補救；數據讀錯會被當成「已驗證」），且輸出必然含文件內容，與本工具「報告不含內容」原則衝突。OCR 若加入，做成獨立模組（影像 → 文字 + 位置 + 信心）供兩邊共用
- 測試：144 → 162 單元測試（`pixels.test.ts`：OCR 文字層定位清除、框選清除、方向、1-bit、/ImageMask、多頁共用影像、未選取不動；`filename.test.ts`；`render.test.ts`；`release.test.ts`；縮圖）；E2E 41 → 56 項（無法解碼的影像必須清除失敗、CCITT 黑白掃描預覽與清除、JPEG 掃描框選清除、紙框與內文像素不變、檔名、頁面無外部連結）

### OCR 引擎試做（2026-12，未併入產品，等使用者決定）
方法：Tesseract.js 7.0.0 + tesseract.js-core 6.1.2（Apache-2.0）、`@tesseract.js-data` eng / chi_tra `4.0.0_best_int`（MIT）。以 PIL 產生 A4 合成掃描頁（150 / 300 dpi、0.6° 歪斜、模糊、斑點雜訊；「乾淨」組雜訊為 1/30）：英文備忘、中文備忘（WenQuanYi 字型）、斜蓋印章（紅框 CONFIDENTIAL 12°、機密 −8°，壓在內文上）、工程尺寸表（108 個數值，如 `Ø508.0 ±0.5`、`1,250 N·m`）。不使用任何公司文件。

| 頁面 | 乾淨掃描 | 雜訊重的掃描 |
|---|---|---|
| 英文印刷標籤 | 2/2 | 2/2 |
| 中文印刷標籤 | 4/4 | 1/4（150dpi）、2/4（300dpi） |
| 斜蓋印章 | **0/2**（轉正到印章角度後仍 0/2） | 0/2 |
| 工程數字（只比對數字與小數點） | 97/108（150dpi）、108/108（300dpi） | 18/108、7/108 |
| 符號 | `Ø`→`0`、`±`→`£` 常見 | 小數點遺失、雜訊被讀成中文字 |

- **大小**：引擎 2.9MB + eng 3.0MB + chi_tra 1.7MB（gzip）→ 內嵌後 HTML 約 2.8MB → 13MB
- **速度**（Chromium、單一 worker）：初始化 1.5s；300dpi 每頁 1.3–4.2s（表格最慢）→ 100 頁約 3–7 分鐘
- **離線可行**：語言資料以 `{ code, data }` 直接傳入（不經 fetch）；引擎 JS（內含 wasm）與 worker 合併成同一個 blob，worker 就不會 `importScripts`。實測**零網路請求**，`connect-src 'none'` 不變；**唯一的 CSP 變更是 `script-src` 加 `'wasm-unsafe-eval'`**（不加就被 CSP 擋下，已實測）
- **Tesseract.js 7 的 bug**：以 `{ code, data }` 傳語言時，初始化把資料 bytes 當成語言名稱（`worker-script/index.js:238` 用 `l.data`，應為 `l.code`）→ 需要和 pdf.js 一樣在 worker 原始碼上修補一處，並以單元測試鎖住
- **結論**：OCR 對「沒有文字層的掃描件上的**印刷**標籤」有效；對最常見的**斜蓋印章無效**（印章仍靠框選）；**掃描品質決定一切**（雜訊重時會漏抓且產生幻覺字 → 只能當輔助，結果需誠實標示）。工程數據在乾淨 300dpi 下數字可讀，但符號錯、雜訊下崩潰，驗證工具必須逐值附原圖裁切讓人確認
- 待使用者提供：實際掃描件是否有文字層（Ctrl+F）、標籤多為印章或印刷字、彩色或黑白掃描（彩色時，紅色印章可用顏色偵測找，不需要 OCR）

### v1.4.0 紅色印章（彩色掃描）
動機：OCR 試做顯示斜蓋、有框、壓在內文上的「機密」印章 OCR 讀不到（0/2）；但印泥的顏色本身就是線索。使用者授權持續循環開發，不再逐項詢問。
- ➕ **偵測**（`formats/pdf/stamps.ts`）：整頁彩色掃描影像（頁面內容直接畫、可解碼、佔頁面 > 50%）以 ≤640 格解析度找紅色印泥（R ≥ 110、R−G ≥ 45、R−B ≥ 35），膨脹 2 格後找連通區塊，再把框重疊或相距 < 1.5% 的區塊合併（印章的字與框不一定相連、黑字壓過會切斷筆畫），濾掉太小、太細長（表格線）、太大的區塊
- ➕ **跨頁分組**：同一位置（中心 ±4%）、大小相近的印章在 2 頁以上 → 一項、高信心、預選（分級印章）；只出現一次 → 低信心、不預選（可能是核准章、簽名、紅筆標註，請使用者確認）。清單附印章縮圖、每頁都標示
- ➕ **只除紅墨**（`PixelJob.mode = 'ink'`）：不是把範圍塗白。印泥是「乘上去」的，紅墨讓紅光大多通過、綠藍光幾乎不通過 → 每個像素以紅、綠藍兩個通道解出「印泥覆蓋率」與「底下的亮度」，以紙色重畫該亮度 → 印章在紙上變回紙、壓在黑字上的地方變回黑字。印泥的透光率由印章本身量測
- 🐛→✅ **JPEG 色度減半造成的「印章輪廓殘影」**：JPEG 以一半解析度存顏色，筆畫邊緣保留暗度但失去紅色 → 第一版清除後留下灰色、仍可辨識的「機密」輪廓（以真值比對發現，平均差 4.1）。改為：紅墨周圍 2 像素為筆畫區；解出的亮度若是灰色（中性像素 > 0.6、帶紅色調的 > 0.35）就是印章殘影 → 變成紙。取捨：與印章共用色度區塊的黑字邊緣會少數被清掉（文字仍可讀），換取印章完全不可辨識
- 審查修正：紅色改以色相判斷（R 明顯高於 G、B 即可，不要求亮度）。以前只認亮紅，深紅色字（例如亮紅框裡的 `(80,0,0)` 字）會留下且驗證照樣通過 → 現在深紅字一併清除；深紅像素附近 3 像素內沒有中性的深色印刷字時視為印泥（變紙），附近有字時視為「印泥蓋在字上」（保留字）；偵測與「紅色殘留」檢查用同一套判斷，留下的深紅筆畫會被驗證抓到
- 量測（真實 JPEG 樣本、全解析度、與「從未蓋章」的真值比對）：印章範圍紅色像素 14.5% → 0；殘影 58 / 69,300 像素（與真值的雜訊相當）；字保留 96.6%；與真值平均差 22.3 → 2.4
- ➕ 清除進度：像素清除時進度視窗顯示「清除掃描影像 12 / 87」（`ScanContext.onProgress`）
- 灰階 / 黑白掃描沒有顏色可依據 → 不會產生印章發現（仍用框選）
- 測試：162 → 168 單元測試（`stamps.test.ts`：深紅字也清除、跨頁分組與預選、只除紅墨保留黑字、未選印章不動、驗證掃描、灰階不誤報、進度回報、**以真值比對：模擬乘色印泥 + JPEG 4:2:0 色度減半，無殘影、字保留 > 90%**）；E2E 56 → 62 項（彩色 JPEG 掃描：兩頁同位置印章預選、紅墨清除、印章下的字保留、逐張影像進度、驗證）；樣本 `scanned_color.pdf`

### v1.5.0 OCR 版（`EraserPanda-OCR.html`）
依據 OCR 試做數據（見上）與使用者「OCR 可以做」的意見；使用者授權持續循環開發。
- ➕ **兩個版本、同一份原始碼**：`vite build` → 標準版（不含 OCR、CSP 不變）；`vite build --mode ocr` → OCR 版（`@ocr-impl` 指向 `src/ocr/impl.ts`，標準版指向 `none.ts` 由打包時整個移除）。OCR 版 CSP **只多 `'wasm-unsafe-eval'`**，`connect-src 'none'` 不變；`tests/release.test.ts` 檢查兩份 release 檔：標準版沒有、OCR 版有
- ➕ **離線執行**：Tesseract.js 7 + core（WebAssembly 內嵌於 JS）+ eng / chi_tra `4.0.0_best_int` 模型全部內嵌；語言資料以 `{ code, data }` 直接給 worker（data: URL 自行 base64 解碼，不 fetch）；引擎 JS 放在 worker 原始碼最前面，worker 就不會 `importScripts`。修補 tesseract.js 7 的 bug（以 `{ code, data }` 傳語言時把資料 bytes 當成語言名稱，`src/ocr/workerPatch.ts`，有單元測試鎖住）；過濾 Tesseract 對舊引擎參數的「Parameter not found」警告（只在 OCR worker 內、只濾這一種）
- ➕ **只處理沒有文字層的掃描頁**（`ocrPages`：整頁影像、頁面沒有任何文字、影像可清除）：有文字層的頁面 v1.3 已處理。使用者按「執行 OCR」才執行（每頁約 2–5 秒），進度視窗逐頁顯示
- ➕ **可重現**：OCR 結果（字、位置、信心）存進文件（`DocState.ocr` → `ScanContext.ocr`），掃描、清除、驗證都用同一份；比對規則與其他文字相同（CJK 單字分開的 `機` `密` 也能比對，顯示時去掉推測的空白）；命中 → 清除影像上該字的範圍（像素層級）。驗證掃描會解碼影像，只有範圍內仍有字時才算殘留
- 標準版遇到沒有文字層的掃描頁 → 提示「可改用 OCR 版，或用框選清除」
- 審查修正：(1) 清除範圍的邊距改在**影像座標**依字高計算再換算到頁面 —— 頁面顯示旋轉 90° 時，顯示框的高其實是字的長度，原本會把長標籤周圍的鄰近文字一起清掉（`OcrWord.box` 存影像座標；有測試）；(2) OCR 頁面影像改為**逐頁解碼**（`ocrTargets` 改成 async generator），不再一次把所有頁面的全解析度影像放進記憶體（300dpi A4 每頁約 35MB）
- 大小：標準版 2.8MB；OCR 版 13.0MB
- 已知限制（試做已量測）：斜蓋印章 OCR 讀不到（彩色掃描用 v1.4 紅色印章、其他用框選）；掃描品質差時會漏抓 —— 所以「殘留 0」仍以「本工具沒有處理」清單誠實列出掃描頁
- 測試：168 → 176 單元測試（`ocr.test.ts`：旋轉 90° 頁面不誤清鄰行、OCR 頁面判定、影像與座標換算、英文 / 單字切開的中文標籤比對、像素清除、驗證掃描、worker 修補；`release.test.ts` 兩個版本）；E2E 新增 `e2e/ocr.cjs` 10 項（CSP、OCR 實際執行找到英文與中文標籤、不再重複提示、清除、驗證、內文不動、零網路、零 console error），標準版 E2E +1（提示改用 OCR 版）；CI 加跑 OCR 版建置與 E2E；樣本 `scanned_noocr.pdf`

### v1.6.0 藍色印章、印章偵測不重複解碼
使用者授權持續循環開發（backlog 6a）。
- ➕ **藍色印章**：部分公司用藍色印泥。偵測與清除沿用 v1.4 的方法，只是把藍、紅通道對調（`isInk(color, …)`、清除時暫時對調通道後走同一套「解出印泥覆蓋率、以紙色重畫底下亮度」）→ 只除藍墨、壓在印章下的黑字保留；驗證掃描逐色檢查殘留（`inkLeft`）
- ⚠️ **藍色永遠不預選**：紅色印章在多頁同一位置出現幾乎一定是分級章；藍色在每頁同一位置出現，同樣可能是 Logo、彩色表頭 → 一律低信心、請使用者確認（清單文字：「可能是藍色印章，也可能是 Logo 或彩色表格」）。同一位置的紅、藍不會被合併成一項
- ⚡ **印章偵測快取**：以前每次改框選、改設定，重新掃描都把每頁整張掃描影像重新解碼找印章（100 頁彩色掃描約數十秒）。現在以原始檔 bytes 為鍵（`WeakMap`，檔案關閉即釋放）記住每張影像的印章位置與縮圖 → 同一份檔案再掃描不再解碼；清除後的輸出是另一份 bytes，驗證時一定重新解碼檢查。快取鍵包含「有沒有瀏覽器解碼器」（JPEG 需要它），沒有解碼器時的「沒有印章」不會沿用到有解碼器時
- 測試：176 → 178 單元測試（`stamps.test.ts`：藍色印章找到、不預選、只除藍墨保留黑字、驗證通過；第二次掃描同一檔案解碼 0 次、清除後的輸出重新檢查）
- 修正測試量測：「黑字保留」原本只看 R、G 兩通道 < 80，藍墨也符合 → 改為三通道都暗才算黑字

### v1.7.0 框選範圍只涵蓋部分頁面時，也移除跨頁共用的頁首 / Logo
動機：使用者最初的需求是「第幾頁到第幾頁、同一個位置都要移除」。但很多 PDF 的頁首、Logo 是**同一個 Form XObject 每頁都畫**；v1.2 起只有範圍涵蓋「所有」使用頁面時才會移除，否則保留並提示 —— 框第 3–10 頁的頁首，結果什麼都沒刪。這是核心需求的缺口（backlog 7）。
- ➕ **逐頁判斷**（`regions.ts`）：共用物件不再只問「是不是每個放置位置都在框內」，而是逐頁問：某頁上這個物件的每個放置位置都在框內 → 這一頁的編輯（`PdfTextScan.scoped`：頁 → 刪字 / 刪指令）；同一頁上框內、框外都有 → 保留並提示（這種情況無法只刪一半）
- ➕ **複本**（`content/fork.ts`，清除時在像素清除之後、內容改寫之前執行）：編輯相同的頁面為一組；每組拿到被編輯的表單**以及從頁面到它路徑上的每個表單**的複本（巢狀表單也對），頁面與上層複本的資源名稱改指向複本（頁面資源是從頁面樹繼承的，就給該頁自己一份；共用的資源字典一律先複製再改）。複本 = 原本的全文件編輯 + 該組的編輯
- ✅ **真刪除不打折**：若某個表單的所有使用頁面都被某些組編輯，最大的一組直接編輯**原本**（不做複本），所以檔案裡不會留下沒人用、卻仍含標籤的原始表單。測試以「解壓所有串流後搜尋」確認
- 無法複製時保留並提示：表單不是間接物件、或路徑上的上層表單沒有自己的 /Resources（名稱會解析到別處，不冒險改）
- 圖片的清除（全部放置位置都刪除才移除圖片資料）把複本也算進去，不會把複本還在畫的圖片刪掉
- 測試：178 → 182 單元測試（`regions.test.ts`：第 1–2 頁的頁首移除、第 3 頁保留；兩組相同編輯 → 不做複本、原本被編輯、檔案中完全沒有標籤字；不同框在不同頁 → 各頁拿到正確版本、巢狀表單也對、每個字在檔案中只剩應有的一份；頁面樹繼承資源；上層表單沒有資源 → 保留並提示）；另以 pdf.js 讀回輸出逐頁文字確認（第 1–2 頁：`TOPLEFT NESTED`，第 3 頁：`TOPLEFT Confidential`）

### v1.8.0 Purview 內容標記圖形、掃描進度
使用者授權持續循環開發。
- ➕ **Purview 內容標記**（`ooxml/markings.ts`）：敏感度標籤在 Word / PowerPoint 加上的頁首、頁尾、浮水印文字，是 Office 插入的**獨立文字方塊**：Word 命名 `MSIPCM<guid>`，PowerPoint 命名 `MSIPCMContentMarking`，描述是 JSON（`{"HashCode":…,"Placement":"Header",…}`）。標記文字由各公司自訂（例如「Sensitivity: Highly Restricted – ACME internal」），字庫只會切掉其中幾個字、留下其餘片段 → 改以圖形名稱 / 描述判斷，整個文字方塊（含相容性 VML 備份）是一項發現、整個移除。同一標記在多張投影片 / 多個頁首 → 合併為一項。同一個 run 還有其他文字時只移除圖形
- ⚠️ 命名規則依 Office 內建標籤的已知行為實作，**尚未以使用者公司的真實貼標檔案驗證**；名稱對不上時不會誤判（只是沒有這項發現，字眼規則照常運作）
- ➕ **掃描進度**：首次掃描彩色掃描檔時，每張頁面影像都要解碼找印章；載入畫面顯示「尋找彩色印章 12 / 300」。清除後的驗證掃描也顯示同樣的進度（輸出是新檔案，要重新解碼）。進度更新每秒最多約 7 次（每次更新要等一個畫面，逐張更新本身就會花掉幾秒）；第一次與最後一次一定顯示
- 實測（Chromium，40 頁彩色 JPEG 掃描）：首次掃描 2.5 秒（每頁約 60ms），進度文字更新 12 次；同一檔案改框選後重新掃描不再解碼（v1.6 快取）
- 測試：182 → 188 單元測試（`ooxml.test.ts`：Word 頁首標記含 VML 備份整個移除、同段其他文字保留、其他圖形不動、清除後檔案可由 python-docx 開啟；PowerPoint 兩張投影片的同一標記合併為一項並全部移除；一般圖形不誤判；`stamps.test.ts`：首次掃描逐張回報、快取後不回報；`selection.test.ts`：進度節流）

## 4. 後續可做（Backlog，依價值排序）
1. 以使用者真實文件回饋調整預設字庫與 Logo 啟發式（誤判 / 漏判案例 → 加入 fixtures）
2. Excel 工作表層級 customPr（二進位）；~~MIP 內容標記圖形整個移除~~（v1.8 完成，待真實檔案確認命名）
3. EMF / WMF 解析以支援向量 Logo 雜湊比對
4. PDF 表單欄位值（AcroForm `/V`）、Tagged PDF 結構樹中的 `/Alt` `/ActualText`
5. ODF（.odt / .ods / .odp）
6. ~~OCR 版~~（v1.5 完成）。之後：版本發佈檔改放 GitHub Releases（每版提交 13MB 的 OCR 版會讓 repo 持續變大）
6a. ~~紅色印章偵測~~（v1.4）、~~藍色印章~~（v1.6）完成。之後：灰階 / 黑白掃描的印章只能靠框選（沒有顏色可依據）
7. ~~框選區域：共用表單只在部分頁面被框選時複製一份~~（v1.7 完成）。之後：PowerPoint 以投影片版面渲染後支援框選
8. 大量掃描頁的清除進度（目前像素刪除期間只顯示「移除選取的項目」）
