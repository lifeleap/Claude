import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchListing } from '../server/listing/fetch591.js';
import { fixture } from './helpers.js';

const html = (body, status = 200, headers = {}) => new Response(body, { status, headers });

test('成功抓取並解析', async () => {
  const l = await fetchListing('https://rent.591.com.tw/22377413', { fetchImpl: async () => html(fixture('22377413')) });
  assert.equal(l.rent, 21000);
  assert.equal(l.sourceUrl, 'https://rent.591.com.tw/22377413');
});
test('轉址到非白名單網域會被拒絕', async () => {
  const fetchImpl = async () => html('', 302, { location: 'http://169.254.169.254/latest' });
  await assert.rejects(fetchListing('https://rent.591.com.tw/22377413', { fetchImpl }), { code: 'UNSUPPORTED_SITE' });
});
test('允許白名單內的轉址', async () => {
  let n = 0;
  const fetchImpl = async () => (n++ === 0 ? html('', 301, { location: '/22377413' }) : html(fixture('22377413')));
  assert.equal((await fetchListing('https://rent.591.com.tw/22377413', { fetchImpl })).rent, 21000);
});
test('404、403、網路失敗各有對應錯誤碼', async () => {
  await assert.rejects(fetchListing('https://rent.591.com.tw/22377413', { fetchImpl: async () => html('', 404) }), { code: 'LISTING_GONE' });
  await assert.rejects(fetchListing('https://rent.591.com.tw/22377413', { fetchImpl: async () => html('', 403) }), { code: 'SOURCE_BLOCKED' });
  await assert.rejects(fetchListing('https://rent.591.com.tw/22377413', { fetchImpl: async () => { throw new Error('boom'); } }), { code: 'SOURCE_UNREACHABLE' });
});
test('轉址迴圈有上限', async () => {
  const fetchImpl = async () => html('', 302, { location: '/22377413' });
  await assert.rejects(fetchListing('https://rent.591.com.tw/22377413', { fetchImpl }), { code: 'SOURCE_UNREACHABLE' });
});
