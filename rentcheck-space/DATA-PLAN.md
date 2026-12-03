# Data Plan

## 2026-12-03 發布 v3 M1＋設計提升＋Google 主搜尋（本次發布）
- 發布內容：企劃書 v3 M1 買房決策報告、Unslop 輕度 polish、Google Places 改主要搜尋（無金鑰提示＋設定頁 5 步驟指引、金鑰只存裝置瀏覽器）、學區對照表補北屯／西屯共 300 筆（來源：臺中市政府教育局學區查詢 115 學年度，URL 見 school-zones.json 內 source）
- 唯一額外調整：主按鈕（.lc-btn.primary）底色改用新變數 --accent-btn，淺色 #C8402A（白字對比約 5.0:1，原 #E4572E 約 3.7:1）、深色維持 #FF7A45；其餘顏色、文案、功能、排版不動，server 邏輯與資料未改

## 2026-12-02 企劃書 v3 M1（買房決策報告；尚待總管驗收，未發布）
- 權威規格：~/workspace/rentcheck/docs/企劃書-v3.md；完整驗證與未完成事項見 ~/workspace/rentcheck/docs/claude-v3-m1-report.md
- 價格診斷：server/src/data/lvr-sales.json（內政部實價登錄買賣 Open Data 季批次，115S3，由 data/build/build-lvr-sales.mjs 產生，可重跑）；server/src/lib/lvr.ts 同路段（不足 5 筆放寬行政區）＋同建物型態、近 12 個月、排除備註特殊交易、近四季走勢；新動作 priceCheck（開價對照）
- 學區診斷：server/src/data/school-zones.json（目前覆蓋 0 個行政區：找不到教育局機器可讀檔，一律「未說明」）；轉換腳本 data/build/build-school-zones.mjs，取得官方 CSV 後轉入即可
- 災害風險：液化接地調中心 ArcGIS 介接服務點查（server/src/lib/hazard.ts）；淹水潛勢無法驗證介接，標未說明＋官方連結；活動斷層無來源不顯示
- 搜尋：server/src/lib/search.ts 本地社區索引（communities.json，預售屋備查建案＋預售成交建案名稱，無座標，命中後以坐落街道走 Nominatim 補約略座標）→ Nominatim（OSM）
- 新動作：priceCheck、diagnose；health 增加 lvrData／communityIndex／schoolZones；createCard 回傳卡片增加 v3 欄位（舊欄位語意不變）
- 取消：v2 學校距離加權評分（school 面向 pct 一律 null，名稱與距離保留在明細）

## 2026-12-02 恢復 Google Places 搜尋（使用者要求，推翻上一節的暫停決定）
- 背景：使用者實測 Nominatim 查不到社區名稱（「水漣」「順天大順」都查不到正確地點），搜尋不到社區名稱功能就沒意義，要求改回 Google Maps Places 搜尋
- 做法：沿用企劃書 v2 的瀏覽器直呼路線——設定頁 `#/settings` 恢復（搜尋框下方有「搜尋設定」入口）：貼金鑰欄位＋測試並儲存（先呼叫一次 Autocomplete 驗證，通過才存）＋清除金鑰；金鑰只存裝置 localStorage `lc.gkey`，瀏覽器直接呼叫 Google，不經過伺服器、不進網址與分享連結
- 搜尋流程：有金鑰時 SearchBox 走 googleAutocomplete（debounce 0.4s、帶 session token，token 在選定地點呼叫 Place Details 後換新，整輪只收一次詳情費），點選建議以 googleDetails 取精確座標再產卡；Google 失敗時自動退回 Nominatim 並在畫面明示原因、無結果時也退回；沒有金鑰時走 Nominatim（debounce 0.8s），搜尋框下方明示目前來源（Google Maps／OpenStreetMap）
- 「在 Google Maps 開啟」連結保留：Nominatim 建議用座標版 URL；Google 建議尚未解析座標，改用官方 Maps URLs 的 `query=<名稱>&query_place_id=<placeId>` 形式；報告頁、比較頁照舊用座標版
- 伺服器端 google.ts 與 searchPlaces／resolveGooglePlace 的 googleKey 代理保留未啟用（相容用），新前端不經伺服器
- 實測限制：真金鑰流程需使用者自備金鑰才能端到端驗證（金鑰需 Google Cloud 綁計費帳戶）；無金鑰 Nominatim 流程照常實測

