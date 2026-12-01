// 總分 = 價格 40 + 機能 30 + 安寧 20 + 資訊透明度 10（缺少的項目，權重按比例分給其他項）
import { clamp } from './stats.js';

export const WEIGHTS = { price: 40, amenity: 30, quiet: 20, transparency: 10 };

/** 價格分：落在分布中段最高；低得異常反而要打折（存疑），明顯偏貴最低 */
export function priceScore(market) {
  if (market?.status !== 'ok') return null;
  const p = market.percentile;
  if (p < 10) return 65;
  if (p < 30) return 95;
  if (p < 60) return 85;
  if (p < 75) return 70;
  if (p < 90) return 50;
  return 30;
}

export function transparencyScore(listing) {
  let s = 100;
  if (!listing.ping) s -= 25;
  if (!listing.road) s -= 15;
  if (listing.floor == null) s -= 10;
  if (!listing.deposit?.text) s -= 10;
  if (listing.deposit?.text && listing.deposit.months == null) s -= 5;
  if (!listing.feeNote && !listing.fees?.management && !listing.fees?.electricity) s -= 10;
  if (!listing.lease) s -= 5;
  return clamp(s, 0, 100);
}

export function grade(total) {
  if (total >= 80) return { key: 'great', label: '條件優' };
  if (total >= 65) return { key: 'good', label: '條件不錯' };
  if (total >= 50) return { key: 'fair', label: '普通，有幾點要確認' };
  return { key: 'caution', label: '需要謹慎' };
}

export function computeScores({ listing, market, places, flags }) {
  const parts = {
    price: priceScore(market),
    amenity: places?.amenity?.score ?? null,
    quiet: places?.quiet?.score ?? null,
    transparency: transparencyScore(listing),
  };
  let wSum = 0, acc = 0;
  for (const [k, v] of Object.entries(parts)) {
    if (v == null) continue;
    wSum += WEIGHTS[k];
    acc += WEIGHTS[k] * v;
  }
  let total = wSum ? Math.round(acc / wSum) : 0;
  const hasHigh = flags.some((f) => f.level === 'high');
  const capped = hasHigh && total > 69;
  if (capped) total = 69; // 有高風險旗標時，不讓總分看起來很漂亮
  return { total, grade: grade(total), parts, weights: WEIGHTS, capped, partial: Object.values(parts).some((v) => v == null) };
}
