// 通勤估算：以 OSRM 開車路線為基礎，推估機車、開車與步行時間。
// 公開 OSRM 只有汽車路網；台灣機車不必找車位、可鑽車陣，市區實測約為汽車時間的八成多。
import { AppError } from '../errors.js';
import { haversine } from '../analysis/places.js';

export const DEFAULT_OSRM_URL = 'https://router.project-osrm.org';
const SCOOTER_FACTOR = 0.85;
const CAR_PARKING_MIN = 5;   // 開車另外加上找車位與步行到門口的時間
const WALK_SPEED = 1.25;     // 公尺／秒（約時速 4.5 公里）
const MAX_KM = 80;

/** 只依路線距離與時間推估各交通方式（純函式，方便測試） */
export function estimate({ distanceM, durationS }) {
  const carMin = durationS / 60;
  return {
    distanceKm: Math.round(distanceM / 100) / 10,
    minutes: {
      scooter: Math.max(1, Math.round(carMin * SCOOTER_FACTOR)),
      car: Math.max(1, Math.round(carMin + CAR_PARKING_MIN)),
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
export async function commute(home, query, { searchPlace, route: routeFn }) {
  const q = String(query ?? '').trim();
  if (q.length < 2) throw new AppError('BAD_INPUT', '請輸入目的地，例如公司、學校或地標名稱');
  const dest = await searchPlace(q, home);
  if (!dest) throw new AppError('PLACE_NOT_FOUND', `在物件附近找不到「${q.slice(0, 30)}」，可以改用地標或路名（例如「逢甲大學」「台灣大道三段」）`, 404);
  const straight = haversine(home.lat, home.lng, dest.lat, dest.lng);
  if (straight > MAX_KM * 1000) throw new AppError('TOO_FAR', '目的地離物件太遠，請確認地點是否正確', 422);
  const r = straight < 80 ? { distanceM: straight, durationS: 30 } : await routeFn(home, dest);
  return { query: q, dest: { name: dest.name, lat: dest.lat, lng: dest.lng, approx: !!dest.approx }, ...estimate(r) };
}
