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
  sample: { name: string | null; distance: number; note?: string | null; lat?: number; lng?: number }[];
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
  /** 戶政里（Nominatim neighbourhood），學區診斷用 */
  village?: string | null;
  /** 搜尋來源層：local＝本地社區索引（預售備查建案）、osm＝OpenStreetMap／Nominatim */
  layer?: "local" | "osm";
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
  /** 戶政里（學區診斷用；查得到才有） */
  village?: string | null;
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
  /** 企劃書 v3 決策報告診斷（新增欄位；舊卡片沒有，由 diagnose 動作補上） */
  v3?: ReportV3;
}

/* ---------- 企劃書 v3 M1：決策報告 ---------- */
export type HomeType = "大樓" | "華廈" | "公寓" | "透天";
export type AgeFilter = "all" | "new" | "old";

export interface PriceQuarter { label: string; from: number; to: number; n: number; median: number | null }
export interface PriceTypeStat {
  type: HomeType;
  status: "ok" | "insufficient";
  /** 實際採用的比對範圍：同路段，或路段樣本不足時放寬到同行政區 */
  scope: "road" | "district";
  scopeLabel: string;
  n: number;
  /** 備註欄標示特殊交易而排除的筆數 */
  excludedSpecial: number;
  /** 備註為預售屋（新成屋首次登記買賣）的筆數，已含在 n 內 */
  presaleN: number;
  medianPerPing: number | null;
  p25PerPing: number | null;
  p75PerPing: number | null;
  minPerPing: number | null;
  maxPerPing: number | null;
  medianTotal: number | null;
  medianPing: number | null;
  trend: { direction: "up" | "down" | "flat" | "insufficient"; pct: number | null; quarters: PriceQuarter[] };
  reason?: string;
}
export interface PriceDiagnosis {
  status: "ok" | "insufficient" | "unavailable";
  reason?: string;
  dataVersion: string;
  seasons: string[];
  window: { from: number; to: number };
  registeredUntil: number | null;
  area: { city: string | null; district: string | null; road: string | null };
  types: PriceTypeStat[];
  defaultType: HomeType | null;
  notes: string[];
  source: string;
}
export interface PriceCheckResult {
  status: "ok" | "insufficient" | "unavailable";
  reason?: string;
  type: HomeType;
  age: AgeFilter;
  scopeLabel?: string;
  n?: number;
  offerPerPing?: number;
  medianPerPing?: number;
  p25PerPing?: number;
  p75PerPing?: number;
  diffPct?: number;
  percentile?: number;
  position?: "below_p25" | "within" | "above_p75";
  window?: { from: number; to: number };
}

export interface WalkLeg { distanceM: number; minutes: number; method: "route" | "straight"; note?: string }
export interface SchoolPick {
  school: string;
  shared: string[];
  isShared: boolean;
  full: "yes" | "no" | "unknown";
  walk: WalkLeg | null;
  note?: string | null;
}
export interface SchoolDiagnosis {
  status: "ok" | "ambiguous" | "no-data" | "village-unknown";
  reason?: string;
  year: string;
  village: string | null;
  coverage: string[];
  primary: SchoolPick[];
  junior: SchoolPick[];
  fullListStatus: "ok" | "unknown";
  officialUrl: string;
  disclaimer: string;
}

export interface HazardItem {
  status: "ok" | "unavailable";
  level?: "high" | "medium" | "low";
  label: string;
  detail: string;
  reason?: string;
  source: string;
  officialUrl: string;
  dataYear?: string | null;
}
export interface HazardDiagnosis {
  liquefaction: HazardItem;
  flood: HazardItem;
  /** 活動斷層：沒有可查來源時不顯示（null），不寫 0% */
  fault: HazardItem | null;
  floodDisclaimer: string;
}

export interface TransitStop {
  cat: "metro" | "train" | "bus";
  label: string;
  name: string | null;
  straightM: number | null;
  walk: WalkLeg | null;
  countWithin500: number | null;
}
export interface TransitDiagnosis { stops: TransitStop[]; note: string }

export interface ReportV3 {
  generatedAt: string;
  price: PriceDiagnosis;
  school: SchoolDiagnosis;
  hazard: HazardDiagnosis;
  transit: TransitDiagnosis;
  /** 一句話結論：每一句的數字都來自上面實際算出的診斷結果 */
  headline: string[];
  versions: { lvr: string; schoolZones: string; liquefaction: string };
}

/** 尚未落庫的卡片內容（store.save 會補上 id 與 createdAt） */
export type LocationCardDraft = Omit<LocationCard, "id" | "createdAt">;
