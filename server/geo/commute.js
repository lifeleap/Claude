// 通勤估算：以 OSRM 開車路線為基礎，推估機車、開車與步行時間。
// 公開 OSRM 只有汽車路網；台灣機車不必找車位、可鑽車陣，市區實測約為汽車時間的八成多。
import { AppError } from '../errors.js';
import { haversine } from '../analysis/places.js';

export const DEFAULT_OSRM_URL = 'https://router.project-osrm.org';
const SCOOTER_FACTOR = 0.85;
const CAR_PARKING_MIN = 5;   // 開車另外加上找車位與步行到門口的時間
const WALK_SPEED = 1.25;     // 公尺／秒（約時速 4.5 公里）
const MAX_KM = 80;
// OSRM 以自由車流計算、不含紅綠燈，市區明顯偏快；以市區平均速度當下限（公里／小時）
const CITY_KMH = { scooter: 25, car: 22 };

// 大眾運輸粗估參數：沒有路線與班次資料，只用站點距離與平均速度推估
const TRANSIT = {
  metro: { label: '捷運', maxWalk: 1000, wait: 5, kmh: 30, detour: 1.1 },
  train: { label: '火車', maxWalk: 1000, wait: 15, kmh: 35, detour: 1.1 },
  bus: { label: '公車', maxWalk: 500, wait: 10, kmh: 15, detour: 1.2 },
};
const WALK_DETOUR = 1.3; // 直線距離換算實際步行距離

/**
 * 大眾運輸粗估：起訖兩端都有同類站點在步行範圍內才計算，取最快的方式。
 * 不知道是否有直達路線與實際班次，所以只當參考，並請使用者用地圖查實際路線。
 * @param {number} distanceM 路線距離
 * @param {{bus?:number|null,metro?:number|null,train?:number|null}} home 物件端各類站點最近距離
 * @param {{bus?:number|null,metro?:number|null,train?:number|null}} dest 目的地端
 */
export function estimateTransit(distanceM, home, dest) {
  if (distanceM < 1200) return { minutes: null, reason: '距離很近，步行或騎車比較快' };
  const options = [];
  for (const [mode, p] of Object.entries(TRANSIT)) {
    const a = home?.[mode], b = dest?.[mode];
    if (a == null || b == null || a > p.maxWalk || b > p.maxWalk) continue;
    const walk = Math.round(((a + b) * WALK_DETOUR) / WALK_SPEED / 60);
    const ride = Math.round(((distanceM * p.detour) / 1000 / p.kmh) * 60);
    options.push({ mode, label: p.label, minutes: walk + p.wait + ride, walk, wait: p.wait, ride });
  }
  if (!options.length) return { minutes: null, reason: '起點或目的地附近沒有步行可及的公車站或捷運站' };
  options.sort((x, y) => x.minutes - y.minutes);
  return options[0];
}

/** 只依路線距離與時間推估各交通方式（純函式，方便測試） */
export function estimate({ distanceM, durationS }) {
  const carMin = durationS / 60;
  const atCity = (kmh) => (distanceM / 1000 / kmh) * 60;
  return {
    distanceKm: Math.round(distanceM / 100) / 10,
    minutes: {
      scooter: Math.max(1, Math.round(Math.max(carMin * SCOOTER_FACTOR, atCity(CITY_KMH.scooter)))),
      car: Math.max(1, Math.round(Math.max(carMin, atCity(CITY_KMH.car)) + CAR_PARKING_MIN)),
      walk: distanceM <= 3000 ? Math.max(1, Math.round(distanceM / WALK_SPEED / 60)) : null, // 超過 3 公里不建議步行
    },
  };
}

export async function route(from, to, { fetchImpl = fetch, baseUrl = DEFAULT_OSRM_URL, timeoutMs = 10_000 } = {}) {
  const url = `${baseUrl}/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=false&alternatives=false`;
  let res;
  try { res = await fetchImpl(url, { headers: { 'user-agent': 'RentCheck/0.1' }, signal: AbortSignal.timeout(timeoutMs) }); } catch {
    throw new AppError('ROUTE_UNAVAILABLE', '路線服務暫時連不上，請稍後再試', 502);
  }
  if (!res.ok) throw new AppError('ROUTE_UNAVAILABLE', `路線服務暫時無法使用（${res.status}）`, 502);
  const j = await res.json().catch(() => null);
  const r = j?.code === 'Ok' ? j.routes?.[0] : null;
  if (!r) throw new AppError('NO_ROUTE', '找不到可行的路線', 422);
  return { distanceM: r.distance, durationS: r.duration };
}

/**
 * @param {{lat:number,lng:number}} home 物件座標
 * @param {string} query 目的地（公司、學校、地標或地址）
 * @param {{searchPlace:Function, route:Function}} deps
 */
export async function commute(home, query, { searchPlace, route: routeFn, transitNear, homeTransit }) {
  const q = String(query ?? '').trim();
  if (q.length < 2) throw new AppError('BAD_INPUT', '請輸入目的地，例如公司、學校或地標名稱');
  const dest = await searchPlace(q, home);
  if (!dest) throw new AppError('PLACE_NOT_FOUND', `在物件附近找不到「${q.slice(0, 30)}」，可以改用地標或路名（例如「逢甲大學」「台灣大道三段」）`, 404);
  const straight = haversine(home.lat, home.lng, dest.lat, dest.lng);
  if (straight > MAX_KM * 1000) throw new AppError('TOO_FAR', '目的地離物件太遠，請確認地點是否正確', 422);
  const r = straight < 80 ? { distanceM: straight, durationS: 30 } : await routeFn(home, dest);
  let transit = null;
  if (transitNear && homeTransit) {
    // 目的地站點查詢失敗不影響其他交通方式
    const destTransit = await transitNear(dest.lat, dest.lng).catch(() => null);
    transit = destTransit ? estimateTransit(r.distanceM, homeTransit, destTransit) : { minutes: null, reason: '目的地附近的站點資料暫時查不到' };
  }
  return { query: q, dest: { name: dest.name, lat: dest.lat, lng: dest.lng, approx: !!dest.approx }, ...estimate(r), transit };
}
