// 台中市真實物件頁樣本（2026-12 取得，已移除 script 並遮蔽聯絡方式）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse591 } from '../server/listing/parse591.js';
import { classify } from '../server/analysis/places.js';
import { fixture } from './helpers.js';

test('台中北屯整層住家：地區、路名、房數、屋齡、管理費、座標', () => {
  const l = parse591(fixture('22346443'), 'https://rent.591.com.tw/22346443');
  assert.deepEqual([l.city, l.district, l.road], ['臺中市', '北屯區', '信平路']);
  assert.equal(l.kind, '整層住家');
  assert.equal(l.rent, 26000);
  assert.equal(l.ping, 32);
  assert.equal(l.rooms, 2);
  assert.deepEqual([l.floor, l.totalFloors], [7, 9]);
  assert.equal(l.ageYears, 3);
  assert.equal(l.fees.management, 3000);
  assert.equal(l.elevator, true);
  assert.ok(Math.abs(l.lat - 24.179649) < 1e-6 && Math.abs(l.lng - 120.662253) < 1e-6);
});

test('台中北屯獨立套房：類型與管理費', () => {
  const l = parse591(fixture('22432896'));
  assert.deepEqual([l.city, l.district, l.kind], ['臺中市', '北屯區', '獨立套房']);
  assert.equal(l.rent, 7999);
  assert.equal(l.ping, 10);
  assert.equal(l.rooms, null);
  assert.equal(l.fees.management, 1001);
  assert.equal(l.deposit.months, 2);
});

test('台中西屯文心路：路名含段號', () => {
  const l = parse591(fixture('22422196'));
  assert.deepEqual([l.district, l.road], ['西屯區', '文心路三段']);
  assert.equal(l.rent, 11000);
  assert.equal(l.ping, 10.276);
});

test('週邊分類：台中捷運站、台鐵站、學校與幼兒園', () => {
  assert.equal(classify({ railway: 'station', station: 'subway', name: '文心櫻花' }), 'metro');
  assert.equal(classify({ railway: 'station', name: '松竹', operator: '臺灣鐵路' }), 'train');
  assert.equal(classify({ amenity: 'school', name: '臺中市北屯區四維國民小學' }), 'school');
  assert.equal(classify({ amenity: 'kindergarten', name: '小太陽幼兒園' }), 'kindergarten');
  assert.equal(classify({ amenity: 'school', name: '快樂幼兒園' }), 'kindergarten');
});
