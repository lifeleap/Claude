import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeListingUrl } from '../server/listing/safeUrl.js';

test('接受標準連結並去除追蹤參數', () => {
  assert.equal(normalizeListingUrl('https://rent.591.com.tw/22377413?utm_source=x#top').url, 'https://rent.591.com.tw/22377413');
});
test('接受「標題 + 連結」的整段貼上', () => {
  assert.equal(normalizeListingUrl('看這間 https://rent.591.com.tw/22377413 好像不錯').id, '22377413');
});
test('接受舊式 rent-detail 連結與沒有協定的簡寫', () => {
  assert.equal(normalizeListingUrl('https://rent.591.com.tw/rent-detail-22377413.html').id, '22377413');
  assert.equal(normalizeListingUrl('rent.591.com.tw/22377413').id, '22377413');
});
test('拒絕非白名單網域（防 SSRF）', () => {
  for (const bad of ['https://evil.example.com/22377413', 'http://169.254.169.254/latest/meta-data', 'http://localhost:3000/22377413',
    'https://rent.591.com.tw.evil.com/22377413', 'https://user:pw@rent.591.com.tw@evil.com/22377413', 'file:///etc/passwd']) {
    assert.throws(() => normalizeListingUrl(bad), (e) => ['UNSUPPORTED_SITE', 'BAD_URL'].includes(e.code), bad);
  }
});
test('拒絕不是單一物件頁的網址與空輸入', () => {
  assert.throws(() => normalizeListingUrl('https://rent.591.com.tw/list?region=1'), { code: 'BAD_URL' });
  assert.throws(() => normalizeListingUrl('   '), { code: 'EMPTY_URL' });
  assert.throws(() => normalizeListingUrl('x'.repeat(600)), { code: 'BAD_URL' });
});
