import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimate, route, commute } from '../server/geo/commute.js';
import { searchPlaceNear } from '../server/geo/nominatim.js';
import { jsonResponse } from './helpers.js';

const HOME = { lat: 24.1698, lng: 120.6553 }; // 西屯文心路

test('estimate：市區以平均速度為下限、開車加停車時間、3 公里內才給步行', () => {
  const e = estimate({ distanceM: 2400, durationS: 300 });
  assert.equal(e.distanceKm, 2.4);
  assert.equal(e.minutes.scooter, 6);   // OSRM 5 分×0.85 太快，改用時速 25 公里：5.76 分
  assert.equal(e.minutes.car, 12);      // 時速 22 公里 6.5 分 + 5 分停車
  // 路線時間比市區下限還慢（例如山路）時，採用路線時間
  const slow = estimate({ distanceM: 30000, durationS: 5400 });
  assert.equal(slow.minutes.scooter, 77); // 90 分 × 0.85 = 76.5，比時速 25 公里的 72 分慢
  assert.equal(slow.minutes.car, 95);     // 90 分 + 5 分停車
  assert.equal(e.minutes.walk, 32);     // 2400 / 1.25 / 60
  assert.equal(estimate({ distanceM: 12000, durationS: 1200 }).minutes.walk, null);
});

test('route：解析 OSRM 回應；失敗時丟出可讀錯誤', async () => {
  const ok = await route(HOME, { lat: 24.18, lng: 120.648 }, { fetchImpl: async (url) => {
    assert.match(url, /\/route\/v1\/driving\/120\.6553,24\.1698;120\.648,24\.18/);
    return jsonResponse({ code: 'Ok', routes: [{ distance: 2382.8, duration: 288.3 }] });
  } });
  assert.deepEqual(ok, { distanceM: 2382.8, durationS: 288.3 });
  await assert.rejects(route(HOME, HOME, { fetchImpl: async () => jsonResponse({ code: 'NoRoute', routes: [] }) }), { code: 'NO_ROUTE' });
  await assert.rejects(route(HOME, HOME, { fetchImpl: async () => new Response('', { status: 503 }) }), { code: 'ROUTE_UNAVAILABLE' });
  await assert.rejects(route(HOME, HOME, { fetchImpl: async () => { throw new Error('net'); } }), { code: 'ROUTE_UNAVAILABLE' });
});

test('commute：找不到地點、離太遠、正常估算', async () => {
  const routeFn = async () => ({ distanceM: 3000, durationS: 420 });
  await assert.rejects(commute(HOME, '火星基地', { searchPlace: async () => null, route: routeFn }), { code: 'PLACE_NOT_FOUND' });
  await assert.rejects(commute(HOME, 'x', { searchPlace: async () => null, route: routeFn }), { code: 'BAD_INPUT' });
  await assert.rejects(commute(HOME, '台北車站', { searchPlace: async () => ({ lat: 25.0478, lng: 121.517, name: '臺北車站' }), route: routeFn }), { code: 'TOO_FAR' });
  const r = await commute(HOME, '逢甲大學', { searchPlace: async () => ({ lat: 24.18, lng: 120.648, name: '逢甲大學，100' }), route: routeFn });
  assert.equal(r.dest.name, '逢甲大學，100');
  assert.equal(r.minutes.scooter, 7);  // 3 公里、時速 25 公里
  assert.equal(r.minutes.walk, 40);
});

test('searchPlaceNear：限制在物件附近搜尋，門牌查不到時退回路段', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(decodeURIComponent(url));
    return jsonResponse(urls.length === 1 ? [] : [{ lat: '24.17', lon: '120.64', display_name: '臺灣大道三段, 西屯區, 臺中市' }]);
  };
  const r = await searchPlaceNear('台灣大道三段99號', HOME, { fetchImpl });
  assert.match(urls[0], /bounded=1&viewbox=120\.3053,24\.5198,121\.0053,23\.8198/);
  assert.match(urls[0], /q=台灣大道三段99號/);
  assert.match(urls[1], /q=台灣大道三段$/);
  assert.deepEqual([r.lat, r.lng, r.approx], [24.17, 120.64, true]);
  assert.equal(r.name, '臺灣大道三段，西屯區');
});

test('estimateTransit：起訖都有站點才估；取最快方式；距離太近不估', async () => {
  const { estimateTransit } = await import('../server/geo/commute.js');
  // 兩端公車站 100、200 公尺，路程 5 公里
  const bus = estimateTransit(5000, { bus: 100 }, { bus: 200 });
  assert.equal(bus.mode, 'bus');
  assert.equal(bus.walk, 5);   // (100+200)×1.3 / 1.25 / 60
  assert.equal(bus.ride, 24);  // 5km×1.2 / 15km/h
  assert.equal(bus.minutes, 39);
  // 兩端都靠近捷運時，捷運比公車快
  assert.equal(estimateTransit(5000, { bus: 100, metro: 300 }, { bus: 200, metro: 300 }).mode, 'metro');
  // 只有一端有站點
  assert.equal(estimateTransit(5000, { bus: 100 }, { bus: null, metro: 2000 }).minutes, null);
  assert.equal(estimateTransit(800, { bus: 100 }, { bus: 100 }).minutes, null);
});

test('commute：目的地站點查詢失敗時，其他交通方式照常回傳', async () => {
  const r = await commute(HOME, '逢甲大學', {
    searchPlace: async () => ({ lat: 24.18, lng: 120.648, name: '逢甲大學' }),
    route: async () => ({ distanceM: 3000, durationS: 420 }),
    transitNear: async () => { throw new Error('HTTP 504'); },
    homeTransit: { bus: 100, metro: null, train: null },
  });
  assert.equal(r.minutes.scooter, 7);
  assert.equal(r.transit.minutes, null);
  assert.match(r.transit.reason, /暫時查不到/);
});
