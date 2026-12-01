import { AppError } from '../errors.js';

// 只允許 591 租屋網詳情頁；用白名單避免被拿來打內網（SSRF）
const ALLOWED_HOSTS = new Set(['rent.591.com.tw', 'm.591.com.tw']);

/**
 * 驗證並正規化使用者貼上的租屋連結。
 * 支援：https://rent.591.com.tw/22377413、舊式 rent-detail-22377413.html、帶追蹤參數的連結。
 * @returns {{ source: '591', id: string, url: string }}
 */
export function normalizeListingUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new AppError('EMPTY_URL', '請貼上租屋網的物件連結');
  if (raw.length > 500) throw new AppError('BAD_URL', '連結太長，請確認是否貼對了');

  // 使用者常貼「標題 + 連結」，抓第一個 http 開頭的片段
  const found = raw.match(/https?:\/\/[^\s<>"']+/i);
  const candidate = found ? found[0] : raw.startsWith('rent.591') ? `https://${raw}` : raw;

  let u;
  try { u = new URL(candidate); } catch {
    throw new AppError('BAD_URL', '這不是有效的連結，請貼上 591 租屋網的物件網址');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new AppError('BAD_URL', '只支援 http 或 https 連結');
  }
  if (u.username || u.password || (u.port && u.port !== '443' && u.port !== '80')) {
    throw new AppError('BAD_URL', '連結格式不正確');
  }
  if (!ALLOWED_HOSTS.has(u.hostname.toLowerCase())) {
    throw new AppError('UNSUPPORTED_SITE', '目前只支援 591 租屋網的物件連結（rent.591.com.tw）。其他網站可以用「手動輸入」。');
  }
  const m = u.pathname.match(/^\/(?:rent-detail-)?(\d{6,10})(?:\.html)?\/?$/) || u.pathname.match(/\/(?:home\/)?(\d{6,10})\/?$/);
  if (!m) throw new AppError('BAD_URL', '看起來不是單一物件頁，請開啟物件詳情後再複製連結');
  return { source: '591', id: m[1], url: `https://rent.591.com.tw/${m[1]}` };
}
