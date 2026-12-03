#!/usr/bin/env node
// 學區對照表建置：把官方學區一覽表（人工整理成 CSV）轉成 server/src/data/school-zones.json。
// 官方公告檔取得後執行（每年開學前更新一次）：
//   node server/src/data/build/build-school-zones.mjs --zones zones.csv [--full full-schools.csv] --year 115學年度 --source "公告名稱" --url https://...
// zones.csv 欄位（UTF-8，有標頭列）：行政區,里,鄰,級別,學校,共同學區學校,備註
//   鄰：空白＝整里；"1-12" 或 "1-5、9" 表示僅這些鄰屬於該校（同一里不同鄰讀不同學校時分列多行）
//   級別：國小／國中；共同學區學校：以「、」分隔（共同學區可自由選擇其中一所），沒有則留空
// full-schools.csv 欄位：級別,學校（教育局公告的額滿學校名單；沒給這個檔，額滿一律標「未說明」）
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "school-zones.json");
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const csv = (p) => readFileSync(p, "utf8").replace(/^﻿/, "").split(/\r?\n/).filter(Boolean).map((l) => l.split(",").map((x) => x.trim()));
const zonesPath = arg("zones");
if (!zonesPath) throw new Error("需要 --zones <csv>");
const [head, ...body] = csv(zonesPath);
const need = ["行政區", "里", "鄰", "級別", "學校", "共同學區學校", "備註"];
for (const h of need) if (!head.includes(h)) throw new Error(`zones.csv 缺欄位：${h}`);
const ix = Object.fromEntries(head.map((h, i) => [h, i]));
const zones = body.map((r) => ({
  district: r[ix["行政區"]], village: r[ix["里"]], neighbors: r[ix["鄰"]] || null,
  level: r[ix["級別"]], school: r[ix["學校"]],
  shared: (r[ix["共同學區學校"]] || "").split("、").filter(Boolean), note: r[ix["備註"]] || null,
}));
let fullSchools = { status: "unknown", year: arg("year", ""), schools: [], note: "額滿學校名單尚未取得，不猜測。" };
if (arg("full")) {
  const [, ...fb] = csv(arg("full"));
  fullSchools = { status: "ok", year: arg("year", ""), schools: fb.map((r) => ({ level: r[0], school: r[1] })), note: "教育局公告之額滿學校名單" };
}
writeFileSync(OUT, JSON.stringify({
  version: arg("year", ""), city: "臺中市", status: "ok", updatedAt: new Date().toISOString().slice(0, 10),
  coverage: [...new Set(zones.map((z) => z.district))],
  source: { name: arg("source", ""), url: arg("url", ""), note: "" }, zones, fullSchools,
}, null, 1));
console.log(`寫入 ${OUT}：${zones.length} 筆，覆蓋 ${[...new Set(zones.map((z) => z.district))].join("、")}`);
