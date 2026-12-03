// 地點健檢卡產生流程：地點 → 週邊（Overpass）→ 面向佔比 → 租金行情參考 → 落庫
// 生活機能與安寧度沿用已驗證評分（places.ts）；學校／醫療／停車／嫌惡設施依企劃書 7.3 的門檻與權重。
import { AppError } from "./errors";
import { clamp, distScore, round } from "./stats";
import type { Facet, FacetSub, GeoSuggestion, LocationCard, LocationCardDraft, PlaceInfo, Places, RentRef, ReportV3 } from "./types";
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
  reverse?: (lat: number, lng: number) => Promise<{ city: string | null; district: string | null; road: string | null; village?: string | null } | null>;
  /** 企劃書 v3 決策報告（價格、學區、災害、交通）；沒有注入就不產生 v3 欄位 */
  report?: (place: PlaceInfo, places: Places | null) => Promise<ReportV3>;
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
  precision?: "exact" | "road" | "district";
  village?: string | null;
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

/** 從查詢文字拆出路名（如「水漣 軍福十三路」→ 軍福十三路）；退路估算用，拆不到就 null */
function parseRoad(text: string): string | null {
  const m = text.normalize("NFKC").replace(/台/g, "臺").match(/[一-鿿]{1,8}?(?:大道|路|街)(?:[一二三四五六七八九十]+段)?/);
  return m?.[0] ?? null;
}

const SCHOOL_NOTE = "這是距離，不是學區範圍；就讀學校請以教育局公告為準，真學區見「學區診斷」。";
const FLOOD_DETAIL = "未說明：目前沒有接入公開的淹水資料，本項不代表沒有淹水風險。";

/**
 * 把面向整理成百分比呈現（企劃書 7.2／7.3）。面向之間不加總、不平均；
 * 查無資料顯示「未說明」不顯示 0%，但查詢成功且範圍內確實沒有設施時顯示 0% 並註明查無（OSM）。
 * 單組 Overpass 查詢失敗時，只有依賴該組的面向標「未說明」。
 */
