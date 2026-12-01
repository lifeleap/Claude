import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { CardStore } from '../server/store.js';
import { RentIndex } from '../server/analysis/market.js';
import { parse591 } from '../server/listing/parse591.js';
import { normalizeListingUrl } from '../server/listing/safeUrl.js';
import { AppError } from '../server/errors.js';
import { fixture, ROOT } from './helpers.js';

const COLS = ['city', 'district', 'road', 'kind', 'ping', 'rooms', 'floor', 'totalFloors', 'elevator', 'rent', 'ym'];
const rows = Array.from({ length: 30 }, (_, i) => ['臺北市', '中山區', '新生北路一段', '分租套房', 8, 0, 3, 9, 1, 12000 + i * 300, 202601]);
const rentIndex = new RentIndex({ version: 'TEST', seasons: ['TEST'], cols: COLS, rows });

const fakePlaces = {
  source: 'OpenStreetMap', fetchedAt: new Date().toISOString(), lowCoverage: false,
  summary: { convenience: { count: 3, nearest: { name: '7-11', distance: 90 }, sample: [] } },
  amenity: { score: 80, parts: { convenience: 90, fresh: 70, transit: 80, food: 80, health: 80, park: 70, laundry: 50 } },
  quiet: { score: 90, sources: [] },
};

let dir, srv, base, placesFails, listingHtml, geocodeCalls, aiCalls;

function start(extra = {}) {
  const store = new CardStore(join(dir, `cards-${Math.random().toString(36).slice(2)}`));
  const app = createApp({
    publicDir: join(ROOT, 'public'), rentIndex, store,
    fetchListing: async (url) => {
      const { id } = normalizeListingUrl(url);
      if (id === '10000001') throw new AppError('LISTING_GONE', '這個物件可能已下架。', 404);
      return parse591(listingHtml, `https://rent.591.com.tw/${id}`);
    },
    fetchPlaces: async () => { if (placesFails) throw new Error('HTTP 504'); return structuredClone(fakePlaces); },
    geocode: async () => { geocodeCalls++; return { lat: 25.05, lng: 121.53, approx: true }; },
    anthropicKey: null,
    ...extra,
  });
  const server = app.server();
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

const post = (path, body, headers = { 'content-type': 'application/json' }) =>
  fetch(base + path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'rentcheck-'));
  listingHtml = fixture('22377413');
  placesFails = false; geocodeCalls = 0; aiCalls = 0;
  ({ server: srv, base } = await start());
});
after(() => { srv.close(); rmSync(dir, { recursive: true, force: true }); });

test('健康檢查', async () => {
  const j = await (await fetch(base + '/api/health')).json();
  assert.equal(j.ok, true);
  assert.equal(j.rentData.version, 'TEST');
});

test('以連結產生卡片：結構完整、不保存描述全文、帶安全標頭', async () => {
  const res = await post('/api/cards', { url: 'https://rent.591.com.tw/22377413' });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  const { card, reused } = await res.json();
  assert.equal(reused, false);
  assert.match(card.id, /^[a-z0-9]{8}$/);
  assert.equal(card.market.status, 'ok');
  assert.equal(card.places.amenity.score, 80);
  assert.ok(card.scores.total > 0 && card.questions.length && card.checklist.length && card.summary.text);
  assert.equal('description' in card.listing, false);
  assert.equal('equipment' in card.listing, false);
  assert.equal(card.summary.source, 'rule');
});

test('同一個物件短時間內重複貼，直接回傳舊卡片', async () => {
  const a = await (await post('/api/cards', { url: 'https://rent.591.com.tw/22377413' })).json();
  const bRes = await post('/api/cards', { url: 'https://rent.591.com.tw/22377413?x=1' });
  const b = await bRes.json();
  assert.equal(bRes.status, 200);
  assert.equal(b.reused, true);
  assert.equal(b.card.id, a.card.id);
});

test('可以讀取卡片；格式錯誤或不存在的 ID 回 404', async () => {
  const { card } = await (await post('/api/cards', { url: 'https://rent.591.com.tw/22377413' })).json();
  assert.equal((await fetch(`${base}/api/cards/${card.id}`)).status, 200);
  for (const id of ['zzzzzzzz', '../../etc', 'ABCDEFGH', 'a']) assert.equal((await fetch(`${base}/api/cards/${encodeURIComponent(id)}`)).status, 404, id);
});

