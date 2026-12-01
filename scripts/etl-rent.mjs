#!/usr/bin/env node
// 實價登錄租賃資料 ETL：下載近幾季 CSV → 清洗 → 輸出精簡行情檔 data/rent.json
// 用法：node scripts/etl-rent.mjs [季度...]    例：node scripts/etl-rent.mjs 114S4 115S1 115S2 115S3
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = join(ROOT, '.cache', 'lvr');
const OUT = join(ROOT, 'data', 'rent.json');
const SQM_PER_PING = 3.305785;

// 檔名前綴 → 縣市（內政部實價登錄固定對照）
const CITY_BY_CODE = {
  a: '臺北市', b: '臺中市', c: '基隆市', d: '臺南市', e: '高雄市', f: '新北市', g: '宜蘭縣', h: '桃園市',
  i: '嘉義市', j: '新竹縣', k: '苗栗縣', m: '南投縣', n: '彰化縣', o: '新竹市', p: '雲林縣', q: '嘉義縣',
  t: '屏東縣', u: '花蓮縣', v: '臺東縣', w: '金門縣', x: '澎湖縣',
};

const KIND_MAP = {
  '整棟(戶)出租': '整層住家',
  '獨立套房': '獨立套房',
  '分租套房': '分租套房',
  '分租雅房': '雅房',
};
const RESIDENTIAL_TYPES = ['住宅大樓', '公寓', '華廈', '透天厝'];

/** 最小可用的 CSV 解析（支援雙引號與跳脫），回傳二維陣列 */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuote) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else inQuote = false;
      } else field += c;
    } else if (c === '"') inQuote = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
/** 中文數字轉整數：十三 → 13，二十 → 20 */
export function cnToInt(s) {
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  let total = 0, cur = 0;
  for (const ch of s) {
    if (ch === '十') { total += (cur || 1) * 10; cur = 0; }
    else if (CN[ch]) cur = CN[ch];
    else return null;
  }
  return total + cur;
}

/** 全形數字轉半形 */
const toHalf = (s) => s.replace(/[０-９]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 0xfee0));

/** 解析門牌地址 → { district, road }；解析不到回傳 null */
export function parseAddress(addr) {
  const a = toHalf(addr || '').replace(/台/g, '臺');
  const m = a.match(/^(.{2}[市縣])(.{1,3}?[區鄉鎮市])(.+?(?:路|街|大道)(?:[一二三四五六七八九十]+段)?)/);
  if (!m) return null;
  return { city: m[1], district: m[2], road: m[3] };
}

/** 租賃層次：「三層」「地下一層」「十三層,十四層」→ 數字；不是一般樓層回傳 null */
export function parseFloor(s) {
  if (!s || s.startsWith('地下')) return null;
  const first = s.split(/[,，、]/)[0].replace('層', '');
  return cnToInt(first);
}

/** 民國日期 1140512 → 202505 */
export function rocToYm(s) {
  if (!/^\d{6,7}$/.test(s)) return null;
  const y = Number(s.slice(0, s.length - 4)) + 1911;
  return y * 100 + Number(s.slice(-4, -2));
}

/** 單列清洗；不合格回傳 null，否則回傳精簡陣列 */
export function cleanRow(rec, cityName) {
  if (rec['交易標的'] !== '租賃房屋') return null; // 排除車位、土地、房屋加車位
  if ((rec['租賃住宅服務'] || '').includes('社會住宅')) return null; // 社宅為補貼價，會拉低市場行情
  const kind = KIND_MAP[rec['出租型態']];
  if (!kind) return null;
  const type = (rec['建物型態'] || '').replace(/\(.*\)/, '');
  if (!RESIDENTIAL_TYPES.includes(type)) return null;
  const note = rec['備註'] || '';
  if (/親友|員工|共有人|特殊關係|部分範圍/.test(note)) return null;
  const rent = Number(rec['總額元']);
  const sqm = Number(rec['建物總面積平方公尺']);
  if (!(rent >= 3000 && rent <= 300000) || !(sqm > 0)) return null;
  const ping = sqm / SQM_PER_PING;
  if (ping < 3 || ping > 100) return null;
  const addr = parseAddress(rec['土地位置建物門牌']);
  if (!addr || addr.city !== cityName) return null;
  const ym = rocToYm(rec['租賃年月日']);
  if (!ym) return null;
  const rooms = Number(rec['建物現況格局-房']) || 0;
  const floor = parseFloor(rec['租賃層次']);
  const total = Number(rec['總樓層數']) || null;
  const elevator = rec['有無電梯'] === '有' ? 1 : rec['有無電梯'] === '無' ? 0 : null;
  return [addr.city, addr.district, addr.road, kind, Math.round(ping * 10) / 10, rooms, floor, total, elevator, rent, ym];
}

async function download(season) {
  mkdirSync(CACHE, { recursive: true });
  const file = join(CACHE, `${season}.zip`);
  if (existsSync(file)) return file;
  const url = `https://plvr.land.moi.gov.tw/DownloadSeason?season=${season}&type=zip&fileName=lvr_landcsv.zip`;
  console.log(`下載 ${season} …`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下載 ${season} 失敗：HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(file));
  return file;
}

async function main() {
  const seasons = process.argv.slice(2);
  if (!seasons.length) { console.error('請指定季度，例如：114S4 115S1 115S2 115S3'); process.exit(1); }
  const seen = new Set();
  const out = [];
  let raw = 0;
  for (const season of seasons) {
    const zip = await download(season);
    for (const [code, city] of Object.entries(CITY_BY_CODE)) {
      let text;
      try {
        text = execFileSync('unzip', ['-p', zip, `${code}_lvr_land_c.csv`], { maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
      } catch { continue; }
      const table = parseCsv(text.replace(/^﻿/, ''));
      const head = table[0];
      for (const cells of table.slice(2)) { // 第 2 列是英文欄名
        raw++;
        const rec = Object.fromEntries(head.map((h, i) => [h, cells[i] ?? '']));
        const id = rec['編號'];
        if (id && seen.has(id)) continue;
        const r = cleanRow(rec, city);
        if (!r) continue;
        if (id) seen.add(id);
        out.push(r);
      }
    }
    console.log(`${season} 完成，累計保留 ${out.length} 筆`);
  }
  mkdirSync(dirname(OUT), { recursive: true });
  const payload = {
    version: seasons[seasons.length - 1],
    seasons,
    builtAt: new Date().toISOString(),
    note: '已排除社會住宅、車位、親友交易與部分範圍租賃；坪數由建物總面積換算',
    cols: ['city', 'district', 'road', 'kind', 'ping', 'rooms', 'floor', 'totalFloors', 'elevator', 'rent', 'ym'],
    rows: out,
  };
  writeFileSync(OUT, JSON.stringify(payload));
  console.log(`原始 ${raw} 列 → 保留 ${out.length} 筆，已寫入 ${OUT}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
