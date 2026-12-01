import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse591, parseMonths, htmlToLines } from '../server/listing/parse591.js';
import { fixture } from './helpers.js';

test('分租套房：欄位、座標與標籤', () => {
  const l = parse591(fixture('22377413'), 'https://rent.591.com.tw/22377413');
  assert.equal(l.rent, 21000);
  assert.equal(l.kind, '分租套房');
  assert.equal(l.ping, 8);
  assert.deepEqual([l.floor, l.totalFloors], [2, 9]);
  assert.deepEqual([l.city, l.district, l.road], ['臺北市', '中山區', '新生北路一段']);
  assert.equal(l.lat, 25.0479233);
  assert.equal(l.lng, 121.5302896);
  assert.equal(l.deposit.months, 2);
  assert.ok(l.tags.includes('租金補貼') && l.tags.includes('可養寵物'));
  assert.equal(l.elevator, true);
  assert.equal(l.serviceFee, true);
  assert.equal(l.seller, 'agent');
});
test('整層住家：沒有「類型」標籤時由格局推斷，並取得房數與屋齡', () => {
  const l = parse591(fixture('22380252'));
  assert.equal(l.kind, '整層住家');
  assert.equal(l.rooms, 3);
  assert.equal(l.ageYears, 46);
  assert.equal(l.road, '光復南路'); // 「巷」之後的部分不屬於路名
  assert.equal(l.fees.management, 900);
});
test('屋主直租與房仲物件能區分', () => {
  assert.equal(parse591(fixture('22384890')).seller, 'owner');
});
test('設備清單依 del 標記區分有與沒有，電梯以此與型態判斷', () => {
  const walkup = parse591(fixture('22412358'));
  assert.equal(walkup.buildingType, '公寓');
  assert.equal(walkup.elevator, false);
  assert.ok(walkup.equipment.missing.includes('電梯'));
  assert.ok(walkup.equipment.have.includes('冷氣'));
});
test('押金為「面議」時月數為 null', () => {
  const l = parse591(fixture('22412358'));
  assert.equal(l.deposit.text, '面議');
  assert.equal(l.deposit.months, null);
});
test('已下架頁面丟出 LISTING_GONE', () => {
  assert.throws(() => parse591(fixture('gone')), { code: 'LISTING_GONE' });
});
test('空內容或非物件頁不會被誤判為房源', () => {
  assert.throws(() => parse591('<html><title>隨便</title><body>沒有價格</body></html>'), { code: 'LISTING_GONE' });
});
test('parseMonths 支援各種寫法', () => {
  assert.equal(parseMonths('押金二個月租金'), 2);
  assert.equal(parseMonths('押金兩個月'), 2);
  assert.equal(parseMonths('押金 1.5 個月'), 1.5);
  assert.equal(parseMonths('押金一個半月'), 1.5);
  assert.equal(parseMonths('押金面議'), null);
  assert.equal(parseMonths('無押金'), 0);
  assert.equal(parseMonths(''), null);
});
test('htmlToLines 會移除 script 並解碼實體', () => {
  assert.deepEqual(htmlToLines('<script>alert(1)</script><p>可租補&#x2F;可寵</p><div>A &amp; B</div>'), ['可租補/可寵', 'A & B']);
});
