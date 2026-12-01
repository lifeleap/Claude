/** 線性內插分位數；arr 需已由小到大排序，p 介於 0–1 */
export function quantile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0] ?? null;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  const loV = sorted[lo] ?? 0, hiV = sorted[hi] ?? loV;
  return loV + (hiV - loV) * (pos - lo);
}

/** value 在 sorted 中的百分位（小於等於 value 的比例，0–100） */
export function percentRank(sorted: number[], value: number): number | null {
  if (!sorted.length) return null;
  let below = 0, equal = 0;
  for (const v of sorted) { if (v < value) below++; else if (v === value) equal++; }
  return Math.round(((below + equal / 2) / sorted.length) * 100);
}

export const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
export const round = (n: number, d = 0): number => { const f = 10 ** d; return Math.round(n * f) / f; };

/** 線性評分：distance ≤ full 得 1，≥ zero 得 0，其間線性遞減 */
export function distScore(distance: number | null | undefined, full: number, zero: number): number {
  if (distance == null) return 0;
  if (distance <= full) return 1;
  if (distance >= zero) return 0;
  return (zero - distance) / (zero - full);
}
