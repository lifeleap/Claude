// 地點健檢卡產生流程：地點 → 週邊（Overpass）→ 面向佔比 → 租金行情參考 → 落庫
import { AppError } from "./errors";
import { distScore, round } from "./stats";
import type { Facet, GeoSuggestion, LocationCard, LocationCardDraft, PlaceInfo, Places } from "./types";
import type { RentIndex } from "./market";

export interface LocationStoreLike {
  findRecent(source: string, sourceId: string): Promise<LocationCard | null>;
  save(card: LocationCardDraft): Promise<LocationCard>;
  update(card: LocationCard): Promise<LocationCard>;
  get(id: string): Promise<LocationCard | null>;
}

export interface LocationDeps {
  rentIndex: RentIndex;
  fetchPlaces: (lat: number, lng: number) => Promise<Places>;
  search: (q: string) => Promise<GeoSuggestion[]>;
  geocode: (q: { city: string | null; district: string | null; road: string | null; address: string | null }) => Promise<{ lat: number; lng: number } | null>;
  store: LocationStoreLike;
}

export interface SelectionInput {
  name: string;
  displayName?: string | null;
  lat: number;
  lng: number;
  city?: string | null;
  district?: string | null;
  road?: string | null;
  approx: boolean;
}

const fmtDist = (m: number | null | undefined): string => (m == null ? "未說明" : m < 1000 ? `${m} 公尺` : `${(m / 1000).toFixed(1)} 公里`);

/** 從查詢文字粗略拆出縣市／行政區（退路用，拆不到就 null） */
function parseCityDistrict(text: string): { city: string | null; district: string | null } {
  const t = text.replace(/台/g, "臺");
  const city = t.match(/(臺北市|新北市|桃園市|臺中市|臺南市|高雄市|基隆市|新竹市|嘉義市|新竹縣|苗栗縣|彰化縣|南投縣|雲林縣|嘉義縣|屏東縣|宜蘭縣|花蓮縣|臺東縣|澎湖縣|金門縣|連江縣)/)?.[1] ?? null;
  // 只認「區／鄉／鎮」結尾，避免把「惠宇市政」這類社區名誤拆成行政區
  const district = t.match(/([一-鿿]{1,3}[區鄉鎮])/)?.[1] ?? null;
  return { city, district };
}

/**
 * 把面向整理成百分比呈現。生活機能與安寧度沿用原始評分；
 * 學區、醫療、停車、嫌惡設施用同一種「距離線性換算」呈現（distScore），附最近距離與數量；
 * 淹水紀錄目前沒有接入可查詢的公開來源，標示未說明、不臆測。
 */
