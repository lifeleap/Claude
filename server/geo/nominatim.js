// 地址 → 座標（Nominatim）。台灣門牌多半查不到，只保證到路段等級，所以結果一律標示為「約略」
let lastCall = 0;

/** 公用服務限制每秒 1 次：所有 Nominatim 呼叫共用同一個節流 */
async function throttle() {
  const wait = lastCall + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
}

export async function geocodeRoad({ city, district, road, address }, { fetchImpl = fetch, userAgent = 'RentCheck/0.1' } = {}) {
  const queries = [address, [city, district, road].filter(Boolean).join(''), [city, district].join('')].filter(Boolean);
  for (const q of queries) {
    await throttle();
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=tw&q=${encodeURIComponent(q)}`;
      const res = await fetchImpl(url, { headers: { 'user-agent': userAgent, 'accept-language': 'zh-TW' }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const arr = await res.json();
      if (arr[0]) return { lat: Number(arr[0].lat), lng: Number(arr[0].lon), approx: true, matched: q };
    } catch { /* 試下一個查詢 */ }
  }
  return null;
}

/**
 * 地點名稱或地址 → 座標，只在物件附近（約 ±35 公里）搜尋，避免同名地點跑到別的縣市。
 * 門牌查不到時，依序去掉「號、弄、巷」退回路段。
 * @returns {{lat:number,lng:number,name:string}|null}
 */
export async function searchPlaceNear(query, near, { fetchImpl = fetch, userAgent = 'RentCheck/0.1', span = 0.35 } = {}) {
  const q0 = String(query ?? '').trim().slice(0, 80);
  if (!q0) return null;
  const variants = [q0, q0.replace(/\d+號.*$/, ''), q0.replace(/\d+[巷弄].*$/, '')]
    .map((s) => s.trim()).filter((s, i, a) => s.length >= 2 && a.indexOf(s) === i);
  const vb = [near.lng - span, near.lat + span, near.lng + span, near.lat - span].map((n) => n.toFixed(4)).join(',');
  for (const q of variants) {
    await throttle();
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=tw&bounded=1&viewbox=${vb}&q=${encodeURIComponent(q)}`;
      const res = await fetchImpl(url, { headers: { 'user-agent': userAgent, 'accept-language': 'zh-TW' }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) continue;
      const arr = await res.json();
      if (arr[0]) {
        const name = String(arr[0].display_name ?? q).split(',').slice(0, 2).map((s) => s.trim()).join('，');
        return { lat: Number(arr[0].lat), lng: Number(arr[0].lon), name, approx: q !== q0 };
      }
    } catch { /* 試下一個查詢 */ }
  }
  return null;
}