export function buildFacets(places: Places | null, rentRef: RentRef | null): Facet[] {
  const flood: Facet = { key: "flood", label: "淹水紀錄", pct: null, nearest: null, count: null, detail: FLOOD_DETAIL };
  const whole = rentRef?.kinds.find((k) => k.kind === "整層住家") ?? rentRef?.kinds[0];
  const rent: Facet = {
    key: "rent", label: "租金行情", pct: null, nearest: null, count: rentRef ? rentRef.kinds.reduce((n, k) => n + k.n, 0) : null,
    detail: rentRef && whole
      ? `${rentRef.city}${rentRef.district}：${whole.kind}每坪月租中位數 NT$${whole.medianPerPing.toLocaleString("en-US")}（樣本 ${whole.n} 筆，實價登錄）`
      : "未說明：這個地點的行政區或實價登錄樣本不足，無法提供行情參考",
  };
  const na = (key: Facet["key"], label: string, why = "週邊資料暫時無法取得"): Facet => ({
    key, label, pct: null, nearest: null, count: null, detail: `未說明：${why}`,
  });
  if (!places) {
    return [na("amenity", "生活機能"), na("quiet", "安寧度"), na("school", "學校"), na("medical", "醫療"), na("parking", "停車"), na("disamenity", "嫌惡設施"), rent, flood];
  }
  const g = places.groups ?? { near: true, mid: true, far: true };
  const groupNa = (key: Facet["key"], label: string): Facet => na(key, label, "週邊資料暫時無法取得（部分查詢失敗），可以重新分析周邊再試");
  const s = places.summary;
  const near = (cat: string): number | null => s[cat]?.nearest?.distance ?? null;
  const cnt = (cat: string): number => s[cat]?.count ?? 0;
  const pctOf = (v: number): number => round(clamp(v, 0, 100));
  const ds = (d: number | null, full: number, zero: number): number => pctOf(distScore(d, full, zero) * 100);
  const minOf = (ds_: (number | null)[]): number | null => { const v = ds_.filter((d): d is number => d != null); return v.length ? Math.min(...v) : null; };

  /* 生活機能（已驗證評分；子項佔比 = 子項分數） */
  const amenity: Facet = !g.near || !g.mid ? groupNa("amenity", "生活機能") : {
    key: "amenity", label: "生活機能", pct: places.amenity.score, nearest: near("convenience"), count: null,
    detail: `最近超商 ${fmtDist(near("convenience"))}・500 公尺內餐飲 ${cnt("food")} 間・最近公車站 ${fmtDist(near("bus"))}`,
    subs: [
      { label: "超商", pct: places.amenity.parts["convenience"] ?? 0, nearest: near("convenience"), count: cnt("convenience") },
      { label: "市場／超市", pct: places.amenity.parts["fresh"] ?? 0, nearest: near("fresh"), count: cnt("fresh") },
      { label: "交通", pct: places.amenity.parts["transit"] ?? 0, nearest: minOf([near("metro"), near("train"), near("bus")]), count: cnt("metro") + cnt("train") + cnt("bus") },
      { label: "餐飲", pct: places.amenity.parts["food"] ?? 0, nearest: near("food"), count: cnt("food"), note: "500 公尺內 20 間為滿分" },
      { label: "藥局／診所", pct: places.amenity.parts["health"] ?? 0, nearest: near("health"), count: cnt("health") },
      { label: "公園", pct: places.amenity.parts["park"] ?? 0, nearest: near("park"), count: cnt("park") },
      { label: "洗衣店", pct: places.amenity.parts["laundry"] ?? 0, nearest: near("laundry"), count: cnt("laundry") },
    ],
  };

  /* 安寧度（已驗證評分；子項 = 100 − 該來源扣分） */
  const quiet: Facet = !g.near || !g.mid ? groupNa("quiet", "安寧度") : {
    key: "quiet", label: "安寧度", pct: places.quiet.score, nearest: places.quiet.sources[0]?.distance ?? null, count: places.quiet.sources.length,
    detail: places.quiet.sources.length
      ? `${places.quiet.sources.length} 個噪音來源，最近的是${places.quiet.sources[0]?.label ?? ""} ${fmtDist(places.quiet.sources[0]?.distance)}`
      : "附近沒有找到明顯的噪音來源（鐵道、主幹道、酒吧、宮廟、加油站、工業區）",
    subs: places.quiet.sources.map((x): FacetSub => ({
      label: x.label, pct: 100 - x.penalty, nearest: x.distance, count: null, note: `扣 ${x.penalty} 分：${x.why}`,
    })),
  };

  /* 學校：v3 取消距離加權評分（改由真學區診斷取代）；名稱與距離保留在明細展開，pct 一律為 null */
  const schoolCats = ["school_elem", "school_junior", "school_senior", "school", "kindergarten"] as const;
  const schoolCount = schoolCats.reduce((n, c) => n + cnt(c), 0);
  const schoolNearestCat = schoolCats
    .map((c) => ({ cat: c, d: near(c), name: s[c]?.nearest?.name ?? null }))
    .filter((x) => x.d != null)
    .sort((a, b) => (a.d ?? 0) - (b.d ?? 0))[0];
  const school: Facet = !g.mid ? groupNa("school", "學校") : {
    key: "school", label: "學校",
    pct: null,
    nearest: minOf(schoolCats.map((c) => near(c))),
    count: schoolCount,
    detail: schoolCount
      ? `最近的是 ${schoolNearestCat?.name ?? "學校"} ${fmtDist(schoolNearestCat?.d)}・附近共 ${schoolCount} 間學校與幼兒園。${SCHOOL_NOTE}`
      : `查詢範圍內查無學校（OSM）。${SCHOOL_NOTE}`,
    subs: [
      { label: "國小", pct: null, nearest: near("school_elem"), count: cnt("school_elem") },
      { label: "國中", pct: null, nearest: near("school_junior"), count: cnt("school_junior") },
      { label: "幼兒園", pct: null, nearest: near("kindergarten"), count: cnt("kindergarten") },
      { label: "高中職", pct: null, nearest: near("school_senior"), count: cnt("school_senior") },
    ],
  };

  /* 醫療（企劃書 7.3） */
  const medical: Facet = !g.near || !g.far ? groupNa("medical", "醫療") : {
    key: "medical", label: "醫療",
    pct: pctOf(100 * (
      0.40 * distScore(near("clinic"), 300, 1000)
      + 0.25 * distScore(near("pharmacy"), 200, 800)
      + 0.35 * distScore(near("hospital"), 1000, 3000)
    )),
    nearest: minOf([near("clinic"), near("pharmacy"), near("hospital")]),
    count: cnt("clinic") + cnt("pharmacy") + cnt("hospital"),
    detail: `最近診所 ${fmtDist(near("clinic"))}・最近藥局 ${fmtDist(near("pharmacy"))}・最近醫院 ${s["hospital"] ? `${s["hospital"].nearest.name ?? "醫院"} ${fmtDist(near("hospital"))}` : "3 公里內沒有醫院"}`,
    subs: [
      { label: "診所", pct: ds(near("clinic"), 300, 1000), nearest: near("clinic"), count: cnt("clinic") },
      { label: "藥局", pct: ds(near("pharmacy"), 200, 800), nearest: near("pharmacy"), count: cnt("pharmacy") },
      { label: "醫院", pct: ds(near("hospital"), 1000, 3000), nearest: near("hospital"), count: cnt("hospital") },
    ],
  };

  /* 停車（企劃書 7.3：最近距離與 300 公尺內數量各半） */
  const parkingSample = s["parking"]?.sample ?? [];
  const parkingNear300 = parkingSample.filter((x) => x.distance <= 300).length;
  const parking: Facet = !g.near ? groupNa("parking", "停車") : {
    key: "parking", label: "停車",
    pct: pctOf(0.5 * distScore(near("parking"), 100, 500) * 100 + 0.5 * clamp(parkingNear300 / 5, 0, 1) * 100),
    nearest: near("parking"), count: cnt("parking"),
    detail: cnt("parking")
      ? `最近停車場 ${s["parking"]?.nearest?.name ?? "停車場"} ${fmtDist(near("parking"))}・附近共 ${cnt("parking")} 處。社區自有車位、車位配比無法由本服務得知`
      : "查詢範圍內查無公共停車場（OSM）。社區自有車位、車位配比無法由本服務得知",
    subs: [
      { label: "最近停車場", pct: ds(near("parking"), 100, 500), nearest: near("parking"), count: cnt("parking") },
      { label: "300 公尺內數量", pct: pctOf(clamp(parkingNear300 / 5, 0, 1) * 100), nearest: null, count: parkingNear300, note: "5 處為滿分" },
    ],
  };

  /* 嫌惡設施（企劃書 7.3：從 100 起扣，同類只扣最嚴重一階） */
  const disDef: { cat: string; label: string; tiers: [number, number][] }[] = [
    { cat: "funeral", label: "殯葬設施", tiers: [[150, 30], [300, 15]] },
    { cat: "cemetery", label: "墓園", tiers: [[200, 30], [400, 15]] },
    { cat: "substation", label: "變電所", tiers: [[50, 15], [150, 8]] },
    { cat: "fuel", label: "加油站", tiers: [[100, 15], [200, 8]] },
  ];
  const disSubs: FacetSub[] = disDef.map(({ cat, label, tiers }) => {
    const d = near(cat);
    const penalty = d == null ? 0 : (tiers.find(([within]) => d <= within)?.[1] ?? 0);
    return { label, pct: 100 - penalty, nearest: d, count: cnt(cat), note: penalty ? `扣 ${penalty} 分` : d == null ? "範圍內查無（OSM）" : "距離夠遠，不扣分" };
  });
  const disTotal = disSubs.reduce((sum, x) => sum + (100 - (x.pct ?? 100)), 0);
  const disHits = disDef
    .map(({ cat, label }) => ({ label, d: near(cat) }))
    .filter((x) => x.d != null)
    .sort((a, b) => (a.d ?? 0) - (b.d ?? 0));
  const disamenity: Facet = !g.near || !g.mid ? groupNa("disamenity", "嫌惡設施") : {
    key: "disamenity", label: "嫌惡設施", pct: pctOf(100 - disTotal),
    nearest: disHits[0]?.d ?? null, count: disDef.reduce((n, x) => n + cnt(x.cat), 0),
    detail: disHits.length
      ? `${disHits.map((x) => `${x.label} ${fmtDist(x.d)}`).join("・")}。距離門檻是本服務的參考值，非法規標準`
      : "查詢範圍內沒有找到加油站、殯葬設施、變電所、墓園（OSM）",
    subs: disSubs,
  };

  return [amenity, quiet, school, medical, parking, disamenity, rent, flood];
}

