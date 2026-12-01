import { AppError } from '../errors.js';
import { parse591 } from './parse591.js';
import { normalizeListingUrl } from './safeUrl.js';

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const MAX_BYTES = 3_000_000;

/** 讀取回應本文並限制大小，避免被超大回應拖垮 */
async function readLimited(res, maxBytes) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) { await reader.cancel(); throw new AppError('TOO_LARGE', '頁面內容異常，無法處理', 502); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * 抓取並解析單一 591 物件頁。
 * 轉址最多 3 次，且每次都重新驗證網域白名單。
 */
export async function fetchListing(inputUrl, { fetchImpl = fetch, timeoutMs = 12_000 } = {}) {
  const { url, id } = normalizeListingUrl(inputUrl);
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    let res;
    try {
      res = await fetchImpl(current, {
        redirect: 'manual',
        headers: { 'user-agent': UA, 'accept-language': 'zh-TW,zh;q=0.9', accept: 'text/html' },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new AppError('SOURCE_UNREACHABLE', '暫時連不上租屋網，請稍後再試，或改用「手動輸入」。', 502);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      if (!loc) throw new AppError('SOURCE_UNREACHABLE', '租屋網回應異常，請稍後再試。', 502);
      current = normalizeListingUrl(new URL(loc, current).href).url; // 轉址目標同樣要過白名單
      continue;
    }
    if (res.status === 404 || res.status === 410) throw new AppError('LISTING_GONE', '這個物件可能已下架。可以改用「手動輸入」。', 404);
    if (res.status === 403 || res.status === 429) throw new AppError('SOURCE_BLOCKED', '租屋網暫時拒絕了讀取，請稍後再試，或改用「手動輸入」。', 502);
    if (!res.ok) throw new AppError('SOURCE_UNREACHABLE', `租屋網回應異常（${res.status}），請稍後再試。`, 502);
    const html = await readLimited(res, MAX_BYTES);
    const listing = parse591(html, `https://rent.591.com.tw/${id}`);
    listing.sourceId = id;
    listing.sourceUrl = `https://rent.591.com.tw/${id}`;
    return listing;
  }
  throw new AppError('SOURCE_UNREACHABLE', '租屋網轉址次數過多', 502);
}
