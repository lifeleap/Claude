# 租前健檢（RentCheck）

貼上一個 591 租屋連結，一分鐘內產出可分享的「房源健檢卡」：租金行情、周邊機能與安寧度、風險提醒、該問房東的問題與現場檢查清單。

完整設計請見 [`docs/企劃書.md`](docs/企劃書.md)。

## 快速開始

需要 Node.js 22 以上，沒有任何外部套件相依。

```bash
npm start            # 啟動於 http://localhost:3000
npm test             # 執行全部測試
npm run etl          # 重新下載近四季實價登錄並產生 data/rent.json
```

`data/rent.json` 已包含 114S4～115S3 共 43,643 筆清洗後的租賃資料，clone 後即可直接使用。

## 環境變數

| 變數 | 預設 | 說明 |
|---|---|---|
| `PORT` | `3000` | 監聽埠 |
| `DATA_DIR` | `./data` | 放 `rent.json` 的資料夾 |
| `CARDS_DIR` | `$DATA_DIR/cards` | 卡片儲存位置，部署時請掛載持久化磁碟 |
| `OVERPASS_URLS` | 三個公開鏡像 | 以逗號分隔，依序嘗試；有自架服務時請改這個 |
| `ANTHROPIC_API_KEY` | 無 | 選填；設定後摘要改由 LLM 潤飾，失敗時自動退回規則摘要 |
| `TRUST_PROXY` | 無 | 設為 `1` 時以 `X-Forwarded-For` 判斷來源 IP（放在反向代理後面才開） |

## 專案結構

```
server/
  index.js            啟動與組裝
  app.js              HTTP 路由、速率限制、安全標頭、分享頁 meta
  card.js             健檢卡產生流程
  listing/            591 抓取與解析、網址白名單、手動輸入驗證
  analysis/           行情比對、週邊評分、風險規則、總分、摘要
  geo/                地址轉座標
  store.js            卡片儲存（檔案；之後可換資料庫）
public/               前端（原生 JS，無建置步驟）
scripts/etl-rent.mjs  實價登錄資料 ETL
test/                 單元與整合測試（含真實頁面樣本）
```

## 部署

為什麼是網站而不是 App，請見企劃書第 3 節。

`Dockerfile` 已備好，部署到任何能跑容器的平台即可（Fly.io、Render、Cloud Run…），並把 `/data` 掛成持久化磁碟：

```bash
docker build -t rentcheck .
docker run -p 8080:8080 -v rentcheck-data:/data rentcheck
```

> 注意：這份 `Dockerfile` 在開發環境中**沒有實際建置過**（沙盒的 Docker 服務未啟動）。我只依它的檔案配置在乾淨目錄驗證過伺服器可啟動、可產生卡片。第一次部署時請先確認映像能建置成功。

## 已知限制

- 目前只支援 591 租屋網的單一物件連結；其他網站請用手動輸入。
- 行情只涵蓋有登記的租賃案件，且已排除社會住宅（登記案件中約一半是社宅，租金為補貼價，混進來會嚴重低估行情）。
- Nominatim 對台灣門牌號碼查不到，手動輸入沒有座標時只能用路段約略位置。
- 通勤時間、LINE 分享、社群預覽圖、房東版尚未實作，見企劃書里程碑。
- 公開的 Overpass 服務可能忙碌，卡片會降級為「週邊暫時無法分析」，並可在卡片上重試。正式營運建議自架。
- 591 改版會讓解析器失效；解析器有真實頁面樣本測試，改版時測試會先失敗。
