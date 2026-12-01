// 地址 → 座標（Nominatim）。台灣門牌多半查不到，只保證到路段等級，所以結果一律標示為「約略」
let lastCall = 0;

export async function geocodeRoad({ city, district, road, address }, { fetchImpl = fetch, userAgent = 'RentCheck/0.1' } = {}) {
  const queries = [address, [city, district, road].filter(Boolean).join(''), [city, district].join('')].filter(Boolean);
  for (const q of queries) {
    // 公用服務限制每秒 1 次
    const wait = lastCall + 1100 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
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