export function buildFacets(places: Places | null): Facet[] {
  const flood: Facet = {
    key: "flood", label: "淹水紀錄", pct: null, nearest: null, count: null,
    detail: "未說明：目前尚未接入水利署淹水潛勢或歷史淹水紀錄的查詢結果，這一項不以猜測填補",
  };
  if (!places) {
    const na = (key: Facet["key"], label: string): Facet => ({ key, label, pct: null, nearest: null, count: null, detail: "未說明：週邊資料暫時無法取得" });
    return [na("amenity", "生活機能"), na("quiet", "安寧度"), na("school", "學區"), na("medical", "醫療"), na("parking", "停車"), na("disamenity", "嫌惡設施"), flood];
  }
  const s = places.summary;
  const near = (cat: string): number | null => s[cat]?.nearest?.distance ?? null;
  const cnt = (cat: string): number => s[cat]?.count ?? 0;
  const pctOf = (v: number): number => round(Math.min(100, Math.max(0, v)));

  const amenity: Facet = {
    key: "amenity", label: "生活機能", pct: places.amenity.score, nearest: near("convenience"), count: null,
    detail: `最近超商 ${fmtDist(near("convenience"))}・500 公尺內餐飲 ${cnt("food")} 間・最近公車站 ${fmtDist(near("bus"))}`,
  };
  const quiet: Facet = {
    key: "quiet", label: "安寧度", pct: places.quiet.score, nearest: places.quiet.sources[0]?.distance ?? null, count: places.quiet.sources.length,
    detail: places.quiet.sources.length
      ? `${places.quiet.sources.length} 個噪音來源，最近的是${places.quiet.sources[0]?.label ?? ""} ${fmtDist(places.quiet.sources[0]?.distance)}`
      : "附近沒有找到明顯的噪音來源（鐵道、主幹道、酒吧、宮廟、加油站、工業區）",
  };
  const schoolNear = [near("school"), near("kindergarten")].filter((d): d is number => d != null);
  const school: Facet = {
    key: "school", label: "學區", pct: pctOf(distScore(schoolNear.length ? Math.min(...schoolNear) : null, 300, 1000) * 100),
    nearest: schoolNear.length ? Math.min(...schoolNear) : null, count: cnt("school") + cnt("kindergarten"),
    detail: `最近學校 ${s["school"]?.nearest?.name ?? "國中小學"} ${fmtDist(near("school"))}・最近幼兒園 ${fmtDist(near("kindergarten"))}・800 公尺內共 ${cnt("school") + cnt("kindergarten")} 間`,
  };
  const medical: Facet = {
    key: "medical", label: "醫療", pct: places.amenity.parts["health"] ?? 0,
    nearest: near("health"), count: cnt("health"),
    detail: s["hospital"]
      ? `最近醫院 ${s["hospital"].nearest.name ?? "醫院"} ${fmtDist(s["hospital"].nearest.distance)}・最近藥局／診所 ${fmtDist(near("health"))}`
      : `最近藥局／診所 ${fmtDist(near("health"))}・查詢範圍內沒有醫院`,
  };
  const parking: Facet = {
    key: "parking", label: "停車", pct: pctOf(distScore(near("parking"), 200, 800) * 100),
    nearest: near("parking"), count: cnt("parking"),
    detail: cnt("parking") ? `最近停車場 ${s["parking"]?.nearest?.name ?? "停車場"} ${fmtDist(near("parking"))}・600 公尺內共 ${cnt("parking")} 處` : "600 公尺內沒有找到停車場",
  };
  const disCats: [string, string][] = [["fuel", "加油站"], ["funeral", "殯儀館／葬儀社"], ["substation", "變電所"], ["cemetery", "墓園"]];
  const disHits = disCats
    .map(([cat, label]) => ({ cat, label, d: near(cat), n: cnt(cat) }))
    .filter((x) => x.d != null)
    .sort((a, b) => (a.d ?? 0) - (b.d ?? 0));
  const disNearest = disHits[0]?.d ?? null;
  const disamenity: Facet = {
    key: "disamenity", label: "嫌惡設施", pct: disNearest == null ? 100 : pctOf((1 - distScore(disNearest, 100, 1000)) * 100),
    nearest: disNearest, count: disHits.reduce((n, x) => n + x.n, 0),
    detail: disHits.length
      ? disHits.map((x) => `${x.label} ${fmtDist(x.d)}`).join("・")
      : "查詢範圍（1 公里）內沒有找到加油站、殯葬、變電所、墓園",
  };
  return [amenity, quiet, school, medical, parking, disamenity, flood];
}

async function resolvePlace(input: { selection?: SelectionInput; query?: string }, deps: LocationDeps): Promise<PlaceInfo> {
  if (input.selection) {
    const sel = input.selection;
    if (!(sel.lat >= 21.5 && sel.lat <= 26.5 && sel.lng >= 118 && sel.lng <= 123)) {
      throw new AppError("BAD_INPUT", "這個地點不在臺灣範圍內");
    }
    return {
      name: sel.name, displayName: sel.displayName ?? null,
      city: sel.city ?? null, district: sel.district ?? null, road: sel.road ?? null,
      lat: sel.lat, lng: sel.lng, approx: sel.approx,
    };
  }
  const query = (input.query ?? "").trim();
  if (!query) throw new AppError("BAD_INPUT", "請先輸入想查的地點");
  // 先用完整搜尋找地點本身；找不到再退回路段級地理編碼，用約略位置先產出結果（已確認的降級做法）
  const hits = await deps.search(query).catch(() => [] as GeoSuggestion[]);
  const first = hits[0];
  if (first) {
    return { name: first.label, displayName: first.displayName, city: first.city, district: first.district, road: first.road, lat: first.lat, lng: first.lng, approx: first.approx };
  }
  const parsed = parseCityDistrict(query);
  const g = await deps.geocode({ city: parsed.city, district: parsed.district, road: null, address: query }).catch(() => null);
  if (g) {
    return { name: query, displayName: null, city: parsed.city, district: parsed.district, road: null, lat: g.lat, lng: g.lng, approx: true };
  }
  throw new AppError("NOT_FOUND", "找不到這個地點。換個打法試試（例如加上縣市或路段），或直接打附近的路名、地標。");
}

