import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RentIndex } from '../server/analysis/market.js';
import { quantile, percentRank } from '../server/analysis/stats.js';

const COLS = ['city', 'district', 'road', 'kind', 'ping', 'rooms', 'floor', 'totalFloors', 'elevator', 'rent', 'ym'];
// 每坪 1000～2900 的 20 筆同區同型態案件，都是 10 坪
const rows = Array.from({ length: 20 }, (_, i) => ['臺北市', '中山區', i < 6 ? '新生北路一段' : '林森北路', '獨立套房', 10, 0, 3, 8, 1, (1000 + i * 100) * 10, 202601]);
const idx = new RentIndex({ version: 'T', seasons: ['T'], cols: COLS, rows });
const q = (rent, extra = {}) => ({ city: '臺北市', district: '中山區', kind: '獨立套房', ping: 10, rent, ...extra });

test('quantile 與 percentRank', () => {
  assert.equal(quantile([1, 2, 3, 4, 5], 0.5), 3);
  assert.equal(quantile([10, 20], 0.5), 15);
  assert.equal(percentRank([1, 2, 3, 4], 3), 63);
});
test('落在中段 → 合理', () => {
  const r = idx.evaluate(q(19500));
  assert.equal(r.status, 'ok');
  assert.equal(r.verdict, 'fair');
  assert.equal(r.n, 20);
  assert.equal(r.scope, 'district');
});
test('各結論門檻', () => {
  assert.equal(idx.evaluate(q(8000)).verdict, 'very_low');
  assert.equal(idx.evaluate(q(13000)).verdict, 'low');
  assert.equal(idx.evaluate(q(25500)).verdict, 'high');
  assert.equal(idx.evaluate(q(40000)).verdict, 'very_high');
});
test('同路段樣本 ≥5 時優先使用路段', () => {
  const r = idx.evaluate(q(15000, { road: '新生北路一段' }));
  assert.equal(r.scope, 'road');
  assert.equal(r.n, 6);
});
test('坪數相差太多不納入比較', () => {
  assert.equal(idx.evaluate(q(100000, { ping: 40 })).status, 'insufficient');
});
test('不同型態不混用，資料不足不下判斷', () => {
  const r = idx.evaluate({ ...q(15000), kind: '雅房' });
  assert.equal(r.status, 'insufficient');
  assert.match(r.reason, /不下判斷/);
});
test('缺少必要欄位回傳 unavailable', () => {
  assert.equal(idx.evaluate({ city: '臺北市', district: '中山區', kind: '獨立套房', rent: 10000 }).status, 'unavailable');
});
test('區內樣本不足時放寬到縣市，且可信度為低', () => {
  const r = new RentIndex({ version: 'T', seasons: ['T'], cols: COLS, rows: [...rows, ...rows.slice(0, 2).map((x) => [...x])] });
  const res = r.evaluate({ city: '臺北市', district: '大安區', kind: '獨立套房', ping: 10, rent: 15000 });
  assert.equal(res.scope, 'city');
  assert.equal(res.confidence, 'low');
});
test('合理區間與中位數的換算', () => {
  const r = idx.evaluate(q(19500));
  assert.equal(r.fairRange.mid, 19500);
  assert.ok(r.fairRange.low < r.fairRange.mid && r.fairRange.mid < r.fairRange.high);
});
