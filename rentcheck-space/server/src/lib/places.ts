// 週邊機能與安寧度：以 OpenStreetMap Overpass 查詢，距離與評分都在本地計算
import { AppError } from "./errors";
import { clamp, distScore, round } from "./stats";
import type { Places, PlaceSummary } from "./types";

export const DEFAULT_OVERPASS_URLS = [
  "https://overpass-api.de/api/interpreter",
  "https://overpass.kumi.systems/api/interpreter",
  "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
];

type FetchImpl = typeof fetch;

interface OsmElement {
  type?: string;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  geometry?: { lat: number; lon: number }[];
  tags?: Record<string, string>;
}

/** 兩點距離（公尺，Haversine） */
export function haversine(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** 點到折線的最短距離（公尺）。範圍很小，用局部平面近似即可 */
export function distanceToPolyline(lat: number, lng: number, geometry: { lat: number; lon: number }[] | undefined): number {
  if (!geometry?.length) return Infinity;
  const kx = 111320 * Math.cos((lat * Math.PI) / 180), ky = 110540;
  const pts = geometry.map((g) => [(g.lon - lng) * kx, (g.lat - lat) * ky] as [number, number]);
  if (pts.length === 1) { const p = pts[0]; return p ? Math.hypot(p[0], p[1]) : Infinity; }
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const p1 = pts[i], p2 = pts[i + 1];
    if (!p1 || !p2) continue;
    const [x1, y1] = p1, [x2, y2] = p2;
    const dx = x2 - x1, dy = y2 - y1;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : clamp(-(x1 * dx + y1 * dy) / len2, 0, 1);
    best = Math.min(best, Math.hypot(x1 + t * dx, y1 + t * dy));
  }
  return best;
}

export function buildQuery(lat: number, lng: number): string {
  const a = (r: number, filter: string) => `nwr(around:${r},${lat},${lng})${filter};`;
  return `[out:json][timeout:25];
(
  ${a(600, '[shop~"^(convenience|supermarket|greengrocer|butcher|seafood|laundry)$"]')}
  ${a(600, '[amenity~"^(marketplace|pharmacy|clinic|hospital|doctors|laundry|fuel)$"]')}
  ${a(500, '[amenity~"^(restaurant|fast_food|cafe|food_court)$"]')}
  ${a(800, '[amenity~"^(school|kindergarten)$"]')}
  ${a(150, '[amenity~"^(bar|pub|nightclub|karaoke_box)$"]')}
  ${a(100, '[amenity=place_of_worship]')}
  ${a(1000, '[railway~"^(station|halt|subway_entrance)$"]')}
  ${a(400, '[highway=bus_stop]')}
  ${a(600, '[leisure~"^(park|playground)$"]')}
  ${a(200, '[landuse=industrial]')}
  ${a(600, '[amenity=parking]')}
  ${a(1000, '[amenity~"^(hospital|funeral_hall|grave_yard)$"]')}
  ${a(1000, '[shop=funeral_directors]')}
  ${a(1000, '[power=substation]')}
  ${a(1000, '[landuse=cemetery]')}
)->.poi;
.poi out center tags 1500;
(
  way(around:120,${lat},${lng})[railway~"^(rail|light_rail|narrow_gauge|tram)$"][tunnel!~"."];
  way(around:70,${lat},${lng})[highway~"^(motorway|trunk|primary)$"];
)->.lines;
.lines out geom tags;`;
}

