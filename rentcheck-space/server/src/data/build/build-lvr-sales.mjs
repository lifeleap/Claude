#!/usr/bin/env node
// 實價登錄「買賣」季批次 CSV → 精簡行情檔 server/src/data/lvr-sales.json（企劃書 v3 M1 價格診斷）
// 資料來源：內政部不動產成交案件實際資訊資料供應系統 Open Data（政府資料開放平臺資料集 18703），
//           政府資料開放授權條款第 1 版，免費、免金鑰。
// 用法（可重跑；建議每季更新一次）：
//   node server/src/data/build/build-lvr-sales.mjs --cache ~/workspace/v3-work/lvr --seasons 114S2,114S3,114S4,115S1,115S2,115S3 --cities b
// 參數：
//   --cache   下載與解壓的暫存目錄（不要放 /tmp：tmpfs 只有 512MB）
//   --seasons 季代碼（逗號分隔，需要連續涵蓋近一年以上；抓不到的季別會略過並警告）
//   --cities  縣市檔案前綴（逗號分隔，預設 b＝臺中市；架構不寫死縣市，之後擴充全台只要加前綴）
// 季批次 zip 內的買賣檔：<縣市碼>_lvr_land_a.csv，UTF-8 BOM、兩列標頭（先中文、後英文，跳過英文列）。
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "..", "lvr-sales.json");

const CITY_BY_CODE = {
  a: "臺北市", b: "臺中市", c: "基隆市", d: "臺南市", e: "高雄市", f: "新北市", g: "宜蘭縣", h: "桃園市",
  i: "嘉義市", j: "新竹縣", k: "苗栗縣", m: "南投縣", n: "彰化縣", o: "新竹市", p: "雲林縣", q: "嘉義縣",
  t: "屏東縣", u: "花蓮縣", v: "臺東縣", w: "金門縣", x: "澎湖縣", z: "連江縣",
};
const SQM_TO_PING = 3.30579; // 元/平方公尺 × 3.30579 = 元/坪（企劃書 v3 3.A）
const TYPES = { "住宅大樓(11層含以上有電梯)": "大樓", "華廈(10層含以下有電梯)": "華廈", "公寓(5樓含以下無電梯)": "公寓", "透天厝": "透天" };
// 非市場行情的特殊交易：排除（備註欄標示）
const SPECIAL = /親友|員工|共有人|特殊關係|債權債務|債務抵償|急買急賣|政府機關|標讓售|協議價購|地清|繼承標售|合建|抵費地|土地法34-1|拍賣|法拍|讓渡|配偶/;
const STRUCTURAL = /其他增建|頂樓加蓋|陽台外推|未登記建物|夾層/;
const DECO = /裝潢|傢俱|家具/;
const FLAG = { presale: 1, special: 2, structural: 4, deco: 8 };

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : dflt;
}
const cache = arg("cache", join(process.env.HOME ?? ".", "workspace", "v3-work", "lvr"));
const seasons = arg("seasons", "114S2,114S3,114S4,115S1,115S2,115S3").split(",");
const cityCodes = arg("cities", "b").split(",");

/** 簡易 CSV 解析（含引號與換行） */
function parseCsv(text) {
  const rows = [];
  let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cur); cur = ""; }
    else if (c === "\n") { row.push(cur.replace(/\r$/, "")); rows.push(row); row = []; cur = ""; }
    else cur += c;
  }
  if (cur.length || row.length) { row.push(cur.replace(/\r$/, "")); rows.push(row); }
  return rows;
}

const toHalf = (s) => s.normalize("NFKC");

/** 門牌 → 路段（含「○段」）與門牌號；巷弄內的門牌不當成路上的號 */
export function parseAddress(addr, district) {
  let t = toHalf(addr ?? "").replace(/^.{2}[市縣]/, "");
  if (district && t.startsWith(district)) t = t.slice(district.length);
  const m = t.match(/^(.*?(?:大道|路|街))((?:[一二三四五六七八九十]+段)?)/);
  if (!m || !m[1]) return { road: null, num: null };
  const road = `${m[1]}${m[2] ?? ""}`;
  const rest = t.slice(road.length);
  if (/^\d*巷|^\d*弄/.test(rest) || /^[^號]*?(巷|弄)/.test(rest.split("號")[0] ?? "")) return { road, num: null };
  const n = rest.match(/^(\d+)(?:之\d+)?號/);
  return { road, num: n ? n[1] : null };
}