test('錯誤情境：不支援網站、已下架、空輸入、壞 JSON、錯誤 content-type', async () => {
  let r = await post('/api/cards', { url: 'https://evil.example.com/123456789' });
  assert.equal(r.status, 400); assert.equal((await r.json()).error.code, 'UNSUPPORTED_SITE');
  r = await post('/api/cards', { url: 'https://rent.591.com.tw/10000001' });
  assert.equal(r.status, 404); assert.equal((await r.json()).error.code, 'LISTING_GONE');
  r = await post('/api/cards', {});
  assert.equal(r.status, 400);
  r = await post('/api/cards', '{壞掉');
  assert.equal(r.status, 400); assert.equal((await r.json()).error.code, 'BAD_JSON');
  r = await post('/api/cards', '{}', { 'content-type': 'text/plain' });
  assert.equal(r.status, 400);
});

test('過大的請求本文回 413', async () => {
  const r = await post('/api/cards', JSON.stringify({ url: 'x'.repeat(30_000) }));
  assert.equal(r.status, 413);
});

test('週邊服務失敗時仍能出卡，之後可重試補上', async () => {
  placesFails = true;
  listingHtml = fixture('22380252'); // 不同物件，避免命中快取
  const res = await post('/api/cards', { url: 'https://rent.591.com.tw/22380252' });
  assert.equal(res.status, 201);
  const { card } = await res.json();
  assert.equal(card.places, null);
  assert.match(card.placesError, /504/);
  assert.equal(card.scores.partial, true);
  assert.ok(card.notes.some((n) => n.includes('週邊分析暫時無法使用')));

  // 仍然失敗 → 502，卡片不變
  let r = await post(`/api/cards/${card.id}/places`, {});
  assert.equal(r.status, 502);
  placesFails = false;
  r = await post(`/api/cards/${card.id}/places`, {});
  assert.equal(r.status, 200);
  const updated = (await r.json()).card;
  assert.equal(updated.places.amenity.score, 80);
  assert.equal(updated.placesError, null);
  assert.equal(updated.scores.parts.amenity, 80);
  assert.ok(!updated.notes.some((n) => n.includes('週邊分析暫時無法使用')));
  // 已有週邊資料時不再重查
  placesFails = true;
  assert.equal((await post(`/api/cards/${card.id}/places`, {})).status, 200);
  placesFails = false;
  assert.equal((await (await fetch(`${base}/api/cards/${card.id}`)).json()).card.places.amenity.score, 80);
});

test('手動輸入：沒有座標時走地理編碼並標示為約略位置', async () => {
  geocodeCalls = 0;
  const r = await post('/api/cards', { manual: { city: '臺北市', district: '中山區', road: '新生北路一段', kind: '分租套房', rent: 15000, ping: 8, subsidy: true } });
  assert.equal(r.status, 201);
  const { card } = await r.json();
  assert.equal(geocodeCalls, 1);
  assert.equal(card.listing.source, 'manual');
  assert.equal(card.places.approxLocation, true);
  assert.ok(card.notes.some((n) => n.includes('約略')));
  assert.equal('addressForGeocode' in card.listing, false);
  const bad = await post('/api/cards', { manual: { city: '臺北市', district: '中山區', kind: '分租套房', rent: 1, ping: 8 } });
  assert.equal(bad.status, 400);
});

test('分享頁：寫入社群預覽 meta，且外部內容已跳脫（防 XSS）', async () => {
  // 把惡意內容放進「路名」，這個欄位確實會被寫進分享頁的 meta 與標題
  const payload = '<svg/onload=alert(1)>路';
  listingHtml = fixture('22377413').replaceAll('中山區新生北路一段', `中山區${payload.replace(/</g, '&lt;').replace(/>/g, '&gt;')}`);
  const { card } = await (await post('/api/cards', { url: 'https://rent.591.com.tw/22377415' })).json();
  assert.equal(card.listing.road, payload, '前提：惡意字串確實進入了卡片資料');
  const html = await (await fetch(`${base}/c/${card.id}`)).text();
  assert.match(html, /property="og:title"/);
  assert.match(html, /租前健檢 \d+ 分/);
  assert.ok(html.includes('&lt;svg/onload=alert(1)&gt;'), '應以跳脫後的形式出現');
  assert.ok(!html.includes('<svg/onload'), '不應出現未跳脫的標籤');
  assert.equal((await fetch(`${base}/c/zzzzzzzz`)).status, 404);
});

