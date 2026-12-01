// 地點健檢共用型別：地點、行情、週邊、面向佔比、卡片

export interface MarketOk {
  status: "ok";
  dataVersion: string;
  seasons: string[];
  listingRent: number | null;
  listingPing: number | null;
  scope: "road" | "district" | "city";
  n: number;
  confidence: "high" | "medium" | "low";
  period: { from: number; to: number };
  unitPerPing: number;
  percentile: number | null;
  verdict: "very_low" | "low" | "fair" | "high" | "very_high";
  perPing: Record<string, number>;
  fairRange: { low: number; mid: number; high: number };
  diffFromMedianPct: number;
}

export interface MarketBad {
  status: "insufficient" | "unavailable";
  dataVersion: string;
  seasons: string[];
  listingRent: number | null;
  listingPing: number | null;
  n?: number;
  reason: string;
}

export type Market = MarketOk | MarketBad;

export interface PlaceBucket {
  count: number;
  nearest: { name: string | null; distance: number };
  sample: { name: string | null; distance: number; note?: string | null }[];
}

export type PlaceSummary = Record<string, PlaceBucket>;

export interface QuietSource {
  cat: string;
  label: string;
  distance: number;
  why: string;
  penalty: number;
}

/** Overpass 三組查詢（近／中／遠距離）的成敗；單組失敗只影響該組面向（企劃書 6.1） */
export interface PlacesGroups {
  near: boolean;
  mid: boolean;
  far: boolean;
}

export interface Places {
  source: string;
  fetchedAt: string;
  summary: PlaceSummary;
  amenity: { score: number; parts: Record<string, number> };
  quiet: { score: number; sources: QuietSource[] };
  lowCoverage: boolean;
  groups?: PlacesGroups;
  truncated?: boolean;
  approxLocation?: boolean;
}

/** 搜尋建議（社區、地址、路名、地標、車站皆可）。來源為 Google Maps 時帶 placeId、座標需再解析（lat/lng 為 0） */
export interface GeoSuggestion {
  label: string;
  displayName: string;
  typeLabel: string;
  lat: number;
  lng: number;
  city: string | null;
  district: string | null;
  road: string | null;
  approx: boolean;
  placeId: string | null;
}

/** 卡片上的地點。precision 為位置精度（企劃書 7.4）：exact 精確／road 路段級／district 區級 */
export interface PlaceInfo {
  name: string;
  displayName: string | null;
  city: string | null;
  district: string | null;
  road: string | null;
  lat: number;
  lng: number;
  approx: boolean;
  precision?: "exact" | "road" | "district";
}

/** 面向底下的子項（細條）：各自的佔比、最近距離與數量 */
export interface FacetSub {
  label: string;
  pct: number | null;
  nearest: number | null;
  count: number | null;
  note?: string;
}

/** 一個健檢面向：以百分比呈現，附最近距離與數量（淹水等無資料者 pct 為 null） */
export interface Facet {
  key: "amenity" | "quiet" | "school" | "medical" | "parking" | "disamenity" | "rent" | "flood";
  label: string;
  pct: number | null;
  detail: string;
  nearest: number | null;
  count: number | null;
  subs?: FacetSub[];
}

/** 行政區租金行情參考（實價登錄，依住宅類型） */
export interface RentRefKind {
  kind: string;
  n: number;
  medianPerPing: number;
  p25PerPing: number;
  p75PerPing: number;
}

export interface RentRef {
  dataVersion: string;
  seasons: string[];
  city: string;
  district: string;
  kinds: RentRefKind[];
  period: { from: number; to: number } | null;
}

export interface LocationCard {
  id: string;
  createdAt: string;
  place: PlaceInfo;
  places: Places | null;
  facets: Facet[];
  rentRef: RentRef | null;
  notes: string[];
  placesError: string | null;
}

/** 尚未落庫的卡片內容（store.save 會補上 id 與 createdAt） */
export type LocationCardDraft = Omit<LocationCard, "id" | "createdAt">;