async function resolvePlace(input: { selection?: SelectionInput; query?: string }, deps: LocationDeps): Promise<PlaceInfo> {
  if (input.selection) {
    const sel = input.selection;
    if (!(sel.lat >= 21.5 && sel.lat <= 26.5 && sel.lng >= 118 && sel.lng <= 123)) {
      throw new AppError("BAD_INPUT", "這個地點不在臺灣範圍內");
    }
    const precision = sel.precision ?? (sel.approx ? "road" : "exact");
    return {
      name: sel.name, displayName: sel.displayName ?? null,
      city: sel.city ?? null, district: sel.district ?? null, road: sel.road ?? null,
      lat: sel.lat, lng: sel.lng, approx: precision !== "exact", precision, village: sel.village ?? null,
    };
  }
  const query = (input.query ?? "").trim();
  if (!query) throw new AppError("BAD_INPUT", "請先輸入想查的地點");
  // 先用完整搜尋找地點本身；找不到再退回路段級地理編碼，用約略位置先產出結果（已確認的降級做法）
  const hits = await deps.search(query).catch(() => [] as GeoSuggestion[]);
  const first = hits[0];
  if (first) {
    const precision = first.approx ? "road" : "exact";
    return { name: first.label, displayName: first.displayName, city: first.city, district: first.district, road: first.road, lat: first.lat, lng: first.lng, approx: first.approx, precision: first.layer === "local" ? "road" : precision, village: first.village ?? null };
  }
  const parsed = parseCityDistrict(query);
  const road = parseRoad(query); // 三層都沒找到社區名稱時，用查詢裡的路名估算（標約略位置）
  const g = await deps.geocode({ city: parsed.city, district: parsed.district, road, address: query }).catch(() => null);
  if (g) {
    const rest = query.replace(parsed.city ?? "", "").replace(parsed.district ?? "", "").trim();
    const precision: "road" | "district" = rest ? "road" : "district";
    return { name: query, displayName: null, city: parsed.city, district: parsed.district, road, lat: g.lat, lng: g.lng, approx: true, precision };
  }
  throw new AppError("NOT_FOUND", "找不到這個地點。換個打法試試（例如加上縣市或路段），或直接打附近的路名或行政區。");
}

