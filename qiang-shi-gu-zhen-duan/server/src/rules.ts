// Position rules ported from the user's own system
// (~/workspace/newstock/stockdiag: rules.py, heat.py, reentry.py,
// indicators.py, sizing.py, config.json). The exit style is "wide", the
// only style left in that system: initial stop = cost - clamp(3xATR/cost,
// 5%, 15%); from a peak gain of 6% the stop locks at cost +4%; from 8% it
// moves to breakeven and trails peak - 3xATR; from 10% it also locks half
// the peak gain. The stop only ever moves up. Fees: 0.1425% x discount;
// sell tax 0.3%. Nothing here is a new rule.

import { atrAt, rsiAt, tick, type Bar } from "./market";

export interface Cfg {
  feeRate: number;
  feeDiscount: number;
  taxRate: number;
  riskPerTrade: number;
  maxPositionPct: number;
  stopMinPct: number;
  stopMaxPct: number;
}

export const DEFAULT_CFG: Cfg = {
  feeRate: 0.001425,
  feeDiscount: 1.0,
  taxRate: 0.003,
  riskPerTrade: 0.01,
  maxPositionPct: 0.25,
  stopMinPct: 0.05,
  stopMaxPct: 0.1,
};

// wide style constants (rules.STYLES["wide"])
const WIDE = { be: 0.08, lock: 0.1, chandGain: 0.08, chandK: 3.0, k: 3.0, cap: 0.15, floors: [[0.06, 0.04]] as [number, number][] };
export const RULES_VERSION = 5;

const sellRate = (cfg: Cfg) => cfg.feeRate * cfg.feeDiscount + cfg.taxRate;

export function breakeven(cost: number, cfg: Cfg): number {
  const fee = cfg.feeRate * cfg.feeDiscount;
  return (cost * (1 + fee)) / (1 - sellRate(cfg));
}

export function netPnl(cost: number, price: number, shares: number, cfg: Cfg): { pnl: number; pct: number } {
  const fee = cfg.feeRate * cfg.feeDiscount;
  const paid = cost * shares * (1 + fee);
  const got = price * shares * (1 - sellRate(cfg));
  return { pnl: got - paid, pct: (got - paid) / paid };
}

/** Distance of the first stop below cost: k x ATR / cost inside [min, cap]. */
export function initialRisk(atr: number, cost: number, k = WIDE.k, cap = WIDE.cap, min = DEFAULT_CFG.stopMinPct): number {
  return Math.min(Math.max((k * atr) / cost, min), cap);
}

export function tierName(peakGain: number): string {
  if (peakGain >= WIDE.lock) return "獲利≥10%：鎖住一半獲利 + ATR 3 倍移動停利";
  if (peakGain >= WIDE.be) return "獲利≥8%：保本 + ATR 3 倍移動停利";
  for (const [g, f] of WIDE.floors) {
    if (peakGain >= g) return `獲利≥${(g * 100).toFixed(0)}%：賣出價鎖在成本 +${(f * 100).toFixed(1)}%`;
  }
  return `初始停損：成本 −5%~−${(WIDE.cap * 100).toFixed(0)}%（${WIDE.k}×ATR）`;
}

function atrLast(rows: Bar[]): number {
  return atrAt(rows, rows.length - 1);
}

/** One daily step of the ratchet; `rows` ends at the day being evaluated. */
export function trailStep(
  rows: Bar[],
  cost: number,
  cfg: Cfg,
  peak: number | null,
  stop: number | null,
): { stop: number; peak: number; tier: string } {
  const close = rows[rows.length - 1]!.c;
  const pk = peak === null ? close : Math.max(peak, close);
  const atr = atrLast(rows);
  let cand = cost * (1 - initialRisk(atr, cost));
  const pg = pk / cost - 1;
  if (pg >= WIDE.be) cand = Math.max(cand, breakeven(cost, cfg));
  if (pg >= WIDE.lock) cand = Math.max(cand, cost + 0.5 * (pk - cost));
  for (const [g, f] of WIDE.floors) if (pg >= g) cand = Math.max(cand, cost * (1 + f));
  if (pg >= WIDE.chandGain) cand = Math.max(cand, pk - WIDE.chandK * atr);
  return { stop: Math.max(stop ?? 0, cand), peak: pk, tier: tierName(pg) };
}