export async function buildLocationCard(input: { selection?: SelectionInput; query?: string }, deps: LocationDeps): Promise<{ card: LocationCard; reused: boolean }> {
  const place = await resolvePlace(input, deps);
  const sourceId = `${place.lat.toFixed(4)},${place.lng.toFixed(4)}`;
  const cached = await deps.store.findRecent("place", sourceId);
  if (cached) return { card: cached, reused: true };

  const notes: string[] = [];
  if (place.approx) notes.push("這是約略位置（路段或地區中心），週邊數字以該點計算；補上詳細地址可以修正。");
  let places: Places | null = null;
  let placesError: string | null = null;
  try {
    const raw = await deps.fetchPlaces(place.lat, place.lng);
    places = { ...raw, approxLocation: place.approx };
  } catch (e) {
    placesError = e instanceof Error ? e.message : "週邊資料暫時查不到";
    notes.push(`週邊分析暫時無法使用：${placesError}`);
  }
  const rentRef = place.city && place.district ? deps.rentIndex.districtReference(place.city, place.district) : null;
  const draft: LocationCardDraft = { place, places, facets: buildFacets(places), rentRef, notes, placesError };
  return { card: await deps.store.save(draft), reused: false };
}

/** 補地址修正位置：只補一項，重新定位後重算週邊、面向與行情參考，卡片 ID 不變 */
export async function refineLocationCard(card: LocationCard, address: string, deps: LocationDeps): Promise<LocationCard> {
  const q = address.trim();
  if (!q) throw new AppError("BAD_INPUT", "請輸入要修正的地址或路段");
  const hits = await deps.search(q).catch(() => [] as GeoSuggestion[]);
  const first = hits[0];
  let place: PlaceInfo;
  if (first) {
    place = { ...card.place, displayName: first.displayName, city: first.city ?? card.place.city, district: first.district ?? card.place.district, road: first.road ?? card.place.road, lat: first.lat, lng: first.lng, approx: first.approx };
  } else {
    const parsed = parseCityDistrict(q);
    const g = await deps.geocode({ city: card.place.city ?? parsed.city, district: card.place.district ?? parsed.district, road: null, address: q }).catch(() => null);
    if (!g) throw new AppError("NOT_FOUND", "用這個地址還是找不到位置，再換個打法試試（例如只打路段）。");
    place = { ...card.place, lat: g.lat, lng: g.lng, approx: true };
  }
  let places: Places | null = null;
  let placesError: string | null = null;
  try {
    const raw = await deps.fetchPlaces(place.lat, place.lng);
    places = { ...raw, approxLocation: place.approx };
  } catch (e) {
    placesError = e instanceof Error ? e.message : "週邊資料暫時查不到";
  }
  const rentRef = place.city && place.district ? deps.rentIndex.districtReference(place.city, place.district) : card.rentRef;
  const notes = card.notes.filter((n) => !n.startsWith("這是約略位置"));
  if (place.approx) notes.unshift("這是約略位置（路段或地區中心），週邊數字以該點計算；補上詳細地址可以修正。");
  const updated: LocationCard = { ...card, place, places, facets: buildFacets(places), rentRef, notes, placesError };
  return deps.store.update(updated);
}

/** 週邊分析當時失敗的卡片，重新查詢週邊並重算面向 */
export async function refreshLocationPlaces(card: LocationCard, deps: LocationDeps): Promise<LocationCard> {
  let raw: Places;
  try { raw = await deps.fetchPlaces(card.place.lat, card.place.lng); }
  catch (e) { throw new AppError("PLACES_UNAVAILABLE", e instanceof Error ? e.message : "週邊資料暫時查不到", 502); }
  const places: Places = { ...raw, approxLocation: card.place.approx };
  const updated: LocationCard = {
    ...card, places, facets: buildFacets(places), placesError: null,
    notes: (card.notes ?? []).filter((n) => !n.startsWith("週邊分析暫時無法使用")),
  };
  return deps.store.update(updated);
}
