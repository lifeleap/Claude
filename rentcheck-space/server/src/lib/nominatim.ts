// 地名搜尋與地理編碼（Nominatim）：社區、地址、路名、地標、捷運站名都可搜尋。
// 範圍先以台中為主：viewbox 偏重台中（bounded=0 只偏重排序、不排除其他縣市），
// 之後擴充全台時拿掉 viewbox 即可，搜尋與解析邏輯不用改。
import type { GeoSuggestion } from "./types";

type FetchImpl = typeof fetch;

let lastCall = 0;

/** 公用服務限制每秒 1 次：所有 Nominatim 呼叫共用同一個節流 */
async function throttle(): Promise<void> {
  const wait = lastCall + 1100 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
}

const TAICHUNG_VIEWBOX = "120.40,24.55,121.10,23.80"; // 左,上,右,下（台中市範圍）

interface NominatimItem {
  display_name?: string;
  name?: string;
  lat?: string;
  lon?: string;
  class?: string;
  type?: string;
  address?: {
    city?: string; county?: string; state?: string;
    suburb?: string; city_district?: string; town?: string; village?: string; borough?: string;
    road?: string; neighbourhood?: string;
  };
}

const TYPE_LABEL: Record<string, string> = {
  station: "車站", halt: "車站", subway_entrance: "捷運站入口",
  building: "建築", apartments: "社區", residential: "社區", house: "建築",
  road: "道路", suburb: "地區", city: "城市", town: "地區", village: "地區", neighbourhood: "地區",
  park: "公園", university: "學校", school: "學校", hospital: "醫院", mall: "商場", supermarket: "超市",
};

function toSuggestion(item: NominatimItem): GeoSuggestion | null {
  const lat = Number(item.lat), lng = Number(item.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !item.display_name) return null;
  const a = item.address ?? {};
  const city = (a.city ?? a.county ?? a.state ?? null)?.replace(/台/g, "臺") ?? null;
  const district = a.suburb ?? a.city_district ?? a.town ?? a.village ?? a.borough ?? null;
  const road = a.road ?? null;
  const label = item.name?.trim() || item.display_name.split(",")[0]?.trim() || item.display_name;
  // 只有路段、地區層級的結果是約略位置；建物、車站、店家等點位視為精確
  const approx = item.class === "highway" || item.class === "place" || item.class === "boundary"
    || ["suburb", "city", "town", "village", "neighbourhood", "quarter"].includes(item.type ?? "");
  return {
    label,
    displayName: item.display_name,
    typeLabel: TYPE_LABEL[item.type ?? ""] ?? (item.class === "amenity" ? "地標" : item.class === "shop" ? "店家" : "地點"),
    lat, lng, city, district, road, approx,
  };
}

async function nominatimSearch(q: string, limit: number, fetchImpl: FetchImpl, userAgent: string): Promise<NominatimItem[]> {
  await throttle();
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&countrycodes=tw&limit=${limit}&viewbox=${TAICHUNG_VIEWBOX}&bounded=0&q=${encodeURIComponent(q)}`;
  const res = await fetchImpl(url, { headers: { "user-agent": userAgent, "accept-language": "zh-TW" }, signal: AbortSignal.timeout(9000) });
  if (!res.ok) return [];
  return (await res.json()) as NominatimItem[];
}

/** 搜尋建議清單：打字時即時查詢，社區名稱、地址、路名、地標、站名都可 */
export async function searchPlaces(
  q: string,
  { fetchImpl = fetch, userAgent = "LocationCheck/1.0", limit = 6 }: { fetchImpl?: FetchImpl; userAgent?: string; limit?: number } = {},
): Promise<GeoSuggestion[]> {
  const query = q.trim();
  if (!query) return [];
  try {
    const items = await nominatimSearch(query, limit, fetchImpl, userAgent);
    return items.map(toSuggestion).filter((s): s is GeoSuggestion => s != null);
  } catch { return []; }
}

/**
 * 退路地理編碼：完整地址 → 路段 → 行政區依序查，只保證到路段等級，結果一律標示為「約略」。
 * 社區名稱查不到時用這個退回路段級座標先產出結果。
 */
export async function geocodeRoad(
  { city, district, road, address }: { city?: string | null; district?: string | null; road?: string | null; address?: string | null },
  { fetchImpl = fetch, userAgent = "LocationCheck/1.0" }: { fetchImpl?: FetchImpl; userAgent?: string } = {},
): Promise<{ lat: number; lng: number; approx: true; matched: string } | null> {
  const queries = [address, [city, district, road].filter(Boolean).join(""), [city, district].filter(Boolean).join("")].filter(Boolean) as string[];
  for (const q of queries) {
    try {
      const items = await nominatimSearch(q, 1, fetchImpl, userAgent);
      const first = items[0];
      if (first && first.lat && first.lon) return { lat: Number(first.lat), lng: Number(first.lon), approx: true, matched: q };
    } catch { /* 試下一個查詢 */ }
  }
  return null;
}
