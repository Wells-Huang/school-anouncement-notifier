# 古亭國小公告每日掃描

這個 repo 以 GitHub Actions 每天台北時間 `08:17`（避開整點排程尖峰）執行，並於 `12:37` 設有條件式備援補跑排程，掃描古亭國小全部 9 個公告分類：

<https://www.gtes.tp.edu.tw/nss/p/index>

## 重要行為

- **9 分類 RSS 為主架構（`SCAN_MODE=rss`，預設）**：直接透過 HTTP 抓取榮譽榜、校務公告、獎補助資訊、公文公告、活動/競賽、研習進修、人事服務、音樂班聯招、教師甄選等 9 個分類各自的 RSS Feed（設定於 `src/config.js` 的 `CATEGORY_FEEDS`），**約 2 秒完成、日常免安裝 Chromium，完全不受學校網站前端 DOM 改版影響**。
- **內容雜湊偵測舊公告更新**：RSS 本身不含「最後更新日期」欄位，因此在 `state/sent-announcements.json` 額外維護最近 30 天（`CONTENT_WATCH_DAYS`）公告的 `contentHashes`（涵蓋標題、內文與附件清單）。即使舊公告的 `pubDate` 未變，只要校方事後修改內文或更新附件，仍會自動偵測並標註「【內容已更新】」重新通知；首次建立基準時不會誤寄舊公告。
- **跨日去重與安全寫入**：相同原始公告連結與版本只寄一次；只有 Gmail SMTP 確認寄送成功後，才寫入已寄送狀態與對應內容雜湊。寄信失敗不會覆寫基準，下次會自動重試。
- **條件式 Playwright 備援（`SCAN_MODE=rendered`）**：已相容校網新版 `div.tab-content table` 與舊版 `li.tdset table` DOM、自動過濾 `.sr-only` 無障礙附加文字並支援頁籤雙向捲動；平常不執行，僅在 RSS 異常或手動指定時啟動。
- **收件與隱私**：只有找到符合小五學生／家長條件的新公告才寄摘要信；收件地址由非公開的 `GMAIL_TO` Secret 提供，不寫入 repo。正常掃描但無新相關公告時不寄狀態信。
- 每次執行會產生 `logs/latest.json` 及日期目錄下的歷史 JSON log；GitHub Actions 會把 `logs/` 與 `state/` 上傳成 artifact 並提交回 repo。

## 錯誤偵測與自動回復機制

### 1. 錯誤偵測（`src/health.js`、`state/health-state.json`）
每次掃描完成後會自動評估整體健康狀態，不再靜默吞錯：
- **RSS 讀取異常**：全部分類 RSS 失敗（`rss_all_failed`）或任一分類 RSS 失敗（`partial_scan`，可即時發現分類 Feed ID 異動）。
- **結構與靜默異常**：來源有回應但掃描筆數為 0（`zero_notices_anomaly`）；在 `rendered` 模式下另偵測網頁 DOM 改版（`rendered_page_failure` / `domChangedSuspected`）與詳細頁高失敗率（`detail_read_degraded`）。
- **狀態與寄信異常**：`state/sent-announcements.json` 讀寫失敗（`sent_state_failure` / `sent_state_save_failure`），或有新相關公告卻 SMTP 寄信失敗（`email_delivery_failure`）。

### 2. 雙通道告警與恢復通知
- **通道一（Gmail 告警信）**：首次故障或錯誤類型變更時立即寄送異常告警信；同類持續異常依 `ALERT_COOLDOWN_HOURS`（預設 24 小時）節流避免洗版；恢復正常時自動寄送「系統恢復正常」通知信。
- **通道二（GitHub Actions 紅燈 + 自動 Issue）**：即使 Gmail SMTP 憑證失效，workflow 仍會先保存 `logs/` 與 `state/`，接著自動建立／更新 `[監控告警] 古亭國小公告掃描異常` Issue，最後由 `scripts/check-run-health.js` 以非 0 結束碼標記 workflow 失敗；待恢復正常後自動留言並關閉 Issue。

### 3. 自動重試與多層回復
- **暫時性錯誤重試**：每個分類 RSS（預設重試 2 次）、Gmail SMTP 寄信（暫時性網路錯誤重試 2 次，認證錯誤不重試）、GitHub Actions `git push`（`git pull --rebase` 重試 3 次）皆內建退避重試。
- **RSS 異常自動啟動瀏覽器救援**：若主排程的 9 分類 RSS 發生讀取失敗或部分失敗，GitHub Actions 會自動動態安裝 Chromium 並執行一次 `SCAN_MODE=rendered` 救援掃描。
- **中斷後自動擴大回溯補掃**：依據 `state/health-state.json` 記錄的上次完整成功時間，若距離上次成功超過 `LOOKBACK_HOURS`，自動擴大回溯視窗（加 2 小時緩衝，上限 `MAX_CATCHUP_HOURS`，預設 168 小時 / 7 天），搭配 `sent-announcements.json` 精準補寄遺漏公告、不重複寄送。
- **條件式備援排程**：台北時間 `12:37` 的備援排程會先執行 `scripts/check-backup-schedule.js`；若當日已有完整成功紀錄則直接略過，若早上漏跑或失敗則自動補跑。
- **手動補掃與乾跑**：GitHub Actions `workflow_dispatch` 支援自訂 `scan_mode`（`rss` / `rendered`）、`lookback_hours`（例如輸入 `384` 補掃過去 16 天）、`detail_scan_mode` 與 `dry_run`（不寄信、不寫狀態）。

## GitHub Secrets

在 repo 的 **Settings → Secrets and variables → Actions** 建立：

- `GMAIL_TO`：收件地址。請將私人收件地址填在這個 Secret，不要寫入 workflow、程式碼或 README。
- `GMAIL_USERNAME`：可使用 SMTP 的 Gmail 發信帳號。
- `GMAIL_APP_PASSWORD`：該 Gmail 帳號的 App Password，不是一般登入密碼。需要先啟用 Google 兩步驟驗證。

## 本地執行

```powershell
npm ci
$env:GMAIL_TO = "你的私人收件地址"
$env:GMAIL_USERNAME = "你的 Gmail 發信帳號"
$env:GMAIL_APP_PASSWORD = "由 Google 產生的 App Password"
npm test
npm run scan
```

本地安全測試（純 RSS、免裝 Chromium、不寄信、不改狀態）：

```powershell
$env:DRY_RUN = "true"
npm run scan
```

需要從既有成功寄送 log 手動重建狀態時，可執行 `npm run bootstrap-state`。若需手動以瀏覽器模式掃描，先執行 `npx playwright install chromium` 再設 `$env:SCAN_MODE = "rendered"`。

## Log 欄位

`logs/latest.json` 包含：掃描模式（`scanMode`）、Asia/Taipei 執行時間、使用方法、各分類 RSS 成功／失敗明細、掃描／去重／內容更新計數（`contentUpdated`）、Email 實際包含與略過公告、動態補掃資訊（`recovery`）、寄信結果（`email`）、告警／恢復通知結果（`alert`）、已寄送狀態與內容雜湊紀錄（`sentState`），以及整體健康診斷結果（`health`）。