/** 把 OSM 元素歸入我們關心的類別；回傳 null 代表不相關 */
export function classify(tags: Record<string, string> | undefined): string | null {
  const t = tags || {};
  if (t["shop"] === "convenience") return "convenience";
  if (["supermarket", "greengrocer", "butcher", "seafood"].includes(t["shop"] ?? "") || t["amenity"] === "marketplace") return "fresh";
  if (t["shop"] === "laundry" || t["amenity"] === "laundry") return "laundry";
  if (["pharmacy", "clinic", "hospital", "doctors"].includes(t["amenity"] ?? "")) return "health";
  if (["restaurant", "fast_food", "cafe", "food_court"].includes(t["amenity"] ?? "")) return "food";
  if (["bar", "pub", "nightclub", "karaoke_box"].includes(t["amenity"] ?? "")) return "nightlife";
  // 只有傳統宗教場所才算噪音來源（教會、清真寺等不算）
  if (t["amenity"] === "place_of_worship") {
    return ["taoist", "buddhist", "folk", "chinese_folk", "shinto"].includes(t["religion"] ?? "") || /宮|廟|寺|壇|堂$/.test(t["name"] ?? "") && !/教會|禮拜/.test(t["name"] ?? "") ? "temple" : null;
  }
  if (t["amenity"] === "fuel") return "fuel";
  if (t["amenity"] === "parking") return "parking";
  if (t["amenity"] === "funeral_hall" || t["shop"] === "funeral_directors") return "funeral";
  if (t["power"] === "substation") return "substation";
  if (t["landuse"] === "cemetery" || t["amenity"] === "grave_yard") return "cemetery";
  if (t["amenity"] === "school" || t["amenity"] === "kindergarten") return t["amenity"] === "kindergarten" || /幼兒園|幼稚園/.test(t["name"] ?? "") ? "kindergarten" : "school";
  if (t["landuse"] === "industrial") return "industrial";
  if (t["highway"] === "bus_stop") return "bus";
  if (["park", "playground"].includes(t["leisure"] ?? "")) return "park";
  if (["station", "halt", "subway_entrance"].includes(t["railway"] ?? "")) {
    if (t["entrance"] === "emergency" || /緊急/.test(t["name"] ?? "")) return null; // 緊急出口不是乘車入口
    const subway = t["station"] === "subway" || t["subway"] === "yes" || t["railway"] === "subway_entrance" || /捷運|MRT/.test(`${t["name"] ?? ""}${t["network"] ?? ""}${t["operator"] ?? ""}`) || t["station"] === "light_rail";
    return subway ? "metro" : "train";
  }
  if (["rail", "light_rail", "narrow_gauge", "tram"].includes(t["railway"] ?? "")) return "railline";
  if (["motorway", "trunk", "primary"].includes(t["highway"] ?? "")) return "mainroad";
  return null;
}

const LABEL: Record<string, string> = {
  convenience: "便利商店", fresh: "市場／超市", metro: "捷運站", train: "火車站", bus: "公車站", food: "餐飲",
  health: "藥局／診所", park: "公園", laundry: "洗衣店", nightlife: "酒吧／夜店／KTV", temple: "宮廟",
  fuel: "加油站", school: "學校", kindergarten: "幼兒園", industrial: "工業用地", railline: "鐵道", mainroad: "主幹道",
  parking: "停車場", hospital: "醫院", funeral: "殯儀館／葬儀社", substation: "變電所", cemetery: "墓園",
};
export { LABEL as PLACE_LABEL };

/** 原始 Overpass 元素 → 各類別的數量與最近距離 */
export function summarize(elements: OsmElement[], lat: number, lng: number): PlaceSummary {
  const buckets: Record<string, { name: string | null; distance: number }[]> = {};
  for (const el of elements) {
    const cat = classify(el.tags);
    if (!cat) continue;
    let d: number;
    if (el.geometry) d = distanceToPolyline(lat, lng, el.geometry);
    else {
      const la = el.lat ?? el.center?.lat, lo = el.lon ?? el.center?.lon;
      if (la == null || lo == null) continue;
      d = haversine(lat, lng, la, lo);
    }
    (buckets[cat] ??= []).push({ name: el.tags?.name ?? null, distance: Math.round(d) });
    // 醫院同時歸入 health（原機能評分用）與 hospital（醫療面向顯示用），評分邏輯不變
    if (el.tags?.amenity === "hospital") (buckets["hospital"] ??= []).push({ name: el.tags?.name ?? null, distance: Math.round(d) });
  }
  const out: PlaceSummary = {};
  for (const [cat, list] of Object.entries(buckets)) {
    list.sort((x, y) => x.distance - y.distance);
    const first = list[0];
    if (!first) continue;
    out[cat] = { count: list.length, nearest: first, sample: list.slice(0, 3) };
  }
  return out;
}

