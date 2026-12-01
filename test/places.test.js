import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, haversine, distanceToPolyline, summarize, scoreAmenity, scoreQuiet, fetchPlaces, buildQuery } from '../server/analysis/places.js';
import { jsonResponse } from './helpers.js';

const LAT = 25.0, LNG = 121.5;
// 往北 d 公尺的座標
const north = (d) => ({ lat: LAT + d / 110540, lon: LNG });
const node = (tags, d) => ({ type: 'node', ...north(d), tags });

test('haversine：緯度差 0.001 度約 111 公尺', () => {
  assert.ok(Math.abs(haversine(25, 121.5, 25.001, 121.5) - 111) < 2);
});
test('distanceToPolyline：點到線段最短距離', () => {
  // 線段在正北 50 公尺處，東西向
  const line = [{ lat: LAT + 50 / 110540, lon: LNG - 0.001 }, { lat: LAT + 50 / 110540, lon: LNG + 0.001 }];
  assert.ok(Math.abs(distanceToPolyline(LAT, LNG, line) - 50) < 1);
  // 線段端點外：取到端點的距離
  const far = [{ lat: LAT, lon: LNG + 0.01 }, { lat: LAT, lon: LNG + 0.02 }];
  assert.ok(distanceToPolyline(LAT, LNG, far) > 900);
  assert.equal(distanceToPolyline(LAT, LNG, []), Infinity);
});
test('classify：重點類別與排除項', () => {
  assert.equal(classify({ shop: 'convenience' }), 'convenience');
  assert.equal(classify({ amenity: 'marketplace' }), 'fresh');
  assert.equal(classify({ railway: 'station', station: 'subway' }), 'metro');
  assert.equal(classify({ railway: 'station', name: '臺北車站' }), 'train');
  assert.equal(classify({ railway: 'subway_entrance', name: '緊急出口' }), null);
  assert.equal(classify({ amenity: 'place_of_worship', religion: 'christian', name: '某某教會' }), null);
  assert.equal(classify({ amenity: 'place_of_worship', religion: 'taoist' }), 'temple');
  assert.equal(classify({ highway: 'primary' }), 'mainroad');
  assert.equal(classify({ shop: 'books' }), null);
});
test('summarize：數量與最近距離，且以距離排序', () => {
  const s = summarize([node({ shop: 'convenience', name: '遠' }, 300), node({ shop: 'convenience', name: '近' }, 80)], LAT, LNG);
  assert.equal(s.convenience.count, 2);
  assert.equal(s.convenience.nearest.name, '近');
  assert.ok(Math.abs(s.convenience.nearest.distance - 80) <= 1);
});
test('機能分：生活圈完整時接近滿分，什麼都沒有時為 0', () => {
  const rich = summarize([
    node({ shop: 'convenience' }, 50), node({ shop: 'supermarket' }, 100), node({ railway: 'station', station: 'subway' }, 200),
    node({ highway: 'bus_stop' }, 60), node({ amenity: 'pharmacy' }, 100), node({ leisure: 'park' }, 100), node({ shop: 'laundry' }, 100),
    ...Array.from({ length: 20 }, () => node({ amenity: 'restaurant' }, 120)), // 500 公尺內 20 間為滿分
  ], LAT, LNG);
  assert.equal(scoreAmenity(rich).score, 100);
  assert.equal(scoreAmenity({}).score, 0);
});
test('安寧分：各噪音來源扣分，且說明來源', () => {
  assert.equal(scoreQuiet({}).score, 100);
  const s = summarize([
    { type: 'way', tags: { railway: 'rail' }, geometry: [{ lat: LAT + 30 / 110540, lon: LNG - 0.001 }, { lat: LAT + 30 / 110540, lon: LNG + 0.001 }] },
    node({ amenity: 'bar' }, 60), node({ amenity: 'fuel' }, 50),
  ], LAT, LNG);
  const q = scoreQuiet(s);
  assert.ok(q.score <= 100 - 35 - 8 - 8 + 1 && q.score >= 40);
  assert.deepEqual(q.sources.map((x) => x.cat).sort(), ['fuel', 'nightlife', 'railline']);
});
test('buildQuery 含座標與各類別', () => {
  const qy = buildQuery(25.1, 121.6);
  assert.match(qy, /25\.1,121\.6/);
  assert.match(qy, /convenience/);
  assert.match(qy, /\[tunnel!~"\."\]/); // 地下鐵道不算噪音
});