/** 行政區／路段缺漏時以座標反查補上（租金行情需要行政區對上實價登錄欄位） */
async function fillAdmin(place: PlaceInfo, deps: LocationDeps): Promise<PlaceInfo> {
  // 行政區、路段、里（學區診斷用）任一缺漏就以座標反查補上
  if (!deps.reverse || (place.city && place.district && place.village)) return place;
  const rev = await deps.reverse(place.lat, place.lng).catch(() => null);
  if (!rev) return place;
  return { ...place, city: place.city ?? rev.city, district: place.district ?? rev.district, road: place.road ?? rev.road, village: place.village ?? rev.village ?? null };
}

export async function buildLocationCard(input: { selection?: SelectionInput; query?: string }, deps: LocationDeps): Promise<{ card: LocationCard; reused: boolean }> {
  const place = await fillAdmin(await resolvePlace(input, deps), deps);
  const sourceId = `${place.lat.toFixed(4)},${place.lng.toFixed(4)}`;
  const cached = await deps.store.findRecent("place", sourceId);
  if (cached) {
    // 舊版（v3 之前）建立的卡片補上決策報告診斷
    if (!cached.v3 && deps.report) {
      const v3 = await deps.report(cached.place.village ? cached.place : { ...cached.place, village: place.village }, cached.places).catch(() => undefined);
      if (v3) return { card: await deps.store.update({ ...cached, v3 }), reused: true };
    }
    return { card: cached, reused: true };
  }

  const notes: string[] = [];
  if (place.approx) notes.push("這是約略位置，週邊數字以該點計算；補上詳細地址可以修正。");
  let places: Places | null = null;
  let placesError: string | null = null;
  try {
    const raw = await deps.fetchPlaces(place.lat, place.lng);
    places = { ...raw, approxLocation: place.approx };
    if (raw.groups && (!raw.groups.near || !raw.groups.mid || !raw.groups.far)) {
      notes.push("週邊資料有一部分查詢失敗，相關面向先標示未說明，可以重新分析周邊再試。");
    }
    if (raw.truncated) notes.push("這一帶的週邊資料量過大，可能不完整。");
  } catch (e) {
    placesError = e instanceof Error ? e.message : "週邊資料暫時查不到";
    notes.push(`週邊分析暫時無法使用：${placesError}`);
  }
  const rentRef = place.city && place.district ? deps.rentIndex.districtReference(place.city, place.district) : null;
  const v3 = deps.report ? await deps.report(place, places).catch(() => undefined) : undefined;
  const draft: LocationCardDraft = { place, places, facets: buildFacets(places, rentRef), rentRef, notes, placesError, ...(v3 ? { v3 } : {}) };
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
    const precision = first.approx ? "road" : "exact";
    place = { ...card.place, displayName: first.displayName, city: first.city ?? card.place.city, district: first.district ?? card.place.district, road: first.road ?? card.place.road, lat: first.lat, lng: first.lng, approx: first.approx, precision: first.layer === "local" ? "road" : precision, village: first.village ?? null };
  } else {
    const parsed = parseCityDistrict(q);
    const g = await deps.geocode({ city: card.place.city ?? parsed.city, district: card.place.district ?? parsed.district, road: null, address: q }).catch(() => null);
    if (!g) throw new AppError("NOT_FOUND", "用這個地址還是找不到位置，再換個打法試試（例如只打路段）。");
    place = { ...card.place, lat: g.lat, lng: g.lng, approx: true, precision: "road", village: null };
  }
  place = await fillAdmin(place, deps);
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
  if (place.approx) notes.unshift("這是約略位置，週邊數字以該點計算；補上詳細地址可以修正。");
  const v3 = deps.report ? await deps.report(place, places).catch(() => undefined) : undefined;
  const updated: LocationCard = { ...card, place, places, facets: buildFacets(places, rentRef), rentRef, notes, placesError, ...(v3 ? { v3 } : {}) };
  return deps.store.update(updated);
}

/** 週邊分析失敗（全部或單組）的卡片，重新查詢週邊並重算面向 */
export async function refreshLocationPlaces(card: LocationCard, deps: LocationDeps): Promise<LocationCard> {
  let raw: Places;
  try { raw = await deps.fetchPlaces(card.place.lat, card.place.lng); }
  catch (e) { throw new AppError("PLACES_UNAVAILABLE", e instanceof Error ? e.message : "週邊資料暫時查不到", 502); }
  const places: Places = { ...raw, approxLocation: card.place.approx };
  const v3 = deps.report ? await deps.report(card.place, places).catch(() => undefined) : undefined;
  const updated: LocationCard = {
    ...card, places, facets: buildFacets(places, card.rentRef), placesError: null, ...(v3 ? { v3 } : {}),
    notes: (card.notes ?? []).filter((n) => !n.startsWith("週邊分析暫時無法使用") && !n.startsWith("週邊資料有一部分查詢失敗")),
  };
  return deps.store.update(updated);
}