## 2026-12-02 改用 Google Maps 連結、暫停 Places API（使用者要求；已被上一節推翻）
- 背景：Google Maps API 需開計費帳戶綁信用卡、非完全免費；先不串 API，等功能完善後再串
- 搜尋：只走 Nominatim（免費、免金鑰）；設定頁（貼金鑰欄位與說明）與搜尋框的「設定 Google 金鑰」入口已移除，`#/settings` 路由移除；前端 Google 直呼函式（googleAutocomplete／googleDetails／googleKeySaved）與伺服器 google.ts、searchPlaces／resolveGooglePlace 的 googleKey 參數保留但未啟用，之後串 API 時接回
- 新增「在 Google Maps 開啟」連結：用官方 Maps URLs API `https://www.google.com/maps/search/?api=1&query=<lat>,<lng>`（免金鑰；手機開 Maps App、桌機開網頁版），出現在搜尋建議清單每筆、報告頁標頭、比較頁每個地點標頭、首頁比較清單
- 其餘功能不動：報告、比較、租金試算、面向佔比照舊

## 2026-12-02 依企劃書 v2 重建（權威規格：~/workspace/rentcheck/docs/企劃書-v2.md v2.0）
- 演算法：生活機能／安寧度／行情比對沿用已驗證程式（7.1）；學校／醫療／停車／嫌惡設施改照 7.3 門檻與權重計分（學校以名稱分級：國小 0.40／國中 0.30／幼兒園 0.20／高中職 0.10；醫療：診所 0.40／藥局 0.25／醫院 0.35；停車：最近距離與 300m 內數量各半，排除 access=private|customers；嫌惡設施同類只扣最嚴重一階）；學校固定註明「這是距離，不是學區範圍」
- Overpass 拆三組並行（近 ≤1000m／中 ≤1500m／遠 ≤3000m，places.ts buildQueries），單組失敗只影響依賴該組的面向（Places.groups），三組全失敗才整份標未說明；輸出達 1500 筆上限標 truncated；明細預設 8 筆可看全部（sample 仍保留最近 60 筆）
- 搜尋：Google 改為瀏覽器直呼 Places API (New)（金鑰只存 localStorage `lc.gkey`，帶 session token，不經過伺服器、不進網址與分享連結；設定頁單一欄位＋測試並儲存＋清除，附金鑰限制說明）；無金鑰走 Nominatim 伺服器代理（最少 2 字、前端 debounce Google 0.4s／Nominatim 0.8s、伺服器每秒 1 次、查詢快取、bounded=1 限制台中範圍框）；座標反查（Nominatim reverse）補行政區／路段供租金行情對位
- 路由改 URL hash：報告 `#/p?lat=&lng=&n=&a=`、比較 `#/compare?p=`（座標＋名稱編碼，不含金鑰）；比較清單存 localStorage `lc.cmp`（座標為主鍵，上限 4 個、第 5 個擋下並提示），可重新命名與移除；最佳標示：佔比「最佳」／距離「最近」／數量「最多」／租金中位數「最低」，平手全標、未說明不參與
- 介面照 8.2–8.9：色票 #F4F1EC／#16233B／#E4572E（文字 #C8402A）、首屏標題 44px（手機 30px）、佔比大數字 64px（手機 48px）、搜尋框 56px、報告改分隔線分段（非卡片格子；桌機左 1/3 名稱與大數字、右 2/3 子項細條）、頁尾固定免責「資料僅供參考，不構成法律、投資或估價意見」
- 舊行為移除：卡片分享改為網址分享（取代「複製重點」）；首頁「查過的地點」清單移除（比較清單即跨頁狀態）；伺服器 searchPlaces／resolveGooglePlace 的 googleKey 代理保留供相容，新前端不再使用（金鑰不送伺服器）