/** Apply trailStep to every bar from `start` to the end. */
export function replay(
  rows: Bar[],
  cost: number,
  cfg: Cfg,
  start: number,
  peak: number | null = null,
  stop: number | null = null,
): { stop: number; peak: number; tier: string } {
  let tier = tierName(peak === null ? 0 : peak / cost - 1);
  let pk = peak;
  let st = stop;
  for (let i = Math.max(start, 14); i < rows.length; i++) {
    const r = trailStep(rows.slice(Math.max(0, i - 45), i + 1), cost, cfg, pk, st);
    st = r.stop;
    pk = r.peak;
    tier = r.tier;
  }
  if (st === null || pk === null) {
    const r = trailStep(rows.slice(-46), cost, cfg, pk, st);
    return r;
  }
  return { stop: st, peak: pk, tier };
}

// ---------------------------------------------------------------- indicators

export function smaLast(rows: Bar[], n: number): number {
  const win = rows.slice(-n);
  return win.reduce((a, r) => a + r.c, 0) / Math.min(n, rows.length);
}

export function volRatio(rows: Bar[]): number {
  const s = rows.slice(-5).reduce((a, r) => a + r.vol, 0) / 5;
  const lg = rows.slice(-20).reduce((a, r) => a + r.vol, 0) / Math.min(20, rows.length);
  return lg ? s / lg : 0;
}

export function upStreak(rows: Bar[]): number {
  let n = 0;
  for (let i = rows.length - 1; i > 0; i--) {
    if (rows[i]!.c > rows[i - 1]!.c) n++;
    else break;
  }
  return n;
}

export function limitUp(prevClose: number): number {
  const t = tick(prevClose * 1.1);
  return Math.floor(Math.round((prevClose * 1.1) / t * 1e6) / 1e6) * t;
}

export function limitDown(prevClose: number): number {
  const t = tick(prevClose * 0.9);
  return Math.ceil(Math.round((prevClose * 0.9) / t * 1e6) / 1e6) * t;
}

export function isUpperShadow(last: Bar, prev: Bar): boolean {
  const rng = last.h - last.l;
  return rng > 0 && (last.h - last.c) / rng > 0.5 && rng / prev.c > 0.04;
}

// ---------------------------------------------------------------- chips / margin shapes (lots)

export interface ChipDay {
  date: string;
  foreign: number;
  trust: number;
  total: number;
}

export interface MarginDay {
  date: string;
  fin: number;
  finChg: number;
  short: number;
  shortChg: number;
  lim: number | null;
}

export interface NewsItem {
  date: string; // YYYY-MM-DD
  title: string;
  source: string;
  link: string;
}

// ---------------------------------------------------------------- diagnosis (rules.diagnose)

export interface PositionDiag {
  close: number;
  date: string;
  gain: number;
  pnl: number;
  pnlPct: number;
  value: number;
  status: string;
  why: string;
  stopGap: number;
  ma5: number;
  ma10: number;
  ma20: number;
  rsi: number;
  bias20: number;
  volRatio: number;
  atr: number;
  heatTags: string[];
  limitDown: number;
  chipF5: number;
  chipT5: number;
  chipA5: number;
  chipNote: string[];
  riskNote: string[];
}

const pct1 = (x: number) => `${(x * 100).toFixed(1)}%`;
const gnum = (x: number) => String(Math.round(x * 100) / 100);

