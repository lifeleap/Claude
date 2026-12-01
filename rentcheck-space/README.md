# 地點健檢空間（RentCheck 大改版，2026-12-02）

這是「租前健檢」大改後的「地點健檢」空間實作（TypeScript / Bun fullstack，跑在 Muse 空間 runtime 上）。

## 與原本 Node.js 版的不同

原本在 repo 根目錄的 Node.js 版（server/、public/）是「租屋健檢」：貼 591 連結產卡、有總分、風險旗標、問房東的問題。
這個版本改成「地點健檢」，不綁租屋：

- 輸入：搜尋框什麼都可以打（社區、地址、路名、地標、捷運站名），打字跳建議清單，選了再精確到地址；591 連結輸入已拿掉
- 找不到時：先用附近路段資料估算出結果（標「約略位置」），再讓使用者補地址修正
- 輸出：生活機能與安寧度是核心；租金與實價登錄保留（data 115S3）；新增學區、醫療、停車、嫌惡設施、淹水紀錄（查不到標「未說明」）；租屋專用項目（風險旗標、問房東、檢查清單）已拿掉
- 評分：不要總分，改成各項佔比呈現
- 範圍：台中先做，架構預留全台擴充
- 比較：核心功能，多個地點並排比較，不綁特定網站
- 版型：依設計品味重做（暖灰底、深藍字、橘紅強調色、無紫色）；手機／平板／桌機自適應

## 檔案

- `server/src/actions.ts`：空間動作（searchPlaces、createCard、refineCard、rentCheck、getCard、refreshPlaces、health）
- `server/src/lib/`：週邊查詢（places.ts，OSM Overpass）、地名搜尋（nominatim.ts）、行情比對（market.ts）、卡片邏輯（card.ts）
- `server/src/data/rent.json`：實價登錄 115S3 租賃資料 43,643 筆（與 repo 根目錄 `data/rent.json` 同一份）
- `client/src/`：前端（React）
- `space.json` / `package.json` / `tsconfig*.json`：空間設定與建置

原本的 Node.js 版仍在 repo 根目錄，未動。