## Context provenance（2026-12-02 大改：租屋健檢 → 地點健檢）
- `從「租屋健檢」改成「地點健檢」，不綁租屋，重點是地點的生活機能等面向`（使用者要求；確認紀錄在 ~/workspace/rentcheck/redesign-qa.md，7 題逐題確認）
- 輸入（已確認）：搜尋框什麼都可以打（社區、地址、路名、地標、捷運站），打字跳建議清單，選了之後再精確到地址；不要整張手動表單；591 連結輸入拿掉
- 找不到（已確認，選項 C）：先用附近路段資料估算出結果（標示「約略位置」），再讓使用者補地址修正（只補一項）
- 輸出（已確認）：生活機能與安寧度為核心（沿用原始演算法）；租金與實價登錄保留（原始比對規則不變）；新增學區、醫療、停車、嫌惡設施、淹水紀錄；租屋專用項目（風險旗標、問房東的問題、現場檢查清單）拿掉
- 評分（已確認）：不要總分，改成各項以佔比（百分比）呈現，每項附最近距離與數量
- 範圍（已確認）：台中先做，架構預留全台擴充（放開 Nominatim viewbox 偏重即可）
- 比較（已確認）：多個地點並排比較是核心功能，標出每項最佳；不綁特定網站
- 版型（使用者 2026-12-02 追加）：依 design-taste-frontend 原則改版——工具型頁面、首屏只有搜尋、報告式結果頁、大數字＋細條、暖灰底＋深藍字＋橘紅強調色、不用紫色；RWD 三寬度（390/768/1440）完整顯示，手機比較改上下堆疊

## 2026-12-02 優化追加（使用者 01:07 回饋）
- 搜尋改 Google Maps 模糊搜尋優先：使用者在搜尋框下方「搜尋設定」貼自己的 Google Maps API Key（只存裝置 localStorage `lc.gkey`，伺服器不保存），searchPlaces 帶金鑰時先走 Google Places API (New) Autocomplete，選定後以 resolveGooglePlace（Place Details）解析精確座標；無金鑰、Google 失敗或無結果時退回 Nominatim，並以 engine／googleError 回報實際來源，前端明示目前用哪種搜尋與申請方式（官方說明 https://cloud.google.com/docs/authentication/api-keys?hl=zh-TW ）
- 面向改可點開看明細：places.summarize 的 sample 由最近 3 筆放寬為最近 60 筆（評分只用 count／nearest，安寧度 nightlife 密度估計仍只看最近 3 筆，評分結果不變）；前端每個面向與比較頁每一列都可展開完整清單（學校／幼兒園、超商／餐飲／市場／交通、醫院／藥局／診所、停車場、嫌惡設施分類、租金各類型中位數與樣本數）

## Tested sources
### Google Places API (New)（使用者自備金鑰，模糊搜尋）
**Used by**: searchPlaces（帶 googleKey 時優先）/ resolveGooglePlace actions（server/src/lib/google.ts）
**Processing**: Autocomplete POST places.googleapis.com/v1/places:autocomplete（languageCode zh-TW、regionCode TW、locationBias 台中 50km 圈）；建議帶 placeId，選定後 GET places/{placeId} 取 location／addressComponents 組出縣市（administrative_area_level_1，台→臺正規化）、行政區（level_3／level_2／locality 中以區鄉鎮市結尾者）、路段（route）；金鑰錯誤（400/403）回友善訊息並退回 Nominatim

### Nominatim 地名搜尋（建議清單＋退路地理編碼）
**Used by**: searchPlaces / createCard / refineCard actions
**Test command**: 沿用先前實測 `bun /tmp/probenom.ts`（q=臺中市西屯區台灣大道三段 → 24.1651914,120.6450778）；搜尋端點同主機同節流（每秒 1 次）
**Processing**: search 端點帶 addressdetails=1 解析縣市／行政區／路段；viewbox 偏重台中（bounded=0，不排除其他縣市，擴充全台時移除即可）；社區名稱查不到時退回 geocodeRoad（地址→路段→行政區），結果標示約略位置

