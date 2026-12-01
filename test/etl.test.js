import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, cnToInt, parseAddress, parseFloor, rocToYm, cleanRow } from '../scripts/etl-rent.mjs';

const rec = (patch = {}) => ({
  交易標的: '租賃房屋', 土地位置建物門牌: '臺北市松山區八德路四段７６５號３樓之１０', 租賃年月日: '1140512', 租賃層次: '三層', 總樓層數: '14',
  建物型態: '住宅大樓(11層含以上有電梯)', 建物總面積平方公尺: '22.73', '建物現況格局-房': '2', 總額元: '13400', 出租型態: '分租套房', 有無電梯: '有',
  租賃住宅服務: '一般代管', 備註: '', ...patch,
});

test('parseCsv：處理引號、逗號與換行', () => {
  assert.deepEqual(parseCsv('a,b\n"x,y","he said ""hi"""\n1,2\n'), [['a', 'b'], ['x,y', 'he said "hi"'], ['1', '2']]);
  assert.deepEqual(parseCsv('a,b\r\n1,2'), [['a', 'b'], ['1', '2']]);
});
test('cnToInt 與 parseFloor', () => {
  assert.equal(cnToInt('三'), 3); assert.equal(cnToInt('十'), 10); assert.equal(cnToInt('十三'), 13); assert.equal(cnToInt('二十'), 20); assert.equal(cnToInt('二十一'), 21);
  assert.equal(parseFloor('十三層,十四層'), 13); assert.equal(parseFloor('地下一層'), null); assert.equal(parseFloor('全'), null);
});
test('rocToYm', () => { assert.equal(rocToYm('1140512'), 202505); assert.equal(rocToYm('990101'), 201001); assert.equal(rocToYm('abc'), null); });
test('parseAddress：全形數字、台/臺、路段與縣市鎮', () => {
  assert.deepEqual(parseAddress('臺北市松山區八德路四段７６５號３樓'), { city: '臺北市', district: '松山區', road: '八德路四段' });
  assert.equal(parseAddress('台北市信義區市府路1號').road, '市府路');
  assert.deepEqual(parseAddress('彰化縣彰化市中山路二段5號'), { city: '彰化縣', district: '彰化市', road: '中山路二段' });
  assert.equal(parseAddress('不是地址'), null);
});
test('cleanRow：一般住宅租賃保留，輸出欄位正確', () => {
  const r = cleanRow(rec(), '臺北市');
  assert.deepEqual([r[0], r[1], r[2], r[3], r[5], r[6], r[7], r[8], r[9], r[10]], ['臺北市', '松山區', '八德路四段', '分租套房', 2, 3, 14, 1, 13400, 202505]);
  assert.ok(Math.abs(r[4] - 6.9) < 0.1);
});
test('cleanRow：排除社會住宅、車位、親友交易、部分範圍、非住宅、異常值', () => {
  for (const patch of [
    { 租賃住宅服務: '社會住宅代管' }, { 租賃住宅服務: '社會住宅包租轉租' }, { 交易標的: '租賃房屋+車位' }, { 交易標的: '車位' },
    { 備註: '親友、員工、共有人或其他特殊關係間之交易' }, { 備註: '租賃建物部分範圍，且未計入面積' }, { 建物型態: '店面(店鋪)' }, { 建物型態: '辦公商業大樓' },
    { 出租型態: '' }, { 出租型態: '分層出租' }, { 總額元: '100' }, { 總額元: '9999999' }, { 建物總面積平方公尺: '0' }, { 建物總面積平方公尺: '900' },
  ]) assert.equal(cleanRow(rec(patch), '臺北市'), null, JSON.stringify(patch));
});
test('cleanRow：地址縣市與檔案縣市不符時排除', () => {
  assert.equal(cleanRow(rec(), '新北市'), null);
});
