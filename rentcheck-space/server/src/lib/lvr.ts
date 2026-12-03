// 價格診斷（企劃書 v3 M1-A）：內政部實價登錄買賣資料（Open Data 季批次，資料集 18703）。
// 資料檔 server/src/data/lvr-sales.json 由 data/build/build-lvr-sales.mjs 產生（可重跑）。
// 規則：同行政區＋同路段＋同建物型態，近 12 個月成交單價（元/坪）的中位數、P25–P75、樣本數；
// 備註欄標示的特殊交易（親友、債務、急買急賣…）排除並回報筆數；樣本 <5 筆標「樣本不足」不下判斷；
// 路段樣本不足時放寬到同行政區並明示範圍；近四季（各 3 個月）走勢。
import { percentRank, quantile, round } from "./stats";
import type { AgeFilter, HomeType, PriceCheckResult, PriceDiagnosis, PriceQuarter, PriceTypeStat } from "./types";
import payload from "../data/lvr-sales.json";

export const MIN_SAMPLE = 5;
export const HOME_TYPES: HomeType[] = ["大樓", "華廈", "公寓", "透天"];

interface LvrPayload {
  version: string;
  seasons: string[];
  builtAt: string;
  registeredUntil: number | null;
  coverageEnd: number;
  source: string;
  cols: string[];
  flags: { presale: number; special: number; structural: number; deco: number };
  rows: (string | number | null)[][];
}

interface LvrRow {
  city: string; district: string; road: string | null; type: HomeType;
  ym: number; unit: number; total: number; ping: number; flags: number; age: number | null;
}

const absMonth = (ym: number): number => Math.floor(ym / 100) * 12 + (ym % 100) - 1;
const fromAbs = (a: number): number => Math.floor(a / 12) * 100 + (a % 12) + 1;
const addMonths = (ym: number, n: number): number => fromAbs(absMonth(ym) + n);

/** 路名正規化：全形轉半形、台→臺、去掉巷弄（路段比對只看到「○路○段」） */
export function normRoad(road: string | null | undefined): string | null {
  if (!road) return null;
  const t = road.normalize("NFKC").replace(/台/g, "臺").replace(/\s+/g, "");
  const m = t.match(/^(.*?(?:大道|路|街)(?:[一二三四五六七八九十]+段)?)/);
  return m?.[1] ?? null;
}

export class LvrIndex {
  version: string;
  seasons: string[];
  count: number;
  coverageEnd: number;
  registeredUntil: number | null;
  builtAt: string;
  source: string;
  private flagBits: LvrPayload["flags"];
  private byRoad = new Map<string, LvrRow[]>();
  private byDistrict = new Map<string, LvrRow[]>();

  constructor(p: LvrPayload) {
    this.version = p.version; this.seasons = p.seasons; this.count = p.rows.length;
    this.coverageEnd = p.coverageEnd; this.registeredUntil = p.registeredUntil; this.builtAt = p.builtAt;
    this.source = p.source; this.flagBits = p.flags;
    const ix: Record<string, number> = Object.fromEntries(p.cols.map((c, i) => [c, i]));
    for (const r of p.rows) {
      const g = (k: string) => r[ix[k] ?? -1];
      const row: LvrRow = {
        city: String(g("city")), district: String(g("district")), road: (g("road") as string | null) ?? null,
        type: g("type") as HomeType, ym: Number(g("ym")), unit: Number(g("unit")), total: Number(g("total")),
        ping: Number(g("ping")), flags: Number(g("flags")), age: g("age") == null ? null : Number(g("age")),
      };
      const dk = `${row.city}|${row.district}`;
      (this.byDistrict.get(dk) ?? this.byDistrict.set(dk, []).get(dk))?.push(row);
      if (row.road) { const rk = `${dk}|${row.road}`; (this.byRoad.get(rk) ?? this.byRoad.set(rk, []).get(rk))?.push(row); }
    }
  }

  get window(): { from: number; to: number } { return { from: addMonths(this.coverageEnd, -11), to: this.coverageEnd }; }
  hasDistrict(city: string, district: string): boolean { return this.byDistrict.has(`${city}|${district}`); }

  private isSpecial(r: LvrRow): boolean { return (r.flags & this.flagBits.special) !== 0; }
  private isPresale(r: LvrRow): boolean { return (r.flags & this.flagBits.presale) !== 0; }
  private ageOk(r: LvrRow, age: AgeFilter): boolean {
    if (age === "all") return true;
    const isNew = this.isPresale(r) || (r.age != null && r.age <= 5);
    return age === "new" ? isNew : !isNew && r.age != null;
  }