export function diagnosePosition(
  rows: Bar[],
  chips: ChipDay[],
  cost: number,
  lots: number,
  cfg: Cfg,
  stop: number,
  peak: number,
): PositionDiag {
  const last = rows[rows.length - 1]!;
  const prev = rows[rows.length - 2]!;
  const close = last.c;
  const shares = lots * 1000;
  const gain = close / cost - 1;
  const { pnl, pct } = netPnl(cost, close, shares, cfg);
  const ma5 = smaLast(rows, 5);
  const ma10 = smaLast(rows, 10);
  const ma20 = smaLast(rows, 20);
  const r = rsiAt(rows, rows.length - 1);
  const bias20 = close / ma20 - 1;
  const vr = volRatio(rows);
  const streak = upStreak(rows);
  const lu = limitUp(prev.c);
  const ld = limitDown(close);
  const upperShadow = isUpperShadow(last, prev);

  const heatTags: string[] = [];
  if (r >= 75) heatTags.push(`RSI ${r.toFixed(0)} 偏高`);
  if (bias20 >= 0.15) heatTags.push(`距20日線 +${pct1(bias20)}`);
  if (vr >= 2) heatTags.push(`5日均量為20日均量 ${vr.toFixed(1)} 倍`);
  if (streak >= 5) heatTags.push(`連漲 ${streak} 天`);
  if (close >= lu) heatTags.push("漲停收盤");
  if (upperShadow) heatTags.push("長上影線（留意賣壓）");

  const chips5 = chips.slice(-5);
  const f5 = chips5.reduce((a, c) => a + c.foreign, 0);
  const t5 = chips5.reduce((a, c) => a + c.trust, 0);
  const a5 = chips5.reduce((a, c) => a + c.total, 0);
  let sellDays = 0;
  for (let i = chips.length - 1; i >= 0; i--) {
    if (chips[i]!.total < 0) sellDays++;
    else break;
  }
  const chipNote: string[] = [];
  if (sellDays >= 3) chipNote.push(`三大法人連賣 ${sellDays} 天`);
  if (t5 < 0) chipNote.push(`投信 5 日淨賣 ${Math.abs(t5).toFixed(0)} 張`);
  if (!chips.length) chipNote.push("法人資料尚未取得");

  let status: string;
  let why: string;
  if (close <= stop) {
    if (stop < cost) {
      status = "出場";
      why = `虧損 ${pct1(Math.abs(gain))}，收盤 ${gnum(close)} 已跌破停損價 ${stop.toFixed(2)}（成本 −${pct1(1 - stop / cost)}）`;
    } else if (gain < 0) {
      status = "出場";
      why = `收盤 ${gnum(close)} 已跌破防守價 ${stop.toFixed(2)}（成本 +${pct1(stop / cost - 1)}，買進後最高收盤 ${gnum(peak)}），目前虧損 ${pct1(Math.abs(gain))}`;
    } else {
      status = "出場";
      why = `收盤 ${gnum(close)} 已跌破防守價 ${stop.toFixed(2)}（買進後最高收盤 ${gnum(peak)}）`;
    }
  } else if (gain <= -cfg.stopMinPct) {
    status = "續抱";
    why = `虧損 ${pct1(Math.abs(gain))}，但尚未跌破停損價 ${stop.toFixed(2)}（成本 −${pct1(1 - stop / cost)}）；跌破才出場`;
  } else {
    status = "續抱";
    why = "未觸發出場條件，依防守價管理";
  }

  const riskNote: string[] = [];
  if (gain <= -cfg.stopMinPct) riskNote.push(`虧損已超過 ${pct1(cfg.stopMinPct)}`);
  if (upperShadow) riskNote.push("長上影線，留意賣壓");
  if (sellDays >= 3 && close < ma5) riskNote.push("法人連賣且跌破 5 日線");

  return {
    close,
    date: last.date,
    gain,
    pnl,
    pnlPct: pct,
    value: close * shares,
    status,
    why,
    stopGap: close / stop - 1,
    ma5,
    ma10,
    ma20,
    rsi: r,
    bias20,
    volRatio: vr,
    atr: atrAt(rows, rows.length - 1),
    heatTags,
    limitDown: ld,
    chipF5: f5,
    chipT5: t5,
    chipA5: a5,
    chipNote,
    riskNote,
  };
}