const nearest = (s: PlaceSummary, cat: string): number | null => s[cat]?.nearest?.distance ?? null;

/** 機能分（0–100）與各項分數，權重寫死、可解釋 */
export function scoreAmenity(s: PlaceSummary): { score: number; parts: Record<string, number> } {
  const food = s["food"]?.count ?? 0;
  const metro = distScore(nearest(s, "metro") ?? nearest(s, "train"), 300, 1000);
  const bus = distScore(nearest(s, "bus"), 150, 500);
  const parts: Record<string, { w: number; v: number }> = {
    convenience: { w: 0.20, v: distScore(nearest(s, "convenience"), 100, 500) },
    fresh: { w: 0.15, v: distScore(nearest(s, "fresh"), 200, 800) },
    transit: { w: 0.25, v: Math.max(metro, bus * 0.8) },
    food: { w: 0.15, v: clamp(food / 20, 0, 1) }, // 500 公尺內 20 間為滿分
    health: { w: 0.10, v: distScore(nearest(s, "health"), 300, 1000) },
    park: { w: 0.10, v: distScore(nearest(s, "park"), 300, 1000) },
    laundry: { w: 0.05, v: distScore(nearest(s, "laundry"), 200, 600) },
  };
  const score = Object.values(parts).reduce((sum, p) => sum + p.w * p.v, 0) * 100;
  return { score: Math.round(score), parts: Object.fromEntries(Object.entries(parts).map(([k, p]) => [k, round(p.v * 100)])) };
}

/** 安寧分（0–100）與扣分來源 */
export function scoreQuiet(s: PlaceSummary): { score: number; sources: { cat: string; label: string; distance: number; why: string }[] } {
  const sources: { cat: string; label: string; distance: number; why: string }[] = [];
  let score = 100;
  const hit = (cat: string, within: number, penalty: number | ((d: number) => number), why: string) => {
    const d = nearest(s, cat);
    if (d != null && d <= within) { score -= typeof penalty === "function" ? penalty(d) : penalty; sources.push({ cat, label: LABEL[cat] ?? cat, distance: d, why }); }
  };
  hit("railline", 120, (d) => (d <= 40 ? 35 : d <= 80 ? 25 : 12), "鄰近地面鐵道，行車時可能有噪音");
  hit("mainroad", 70, (d) => (d <= 25 ? 22 : 12), "緊鄰主幹道，車流量與噪音較高");
  const nl = s["nightlife"];
  if (nl && nl.nearest.distance <= 120) {
    const n = (nl.sample ?? []).filter((x) => x.distance <= 120).length;
    score -= Math.min(25, 8 * Math.max(1, Math.min(n, nl.count)));
    sources.push({ cat: "nightlife", label: LABEL["nightlife"] ?? "酒吧／夜店／KTV", distance: nl.nearest.distance, why: `120 公尺內有 ${nl.count} 間，夜間可能較吵` });
  }
  hit("temple", 60, 8, "鄰近宮廟，節慶或燒金紙時可能有噪音與煙");
  hit("fuel", 80, 8, "鄰近加油站，有進出車流與氣味");
  hit("industrial", 150, 15, "鄰近工業用地，可能有噪音或空氣品質問題");
  return { score: clamp(Math.round(score), 0, 100), sources };
}

/** 合併多個 AbortSignal：任一中止就中止（AbortSignal.any 的相容寫法） */
function anySignal(signals: AbortSignal[]): AbortSignal {
  const ctrl = new AbortController();
  for (const s of signals) {
    if (s.aborted) { ctrl.abort(); break; }
    s.addEventListener("abort", () => ctrl.abort(), { once: true });
  }
  return ctrl.signal;
}