### OpenStreetMap Overpass（週邊機能與安寧，沿用原始查詢與評分）
**Used by**: createCard / refineCard / refreshPlaces 的 fetchPlaces
**Test command**: 先前實測三鏡像競速（maps.mail.ru 鏡像 HTTP 200）；原始 buildQuery/classify/summarize/scoreAmenity/scoreQuiet 保留不動
**Processing**: 本次只擴充查詢與分類（不改評分）：新增 amenity=parking（600m）、hospital（1000m，同時歸入原 health 桶與 hospital 顯示桶）、funeral_hall／funeral_directors、power=substation、landuse=cemetery、grave_yard（各 1000m），供醫療、停車、嫌惡設施面向顯示；全鏡像失敗時卡片照常產出、週邊標暫時無法取得並提供「重新分析周邊」

### 實價登錄行情檔 data/rent.json（本地，115S3、43,643 筆）
**Used by**: 地點卡的行政區租金行情參考（RentIndex.districtReference）與單一物件租金比對（rentCheck → RentIndex.evaluate，原始規則不變）
**Processing**: evaluate 逐行保留（±35% 坪數帶、同路段 ≥5 筆優先、整層住家同房數 ≥8 筆收斂、P5–P95 與落點結論）；districtReference 用同一份資料與同一分位數算法，列出行政區內各住宅類型（樣本 ≥5 筆）的每坪租金中位數與 P25–P75

### 淹水紀錄
**Used by**: 卡片「淹水紀錄」面向
**Processing**: 目前沒有接入可查詢的公開來源（水利署淹水潛勢未做介接），一律標示「未說明」並寫明原因，不臆測、不填假資料；之後接入時只需補上查詢並填入此面向

## 面向佔比的定義
- 生活機能、安寧度：原始 scoreAmenity／scoreQuiet 分數（0–100）直接以百分比呈現
- 學區：最近學校或幼兒園距離以原始 distScore 線性換算（300 公尺內滿分、1000 公尺外 0）
- 醫療：沿用原始機能評分的 health 分項
- 停車：最近停車場距離 distScore 換算（200 公尺內滿分、800 公尺外 0），附數量
- 嫌惡設施：1 公里內最近的加油站／殯葬／變電所／墓園距離反向換算（100 公尺內 0%、1000 公尺外或範圍內沒有為 100%），附各類最近距離
- 租金合理度（僅單一物件比對時）：原始 evaluate 百分位的反向呈現（100 − percentile），附合理區間與中位數

## Long-term data behavior
- **Refresh policy**: 行情檔為 115S3 靜態快照隨建置打包，不自動更新（原設計為每季人工 ETL）；Overpass／Nominatim 為產卡當下即時查詢，同地點（座標 4 位小數）6 小時內重複查詢回傳既有卡片；週邊結果以座標快取於動作模組記憶體
- **Growth**: 每張地點卡一列存入 cards 表（source='place'、source_id=座標鍵、完整卡片 JSON）；舊版租屋卡 payload 形狀不同，get 時一律視為不存在；使用者裝置端 localStorage 保存最近 30 張清單（lc.* 鍵）
- **Ordering**: 清單最新在前；面向固定順序：生活機能、安寧度、學區、醫療、停車、嫌惡設施、淹水紀錄
- **Time semantics**: createdAt 為產卡當下 UTC ISO 時間，畫面以 zh-TW 本地日期顯示；行情 period 為實價登錄年月（YYYYMM）

## Rejected approaches
- **保留 591 連結輸入／各站解析器**: 使用者明示拿掉；比較不綁特定網站，改以社區／地點搜尋為唯一入口
- **整張手動輸入表單**: 使用者明示不要；改為搜尋＋建議清單，精確化只補一個地址欄位
- **單一總分**: 使用者明示改成各項佔比呈現
- **淹水紀錄以模型或經驗推測**: 無來源即標未說明，不虛構
- **卡片分享連結 /c/:id**: 空間在沙盒 iframe 內、由 shell 管理分享；改以「複製重點」純文字摘要達成傳給家人討論的目的

Imagery not needed: 原設計明示不保存房源照片，卡片為數據型介面（百分比細條、行情條皆以 CSS 繪製），無照片欄位。