test('靜態檔案：首頁可讀，路徑穿越被擋', async () => {
  assert.equal((await fetch(base + '/')).status, 200);
  assert.equal((await fetch(base + '/app.js')).status, 200);
  assert.equal((await fetch(base + '/style.css')).headers.get('content-type'), 'text/css; charset=utf-8');
  for (const p of ['/%2e%2e/package.json', '/..%2f..%2fetc/passwd', '/%2e%2e%2fserver%2findex.js', '/nope.txt']) {
    assert.equal((await fetch(base + p)).status, 404, p);
  }
});

test('速率限制：超過每小時上限回 429', async () => {
  const { server, base: b } = await start({ createPerHour: 2 });
  try {
    const go = () => fetch(b + '/api/cards', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://rent.591.com.tw/22377413' }) });
    assert.notEqual((await go()).status, 429);
    assert.notEqual((await go()).status, 429);
    const third = await go();
    assert.equal(third.status, 429);
    assert.equal((await third.json()).error.code, 'RATE_LIMIT');
  } finally { server.close(); }
});

test('同時處理量超過上限回 503', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { server, base: b } = await start({ maxConcurrent: 1, fetchPlaces: async () => { await gate; return structuredClone(fakePlaces); } });
  try {
    listingHtml = fixture('22377413');
    const body = (id) => JSON.stringify({ url: `https://rent.591.com.tw/${id}` });
    const h = { 'content-type': 'application/json' };
    const first = fetch(b + '/api/cards', { method: 'POST', headers: h, body: body('22377416') });
    await new Promise((r) => setTimeout(r, 100));
    const second = await fetch(b + '/api/cards', { method: 'POST', headers: h, body: body('22377417') });
    assert.equal(second.status, 503);
    release();
    assert.equal((await first).status, 201);
  } finally { release(); server.close(); }
});

test('通勤：依卡片座標估算，目的地不寫入卡片', async () => {
  const calls = [];
  const { server, base: b } = await start({ commute: async (home, q) => { calls.push([home, q]); return { query: q, dest: { name: '逢甲大學' }, distanceKm: 2.4, minutes: { scooter: 4, car: 10, walk: 32 } }; } });
  try {
    const { card } = await (await fetch(b + '/api/cards', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://rent.591.com.tw/22377413' }) })).json();
    const r = await fetch(`${b}/api/cards/${card.id}/commute`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q: '逢甲大學' }) });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).commute.minutes.scooter, 4);
    assert.deepEqual(calls[0], [{ lat: card.listing.lat, lng: card.listing.lng }, '逢甲大學']);
    const again = await (await fetch(`${b}/api/cards/${card.id}`)).json();
    assert.ok(!JSON.stringify(again).includes('逢甲'));
    const nf = await fetch(`${b}/api/cards/zzzzzzzz/commute`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"q":"x"}' });
    assert.equal(nf.status, 404);
  } finally { server.close(); }
});

test('通勤：伺服器已無卡片時，改用裝置送來的座標；座標不在台灣則拒絕', async () => {
  const calls = [];
  const { server, base: b } = await start({ commute: async (home, q, transit) => { calls.push([home, transit]); return { query: q, minutes: { scooter: 5 } }; } });
  const send = (body) => fetch(`${b}/api/cards/abcdefgh/commute`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const ok = await send({ q: '逢甲大學', home: { lat: 24.17, lng: 120.655 }, homeTransit: { bus: 120, metro: 'x', train: null } });
    assert.equal(ok.status, 200);
    assert.deepEqual(calls[0], [{ lat: 24.17, lng: 120.655 }, { bus: 120, metro: null, train: null }]);
    assert.equal((await send({ q: '逢甲大學', home: { lat: 35.6, lng: 139.7 } })).status, 404); // 東京
    assert.equal((await send({ q: '逢甲大學' })).status, 404);
  } finally { server.close(); }
});
