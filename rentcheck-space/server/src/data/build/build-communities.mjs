#!/usr/bin/env node
// 本地社區索引建置（企劃書 v3 第 4 節層 1）→ server/src/data/communities.json
// 來源（內政部 Open Data，政府資料開放授權條款第 1 版，免費免金鑰）：
//   1. 預售屋備查建案資料：https://plvr.land.moi.gov.tw/Download?type=zip&PayType=saleremark&fileName=lvr_buildcasecsv.zip
//      自 110 年 7 月 1 日起申報備查的預售屋建案，每月 1 日重新產製；檔內有建案名稱、鄉鎮市區、坐落街道，沒有座標。
//   2. 預售屋實價登錄（季批次 zip 內 <縣市碼>_lvr_land_b.csv）：有建案名稱＋土地位置（街道或門牌），沒有座標。
// 因為兩者都沒有座標，搜尋時以「縣市＋行政區＋坐落街道」走 Nominatim 地理編碼補座標（結果標約略位置：路段）。
// 用法：node server/src/data/build/build-communities.mjs --cache ~/workspace/v3-work/lvr --seasons 114S2,...,115S3 --cities b
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "..", "communities.json");
const CITY_BY_CODE = { a: "臺北市", b: "臺中市", c: "基隆市", d: "臺南市", e: "高雄市", f: "新北市", g: "宜蘭縣", h: "桃園市", i: "嘉義市", j: "新竹縣", k: "苗栗縣", m: "南投縣", n: "彰化縣", o: "新竹市", p: "雲林縣", q: "嘉義縣", t: "屏東縣", u: "花蓮縣", v: "臺東縣", w: "金門縣", x: "澎湖縣", z: "連江縣" };
function arg(name, dflt) { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : dflt; }
const cache = arg("cache", join(process.env.HOME ?? ".", "workspace", "v3-work", "lvr"));
const seasons = arg("seasons", "114S2,114S3,114S4,115S1,115S2,115S3").split(",");
const cityCodes = arg("cities", "b").split(",");
function parseCsv(text) {
  const rows = []; let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true; else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n") { row.push(cur.replace(/\r$/, "")); rows.push(row); row = []; cur = ""; } else cur += c;
  }
  if (cur.length || row.length) { row.push(cur.replace(/\r$/, "")); rows.push(row); }
  return rows;
}
const clean = (s) => (s ?? "").normalize("NFKC").trim();
mkdirSync(cache, { recursive: true });
const map = new Map(); // city|district|name → record
const add = (city, district, name, street, src, date) => {
  name = clean(name); if (!name || !district) return;
  const key = `${city}|${district}|${name}`;
  const prev = map.get(key);
  if (prev && prev.src === "備查") return; // 備查建案優先
  map.set(key, { city, district, name, street: clean(street).replace(city, "").replace(district, ""), src, date });
};

// 1) 備查建案
const bz = join(cache, "buildcase.zip");
execFileSync("curl", ["-sm", "180", "-A", "Mozilla/5.0", "-o", bz, "https://plvr.land.moi.gov.tw/Download?type=zip&PayType=saleremark&fileName=lvr_buildcasecsv.zip"]);
for (const code of cityCodes) {
  const text = execFileSync("unzip", ["-p", bz, `${code}_lvr_buildcase.csv`], { maxBuffer: 64 << 20 }).toString("utf8").replace(/^﻿/, "");
  const t = parseCsv(text); const ix = Object.fromEntries(t[0].map((h, i) => [h, i]));
  for (const r of t.slice(2)) add(CITY_BY_CODE[code], r[ix["鄉鎮市區"]], r[ix["建案名稱"]], r[ix["坐落街道"]], "備查", r[ix["申報備查日期"]]);
}
const nBuildcase = map.size;
// 2) 預售屋實價登錄的建案名稱
for (const s of seasons) {
  const zip = join(cache, `lvr_${s}.zip`);
  if (!existsSync(zip)) continue;
  for (const code of cityCodes) {
    let text; try { text = execFileSync("unzip", ["-p", zip, `${code}_lvr_land_b.csv`], { maxBuffer: 256 << 20 }).toString("utf8").replace(/^﻿/, ""); } catch { continue; }
    const t = parseCsv(text); const ix = Object.fromEntries(t[0].map((h, i) => [h, i]));
    for (const r of t.slice(2)) add(CITY_BY_CODE[code], r[ix["鄉鎮市區"]], r[ix["建案名稱"]], r[ix["土地位置建物門牌"]], "預售成交", r[ix["交易年月日"]]);
  }
}
const rows = [...map.values()].map((x) => [x.name, x.city, x.district, x.street, x.src]);
writeFileSync(OUT, JSON.stringify({
  version: new Date().toISOString().slice(0, 10),
  source: "內政部 Open Data：預售屋備查建案資料（110/7 起，每月 1 日產製）＋預售屋實價登錄建案名稱；政府資料開放授權條款第 1 版",
  hasCoordinates: false,
  cols: ["name", "city", "district", "street", "src"],
  rows,
}));
console.log(`寫入 ${OUT}：${rows.length} 筆（備查建案 ${nBuildcase}、預售成交補充 ${rows.length - nBuildcase}）`);