  /** 某範圍（路段或行政區）、某型態、近 12 個月的有效樣本與被排除的特殊交易筆數 */
  private pool(rows: LvrRow[], type: HomeType, age: AgeFilter): { valid: LvrRow[]; special: number } {
    const w = this.window;
    const inWin = rows.filter((r) => r.type === type && r.ym >= w.from && r.ym <= w.to && this.ageOk(r, age));
    return { valid: inWin.filter((r) => !this.isSpecial(r)), special: inWin.filter((r) => this.isSpecial(r)).length };
  }

  private scopeRows(city: string, district: string, road: string | null, scope: "road" | "district"): LvrRow[] {
    return scope === "road" ? (road ? this.byRoad.get(`${city}|${district}|${road}`) ?? [] : []) : this.byDistrict.get(`${city}|${district}`) ?? [];
  }

  /** 選定範圍：路段樣本 ≥5 用路段，否則放寬到行政區（行政區也不足就回報路段數量，標樣本不足） */
  private choose(city: string, district: string, road: string | null, type: HomeType, age: AgeFilter) {
    const roadPool = this.pool(this.scopeRows(city, district, road, "road"), type, age);
    if (roadPool.valid.length >= MIN_SAMPLE) return { scope: "road" as const, ...roadPool, ok: true };
    const distPool = this.pool(this.scopeRows(city, district, road, "district"), type, age);
    if (distPool.valid.length >= MIN_SAMPLE) return { scope: "district" as const, ...distPool, ok: true, roadN: roadPool.valid.length };
    return { scope: road ? ("road" as const) : ("district" as const), ...(road ? roadPool : distPool), ok: false };
  }

  private quarters(valid: LvrRow[]): PriceQuarter[] {
    const out: PriceQuarter[] = [];
    for (let i = 3; i >= 0; i--) {
      const to = addMonths(this.coverageEnd, -3 * i), from = addMonths(to, -2);
      const units = valid.filter((r) => r.ym >= from && r.ym <= to).map((r) => r.unit).sort((a, b) => a - b);
      out.push({ label: `${String(from).slice(0, 3)}/${String(from).slice(3)}–${String(to).slice(3)}`, from, to, n: units.length, median: units.length >= MIN_SAMPLE ? round(quantile(units, 0.5) ?? 0) : null });
    }
    return out;
  }

  private typeStat(city: string, district: string, road: string | null, type: HomeType, age: AgeFilter): PriceTypeStat {
    const c = this.choose(city, district, road, type, age);
    const base = { type, scope: c.scope, excludedSpecial: c.special, presaleN: c.valid.filter((r) => this.isPresale(r)).length };
    if (!c.ok) {
      return {
        ...base, status: "insufficient", scopeLabel: c.scope === "road" ? "同路段" : "同行政區", n: c.valid.length,
        medianPerPing: null, p25PerPing: null, p75PerPing: null, minPerPing: null, maxPerPing: null, medianTotal: null, medianPing: null,
        trend: { direction: "insufficient", pct: null, quarters: [] },
        reason: `近一年${road ? "同路段" : "同行政區"}「${type}」成交只有 ${c.valid.length} 筆（少於 ${MIN_SAMPLE} 筆），樣本不足，不下判斷`,
      };
    }
    const units = c.valid.map((r) => r.unit).sort((a, b) => a - b);
    const q = this.quarters(c.valid);
    const usable = q.filter((x) => x.median != null);
    let direction: "up" | "down" | "flat" | "insufficient" = "insufficient";
    let pct: number | null = null;
    if (usable.length >= 2) {
      const first = usable[0]?.median ?? 0, last = usable[usable.length - 1]?.median ?? 0;
      pct = first ? round(((last - first) / first) * 100, 1) : null;
      direction = pct == null ? "insufficient" : Math.abs(pct) < 3 ? "flat" : pct > 0 ? "up" : "down";
    }
    const totals = c.valid.map((r) => r.total).sort((a, b) => a - b);
    const pings = c.valid.map((r) => r.ping).sort((a, b) => a - b);
    return {
      ...base, status: "ok", n: c.valid.length,
      scopeLabel: c.scope === "road" ? `同路段（${road}）` : `同行政區（${district}；路段樣本不足 ${MIN_SAMPLE} 筆，已放寬）`,
      medianPerPing: round(quantile(units, 0.5) ?? 0), p25PerPing: round(quantile(units, 0.25) ?? 0), p75PerPing: round(quantile(units, 0.75) ?? 0),
      minPerPing: units[0] ?? null, maxPerPing: units[units.length - 1] ?? null,
      medianTotal: round(quantile(totals, 0.5) ?? 0), medianPing: round(quantile(pings, 0.5) ?? 0, 1),
      trend: { direction, pct, quarters: q },
    };
  }

