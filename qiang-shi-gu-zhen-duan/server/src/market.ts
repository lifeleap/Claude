// Market data + the user's backtested strong-stock rules, ported verbatim
// from their own system (~/workspace/newstock/stockdiag: screener.py,
// strong.py, indicators.py, sizing.py, rules.py, config.json).
//
// Candidate screen (all must hold): 60-day return in the top 20% of the
// liquid universe (top 400 by turnover, price > NT$25, 20-day average
// turnover >= NT$30m), close > MA20 > MA60 with MA20 rising, close within
// 5% of the 60-day high, bias < 15%, RSI(14) < 80, 5d/20d volume ratio >= 1.
// Entry (E2): within 10 trading days of qualifying, a close above the
// previous 10 bars' highest high on >= 1.2x the 20-day average volume;
// buy at the next open within [max(broken level, trigger close - 3%),
// trigger close + 6%] (whole ticks); cancelled below the 20-day MA.
// Market gate: TAIEX close below its 60-day MA -> signals are not buys.
// Entry stop (wide style): close x (1 - clamp(3 x ATR14 / close, 5%, 15%)).

export interface Bar {
  date: string; // YYYY-MM-DD (Asia/Taipei)
  o: number;
  h: number;
  l: number;
  c: number;
  vol: number; // shares
}

export interface StockInfo {
  code: string;
  name: string;
  market: "TWSE" | "TPEX";
  tradeValue: number;
  close: number;
}

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return (await res.json()) as unknown;
}

