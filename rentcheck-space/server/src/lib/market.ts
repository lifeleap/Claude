import { quantile, percentRank, round } from "./stats";
import type { Market, RentRef, RentRefKind } from "./types";
import rentPayload from "../data/rent.json";

const BAND = 0.35;     // 坪數容許範圍 ±35%
const MIN_SAMPLE = 5;  // 少於此筆數不下結論

interface RentRow {
  road: string | null;
  ping: number;
  rooms: number | null;
  rent: number;
  ym: number;
}

interface RentPayload {
  version: string;
  seasons: string[];
  cols: string[];
  rows: (string | number | null)[][];
}

/** 實價登錄租賃行情索引：啟動時載入記憶體，以「縣市|行政區|型態」分桶 */
export class RentIndex {
  version: string;
  seasons: string[];
  count: number;
  buckets = new Map<string, RentRow[]>();
  cityBuckets = new Map<string, RentRow[]>();

  constructor(payload: RentPayload) {
    this.version = payload.version;
    this.seasons = payload.seasons;
    this.count = payload.rows.length;
    const ix: Record<string, number> = Object.fromEntries(payload.cols.map((c, i) => [c, i]));
    const at = (r: (string | number | null)[], name: string) => r[ix[name] ?? -1];
    for (const r of payload.rows) {
      const row: RentRow = {
        road: at(r, "road") as string | null,
        ping: Number(at(r, "ping")),
        rooms: at(r, "rooms") == null ? null : Number(at(r, "rooms")),
        rent: Number(at(r, "rent")),
        ym: Number(at(r, "ym")),
      };
      const key = `${at(r, "city")}|${at(r, "district")}|${at(r, "kind")}`;
      const bucket = this.buckets.get(key) ?? [];
      bucket.push(row);
      this.buckets.set(key, bucket);
      const ckey = `${at(r, "city")}|${at(r, "kind")}`;
      const cbucket = this.cityBuckets.get(ckey) ?? [];
      cbucket.push(row);
      this.cityBuckets.set(ckey, cbucket);
    }
  }

  /**
   * 以同區、同型態、相近坪數的實價登錄案件，評估這間房的租金。
   */
  evaluate(q: { city: string | null; district: string | null; road?: string | null; kind: string | null; ping: number | null; rent: number | null; rooms?: number | null }): Market {
    const base = { dataVersion: this.version, seasons: this.seasons, listingRent: q.rent, listingPing: q.ping };
    if (!q.city || !q.district || !q.kind || !q.ping || !q.rent) {
      return { ...base, status: "unavailable", reason: "缺少地區、型態、坪數或租金，無法比對行情" };
    }
    const ping = q.ping, rent = q.rent;
    const lo = ping * (1 - BAND), hi = ping * (1 + BAND);
    const near = (rows: RentRow[]) => rows.filter((r) => r.ping >= lo && r.ping <= hi);

    let pool = near(this.buckets.get(`${q.city}|${q.district}|${q.kind}`) ?? []);
    // 整層住家再依房數收斂（差一房，租金差很多）
    if (q.kind === "整層住家" && q.rooms != null) {
      const sameRooms = pool.filter((r) => r.rooms === q.rooms);
      if (sameRooms.length >= 8) pool = sameRooms;
    }
    let scope: "road" | "district" | "city" = "district";
    const sameRoad = q.road ? pool.filter((r) => r.road === q.road) : [];
    if (sameRoad.length >= MIN_SAMPLE) { pool = sameRoad; scope = "road"; }
    else if (pool.length < MIN_SAMPLE) {
      // 偏鄉樣本少：放寬到整個縣市，但可信度會降低
      const wide = near(this.cityBuckets.get(`${q.city}|${q.kind}`) ?? []);
      if (wide.length >= MIN_SAMPLE) { pool = wide; scope = "city"; }
    }
    if (pool.length < MIN_SAMPLE) {
      return { ...base, status: "insufficient", n: pool.length, reason: `${q.district}的${q.kind}近期登記案件太少（${pool.length} 筆），不下判斷` };
    }

    const units = pool.map((r) => r.rent / r.ping).sort((a, b) => a - b);
    const qs: Record<string, number> = {};
    for (const [k, p] of [[5, 0.05], [10, 0.1], [25, 0.25], [50, 0.5], [75, 0.75], [90, 0.9], [95, 0.95]] as [number, number][]) {
      qs[`p${k}`] = quantile(units, p) ?? 0;
    }
    const unit = rent / ping;
    const rank = percentRank(units, unit);
    const p10 = qs["p10"] ?? 0, p25 = qs["p25"] ?? 0, p75 = qs["p75"] ?? 0, p90 = qs["p90"] ?? 0, p50 = qs["p50"] ?? 0;
    const verdict: "very_low" | "low" | "fair" | "high" | "very_high" =
      unit < p10 ? "very_low" : unit < p25 ? "low" : unit <= p75 ? "fair" : unit <= p90 ? "high" : "very_high";
    const yms = pool.map((r) => r.ym);
    const n = pool.length;

    return {
      ...base,
      status: "ok",
      scope,
      n,
      confidence: scope === "city" ? "low" : n >= 30 ? "high" : n >= 12 ? "medium" : "low",
      period: { from: Math.min(...yms), to: Math.max(...yms) },
      unitPerPing: round(unit),
      percentile: rank,
      verdict,
      perPing: Object.fromEntries(Object.entries(qs).map(([k, v]) => [k, round(v)])),
      fairRange: { low: round(p25 * ping, -2), mid: round(p50 * ping, -2), high: round(p75 * ping, -2) },
      diffFromMedianPct: round(((rent - p50 * ping) / (p50 * ping)) * 100),
    };
  }
  /**
   * 行政區租金行情參考：不針對單一物件，而是這個行政區各住宅類型的每坪租金分布。
   * 用同一份實價登錄資料、同一種分位數算法；樣本少於 5 筆的類型不列出。
   */
  districtReference(city: string, district: string): RentRef | null {
    const kinds: RentRefKind[] = [];
    let from = Infinity, to = -Infinity;
    for (const kind of ["整層住家", "獨立套房", "分租套房", "雅房"]) {
      const rows = this.buckets.get(`${city}|${district}|${kind}`) ?? [];
      if (rows.length < MIN_SAMPLE) continue;
      const units = rows.map((r) => r.rent / r.ping).sort((a, b) => a - b);
      kinds.push({
        kind,
        n: rows.length,
        medianPerPing: round(quantile(units, 0.5) ?? 0),
        p25PerPing: round(quantile(units, 0.25) ?? 0),
        p75PerPing: round(quantile(units, 0.75) ?? 0),
      });
      for (const r of rows) { from = Math.min(from, r.ym); to = Math.max(to, r.ym); }
    }
    if (!kinds.length) return null;
    return { dataVersion: this.version, seasons: this.seasons, city, district, kinds, period: { from, to } };
  }
}

export const VERDICT_LABEL: Record<string, string> = {
  very_low: "異常偏低", low: "偏低", fair: "合理", high: "偏高", very_high: "明顯偏高",
};

/** 行情索引（單例）：資料檔隨建置打包，第一次使用時建立 */
let cached: RentIndex | null = null;
export function rentIndex(): RentIndex {
  if (!cached) cached = new RentIndex(rentPayload as RentPayload);
  return cached;
}