  /** 這個地點的價格診斷：四種建物型態各一組（樣本不足者標示原因） */
  diagnose(place: { city: string | null; district: string | null; road: string | null }): PriceDiagnosis {
    const w = this.window;
    const base = { dataVersion: this.version, seasons: this.seasons, window: w, registeredUntil: this.registeredUntil, source: this.source };
    const road = normRoad(place.road);
    const area = { city: place.city, district: place.district, road };
    const notes = [
      `實價登錄為申報制，成交後 30 日內申報，最近 1–2 個月的交易查不到是正常現象；本資料登記期間到 ${this.registeredUntil ? `${String(this.registeredUntil).slice(0, 3)}/${String(this.registeredUntil).slice(3)}` : "—"}，成交日期完整涵蓋到 ${String(w.to).slice(0, 3)}/${String(w.to).slice(3)}。`,
      "單價為內政部公布的「單價元/平方公尺」× 3.30579 換算為元/坪（房地成交，已扣除車位價格）；備註欄標示的特殊交易（親友、員工、債權債務、急買急賣、政府標讓售等）已排除。",
      "M1 以「同路段」代替「同社區」比對；同一路段不同屋齡、樓層、新舊社區的單價差異大，中位數僅是參考。",
    ];
    if (!place.city || !place.district) {
      return { ...base, status: "unavailable", reason: "這個地點缺少縣市或行政區，無法對照實價登錄", area, types: [], defaultType: null, notes };
    }
    if (!this.hasDistrict(place.city, place.district)) {
      return { ...base, status: "unavailable", reason: `本地行情檔目前沒有收錄「${place.city}${place.district}」（目前只含臺中市）`, area, types: [], defaultType: null, notes };
    }
    const types = HOME_TYPES.map((t) => this.typeStat(place.city as string, place.district as string, road, t, "all"));
    // 預設型態：優先選同路段層級有足夠樣本者（比行政區範圍更貼近這個地點），其次樣本數多者
    const okTypes = types.filter((t) => t.status === "ok").sort((a, b) => (a.scope === b.scope ? 0 : a.scope === "road" ? -1 : 1) || b.n - a.n);
    if (!road) notes.push("沒有取得這個地點的路段，價格以行政區範圍計算。");
    return {
      ...base, status: okTypes.length ? "ok" : "insufficient",
      reason: okTypes.length ? undefined : "四種建物型態近一年的成交樣本都不足 5 筆，不下判斷",
      area, types, defaultType: okTypes[0]?.type ?? null, notes,
    };
  }

  /** 使用者輸入開價（總價、坪數）後對照行情：貴／便宜幾 %、落在哪個百分位 */
  check(place: { city: string | null; district: string | null; road: string | null }, q: { type: HomeType; age: AgeFilter; totalWan: number; parkingWan: number; ping: number }): PriceCheckResult {
    const base = { type: q.type, age: q.age };
    if (!place.city || !place.district) return { ...base, status: "unavailable", reason: "這個地點缺少縣市或行政區，無法對照實價登錄" };
    const road = normRoad(place.road);
    const c = this.choose(place.city, place.district, road, q.type, q.age);
    if (!c.ok) {
      return { ...base, status: "insufficient", n: c.valid.length, reason: `近一年${road ? "同路段" : "同行政區"}「${q.type}」${q.age === "all" ? "" : q.age === "new" ? "（新成屋）" : "（中古）"}成交只有 ${c.valid.length} 筆（少於 ${MIN_SAMPLE} 筆），樣本不足，不下判斷` };
    }
    const units = c.valid.map((r) => r.unit).sort((a, b) => a - b);
    const offer = ((q.totalWan - q.parkingWan) * 10000) / q.ping;
    const med = quantile(units, 0.5) ?? 0, p25 = quantile(units, 0.25) ?? 0, p75 = quantile(units, 0.75) ?? 0;
    return {
      ...base, status: "ok", n: units.length, window: this.window,
      scopeLabel: c.scope === "road" ? `同路段（${road}）` : `同行政區（${place.district}；路段樣本不足已放寬）`,
      offerPerPing: round(offer), medianPerPing: round(med), p25PerPing: round(p25), p75PerPing: round(p75),
      diffPct: round(((offer - med) / med) * 100, 1), percentile: percentRank(units, offer) ?? undefined,
      position: offer < p25 ? "below_p25" : offer > p75 ? "above_p75" : "within",
    };
  }
}

let cached: LvrIndex | null = null;
export function lvrIndex(): LvrIndex {
  if (!cached) cached = new LvrIndex(payload as LvrPayload);
  return cached;
}