function num(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "string") {
    const n = parseFloat(v.replace(/,/g, ""));
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Market maps (latest close for every listed / OTC stock), cached 6h in
// memory like the user's data.cached_market_map.

let mapsCache: { at: number; rows: StockInfo[] } | null = null;
const MAPS_TTL_MS = 6 * 3600 * 1000;

let mapsInflight: Promise<StockInfo[]> | null = null;

/** The in-memory maps (any age) without fetching, with their fetch time. */
export function peekMarketMaps(): { at: number; rows: StockInfo[] } | null {
  return mapsCache;
}

export function marketMapsFresh(): boolean {
  return !!mapsCache && Date.now() - mapsCache.at < MAPS_TTL_MS;
}

export function fetchMarketMaps(): Promise<StockInfo[]> {
  if (mapsCache && Date.now() - mapsCache.at < MAPS_TTL_MS) return Promise.resolve(mapsCache.rows);
  // Concurrent callers share one fetch (the TPEx open API alone measured
  // 5.7–23 s on 2026-12-01, so duplicate fetches were expensive).
  mapsInflight ??= fetchMarketMapsNow().finally(() => {
    mapsInflight = null;
  });
  return mapsInflight;
}

async function fetchMarketMapsNow(): Promise<StockInfo[]> {
  const rows: StockInfo[] = [];
  const tpexP = (async (): Promise<unknown> => {
    try {
      return await fetchJson("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_quotes");
    } catch {
      return fetchJson("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes");
    }
  })();
  const [twse, tpex] = await Promise.all([
    fetchJson("https://openapi.twse.com.tw/v1/exchangeReport/STOCK_DAY_ALL"),
    tpexP,
  ]);
  if (Array.isArray(twse)) {
    for (const r of twse as Record<string, unknown>[]) {
      const code = String(r["Code"] ?? "").trim();
      if (!code) continue;
      rows.push({
        code,
        name: String(r["Name"] ?? code),
        market: "TWSE",
        tradeValue: num(r["TradeValue"]),
        close: num(r["ClosingPrice"]),
      });
    }
  }
  if (Array.isArray(tpex)) {
    for (const r of tpex as Record<string, unknown>[]) {
      const code = String(r["SecuritiesCompanyCode"] ?? "").trim();
      if (!code) continue;
      rows.push({
        code,
        name: String(r["CompanyName"] ?? code),
        market: "TPEX",
        tradeValue: num(r["TransactionAmount"]),
        close: num(r["Close"]),
      });
    }
  }
  if (rows.length === 0) throw new Error("證交所／櫃買中心今日行情沒有回傳資料");
  mapsCache = { at: Date.now(), rows };
  return rows;
}

/** Top-N liquid 4-digit stocks by the latest day's turnover, price > 25. */
export function universeFromMaps(maps: StockInfo[], n = 400): StockInfo[] {
  return maps
    .filter((r) => /^[1-9]\d{3}$/.test(r.code) && r.tradeValue > 0 && r.close > 25)
    .sort((a, b) => b.tradeValue - a.tradeValue)
    .slice(0, n);
}

// ---------------------------------------------------------------------------
// Daily bars from Yahoo Finance. Only completed closes are ever used: while
// the Taipei session is still open (trading weekday before 14:00), today's
// partial bar is dropped, mirroring screener.bars.

function taipeiNow(): Date {
  return new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
}

function sessionUnfinished(): boolean {
  const t = taipeiNow();
  const dow = t.getDay();
  return dow >= 1 && dow <= 5 && t.getHours() * 60 + t.getMinutes() < 14 * 60;
}

function taipeiDateStr(d: Date): string {
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

async function fetchChart(symbol: string): Promise<Bar[]> {
  let lastErr: unknown = null;
  for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
    try {
      const j = (await fetchJson(
        `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=1y&interval=1d`,
      )) as {
        chart?: {
          result?: {
            timestamp?: number[];
            indicators?: {
              quote?: {
                open?: (number | null)[];
                high?: (number | null)[];
                low?: (number | null)[];
                close?: (number | null)[];
                volume?: (number | null)[];
              }[];
            };
          }[];
        };
      };
      const result = j.chart?.result?.[0];
      const ts = result?.timestamp ?? [];
      const q = result?.indicators?.quote?.[0];
      if (!q) throw new Error("chart payload missing quote");
      // Yahoo often leaves the newest bar's close null for hours after the
      // close (o/h/l/volume are there, the official close is not backfilled
      // into the series yet); meta.regularMarketPrice carries that same
      // official close, so fill the last bar from it instead of dropping
      // the whole day — otherwise every scan runs one day behind.
      const metaClose = (result as unknown as { meta?: { regularMarketPrice?: unknown } } | undefined)
        ?.meta?.regularMarketPrice;
      const fill = typeof metaClose === "number" && Number.isFinite(metaClose) ? metaClose : null;
      const bars: Bar[] = [];
      for (let i = 0; i < ts.length; i++) {
        const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], v = q.volume?.[i];
        let c = q.close?.[i];
        if (c == null && i === ts.length - 1 && fill !== null && o != null && h != null && l != null) c = fill;
        if (o == null || h == null || l == null || c == null) continue;
        // Yahoo timestamps are UTC seconds; +8h gives the Taipei trading day.
        const date = new Date((ts[i]! + 8 * 3600) * 1000).toISOString().slice(0, 10);
        bars.push({ date, o, h, l, c, vol: v ?? 0 });
      }
      bars.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      if (sessionUnfinished()) {
        const today = taipeiDateStr(taipeiNow());
        return bars.filter((b) => b.date < today);
      }
      return bars;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Yahoo Finance 沒有回傳 K 線");
}

export function fetchBars(code: string, market: "TWSE" | "TPEX"): Promise<Bar[]> {
  return fetchChart(`${code}.${market === "TWSE" ? "TW" : "TWO"}`);
}

let twiiCache: { at: number; v: { weak: boolean; close: number; ma60: number } } | null = null;

/** TAIEX regime, memoised 20 minutes — the market gate changes once a day,
 * so refetching the ^TWII chart on every diagnosis was pure latency. */
export async function fetchTwii(): Promise<{ weak: boolean; close: number; ma60: number } | null> {
  if (twiiCache && Date.now() - twiiCache.at < 20 * 60 * 1000) return twiiCache.v;
  try {
    const bars = await fetchChart("^TWII");
    if (bars.length < 60) return null;
    const last = bars[bars.length - 1]!;
    const ma60 = mean(bars.slice(-60).map((b) => b.c));
    const v = { weak: last.c < ma60, close: last.c, ma60 };
    twiiCache = { at: Date.now(), v };
    return v;
  } catch {
    return null; // screener.market_weak falls back to False on any failure
  }
}

// ---------------------------------------------------------------------------
// Indicators — same simple-average definitions as indicators.py.

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

function sliceMean(rows: Bar[], from: number, to: number, pick: (b: Bar) => number): number {
  let s = 0;
  for (let i = from; i <= to; i++) s += pick(rows[i]!);
  return s / (to - from + 1);
}

/** RSI(14) at bar i: simple averages of the last 14 close diffs (indicators.rsi). */
export function rsiAt(rows: Bar[], i: number): number {
  let gain = 0, loss = 0;
  for (let j = i - 13; j <= i; j++) {
    const d = rows[j]!.c - rows[j - 1]!.c;
    if (d > 0) gain += d;
    else loss -= d;
  }
  return loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
}

/** ATR(14) at bar i: mean of the last 14 true ranges (indicators.atr). */
export function atrAt(rows: Bar[], i: number): number {
  let s = 0;
  for (let j = i - 13; j <= i; j++) {
    const p = rows[j - 1]!.c, r = rows[j]!;
    s += Math.max(r.h - r.l, Math.abs(r.h - p), Math.abs(r.l - p));
  }
  return s / 14;
}

export interface Features {
  close: number;
  date: string;
  ret60: number;
  bias: number;
  trend: boolean;
  fromHigh: number;
  rsi: number;
  vr: number;
  atr: number;
  ma20: number;
  ma60: number;
  turnover: number;
}

/** Features at bar i (screener.features evaluated at rows[:i+1]). */
export function featuresAt(rows: Bar[], i: number): Features | null {
  if (i < 130) return null;
  const c = rows[i]!.c;
  const ma20 = sliceMean(rows, i - 19, i, (b) => b.c);
  const ma20Prev = sliceMean(rows, i - 24, i - 5, (b) => b.c);
  const ma60 = sliceMean(rows, i - 59, i, (b) => b.c);
  let hi60 = -Infinity;
  for (let j = i - 59; j <= i; j++) hi60 = Math.max(hi60, rows[j]!.h);
  const v5 = sliceMean(rows, i - 4, i, (b) => b.vol);
  const v20 = sliceMean(rows, i - 19, i, (b) => b.vol);
  // Yahoo volume is in shares; the original system's bars carry lots, where
  // turnover = close x lots x 1000 — identical to close x shares here.
  const turnover = sliceMean(rows, i - 19, i, (b) => b.c * b.vol);
  return {
    close: c,
    date: rows[i]!.date,
    ret60: c / rows[i - 60]!.c - 1,
    bias: c / ma20 - 1,
    trend: c > ma20 && ma20 > ma60 && ma20 > ma20Prev,
    fromHigh: c / hi60 - 1,
    rsi: rsiAt(rows, i),
    vr: v20 ? v5 / v20 : 0,
    atr: atrAt(rows, i),
    ma20,
    ma60,
    turnover,
  };
}

/** screener.qualifies with an explicit RS percentile (0..1). */
export function qualifies(f: Features, rsPct: number): boolean {
  return (
    rsPct >= 0.8 &&
    f.trend &&
    f.fromHigh >= -0.05 &&
    f.bias < 0.15 &&
    f.rsi < 80 &&
    f.vr >= 1.0 &&
    f.close > 25 &&
    f.turnover >= 3e7
  );
}

/** Same screen, but RS judged against a stored p80 threshold (diagnosis). */
export function qualifiesWithThreshold(f: Features, rsThreshold: number | null): boolean {
  return (
    (rsThreshold === null || f.ret60 >= rsThreshold) &&
    f.trend &&
    f.fromHigh >= -0.05 &&
    f.bias < 0.15 &&
    f.rsi < 80 &&
    f.vr >= 1.0 &&
    f.close > 25 &&
    f.turnover >= 3e7
  );
}

/** E2 breakout at bar j (screener.breakout / strong._e2_trigger). */
export function breakoutAt(rows: Bar[], j: number): boolean {
  const v20 = sliceMean(rows, j - 19, j, (b) => b.vol);
  if (v20 <= 0) return false;
  let hi = -Infinity;
  for (let x = j - 10; x <= j - 1; x++) hi = Math.max(hi, rows[x]!.h);
  return rows[j]!.c > hi && rows[j]!.vol >= 1.2 * v20;
}

// ---------------------------------------------------------------------------
// Tick table and buy range (indicators.tick, strong.buy_range).

export function tick(price: number): number {
  if (price < 10) return 0.01;
  if (price < 50) return 0.05;
  if (price < 100) return 0.1;
  if (price < 500) return 0.5;
  if (price < 1000) return 1;
  return 5;
}

function tickDown(price: number): number {
  const t = tick(price);
  return Math.round(Math.trunc(price / t + 1e-6) * t * 100) / 100;
}

function tickUp(price: number): number {
  const t = tick(price);
  return Math.round(-Math.trunc(-price / t + 1e-6) * t * 100) / 100;
}

/** Entry stop, wide style: distance = clamp(3 x ATR / close, 5%, 15%). */
export function entryStop(close: number, atr: number): number {
  const dist = Math.min(Math.max((3 * atr) / close, 0.05), 0.15);
  return close * (1 - dist);
}

// ---------------------------------------------------------------------------
// Entry status (screener.entry_status, ported branch for branch).

export type EntryVerdict = "buy" | "late" | "market" | "wait" | "skip";

export interface EntryStatus {
  verdict: EntryVerdict;
  reason: string | null;
  level: number;
  volNeed: number;
  ma20: number;
  daysLeft: number;
  qualDate: string;
  triggerDate: string | null;
  triggerClose: number | null;
  buyMin: number | null;
  buyMax: number | null;
  ageTrigger: number | null;
}

const WINDOW = 10;
const LATE_MAX = 5;
const CHASE = 0.06;
const FLOOR_GAP = 0.03;

/** Python's %g-style compact number for reason strings. */
function g(x: number): string {
  return String(Math.round(x * 100) / 100);
}

/** rows end at the last close; the stock first qualified k bars ago. */
export function entryStatus(rows: Bar[], k: number, weak: boolean): EntryStatus {
  const last = rows.length - 1;
  const q = last - k;
  let hi10 = -Infinity;
  for (let x = last - 9; x <= last; x++) hi10 = Math.max(hi10, rows[x]!.h);
  const v20 = sliceMean(rows, last - 19, last, (b) => b.vol);
  const ma20 = sliceMean(rows, last - 19, last, (b) => b.c);
  const base = {
    level: hi10,
    volNeed: 1.2 * v20,
    ma20,
    daysLeft: Math.max(0, WINDOW - k),
    qualDate: rows[q]!.date,
  };
  const close = rows[last]!.c;
  for (let j = last; j >= q + 1; j--) {
    if (!breakoutAt(rows, j)) continue;
    const age = last - j;
    const raw = rows[j]!.c * (1 + CHASE);
    const cap = tickDown(raw);
    let brk = -Infinity;
    for (let x = j - 10; x <= j - 1; x++) brk = Math.max(brk, rows[x]!.h);
    const lowRaw = Math.max(brk, rows[j]!.c * (1 - FLOOR_GAP));
    const floorPx = tickUp(lowRaw);
    const since = close / rows[j]!.c - 1;
    const info = {
      ...base,
      triggerDate: rows[j]!.date,
      triggerClose: rows[j]!.c,
      buyMin: floorPx,
      buyMax: cap,
      ageTrigger: age,
    };
    if (age <= LATE_MAX && close > cap)
      return { ...info, verdict: "skip", reason: `現價 ${g(close)} 已高於買進上限 ${g(cap)}（訊號日收盤 +6%），不追` };
    if (close < ma20)
      return { ...info, verdict: "skip", reason: "已跌破月線，趨勢轉弱" };
    if (age <= LATE_MAX && since < 0)
      return {
        ...info,
        verdict: "skip",
        reason: `訊號後已回落到訊號日收盤以下（${since >= 0 ? "+" : ""}${(since * 100).toFixed(1)}%），突破失敗`,
      };
    if (age <= LATE_MAX && weak)
      return {
        ...info,
        verdict: "market",
        reason: "股票有買點，但大盤在季線之下，先不買（回測這種時候勝率只有 52%、平均虧損）",
      };
    if (age === 0) return { ...info, verdict: "buy", reason: "突破 10 日高且量 ≥ 1.2 倍均量" };
    if (age <= LATE_MAX)
      return { ...info, verdict: "late", reason: `突破訊號已出現 ${age} 天，逾隔天開盤買進時點` };
    return { ...info, verdict: "skip", reason: `訊號已超過 ${LATE_MAX} 天，回測沒有驗證` };
  }
  if (close < ma20)
    return { ...base, triggerDate: null, triggerClose: null, buyMin: null, buyMax: null, ageTrigger: null, verdict: "skip", reason: "已跌破月線，趨勢轉弱" };
  if (k >= WINDOW)
    return { ...base, triggerDate: null, triggerClose: null, buyMin: null, buyMax: null, ageTrigger: null, verdict: "skip", reason: `${WINDOW} 天內沒有突破，放棄` };
  return { ...base, triggerDate: null, triggerClose: null, buyMin: null, buyMax: null, ageTrigger: null, verdict: "wait", reason: null };
}

// ---------------------------------------------------------------------------
// Full-market scan (screener.scan, minus position sizing / chips).

export interface ScanItem {
  code: string;
  name: string;
  marketLabel: string;
  close: number;
  ret60: number;
  rs: number;
  bias: number;
  fromHigh: number;
  rsi: number;
  vr: number;
  stop: number;
  qualifiedToday: boolean;
  entry: EntryStatus;
  spark: number[];
}

export interface ScanResult {
  asof: string;
  marketWeak: boolean;
  twiiClose: number | null;
  twiiMa60: number | null;
  universeSize: number;
  qualifiedToday: number;
  rsThresholds: number[];
  items: ScanItem[];
}

const VERDICT_ORDER: Record<EntryVerdict, number> = { buy: 0, late: 1, market: 2, wait: 3, skip: 4 };

async function mapPool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length) as R[];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      out[idx] = await fn(items[idx]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

export async function runMarketScan(): Promise<ScanResult> {
  const maps = await fetchMarketMaps();
  const universe = universeFromMaps(maps, 400);
  const twii = await fetchTwii();
  const weak = twii?.weak ?? false;

  const fetched = await mapPool(universe, 24, async (s) => {
    try {
      const rows = await fetchBars(s.code, s.market);
      return { info: s, rows };
    } catch {
      return { info: s, rows: [] as Bar[] };
    }
  });
  const by = new Map<string, { info: StockInfo; rows: Bar[] }>();
  for (const f of fetched) if (f.rows.length > 140) by.set(f.info.code, f);

  // Which stocks qualified on each of the last 10 bars; RS is ranked within
  // that day's universe. The earliest qualification wins (largest k).
  const LOOKBACK = 10;
  const qual: Set<string>[] = [];
  const thresholds: number[] = [];
  let featsNow = new Map<string, Features>();
  let rsNow = new Map<string, number>();
  for (let k = 0; k < LOOKBACK; k++) {
    const fk = new Map<string, Features>();
    for (const [code, { rows }] of by) {
      if (rows.length - k > 131) {
        const f = featuresAt(rows, rows.length - 1 - k);
        if (f) fk.set(code, f);
      }
    }
    const order = [...fk.values()].map((f) => f.ret60).sort((a, b) => a - b);
    const rsOf = (ret: number) => {
      if (!order.length) return 0;
      let lo = 0, hi = order.length; // count of values <= ret (bisect_right)
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (order[mid]! <= ret) lo = mid + 1;
        else hi = mid;
      }
      return lo / order.length;
    };
    const set = new Set<string>();
    for (const [code, f] of fk) if (qualifies(f, rsOf(f.ret60))) set.add(code);
    qual.push(set);
    thresholds.push(order.length ? order[Math.max(0, Math.ceil(0.8 * order.length) - 1)]! : 0);
    if (k === 0) {
      featsNow = fk;
      rsNow = new Map([...fk.entries()].map(([c, f]) => [c, rsOf(f.ret60)]));
    }
  }
  const cands = new Map<string, number>();
  for (let k = 0; k < LOOKBACK; k++) for (const c of qual[k]!) cands.set(c, k);

  let asof = "";
  for (const { rows } of by.values()) {
    const d = rows[rows.length - 1]!.date;
    if (d > asof) asof = d;
  }

  const items: ScanItem[] = [];
  for (const [code, k] of cands) {
    const rec = by.get(code)!;
    const f = featsNow.get(code);
    if (!f) continue;
    items.push({
      code,
      name: rec.info.name,
      marketLabel: rec.info.market === "TWSE" ? "上市" : "上櫃",
      close: f.close,
      ret60: f.ret60,
      rs: rsNow.get(code) ?? 0,
      bias: f.bias,
      fromHigh: f.fromHigh,
      rsi: f.rsi,
      vr: f.vr,
      stop: entryStop(f.close, f.atr),
      qualifiedToday: qual[0]!.has(code),
      entry: entryStatus(rec.rows, k, weak),
      spark: rec.rows.slice(-40).map((b) => Math.round(b.c * 100) / 100),
    });
  }
  items.sort((a, b) => VERDICT_ORDER[a.entry.verdict] - VERDICT_ORDER[b.entry.verdict] || b.ret60 - a.ret60);
  return {
    asof,
    marketWeak: weak,
    twiiClose: twii?.close ?? null,
    twiiMa60: twii?.ma60 ?? null,
    universeSize: by.size,
    qualifiedToday: qual[0]?.size ?? 0,
    rsThresholds: thresholds,
    items,
  };
}