test('fetchPlaces：同時查詢各鏡像，採用成功的那個', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('bad')) return new Response('', { status: 504 });
    return jsonResponse({ elements: [node({ shop: 'convenience' }, 60)] });
  };
  const r = await fetchPlaces(31.0001, 121.0001, { fetchImpl, urls: ['https://bad/api', 'https://good/api'], retryDelayMs: 1 });
  assert.equal(r.summary.convenience.count, 1);
  assert.ok(calls.includes('https://good/api') && calls.includes('https://bad/api'));
  assert.equal(r.lowCoverage, true); // 資料太少會標示為涵蓋不足
});
test('fetchPlaces：慢的鏡像不會拖住結果，成功後其餘請求被取消', async () => {
  let slowAborted = false;
  const fetchImpl = (url, { signal }) => {
    if (url.includes('slow')) {
      return new Promise((_, reject) => signal.addEventListener('abort', () => { slowAborted = true; reject(new Error('aborted')); }));
    }
    return Promise.resolve(jsonResponse({ elements: [] }));
  };
  const t = Date.now();
  await fetchPlaces(34.0001, 121.0001, { fetchImpl, urls: ['https://slow/api', 'https://fast/api'], timeoutMs: 10_000 });
  assert.ok(Date.now() - t < 1000);
  assert.equal(slowAborted, true);
});
test('fetchPlaces：暫時性錯誤在同一鏡像重試一次', async () => {
  let n = 0;
  const fetchImpl = async () => (++n === 1 ? new Response('', { status: 504 }) : jsonResponse({ elements: [] }));
  await fetchPlaces(35.0001, 121.0001, { fetchImpl, urls: ['https://a/x'], retryDelayMs: 1 });
  assert.equal(n, 2);
});
test('fetchPlaces：4xx 不重試；全部失敗丟出 PLACES_UNAVAILABLE 且不快取', async () => {
  let n = 0;
  const fetchImpl = async () => { n++; return new Response('', { status: 400 }); };
  await assert.rejects(fetchPlaces(32.0001, 121.0001, { fetchImpl, urls: ['https://a/x', 'https://b/x'], retryDelayMs: 1 }), { code: 'PLACES_UNAVAILABLE' });
  assert.equal(n, 2);
  const ok = await fetchPlaces(32.0001, 121.0001, { fetchImpl: async () => jsonResponse({ elements: [] }), urls: ['https://a/x'] });
  assert.equal(ok.summary && Object.keys(ok.summary).length, 0); // 先前失敗沒有被快取
});
test('fetchPlaces：相同座標第二次走快取', async () => {
  let n = 0;
  const fetchImpl = async () => { n++; return jsonResponse({ elements: [] }); };
  await fetchPlaces(33.0001, 121.0001, { fetchImpl, urls: ['https://a/x'] });
  await fetchPlaces(33.00012, 121.00008, { fetchImpl, urls: ['https://a/x'] });
  assert.equal(n, 1);
});
test('fetchTransitNear：回傳各類站點最近距離，同一地點走快取', async () => {
  const { fetchTransitNear } = await import('../server/analysis/places.js');
  let n = 0;
  const fetchImpl = async () => { n++; return jsonResponse({ elements: [node({ highway: 'bus_stop', name: '站' }, 150), node({ railway: 'station', station: 'subway', name: '捷運' }, 600)] }); };
  const r = await fetchTransitNear(LAT, LNG, { fetchImpl, urls: ['https://a/x'] });
  assert.ok(Math.abs(r.bus - 150) <= 5 && Math.abs(r.metro - 600) <= 5);
  assert.equal(r.train, null);
  await fetchTransitNear(LAT, LNG, { fetchImpl, urls: ['https://a/x'] });
  assert.equal(n, 1);
});