mkdirSync(cache, { recursive: true });
const rows = [];
const seen = new Set();
const found = [];
let regEnd = 0; // 最新一季的登記迄日（民國年月）
for (const s of seasons) {
  const zip = join(cache, `lvr_${s}.zip`);
  if (!existsSync(zip)) {
    try {
      execFileSync("curl", ["-sm", "180", "-A", "Mozilla/5.0", "-o", zip, `https://plvr.land.moi.gov.tw/DownloadSeason?season=${s}&type=zip&fileName=lvr_landcsv.zip`]);
    } catch { /* 下面檢查 */ }
  }
  let ok = false;
  try { ok = existsSync(zip) && execFileSync("file", ["-b", zip]).toString().includes("Zip archive"); } catch { /* */ }
  if (!ok) { console.warn(`[略過] ${s} 抓不到（尚未發布或網路問題）`); continue; }
  found.push(s);
  try {
    const xml = execFileSync("unzip", ["-p", zip, "build_time.xml"]).toString("utf8");
    const m = xml.match(/登記日期\s*(\d+)年(\d+)月\d+日至\s*(\d+)年(\d+)月(\d+)日之買賣/);
    if (m) regEnd = Math.max(regEnd, Number(m[3]) * 100 + Number(m[4]));
  } catch { /* 沒有 build_time.xml 就不更新 */ }
  for (const code of cityCodes) {
    const city = CITY_BY_CODE[code];
    if (!city) throw new Error(`未知縣市代碼 ${code}`);
    let text;
    try { text = execFileSync("unzip", ["-p", zip, `${code}_lvr_land_a.csv`], { maxBuffer: 256 << 20 }).toString("utf8"); }
    catch { console.warn(`[略過] ${s} 沒有 ${code}_lvr_land_a.csv`); continue; }
    const table = parseCsv(text.replace(/^﻿/, ""));
    const head = table[0];
    const ix = Object.fromEntries(head.map((h, i) => [h, i]));
    for (const r of table.slice(2)) { // 第 2 列是英文標頭
      if (r.length < head.length - 2) continue;
      const g = (k) => r[ix[k]] ?? "";
      const id = g("編號");
      if (id && seen.has(id)) continue;
      if (!g("交易標的").includes("房地")) continue; // 只取房地（土地、純車位、純建物不是住宅成交價）
      const type = TYPES[g("建物型態")];
      if (!type) continue;
      const use = g("主要用途");
      if (use !== "住家用" && use !== "住商用") continue;
      const unitSqm = Number(g("單價元平方公尺")), total = Number(g("總價元")), area = Number(g("建物移轉總面積平方公尺"));
      if (!(unitSqm > 0 && total > 0 && area > 0)) continue;
      const dt = g("交易年月日");
      if (!/^\d{7}$/.test(dt)) continue;
      const ym = Number(dt.slice(0, 5));
      if (ym < 11404) continue; // 只留近約 15 個月
      if (id) seen.add(id);
      const remark = toHalf(g("備註"));
      let flags = 0;
      if (/預售屋/.test(remark)) flags |= FLAG.presale;
      if (SPECIAL.test(remark)) flags |= FLAG.special;
      if (STRUCTURAL.test(remark)) flags |= FLAG.structural;
      if (DECO.test(remark)) flags |= FLAG.deco;
      const done = g("建築完成年月");
      const doneY = /^\d{6,7}$/.test(done) ? Number(done.padStart(7, "0").slice(0, 3)) : null;
      const age = doneY ? Math.max(0, Number(dt.slice(0, 3)) - doneY) : null;
      const district = g("鄉鎮市區");
      const { road, num } = parseAddress(g("土地位置建物門牌"), district);
      rows.push([city, district, road, num, type, ym, Math.round(unitSqm * SQM_TO_PING), Math.round(total), Math.round((area / SQM_TO_PING) * 100) / 100, flags, age]);
    }
  }
}
if (!found.length) throw new Error("一個季別都沒抓到，不覆寫現有資料檔");
const latest = found[found.length - 1];
// 申報落差：登記迄日往前 2 個月才算資料完整（成交後 30 日內申報，最近 1–2 個月查不到是正常現象）
const regEndAbs = Math.floor(regEnd / 100) * 12 + (regEnd % 100);
const covAbs = regEndAbs - 2;
const coverageEnd = Math.floor((covAbs - 1) / 12) * 100 + (((covAbs - 1) % 12) + 1);
const payload = {
  version: latest,
  seasons: found,
  builtAt: new Date().toISOString().slice(0, 10),
  registeredUntil: regEnd || null,
  coverageEnd,
  source: "內政部地政司「不動產成交案件實際資訊資料供應系統」Open Data 季批次（政府資料開放平臺資料集 18703），政府資料開放授權條款第 1 版",
  cols: ["city", "district", "road", "num", "type", "ym", "unit", "total", "ping", "flags", "age"],
  flags: FLAG,
  rows,
};
writeFileSync(OUT, JSON.stringify(payload));
console.log(`寫入 ${OUT}：${rows.length} 筆（季別 ${found.join(",")}；登記迄 ${regEnd}；資料完整至 ${coverageEnd}）`);
