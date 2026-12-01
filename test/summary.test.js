import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aiSummary, factsForAi, ruleSummary } from '../server/analysis/summary.js';
import { jsonResponse } from './helpers.js';

const ctx = {
  listing: { city: '臺北市', district: '中山區', road: '新生北路一段', kind: '分租套房', ping: 8, rent: 21000, floor: 2, totalFloors: 9,
    sourceUrl: 'https://rent.591.com.tw/22377413', description: '請加 LINE ID @secret 或打 0912-345-678' },
  market: { status: 'ok', percentile: 78, verdict: 'high', fairRange: { low: 15000, mid: 17100, high: 20600 }, n: 310, diffFromMedianPct: 23 },
  places: { amenity: { score: 91 }, quiet: { score: 78, sources: [] } },
  scores: { total: 73 }, flags: [{ level: 'mid', title: '頁面沒有標示可租金補貼／報稅' }],
};

test('沒有金鑰時不呼叫外部服務', async () => {
  let called = false;
  assert.equal(await aiSummary(factsForAi(ctx), { apiKey: null, fetchImpl: async () => { called = true; } }), null);
  assert.equal(called, false);
});
test('傳給 LLM 的事實不含網址、描述全文與聯絡方式', () => {
  const body = JSON.stringify(factsForAi(ctx));
  for (const secret of ['rent.591.com.tw', '@secret', '0912', 'LINE']) assert.ok(!body.includes(secret), secret);
  assert.ok(body.includes('21000') && body.includes('中山區'));
});
test('成功時回傳 AI 摘要，且請求格式正確', async () => {
  let req;
  const fetchImpl = async (url, init) => { req = { url, init, body: JSON.parse(init.body) }; return jsonResponse({ content: [{ type: 'text', text: '  這間偏貴。 ' }] }); };
  const r = await aiSummary(factsForAi(ctx), { apiKey: 'sk-test', fetchImpl });
  assert.deepEqual(r, { text: '這間偏貴。', source: 'ai' });
  assert.equal(req.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(req.init.headers['x-api-key'], 'sk-test');
  assert.equal(req.body.model, 'claude-haiku-5-5');
  assert.match(req.body.system, /不可編造/);
});
test('API 失敗、逾時或回應異常時回傳 null（由規則摘要接手）', async () => {
  assert.equal(await aiSummary({}, { apiKey: 'k', fetchImpl: async () => new Response('', { status: 500 }) }), null);
  assert.equal(await aiSummary({}, { apiKey: 'k', fetchImpl: async () => { throw new Error('timeout'); } }), null);
  assert.equal(await aiSummary({}, { apiKey: 'k', fetchImpl: async () => jsonResponse({ content: [] }) }), null);
});
test('規則摘要在行情不足時說明原因', () => {
  const t = ruleSummary({ ...ctx, market: { status: 'insufficient', reason: '樣本太少' } }).text;
  assert.match(t, /樣本太少/);
});
