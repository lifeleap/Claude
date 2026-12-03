// 步行路線（OSM 路網）：以 FOSSGIS 公開 OSRM 步行路由（routing.openstreetmap.de／routed-foot）取路線距離，非直線距離。
// 步行時間以 80 公尺／分鐘估算（不動產常用口徑）；路線服務失敗時退回直線距離並明示，不假裝是路線。
import { haversine } from "./places";
import type { WalkLeg } from "./types";

type FetchImpl = typeof fetch;
const WALK_M_PER_MIN = 80;
const cache = new Map<string, WalkLeg>();

export async function walkLeg(
  from: { lat: number; lng: number }, to: { lat: number; lng: number },
  { fetchImpl = fetch, timeoutMs = 8000 }: { fetchImpl?: FetchImpl; timeoutMs?: number } = {},
): Promise<WalkLeg> {
  const key = `${from.lat.toFixed(5)},${from.lng.toFixed(5)}>${to.lat.toFixed(5)},${to.lng.toFixed(5)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let leg: WalkLeg;
  try {
    const url = `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${from.lng},${from.lat};${to.lng},${to.lat}?overview=false`;
    const res = await fetchImpl(url, { headers: { "user-agent": "LocationCheck/1.0" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { code?: string; routes?: { distance?: number }[] };
    const d = json.routes?.[0]?.distance;
    if (json.code !== "Ok" || typeof d !== "number") throw new Error("無路線");
    leg = { distanceM: Math.round(d), minutes: Math.max(1, Math.ceil(d / WALK_M_PER_MIN)), method: "route" };
  } catch (e) {
    const d = haversine(from.lat, from.lng, to.lat, to.lng);
    leg = { distanceM: Math.round(d), minutes: Math.max(1, Math.ceil(d / WALK_M_PER_MIN)), method: "straight", note: `步行路線查詢失敗（${e instanceof Error ? e.message : "未知原因"}），以直線距離估算，實際步行距離會更長` };
    return leg; // 失敗結果不快取，下次再試
  }
  if (cache.size >= 500) { const k = cache.keys().next().value; if (k) cache.delete(k); }
  cache.set(key, leg);
  return leg;
}
