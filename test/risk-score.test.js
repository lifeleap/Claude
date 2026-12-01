import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFlags, buildQuestions, buildChecklist } from '../server/analysis/risk.js';
import { computeScores, priceScore, transparencyScore } from '../server/analysis/score.js';
import { ruleSummary } from '../server/analysis/summary.js';
import { normalizeManual } from '../server/listing/manual.js';

const base = () => ({
  title: '某套房', description: '', kind: '獨立套房', rent: 15000, ping: 8, floor: 3, totalFloors: 10, city: '臺北市', district: '中山區', road: '新生北路一段',
  tags: ['租金補貼', '可開伙', '可養寵物'], deposit: { text: '二個月租金', months: 2 }, feeNote: '含管理費', fees: {}, elevator: true, lease: '一年', serviceFee: false,
});
const okMarket = (verdict, pct = 50) => ({ status: 'ok', verdict, percentile: pct, unitPerPing: 1000, perPing: { p50: 1500 }, diffFromMedianPct: 40, fairRange: { low: 1, mid: 2, high: 3 }, n: 30 });
const ids = (flags) => flags.map((f) => f.id);

test('租金異常偏低 → 高風險；明顯偏高 → 中', () => {
  assert.ok(ids(buildFlags(base(), okMarket('very_low', 3), null)).includes('rent_very_low'));
  const hi = buildFlags(base(), okMarket('very_high', 95), null).find((f) => f.id === 'rent_very_high');
  assert.equal(hi.level, 'mid');
});
test('押金超過 2 個月 → 高風險；剛好 2 個月不觸發', () => {
  const l = base(); l.deposit = { text: '三個月租金', months: 3 };
  assert.ok(ids(buildFlags(l, null, null)).includes('deposit_over_limit'));
  assert.ok(!ids(buildFlags(base(), null, null)).includes('deposit_over_limit'));
});
test('頂樓加蓋關鍵字、無補貼標示、無電梯高樓層', () => {
  const l = base(); l.title = '頂加套房'; l.tags = []; l.elevator = false; l.floor = 5;
  const got = ids(buildFlags(l, null, null));
  for (const id of ['rooftop_addition', 'no_subsidy_tag', 'walkup_high_floor']) assert.ok(got.includes(id), id);
});
test('有補貼或報稅標籤就不提醒', () => {
  const l = base(); l.tags = ['可報稅'];
  assert.ok(!ids(buildFlags(l, null, null)).includes('no_subsidy_tag'));
});
test('資訊不完整與吵雜提醒；旗標依嚴重度排序', () => {
  const l = base(); l.ping = null; l.deposit = { text: '三個月', months: 3 };
  const flags = buildFlags(l, null, { quiet: { score: 50, sources: [{ label: '主幹道', distance: 20 }] } });
  assert.ok(ids(flags).includes('info_incomplete') && ids(flags).includes('noisy'));
  assert.equal(flags[0].level, 'high');
});
test('提問清單依條件變化並去重', () => {
  const shared = base(); shared.kind = '分租套房'; shared.tags = []; shared.serviceFee = true;
  const qs = buildQuestions(shared);
  assert.ok(qs.some((q) => q.includes('租金補貼')) && qs.some((q) => q.includes('獨立電表')) && qs.some((q) => q.includes('服務費')));
  assert.equal(new Set(qs).size, qs.length);
  assert.ok(!buildQuestions(base()).some((q) => q.includes('租金補貼')));
});
test('檢查清單會加入夜間噪音項目', () => {
  const list = buildChecklist(base(), { quiet: { sources: [{ label: '酒吧／夜店／KTV' }] } });
  assert.ok(list.some((t) => t.includes('晚上再去一次')));
});

test('價格分：異常偏低不給高分，明顯偏貴最低', () => {
  assert.equal(priceScore(okMarket('fair', 40)), 85);
  assert.ok(priceScore(okMarket('very_low', 3)) < priceScore(okMarket('low', 20)));
  assert.equal(priceScore(okMarket('very_high', 95)), 30);
  assert.equal(priceScore({ status: 'insufficient' }), null);
});
test('資訊透明度：缺越多越低', () => {
  assert.equal(transparencyScore(base()), 100);
  assert.ok(transparencyScore({ ...base(), ping: null, road: null, floor: null }) <= 50);
});
test('總分：缺少項目時按比例重配權重；有高風險旗標時上限 69', () => {
  const l = base();
  const s1 = computeScores({ listing: l, market: okMarket('fair', 40), places: { amenity: { score: 100 }, quiet: { score: 100 } }, flags: [] });
  assert.ok(s1.total >= 90);
  assert.equal(s1.partial, false);
  const s2 = computeScores({ listing: l, market: { status: 'insufficient' }, places: null, flags: [] });
  assert.equal(s2.partial, true);
  assert.equal(s2.total, 100); // 只剩透明度一項
  const s3 = computeScores({ listing: l, market: okMarket('fair', 40), places: { amenity: { score: 100 }, quiet: { score: 100 } }, flags: [{ level: 'high' }] });
  assert.equal(s3.total, 69);
  assert.equal(s3.capped, true);
});
test('規則摘要包含租金、行情結論與高風險提醒', () => {
  const l = base();
  const market = { ...okMarket('high', 85), n: 88, fairRange: { low: 12000, mid: 15000, high: 18000 } };
  const flags = buildFlags({ ...l, deposit: { text: '三個月', months: 3 } }, market, null);
  const t = ruleSummary({ listing: l, market, places: null, scores: {}, flags }).text;
  assert.match(t, /NT\$15,000/); assert.match(t, /偏高/); assert.match(t, /高風險/);
});

test('手動輸入：正常資料轉成房源，並丟棄不合理的值', () => {
  const l = normalizeManual({ city: '台北市', district: '中山區', road: '中山區新生北路一段', kind: '獨立套房', rent: '18000', ping: '8.5', depositMonths: '2', subsidy: true, elevator: 'true' });
  assert.equal(l.city, '臺北市'); assert.equal(l.road, '新生北路一段'); assert.equal(l.rent, 18000); assert.ok(l.tags.includes('租金補貼')); assert.equal(l.elevator, true);
  const bad = (patch) => assert.throws(() => normalizeManual({ city: '臺北市', district: '中山區', kind: '獨立套房', rent: 18000, ping: 8, ...patch }), { code: 'BAD_INPUT' });
  bad({ rent: 10 }); bad({ rent: 'abc' }); bad({ ping: 0 }); bad({ ping: 9999 }); bad({ kind: '豪宅' }); bad({ district: '<script>' }); bad({ city: '火星' });
  bad({ lat: 10, lng: 10 }); bad({ floor: 1.5 }); bad({ depositMonths: 99 });
  assert.throws(() => normalizeManual(null), { code: 'BAD_INPUT' });
});
test('租金偏低：樣本少且只略低於七成以上時降為中風險，不觸發總分上限', () => {
  const small = { ...okMarket('very_low', 0), unitPerPing: 813, perPing: { p50: 1100 }, n: 13 }; // 約中位數 74%
  const f = buildFlags(base(), small, null).find((x) => x.id === 'rent_very_low');
  assert.equal(f.level, 'mid');
  const extreme = { ...small, unitPerPing: 700 }; // 約 64%
  assert.equal(buildFlags(base(), extreme, null).find((x) => x.id === 'rent_very_low').level, 'high');
  const many = { ...small, n: 25 };
  assert.equal(buildFlags(base(), many, null).find((x) => x.id === 'rent_very_low').level, 'high');
});
