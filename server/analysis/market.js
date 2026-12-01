import { readFileSync } from 'node:fs';
import { quantile, percentRank, round } from './stats.js';

const BAND = 0.35;     // 坪數容許範圍 ±35%
const MIN_SAMPLE = 5;  // 少於此筆數不下結論

/** 實價登錄租賃行情索引：啟動時載入記憶體，以「縣市|行政區|型態」分桶 */
export class RentIndex {
  constructor(payload) {
    this.version = payload.version;
    this.seasons = payload.seasons;
    this.count = payload.rows.length;
    this.buckets = new Map();
    this.cityBuckets = new Map();
    const ix = Object.fromEntries(payload.cols.map((c, i) => [c, i]));
    for (const r of payload.rows) {
      const row = { road: r[ix.road], ping: r[ix.ping], rooms: r[ix.rooms], rent: r[ix.rent], ym: r[ix.ym] };
      const key = `${r[ix.city]}|${r[ix.district]}|${r[ix.kind]}`;
      (this.buckets.get(key) ?? this.buckets.set(key, []).get(key)).push(row);
      const ckey = `${r[ix.city]}|${r[ix.kind]}`;
      (this.cityBuckets.get(ckey) ?? this.cityBuckets.set(ckey, []).get(ckey)).push(row);
    }
  }

  static fromFile(path) {
    return new RentIndex(JSON.parse(readFileSync(path, 'utf8')));
  }

  /**
   * 以同區、同型態、相近坪數的實價登錄案件，評估這間房的租金。
   * @param {{city:string,district:string,road?:string,kind:string,ping:number,rent:number,rooms?:number}} q
   */
  evaluate(q) {
    const base = { dataVersion: this.version, seasons: this.seasons, listingRent: q.rent, listingPing: q.ping };
    if (!q.city || !q.district || !q.kind || !q.ping || !q.rent) {
      return { ...base, status: 'unavailable', reason: '缺少地區、型態、坪數或租金，無法比對行情' };
    }
    const lo = q.ping * (1 - BAND), hi = q.ping * (1 + BAND);
    const near = (rows) => rows.filter((r) => r.ping >= lo && r.ping <= hi);

    let pool = near(this.buckets.get(`${q.city}|${q.district}|${q.kind}`) ?? []);
    // 整層住家再依房數收斂（差一房，租金差很多）
    if (q.kind === '整層住家' && q.rooms != null) {
      const sameRooms = pool.filter((r) => r.rooms === q.rooms);
      if (sameRooms.length >= 8) pool = sameRooms;
    }
    let scope = 'district';
    const sameRoad = q.road ? pool.filter((r) => r.road === q.road) : [];
    if (sameRoad.length >= MIN_SAMPLE) { pool = sameRoad; scope = 'road'; }
    else if (pool.length < MIN_SAMPLE) {
      // 偏鄉樣本少：放寬到整個縣市，但可信度會降低
      const wide = near(this.cityBuckets.get(`${q.city}|${q.kind}`) ?? []);
      if (wide.length >= MIN_SAMPLE) { pool = wide; scope = 'city'; }
    }
    if (pool.length < MIN_SAMPLE) {
      return { ...base, status: 'insufficient', n: pool.length, reason: `${q.district}的${q.kind}近期登記案件太少（${pool.length} 筆），不下判斷` };
    }

    const units = pool.map((r) => r.rent / r.ping).sort((a, b) => a - b);
    const qs = Object.fromEntries([[5, 0.05], [10, 0.1], [25, 0.25], [50, 0.5], [75, 0.75], [90, 0.9], [95, 0.95]]
      .map(([k, p]) => [`p${k}`, quantile(units, p)]));
    const unit = q.rent / q.ping;
    const rank = percentRank(units, unit);
    const verdict = unit < qs.p10 ? 'very_low' : unit < qs.p25 ? 'low' : unit <= qs.p75 ? 'fair' : unit <= qs.p90 ? 'high' : 'very_high';
    const yms = pool.map((r) => r.ym);
    const n = pool.length;

    return {
      ...base,
      status: 'ok',
      scope, // road / district / city
      n,
      confidence: scope === 'city' ? 'low' : n >= 30 ? 'high' : n >= 12 ? 'medium' : 'low',
      period: { from: Math.min(...yms), to: Math.max(...yms) },
      unitPerPing: round(unit),
      percentile: rank,
      verdict,
      perPing: Object.fromEntries(Object.entries(qs).map(([k, v]) => [k, round(v)])),
      fairRange: { low: round(qs.p25 * q.ping, -2), mid: round(qs.p50 * q.ping, -2), high: round(qs.p75 * q.ping, -2) },
      diffFromMedianPct: round(((q.rent - qs.p50 * q.ping) / (qs.p50 * q.ping)) * 100),
    };
  }
}

export const VERDICT_LABEL = {
  very_low: '異常偏低', low: '偏低', fair: '合理', high: '偏高', very_high: '明顯偏高',
};