// ---------------------------------------------------------------- heat (heat.py)

const POS_WORDS = ["漲停", "大漲", "利多", "創高", "創新高", "看好", "買超", "上修", "大單", "訂單", "轉盈", "搶進", "強勢", "噴出", "樂觀", "成長"];
const NEG_WORDS = ["跌停", "重挫", "利空", "賣超", "下修", "虧損", "出貨", "示警", "看壞", "衰退", "下滑", "大跌", "賣壓", "崩"];
const RISK_WORDS = ["處置", "注意股", "全額交割", "停止交易"];

const clip01 = (x: number) => Math.max(0, Math.min(1, x));
export const tempLabel = (t: number) => (t < 25 ? "偏冷" : t < 45 ? "溫和" : t < 65 ? "偏熱" : "過熱");

export interface NewsSummary {
  total: number;
  ratio: number | null;
  sentiment: string;
  risk: string[];
  counts: number[]; // per trading day, aligned with the last 20 bar dates
  headlines: NewsItem[];
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function newsSummary(items: NewsItem[], trading: string[], today: string): NewsSummary {
  const since = addDays(today, -20);
  const recent = items.filter((n) => n.date >= since);
  const perDay = new Map<string, number>();
  for (const n of recent) perDay.set(n.date, (perDay.get(n.date) ?? 0) + 1);
  const d3 = addDays(today, -3);
  let last3Sum = 0;
  let baseSum = 0;
  for (const [d, c] of perDay) {
    if (d > d3) last3Sum += c;
    else baseSum += c;
  }
  const last3 = last3Sum / 3;
  const base = baseSum / 17;
  const total = recent.length;
  const ratio = total >= 5 ? last3 / Math.max(base, 0.3) : null;
  const week = recent.filter((n) => n.date > addDays(today, -7));
  const text = week.map((n) => n.title).join(" ");
  const count = (w: string) => text.split(w).length - 1;
  const pos = POS_WORDS.reduce((a, w) => a + count(w), 0);
  const neg = NEG_WORDS.reduce((a, w) => a + count(w), 0);
  const sentiment = pos - neg >= 3 ? "偏多" : neg - pos >= 3 ? "偏空" : "中性";
  const buckets = new Map<string, number>(trading.map((t) => [t, 0]));
  for (const n of recent) {
    let b = trading[trading.length - 1]!;
    for (const t of trading) {
      if (t >= n.date) {
        b = t;
        break;
      }
    }
    buckets.set(b, (buckets.get(b) ?? 0) + 1);
  }
  return {
    total,
    ratio,
    sentiment,
    risk: RISK_WORDS.filter((k) => text.includes(k)),
    counts: trading.map((t) => buckets.get(t) ?? 0),
    headlines: recent.slice(0, 5),
  };
}

export interface TempPart {
  name: string;
  score: number;
  text: string;
}

export interface MarginSummary {
  fin: number;
  finChg5: number;
  finPct5: number;
  short: number;
  shortChg5: number;
  shortRatio: number;
  finUse: number | null;
}

export function temperature(
  diag: { rsi: number; bias20: number; volRatio: number; chipF5: number; chipT5: number },
  rows: Bar[],
  margins: MarginDay[],
  newsItems: NewsItem[] | null,
): { temp: number; label: string; parts: TempPart[]; margin: MarginSummary | null; news: NewsSummary | null; warnTags: string[]; goodTags: string[] } {
  const close = rows[rows.length - 1]!.c;
  const trading = rows.slice(-20).map((r) => r.date);
  const parts: TempPart[] = [
    { name: "RSI", score: clip01((diag.rsi - 40) / 40), text: `RSI ${diag.rsi.toFixed(0)}` },
    { name: "乖離月線", score: clip01(diag.bias20 / 0.25), text: `距月線 ${diag.bias20 >= 0 ? "+" : ""}${pct1(diag.bias20)}` },
    { name: "量能", score: clip01((diag.volRatio - 1) / 2), text: `量比 ${diag.volRatio.toFixed(1)}` },
    { name: "連漲", score: clip01(upStreak(rows) / 7), text: `連漲 ${upStreak(rows)} 天` },
  ];
  const warnTags: string[] = [];
  const goodTags: string[] = [];
  const close5 = rows.length >= 6 ? rows[rows.length - 6]!.c : rows[0]!.c;

  let mg: MarginSummary | null = null;
  if (margins.length >= 3) {
    const last5 = margins.slice(-5);
    const chg = last5.reduce((a, m) => a + m.finChg, 0);
    const baseBal = margins[margins.length - 1]!.fin - chg;
    const pct = baseBal > 0 ? chg / baseBal : 0;
    const lastM = margins[margins.length - 1]!;
    const ratio = lastM.fin > 0 ? lastM.short / lastM.fin : 0;
    mg = {
      fin: lastM.fin,
      finChg5: chg,
      finPct5: pct,
      short: lastM.short,
      shortChg5: last5.reduce((a, m) => a + m.shortChg, 0),
      shortRatio: ratio,
      finUse: lastM.lim ? lastM.fin / lastM.lim : null,
    };
    parts.push({ name: "融資", score: clip01(pct / 0.2), text: `融資 5 日 ${pct >= 0 ? "+" : ""}${pct1(pct)}` });
    if (pct >= 0.1 && close > close5) warnTags.push(`融資 5 日增 ${pct1(pct)}，股價上漲，散戶追價升溫`);
    if (pct <= -0.05 && close > close5) goodTags.push(`融資退場 ${pct1(Math.abs(pct))} 但股價仍漲，籌碼較乾淨`);
    if (ratio >= 0.15) warnTags.push(`券資比 ${pct1(ratio)}，空方部位大，易有軋空與劇烈波動`);
  }

  if (diag.chipF5 > 0 && diag.chipT5 > 0) goodTags.push("外資與投信近 5 日同步買超");

  let ns: NewsSummary | null = null;
  if (newsItems !== null) {
    ns = newsSummary(newsItems, trading, rows[rows.length - 1]!.date);
    if (ns.ratio !== null) {
      parts.push({ name: "新聞", score: clip01((ns.ratio - 1) / 4), text: `新聞量 ${ns.ratio.toFixed(1)} 倍` });
      if (ns.ratio >= 3) warnTags.push(`近 3 日新聞量約為平時 ${ns.ratio.toFixed(1)} 倍，題材升溫`);
    }
    if (ns.risk.length) warnTags.push(`近期新聞提到：${ns.risk.join("、")}`);
  }

  const temp = Math.round((100 * parts.reduce((a, p) => a + p.score, 0)) / parts.length);
  return { temp, label: tempLabel(temp), parts, margin: mg, news: ns, warnTags, goodTags };
}

/** Flow panel rows for the chips tab (heat.analyze's flow panels). */
export function flowRows(
  rows: Bar[],
  chips: ChipDay[],
  margins: MarginDay[],
  news: NewsSummary | null,
): { dates: string[]; price: (number | null)[]; rows: { key: string; label: string; unit: string; kind: string; values: (number | null)[] }[] } {
  const trading = rows.slice(-20).map((r) => r.date);
  const byC = new Map(chips.map((c) => [c.date, c]));
  const byM = new Map(margins.map((m) => [m.date, m]));
  const colC = (pick: (c: ChipDay) => number) => trading.map((t) => (byC.has(t) ? pick(byC.get(t)!) : null));
  const colM = (pick: (m: MarginDay) => number) => trading.map((t) => (byM.has(t) ? pick(byM.get(t)!) : null));
  const dealer = trading.map((t) => {
    const c = byC.get(t);
    return c ? Math.round((c.total - c.foreign - c.trust) * 1000) / 1000 : null;
  });
  const out: { key: string; label: string; unit: string; kind: string; values: (number | null)[] }[] = [
    { key: "total", label: "三大法人合計", unit: "張", kind: "flow", values: colC((c) => c.total) },
    { key: "foreign", label: "外資", unit: "張", kind: "flow", values: colC((c) => c.foreign) },
    { key: "trust", label: "投信", unit: "張", kind: "flow", values: colC((c) => c.trust) },
    { key: "dealer", label: "自營商", unit: "張", kind: "flow", values: dealer },
    { key: "fin", label: "融資增減", unit: "張", kind: "margin", values: colM((m) => m.finChg) },
    { key: "fin_bal", label: "融資餘額", unit: "張", kind: "level", values: colM((m) => m.fin) },
    { key: "short", label: "融券增減", unit: "張", kind: "margin", values: colM((m) => m.shortChg) },
    { key: "short_bal", label: "融券餘額", unit: "張", kind: "level", values: colM((m) => m.short) },
  ];
  if (news) out.push({ key: "news", label: "新聞篇數", unit: "篇", kind: "count", values: news.counts });
  const closes = new Map(rows.map((r) => [r.date, r.c]));
  return { dates: trading, price: trading.map((t) => closes.get(t) ?? null), rows: out };
}

// ---------------------------------------------------------------- re-entry watch (reentry.py)

export const REENTRY_WINDOW = 20;
export const REENTRY_LOW_PRICE = 25;

function breakoutAtJ(rows: Bar[], j: number): boolean {
  let v20 = 0;
  for (let x = j - 19; x <= j; x++) v20 += rows[x]!.vol;
  v20 /= 20;
  if (v20 <= 0) return false;
  let hi = -Infinity;
  for (let x = j - 10; x <= j - 1; x++) hi = Math.max(hi, rows[x]!.h);
  return rows[j]!.c > hi && rows[j]!.vol >= 1.2 * v20;
}

export interface ReentryStatus {
  state: "signal" | "watching" | "expired";
  close: number;
  date: string;
  need: number;
  volNeedLots: number;
  lowPrice: boolean;
  days: number;
  window: number;
  signalDate: string | null;
  signalClose: number | null;
  since: number | null;
}

export function reentryStatus(
  item: { exitPrice: number; exitDate: string },
  rows: Bar[],
  factor = 1,
): ReentryStatus {
  void item.exitPrice;
  void factor;
  let start = rows.findIndex((r) => r.date > item.exitDate);
  if (start === -1) start = rows.length;
  const last = rows[rows.length - 1]!;
  const need = Math.round(Math.max(...rows.slice(-10).map((r) => r.h)) * 100) / 100;
  const volNeed = (1.2 * rows.slice(-20).reduce((a, r) => a + r.vol, 0)) / 20;
  const base = {
    close: last.c,
    date: last.date,
    need,
    volNeedLots: Math.round(volNeed / 1000),
    lowPrice: last.c <= REENTRY_LOW_PRICE,
    days: Math.max(0, rows.length - start),
    window: REENTRY_WINDOW,
  };
  for (let j = Math.max(start, 20); j < Math.min(start + REENTRY_WINDOW, rows.length); j++) {
    if (breakoutAtJ(rows, j)) {
      return {
        ...base,
        state: "signal",
        signalDate: rows[j]!.date,
        signalClose: rows[j]!.c,
        since: last.c / rows[j]!.c - 1,
      };
    }
  }
  return {
    ...base,
    state: rows.length - start >= REENTRY_WINDOW ? "expired" : "watching",
    signalDate: null,
    signalClose: null,
    since: null,
  };
}

// ---------------------------------------------------------------- trend text (service._trend)

export function trendText(close: number, ma5: number, ma20: number): string {
  if (close > ma20 && ma5 > ma20) return "多頭：站上月線，5 日線在月線之上";
  if (close > ma20) return "偏多：站上月線";
  if (close < ma20 && ma5 < ma20) return "偏空：跌破月線";
  return "盤整";
}