/** 對單一鏡像查詢；暫時性錯誤（逾時、5xx、429）重試一次 */
async function queryMirror(url: string, query: string, { fetchImpl, timeoutMs, retryDelayMs, signal }: { fetchImpl: FetchImpl; timeoutMs: number; retryDelayMs: number; signal: AbortSignal }): Promise<OsmElement[]> {
  let lastErr: Error | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal.aborted) break;
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": "RentCheck/0.1" },
        body: `data=${encodeURIComponent(query)}`,
        signal: anySignal([signal, AbortSignal.timeout(timeoutMs)]),
      });
      if (res.ok) {
        const json = (await res.json()) as { elements?: OsmElement[] };
        if (Array.isArray(json.elements)) return json.elements;
        throw new Error("回應格式不符");
      }
      lastErr = new Error(`HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429) break; // 4xx 重試也沒用
    } catch (e) {
      if (e instanceof Error && e.message === "回應格式不符") throw e;
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
    if (attempt === 0 && !signal.aborted) await new Promise((r) => setTimeout(r, retryDelayMs));
  }
  throw lastErr ?? new Error("已取消");
}

/**
 * 同時向所有 Overpass 鏡像查詢，採用最先成功的結果並取消其餘請求。
 * 公開鏡像常有單一台忙碌或逾時；依序嘗試時最慢要等一分鐘以上，並行可縮短到最快那台的時間。
 */
async function queryOverpass(query: string, { fetchImpl, urls, timeoutMs, retryDelayMs = 1500 }: { fetchImpl: FetchImpl; urls: string[]; timeoutMs: number; retryDelayMs?: number }): Promise<OsmElement[]> {
  const ctrl = new AbortController();
  try {
    return await Promise.any(urls.map((url) => queryMirror(url, query, { fetchImpl, timeoutMs, retryDelayMs, signal: ctrl.signal })));
  } catch (agg) {
    const errors = (agg as { errors?: Error[] }).errors;
    const lastErr = errors?.[errors.length - 1];
    throw new AppError("PLACES_UNAVAILABLE", `週邊資料暫時查不到：${lastErr?.message ?? "未知原因"}`, 502);
  } finally {
    ctrl.abort();
  }
}

const cache = new Map<string, Places>(); // 以約 11 公尺精度快取，同一棟樓重複查詢不重打外部服務
const CACHE_MAX = 500;

export async function fetchPlaces(lat: number, lng: number, { fetchImpl = fetch, urls = DEFAULT_OVERPASS_URLS, timeoutMs = 25_000, retryDelayMs = 1500 }: { fetchImpl?: FetchImpl; urls?: string[]; timeoutMs?: number; retryDelayMs?: number } = {}): Promise<Places> {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const hitCache = cache.get(key);
  if (hitCache) return hitCache;
  const elements = await queryOverpass(buildQuery(lat, lng), { fetchImpl, urls, timeoutMs, retryDelayMs });
  const summary = summarize(elements, lat, lng);
  const poiTotal = Object.entries(summary).filter(([k]) => !["railline", "mainroad", "hospital"].includes(k)).reduce((n, [, v]) => n + v.count, 0);
  const result: Places = {
    source: "OpenStreetMap",
    fetchedAt: new Date().toISOString(),
    summary,
    amenity: scoreAmenity(summary),
    quiet: scoreQuiet(summary),
    // 周邊幾乎沒有任何資料，多半是 OSM 在該區涵蓋不足，而不是真的什麼都沒有
    lowCoverage: poiTotal < 5,
  };
  if (cache.size >= CACHE_MAX) { const firstKey = cache.keys().next().value; if (firstKey) cache.delete(firstKey); }
  cache.set(key, result);
  return result;
}
