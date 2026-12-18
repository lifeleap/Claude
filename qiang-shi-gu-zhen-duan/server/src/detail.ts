// Detail-page data layer, ported from the user's own system
// (~/workspace/newstock/stockdiag/data.py, fundamentals.py, valuation.py).
// Every fetcher degrades independently: a failed day file or source yields
// an empty result for that block only, never an exception that would take
// down the whole diagnosis. Exchange hosts are throttled to one request
// per ~1.2s per host, as in the original. All data comes from the public
// free endpoints listed in DATA-PLAN.md; nothing is estimated or invented.

import type { Bar } from "./market";
import type { ChipDay, MarginDay, NewsItem } from "./rules";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

// ---------------------------------------------------------------- fetch core

const hostLast = new Map<string, number>();
const GAP_MS = 1200;

/** Per-host throttle queues with a priority lane. The 1.2 s politeness gap
 * per host is unchanged, but requests on the interactive overview's
 * critical path (ex-dividend tables, monthly bar files) jump ahead of
 * background work (the 10-minute prewarm's chips / margin / valuation
 * files). Measured 2026-12-01: with one FIFO chain a cold overview queued
 * behind whatever the prewarm had in flight on the same host. */
const hostQueues = new Map<string, { hi: (() => void)[]; lo: (() => void)[]; running: boolean }>();

async function pumpHost(host: string, q: { hi: (() => void)[]; lo: (() => void)[]; running: boolean }): Promise<void> {
  q.running = true;
  try {
    while (q.hi.length || q.lo.length) {
      const wait = GAP_MS - (Date.now() - (hostLast.get(host) ?? 0));
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      // Picked after the wait so a priority request that arrived meanwhile goes first.
      const w = q.hi.shift() ?? q.lo.shift();
      hostLast.set(host, Date.now());
      w?.();
    }
  } finally {
    q.running = false;
  }
}

function throttle(host: string, priority = false): Promise<void> {
  if (!/(twse\.com\.tw|tpex\.org\.tw|tdcc\.com\.tw)$/.test(host)) return Promise.resolve();
  let q = hostQueues.get(host);
  if (!q) {
    q = { hi: [], lo: [], running: false };
    hostQueues.set(host, q);
  }
  const qq = q;
  return new Promise<void>((resolve) => {
    (priority ? qq.hi : qq.lo).push(resolve);
    if (!qq.running) void pumpHost(host, qq);
  });
}

export async function fetchRaw(
  url: string,
  opts: { text?: boolean; timeoutMs?: number; priority?: boolean; attempts?: number; retryGapMs?: number } = {},
): Promise<unknown> {
  const host = new URL(url).hostname;
  const attempts = opts.attempts ?? 3;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      await throttle(host, opts.priority ?? false);
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "application/json, text/html, */*" },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 40_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = await res.text();
      return opts.text ? raw : (JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown);
    } catch (e) {
      lastErr = e;
      if (attempt < attempts - 1) await new Promise((r) => setTimeout(r, opts.retryGapMs ?? 3000));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`fetch failed: ${url}`);
}

export function pnum(v: unknown): number | null {
  if (v == null) return null;
  const n = parseFloat(String(v).replace(/,/g, "").replace(/\+/g, "").trim());
  return Number.isFinite(n) ? n : null;
}

const num0 = (v: unknown): number => pnum(v) ?? 0;

function rocToIso(s: string): string | null {
  const m = String(s).trim().match(/^(\d+)[\/年](\d+)[\/月](\d+)日?$/);
  if (!m) return null;
  const y = Number(m[1]) + 1911;
  return `${y}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
}

function anyDateToIso(s: unknown): string | null {
  const str = String(s ?? "").trim();
  const roc = rocToIso(str);
  if (roc) return roc;
  if (/^\d{7}$/.test(str)) {
    return `${Number(str.slice(0, 3)) + 1911}-${str.slice(3, 5)}-${str.slice(5, 7)}`;
  }
  if (/^\d{4}\/\d{2}\/\d{2}$/.test(str)) return str.replace(/\//g, "-");
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  return null;
}

// Simple TTL memo for whole payloads, with in-flight de-duplication:
// concurrent callers for the same key share one Promise. Without it the
// overview's parallel `fetchHistory` + `adjustEvents` (fetchHistory calls
// adjustEvents itself) fetched all 8 ex-dividend tables twice through the
// 1.2 s host throttle — measured ~18 s of a cold overview. Rejections are
// not cached (same as before).
const memoInflight = new WeakMap<object, Map<string, Promise<unknown>>>();
function memo<T>(
  store: Map<string, { at: number; v: T }>,
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  keep: (v: T) => boolean = () => true,
): Promise<T> {
  const hit = store.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.v);
  let fl = memoInflight.get(store);
  if (!fl) {
    fl = new Map();
    memoInflight.set(store, fl);
  }
  const running = fl.get(key) as Promise<T> | undefined;
  if (running) return running;
  const inflight = fl;
  const p = fn()
    .then((v) => {
      if (keep(v)) store.set(key, { at: Date.now(), v });
      return v;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

// ---------------------------------------------------------------- deferred persistence
// Shared files fetched by work that may outlive the request that started it
// (a budget-bounded tab call keeps loading in the background) are NOT
// written to the DB from that background work: the per-invocation DB
// handle is only used while a request is live. They are queued here and
// written by the next request that hands in a store (flushPendingWrites).
const pendingWrites = new Map<string, { asof: string; payload: string }>();

function persistLater(key: string, asof: string, payload: string): void {
  pendingWrites.set(key, { asof, payload });
}

export async function flushPendingWrites(store: KvStore | undefined): Promise<void> {
  if (!store || !pendingWrites.size) return;
  const items = [...pendingWrites.entries()];
  pendingWrites.clear();
  for (const [k, v] of items) await Promise.resolve(store.set(k, v.asof, v.payload)).catch(() => undefined);
}

/** Resolve each promise, or `undefined` for the ones still running at `deadline`. */
async function settleBy<T>(ps: Promise<T>[], deadline: number): Promise<(T | undefined)[]> {
  const out: (T | undefined)[] = new Array(ps.length).fill(undefined);
  const all = Promise.all(ps.map((p, i) => p.then((v) => void (out[i] = v), () => undefined)));
  // Always yield at least once (setTimeout 0), so promises that are already
  // settled count as settled even when the deadline has passed.
  const wait = Math.max(0, deadline - Date.now());
  await Promise.race([all, new Promise((r) => setTimeout(r, wait))]);
  return out;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}

/** Requests codes are 4 digits; persisted market-wide day maps keep only those. */
const CODE4 = /^\d{4}$/;

async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<(R | null)[]> {
  const out: (R | null)[] = new Array(items.length).fill(null) as (R | null)[];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      try {
        out[idx] = await fn(items[idx]!);
      } catch {
        out[idx] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

// ---------------------------------------------------------------- bars + dividend adjustment

export interface AdjBar extends Bar {
  rawC: number;
}

interface AdjEvent {
  date: string;
  factor: number;
}

const ADJ_SOURCES: Record<string, string> = {
  twse_ex: "https://www.twse.com.tw/rwd/zh/exRight/TWT49U?startDate={a}&endDate={b}&response=json",
  twse_cut: "https://www.twse.com.tw/rwd/zh/reducation/TWTAUU?startDate={a}&endDate={b}&response=json",
  tpex_ex: "https://www.tpex.org.tw/www/zh-tw/bulletin/exDailyQ?startDate={a2}&endDate={b2}&response=json",
  tpex_cut: "https://www.tpex.org.tw/www/zh-tw/bulletin/revivt?startDate={a2}&endDate={b2}&response=json",
};

/** Minimal key/value persistence the actions layer hands in (backed by the
 * `diag_cache` table). Passed per call because the DB accessor is
 * per-invocation; detail.ts itself stays DB-free. */
export interface KvStore {
  get(key: string): Promise<{ asof: string; payload: string } | null>;
  set(key: string, asof: string, payload: string): Promise<unknown>;
}

/** One exchange ex-dividend / capital-reduction table, pre-parsed for ALL
 * codes of the market ([code, isoDate, factor] — the exact filter the
 * per-code loop used to apply), so one fetch serves every stock. */
type AdjTableEntry = { stamp: string; fetchedAt: number; through: string; ev: [string, string, number][] };

const adjTableCache = new Map<string, AdjTableEntry>(); // newest known copy (valid or not)
const adjTableInflight = new Map<string, Promise<AdjTableEntry | null>>();

/** How long an overview waits for a table refresh when an older copy
 * exists. TPEx answered the same 1 KB request in 1.2–5.5 s and the
 * full-year table in 2–25 s (timeouts included) on 2026-12-01, so an
 * unbounded wait cannot meet the 10 s target. */
const ADJ_WAIT_MS = 4500;

/** Event / bar arrays computed from a not-yet-refreshed table. Never
 * cached (in memory or as an `ov:` row), so the next open recomputes. */
const provisionalSet = new WeakSet<object>();
export function isProvisional(x: object): boolean {
  return provisionalSet.has(x);
}

function parseAdjRows(rows: unknown[]): [string, string, number][] {
  const out: [string, string, number][] = [];
  for (const r of rows as unknown[][]) {
    try {
      const code = String(r[1]).trim();
      const prev = pnum(r[3]);
      const ref = pnum(r[4]);
      if (!prev || !ref) continue;
      const f = ref / prev;
      if (f < 0.2 || f > 5) continue;
      const d = anyDateToIso(r[0]);
      if (d) out.push([code, d, f]);
    } catch {
      continue;
    }
  }
  return out;
}

/** A past year's table is final once it was fetched through Dec 31; the
 * current year's table is good for one close day, and only if it was
 * fetched after that day's 14:00 close (so a same-day ex-right is in it). */
function adjEntryValid(e: AdjTableEntry, year: number): boolean {
  if (year < new Date().getFullYear()) return e.through >= `${year}-12-31`;
  return e.stamp === lastCloseDay() && e.fetchedAt >= taipeiCloseMs(e.stamp);
}

function ymd(d: Date): [string, string, string] {
  return [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")];
}

/** One table fetch for [startIso, endIso]. null = unusable answer. */
async function fetchAdjRange(kind: string, startIso: string, endIso: string): Promise<[string, string, number][] | null> {
  const [ay, am, ad] = startIso.split("-");
  const [by, bm, bd] = endIso.split("-");
  const url = ADJ_SOURCES[kind]!
    .replace("{a}", `${ay}${am}${ad}`)
    .replace("{b}", `${by}${bm}${bd}`)
    .replace("{a2}", `${ay}/${am}/${ad}`)
    .replace("{b2}", `${by}/${bm}/${bd}`);
  const j = (await fetchRaw(url, { priority: true, timeoutMs: 20_000, attempts: 2, retryGapMs: 1000 })) as {
    stat?: string;
    data?: unknown[];
    tables?: { data?: unknown[] }[];
  };
  const stat = String(j.stat ?? "");
  if (stat.toLowerCase() === "ok") return parseAdjRows(j.data ?? j.tables?.[0]?.data ?? []);
  // TWSE answers an empty date range with a non-OK stat; for a short
  // incremental window that is a real "no events", not a failure.
  if (stat.includes("沒有符合條件")) return [];
  return null;
}

function refreshAdjTable(kind: string, year: number, store: KvStore | undefined, base: AdjTableEntry | null): Promise<AdjTableEntry | null> {
  const key = `${kind}|${year}`;
  let p = adjTableInflight.get(key);
  if (p) return p;
  p = (async (): Promise<AdjTableEntry | null> => {
    const now = new Date();
    const bDate = new Date(Math.min(new Date(year, 11, 31).getTime(), now.getTime()));
    const [by, bm, bd] = ymd(bDate);
    const endIso = `${by}-${bm}-${bd}`;
    const yearStart = `${year}-01-01`;
    const stamp = lastCloseDay();
    const fetchedAt = Date.now();
    let ev: [string, string, number][] | null = null;
    // Incremental: an older copy only needs the days since it was taken
    // (one week of overlap; rows in the window are replaced, not merged).
    if (base && base.through >= yearStart && daysBetween(base.through, endIso) <= 40) {
      const from = new Date(Date.parse(`${base.through}T00:00:00Z`) - 7 * 86400000).toISOString().slice(0, 10);
      const startIso = from < yearStart ? yearStart : from;
      try {
        const delta = await fetchAdjRange(kind, startIso, endIso);
        if (delta) ev = base.ev.filter((x) => x[1] < startIso).concat(delta);
      } catch {
        ev = null;
      }
    }
    if (!ev) ev = await fetchAdjRange(kind, yearStart, endIso);
    if (!ev) return null;
    const e: AdjTableEntry = { stamp, fetchedAt, through: endIso, ev };
    adjTableCache.set(key, e);
    if (store) await store.set(`adjtbl:${kind}:${year}`, stamp, JSON.stringify(e)).catch(() => undefined);
    return e;
  })().finally(() => adjTableInflight.delete(key));
  adjTableInflight.set(key, p);
  return p;
}

async function adjTable(
  kind: string,
  year: number,
  store?: KvStore,
  wait = false,
): Promise<{ ev: [string, string, number][]; provisional: boolean }> {
  const key = `${kind}|${year}`;
  let base = adjTableCache.get(key) ?? null;
  if (base && adjEntryValid(base, year)) return { ev: base.ev, provisional: false };
  // Persistent copy: the tables are market-wide, so one fetch per close
  // day (or once ever, for past years) serves every stock's diagnosis.
  if (store) {
    try {
      const hit = await store.get(`adjtbl:${kind}:${year}`);
      if (hit) {
        const e = JSON.parse(hit.payload) as AdjTableEntry;
        if (Array.isArray(e.ev) && (!base || e.fetchedAt > base.fetchedAt)) {
          base = e;
          adjTableCache.set(key, e);
        }
      }
    } catch {
      // fall through to a fetch
    }
  }
  if (base && adjEntryValid(base, year)) return { ev: base.ev, provisional: false };
  const p = refreshAdjTable(kind, year, store, base);
  if (!base || wait) {
    // Nothing to fall back on (or the caller must not get provisional data) (first run ever): wait. A non-OK answer used
    // to read as "no events"; it still does, but is not cached.
    const e = await p;
    return e ? { ev: e.ev, provisional: false } : { ev: [], provisional: true };
  }
  // Bounded wait; on timeout serve the previous copy (provisional) and let
  // the refresh finish in the background for the next open.
  p.catch(() => undefined);
  const e = await Promise.race([
    p.catch(() => null),
    new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ADJ_WAIT_MS)),
  ]);
  if (e && e !== "timeout") return { ev: e.ev, provisional: false };
  return { ev: base.ev, provisional: true };
}

const adjEventsCache = new Map<string, AdjEvent[]>();
const adjEventsInflight = new Map<string, Promise<AdjEvent[]>>();

export function adjustEvents(code: string, market: "TWSE" | "TPEX", store?: KvStore, wait = false): Promise<AdjEvent[]> {
  // Keyed by close day, so a new day's table refresh is picked up; within
  // one close day the tables do not change. In-flight calls are shared
  // (a `wait` caller does not join a bounded one).
  const key = `${code}|${lastCloseDay()}${wait ? "|w" : ""}`;
  const done = adjEventsCache.get(`${code}|${lastCloseDay()}`);
  if (done) return Promise.resolve(done);
  const hit = adjEventsCache.get(key);
  if (hit) return Promise.resolve(hit);
  const running = adjEventsInflight.get(key);
  if (running) return running;
  const p = (async () => {
    const kinds = market === "TWSE" ? ["twse_ex", "twse_cut"] : ["tpex_ex", "tpex_cut"];
    const year = new Date().getFullYear();
    const tasks: [string, number][] = [];
    for (const k of kinds) for (let y = year - 3; y <= year; y++) tasks.push([k, y]);
    // All 8 at once: the per-host priority queue does the pacing, and past
    // years are normally served from the persistent copy without a fetch.
    const tables = await pool(tasks, tasks.length, ([k, y]) => adjTable(k, y, store, wait));
    let provisional = false;
    const out: AdjEvent[] = [];
    tasks.forEach((_t, i) => {
      const t = tables[i];
      if (!t) {
        provisional = true; // fetch failed: table skipped, as before, but not cached
        return;
      }
      if (t.provisional) provisional = true;
      for (const [c, d, f] of t.ev) if (c === code) out.push({ date: d, factor: f });
    });
    const seen = new Set<string>();
    const res = out
      .filter((e) => (seen.has(`${e.date}|${e.factor}`) ? false : (seen.add(`${e.date}|${e.factor}`), true)))
      .sort((a, b) => (a.date < b.date ? -1 : 1));
    if (provisional) provisionalSet.add(res);
    else {
      if (adjEventsCache.size > 5000) adjEventsCache.clear();
      adjEventsCache.set(`${code}|${lastCloseDay()}`, res);
    }
    return res;
  })().finally(() => adjEventsInflight.delete(key));
  adjEventsInflight.set(key, p);
  return p;
}

/** Product of the factors of all events strictly after `day` (ISO string). */
export function factorAfter(events: AdjEvent[], day: string): number {
  let f = 1;
  for (const e of events) if (e.date > day) f *= e.factor;
  return f;
}

function adjust(rows: Bar[], events: AdjEvent[]): AdjBar[] {
  const evs = [...events].sort((a, b) => (a.date < b.date ? -1 : 1));
  const out: AdjBar[] = [];
  let k = evs.length - 1;
  let f = 1;
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    while (k >= 0 && evs[k]!.date > r.date) {
      f *= evs[k]!.factor;
      k--;
    }
    out.push({ date: r.date, o: r.o * f, h: r.h * f, l: r.l * f, c: r.c * f, vol: r.vol, rawC: r.c });
  }
  return out.reverse();
}

function taipeiToday(): { y: number; m: number; d: number; dow: number; minutes: number } {
  const t = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
  return { y: t.getFullYear(), m: t.getMonth() + 1, d: t.getDate(), dow: t.getDay(), minutes: t.getHours() * 60 + t.getMinutes() };
}

function isoOf(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function lastCloseDay(): string {
  const expected = expectedCloseDay();
  // Holiday-aware correction: if the latest market scan RAN after the
  // expected close and still found an older newest trading day, then the
  // expected day was a market holiday (or the exchange had not published);
  // the scan's asof is the real latest close. Cached payloads carry the
  // last bar date as asof, so without this every weekday holiday made all
  // cache checks (and Yahoo freshness) fail until the next real session.
  const h = scanHint;
  if (h && h.asof < expected && h.createdMs >= taipeiCloseMs(expected) && daysBetween(h.asof, expected) <= 12) {
    return h.asof;
  }
  return expected;
}

let scanHint: { asof: string; createdMs: number } | null = null;

/** Called by the actions with the newest scan row (asof + creation time). */
export function setScanHint(asof: string | null, createdMs: number | null): void {
  scanHint = asof && createdMs !== null ? { asof, createdMs } : null;
}

function taipeiCloseMs(iso: string): number {
  // 14:00 Taipei (UTC+8) on that date.
  return Date.parse(`${iso}T14:00:00+08:00`);
}

function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

/** Most recent weekday close that should exist by now (holidays ignored). */
export function expectedCloseDay(): string {
  const t = taipeiToday();
  const dt = new Date(Date.UTC(t.y, t.m - 1, t.d));
  if (t.dow === 0 || t.dow === 6 || t.minutes < 14 * 60) {
    do {
      dt.setUTCDate(dt.getUTCDate() - 1);
    } while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6);
  }
  return isoOf(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

async function yahooChart(symbol: string, range: string): Promise<Bar[]> {
  let lastErr: unknown = null;
  for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
    try {
      // Bounded: a hung Yahoo host used to cost up to 3 × 40 s per host
      // before the exchange fallback even started.
      const j = (await fetchRaw(
        `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d`,
        { timeoutMs: range === "5y" ? 30_000 : 10_000, attempts: 2, retryGapMs: 500 },
      )) as {
        chart?: {
          result?: {
            timestamp?: number[];
            meta?: { regularMarketPrice?: unknown };
            indicators?: { quote?: { open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[]; volume?: (number | null)[] }[] };
          }[];
        };
      };
      const result = j.chart?.result?.[0];
      const ts = result?.timestamp ?? [];
      const q = result?.indicators?.quote?.[0];
      if (!q) throw new Error("chart payload missing quote");
      // Same freshness fix as the scan path (market.ts): Yahoo leaves the
      // newest bar's close null for hours after the close while
      // meta.regularMarketPrice already carries the official close. Without
      // the fill, the diagnosis judged Yahoo "stale" every morning and fell
      // back to 24 throttled exchange month files (~30–50 s).
      const metaClose = result?.meta?.regularMarketPrice;
      const fill = typeof metaClose === "number" && Number.isFinite(metaClose) ? metaClose : null;
      const bars: Bar[] = [];
      for (let i = 0; i < ts.length; i++) {
        const o = q.open?.[i], h = q.high?.[i], l = q.low?.[i], v = q.volume?.[i];
        let c = q.close?.[i];
        if (c == null && i === ts.length - 1 && fill !== null && o != null && h != null && l != null) c = fill;
        if (o == null || h == null || l == null || c == null) continue;
        const date = new Date((ts[i]! + 8 * 3600) * 1000).toISOString().slice(0, 10);
        bars.push({ date, o, h, l, c, vol: v ?? 0 });
      }
      bars.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      // While the Taipei session is still open, today's bar is partial —
      // drop it so a diagnosis never treats an intraday price as a close.
      const t = taipeiToday();
      if (t.dow >= 1 && t.dow <= 5 && t.minutes < 14 * 60) {
        const today = isoOf(t.y, t.m, t.d);
        return bars.filter((b) => b.date < today);
      }
      return bars;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Yahoo Finance 沒有回傳 K 線");
}

async function exchangeMonth(code: string, market: "TWSE" | "TPEX", y: number, m: number): Promise<Bar[]> {
  const rows: Bar[] = [];
  if (market === "TWSE") {
    const j = (await fetchRaw(
      `https://www.twse.com.tw/exchangeReport/STOCK_DAY?response=json&date=${y}${String(m).padStart(2, "0")}01&stockNo=${code}`,
      { priority: true },
    )) as { stat?: string; data?: string[][] };
    if (j.stat !== "OK") return rows;
    for (const r of j.data ?? []) {
      const c = pnum(r[6]);
      const d = rocToIso(r[0] ?? "");
      if (c === null || !d) continue;
      rows.push({ date: d, vol: num0(r[1]), o: num0(r[3]), h: num0(r[4]), l: num0(r[5]), c });
    }
  } else {
    const j = (await fetchRaw(
      `https://www.tpex.org.tw/www/zh-tw/afterTrading/tradingStock?code=${code}&date=${y}/${String(m).padStart(2, "0")}/01&response=json`,
      { priority: true },
    )) as { tables?: { data?: string[][] }[] };
    for (const r of j.tables?.[0]?.data ?? []) {
      const c = pnum(r[6]);
      const d = rocToIso(r[0] ?? "");
      if (c === null || !d) continue;
      // TPEx monthly volume is in lots; bars elsewhere carry shares.
      rows.push({ date: d, vol: num0(r[1]) * 1000, o: num0(r[3]), h: num0(r[4]), l: num0(r[5]), c });
    }
  }
  return rows;
}

export function monthStarts(n: number, y: number, m: number): [number, number][] {
  const out: [number, number][] = [];
  let yy = y;
  let mm = m;
  for (let i = 0; i < n; i++) {
    out.unshift([yy, mm]);
    mm -= 1;
    if (mm === 0) {
      yy -= 1;
      mm = 12;
    }
  }
  return out;
}

const historyCache = new Map<string, { at: number; v: AdjBar[] }>();

/**
 * Adjusted daily bars (oldest first), ~2 years. Yahoo first; when Yahoo is
 * missing or stale versus the last close day, the exchange monthly files
 * fill in — this is what keeps diagnosis on the same latest close as the
 * market scan. Adjustment uses the exchange ex-dividend / capital-reduction
 * factors; when the events cannot be read, raw traded prices are used.
 */
export function fetchHistory(code: string, market: "TWSE" | "TPEX", months = 24, store?: KvStore, wait = false): Promise<AdjBar[]> {
  return memo(historyCache, `${code}|${months}${wait ? "|w" : ""}`, 10 * 60 * 1000, async () => {
    const sym = `${code}.${market === "TWSE" ? "TW" : "TWO"}`;
    // Start the (shared, de-duplicated) adjustment events in parallel with
    // the bars instead of after them.
    const eventsP = adjustEvents(code, market, store, wait);
    eventsP.catch(() => undefined);
    let rows: Bar[] | null = null;
    try {
      const all = await yahooChart(sym, months <= 12 ? "1y" : "2y");
      const start = new Date();
      start.setDate(start.getDate() - (31 * months + 5));
      const startIso = start.toISOString().slice(0, 10);
      const cut = all.filter((b) => b.date >= startIso);
      const want = lastCloseDay();
      if (cut.length >= 20 && cut[cut.length - 1]!.date >= want) rows = cut;
      else if (cut.length >= 20) {
        // Yahoo is only missing the newest day(s): patch just the month(s)
        // since its last bar from the exchange (1–2 throttled requests)
        // instead of re-reading all 24 month files (~30 s measured; the
        // old fallback took 37–43 s in a stale-Yahoo test). Only dates
        // Yahoo lacks are taken from the exchange, so the series matches
        // the normal Yahoo path everywhere except the filled day(s).
        const lastY = cut[cut.length - 1]!.date;
        const t = taipeiToday();
        const ly = Number(lastY.slice(0, 4));
        const lm = Number(lastY.slice(5, 7));
        const span = (t.y - ly) * 12 + (t.m - lm) + 1;
        if (span >= 1 && span <= 3) {
          const parts = await pool(monthStarts(span, t.y, t.m), 3, ([y, m]) => exchangeMonth(code, market, y, m));
          if (parts.every((p) => p !== null)) {
            const merged = new Map<string, Bar>();
            for (const b of cut) merged.set(b.date, b);
            for (const part of parts) for (const b of part ?? []) if (b.date > lastY) merged.set(b.date, b);
            const patched = [...merged.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
            // Accept even if the exchange has not published the day yet
            // either — the full 24-month fallback could not be fresher.
            rows = patched;
          }
        }
      }
    } catch {
      rows = null;
    }
    if (!rows) {
      const t = taipeiToday();
      const ms = monthStarts(months, t.y, t.m);
      const parts = await pool(ms, 4, ([y, m]) => exchangeMonth(code, market, y, m));
      const merged = new Map<string, Bar>();
      for (const part of parts) for (const b of part ?? []) merged.set(b.date, b);
      rows = [...merged.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
    }
    if (!rows.length) throw new Error("抓不到這檔股票的日線資料");
    try {
      const events = await eventsP;
      const out = adjust(rows, events);
      if (isProvisional(events)) provisionalSet.add(out);
      return out;
    } catch {
      return rows.map((r) => ({ ...r, rawC: r.c }));
    }
  }, (v) => !isProvisional(v));
}

/** 5 years of raw closes for the valuation rivers. */
const chart5yCache = new Map<string, { at: number; v: Bar[] }>();
export function fetchChart5y(code: string, market: "TWSE" | "TPEX"): Promise<Bar[]> {
  return memo(chart5yCache, code, 20 * 3600 * 1000, () => yahooChart(`${code}.${market === "TWSE" ? "TW" : "TWO"}`, "5y"));
}

// ---------------------------------------------------------------- institutional investors (法人)

/** Day-file memo that never keeps an empty (failed / not yet published)
 * result: the in-flight Promise is shared, but once it resolves empty the
 * entry is dropped after a short negative TTL so a transient failure or
 * a not-yet-published T86 / margin file is retried instead of being
 * served as "no data" for the whole process lifetime. */
const EMPTY_RETRY_MS = 60_000;
function memoDay<V extends Map<unknown, unknown>>(cache: Map<string, Promise<V>>, key: string, load: () => Promise<V>): Promise<V> {
  const hit = cache.get(key);
  if (hit) return hit;
  const p = load();
  cache.set(key, p);
  void p.then(
    (v) => {
      if (v.size === 0) setTimeout(() => { if (cache.get(key) === p) cache.delete(key); }, EMPTY_RETRY_MS);
    },
    () => { if (cache.get(key) === p) cache.delete(key); },
  );
  return p;
}

/** A market-wide day file behind the in-process memo AND the persistent
 * store (`day:{kind}:{market}:{date}`). A published day file never changes,
 * so it is fetched once for every stock and every process instead of once
 * per cold diagnosis (measured 2026-12-01: a cold chips tab re-read 20 T86
 * files of ~2 MB + 20 margin + 3 day-trade files through the 1.2 s TWSE
 * throttle, 55–61 s). Only non-empty maps are persisted (empty = not yet
 * published or failed, retried as before), and only 4-digit codes — the
 * only codes a diagnosis can ask for. */
function sharedDay<V>(
  cache: Map<string, Promise<Map<string, V>>>,
  kind: string,
  market: string,
  dateIso: string,
  store: KvStore | undefined,
  enc: (v: V) => unknown,
  dec: (x: unknown) => V,
  load: () => Promise<Map<string, V>>,
): Promise<Map<string, V>> {
  const key = `day:${kind}:${market}:${dateIso}`;
  return memoDay(cache, `${market}|${dateIso}`, async () => {
    if (store) {
      try {
        const hit = await store.get(key);
        if (hit) {
          const m = new Map<string, V>();
          for (const [c, x] of Object.entries(JSON.parse(hit.payload) as Record<string, unknown>)) m.set(c, dec(x));
          if (m.size) return m;
        }
      } catch {
        // fall through to a fetch
      }
    }
    const m = await load();
    if (m.size) {
      const obj: Record<string, unknown> = {};
      for (const [c, v] of m) if (CODE4.test(c)) obj[c] = enc(v);
      persistLater(key, dateIso, JSON.stringify(obj));
    }
    return m;
  });
}

/** Options for the budget-aware tab fetchers. `deadline` (epoch ms) bounds
 * the wait; whatever is still loading then keeps loading in the background
 * and is reported as pending (never as "no data"). */
export interface TabFetchOpts {
  store?: KvStore;
  deadline?: number;
  priority?: boolean;
}

const instDayCache = new Map<string, Promise<Map<string, { foreign: number; trust: number; total: number }>>>();

type InstRow = { foreign: number; trust: number; total: number };
function institutionalDay(market: "TWSE" | "TPEX", dateIso: string, store?: KvStore, priority = false): Promise<Map<string, InstRow>> {
  const enc = (v: InstRow) => [v.foreign, v.trust, v.total];
  const dec = (x: unknown): InstRow => {
    const [foreign, trust, total] = x as number[];
    return { foreign: foreign!, trust: trust!, total: total! };
  };
  return sharedDay(instDayCache, "inst", market, dateIso, store, enc, dec, async () => {
    const out = new Map<string, { foreign: number; trust: number; total: number }>();
    try {
      if (market === "TWSE") {
        const ymd = dateIso.replace(/-/g, "");
        const j = (await fetchRaw(`https://www.twse.com.tw/rwd/zh/fund/T86?date=${ymd}&selectType=ALL&response=json`, { priority })) as {
          stat?: string;
          fields?: string[];
          data?: string[][];
        };
        if (j.stat !== "OK" || !j.fields || !j.data) return out;
        const idx = (prefix: string) => j.fields!.findIndex((n) => n.startsWith(prefix));
        const iF = idx("外陸資買賣超");
        const iFd = idx("外資自營商買賣超");
        const iT = idx("投信買賣超");
        const iAll = idx("三大法人買賣超");
        if ([iF, iFd, iT, iAll].some((i) => i < 0)) return out;
        for (const r of j.data) {
          if (r.length <= Math.max(iF, iFd, iT, iAll)) continue;
          const fv = pnum(r[iF]);
          const fdv = pnum(r[iFd]);
          const tv = pnum(r[iT]);
          const av = pnum(r[iAll]);
          if (fv === null || fdv === null || tv === null || av === null) continue;
          out.set(String(r[0]).trim(), { foreign: fv + fdv, trust: tv, total: av });
        }
      } else {
        const slash = dateIso.replace(/-/g, "/");
        const j = (await fetchRaw(`https://www.tpex.org.tw/www/zh-tw/insti/dailyTrade?type=Daily&sect=AL&date=${slash}&id=&response=json`, { priority })) as {
          tables?: { data?: string[][] }[];
        };
        for (const r of j.tables?.[0]?.data ?? []) {
          if (r.length < 24) continue;
          const fv = pnum(r[10]);
          const tv = pnum(r[13]);
          const av = pnum(r[23]);
          if (fv === null || tv === null || av === null) continue;
          out.set(String(r[0]).trim(), { foreign: fv, trust: tv, total: av });
        }
      }
    } catch {
      return out; // one unreachable day must not kill the diagnosis
    }
    return out;
  });
}

/** Last `days` trading days of institutional flow in lots, oldest first. */
export async function fetchChips(code: string, market: "TWSE" | "TPEX", dates: string[], days = 20, opts: TabFetchOpts = {}): Promise<ChipDay[]> {
  return (await fetchChipsEx(code, market, dates, days, opts)).rows;
}

/** fetchChips plus the number of days still loading at `opts.deadline`. */
export async function fetchChipsEx(
  code: string,
  market: "TWSE" | "TPEX",
  dates: string[],
  days = 20,
  opts: TabFetchOpts = {},
): Promise<{ rows: ChipDay[]; pending: number }> {
  const ds = dates.slice(-days);
  const load = (d: string) => institutionalDay(market, d, opts.store, opts.priority);
  const maps = opts.deadline !== undefined ? await settleBy(ds.map(load), opts.deadline) : await pool(ds, 4, load);
  const out: ChipDay[] = [];
  let pending = 0;
  ds.forEach((d, i) => {
    if (maps[i] === undefined) pending++;
    const row = maps[i]?.get(code);
    if (row) out.push({ date: d, foreign: row.foreign / 1000, trust: row.trust / 1000, total: row.total / 1000 });
  });
  return { rows: out.sort((a, b) => (a.date < b.date ? -1 : 1)), pending };
}

// ---------------------------------------------------------------- margin trading (融資融券)

const marginDayCache = new Map<string, Promise<Map<string, Omit<MarginDay, "date">>>>();

type MarginRow = Omit<MarginDay, "date">;
function marginDay(market: "TWSE" | "TPEX", dateIso: string, store?: KvStore, priority = false): Promise<Map<string, MarginRow>> {
  const enc = (v: MarginRow) => [v.fin, v.finChg, v.short, v.shortChg, v.lim];
  const dec = (x: unknown): MarginRow => {
    const [fin, finChg, short, shortChg, lim] = x as (number | null)[];
    return { fin: fin!, finChg: finChg!, short: short!, shortChg: shortChg!, lim: lim ?? null };
  };
  return sharedDay(marginDayCache, "margin", market, dateIso, store, enc, dec, async () => {
    const out = new Map<string, Omit<MarginDay, "date">>();
    try {
      if (market === "TWSE") {
        const ymd = dateIso.replace(/-/g, "");
        const j = (await fetchRaw(`https://www.twse.com.tw/rwd/zh/marginTrading/MI_MARGN?date=${ymd}&selectType=STOCK&response=json`, { priority })) as {
          stat?: string;
          tables?: { fields?: string[]; data?: string[][] }[];
        };
        if (j.stat !== "OK") return out;
        const table = (j.tables ?? []).find((t) => t.data?.length && (t.fields?.length ?? 0) >= 15);
        for (const r of table?.data ?? []) {
          if (r.length < 13) continue;
          const fin = pnum(r[6]);
          const finPrev = pnum(r[5]);
          const short = pnum(r[12]);
          const shortPrev = pnum(r[11]);
          if (fin === null || finPrev === null || short === null || shortPrev === null) continue;
          out.set(String(r[0]).trim(), { fin, finChg: fin - finPrev, short, shortChg: short - shortPrev, lim: pnum(r[7]) });
        }
      } else {
        const slash = dateIso.replace(/-/g, "/");
        const j = (await fetchRaw(`https://www.tpex.org.tw/www/zh-tw/margin/balance?date=${slash}&id=&response=json`, { priority })) as {
          tables?: { data?: string[][] }[];
        };
        for (const r of j.tables?.[0]?.data ?? []) {
          if (r.length < 15) continue;
          const fin = pnum(r[6]);
          const finPrev = pnum(r[2]);
          const short = pnum(r[14]);
          const shortPrev = pnum(r[10]);
          if (fin === null || finPrev === null || short === null || shortPrev === null) continue;
          out.set(String(r[0]).trim(), { fin, finChg: fin - finPrev, short, shortChg: short - shortPrev, lim: pnum(r[9]) });
        }
      }
    } catch {
      return out;
    }
    return out;
  });
}

/** Last `days` trading days of margin balances (lots), oldest first. */
export async function fetchMargins(code: string, market: "TWSE" | "TPEX", dates: string[], days = 20, opts: TabFetchOpts = {}): Promise<MarginDay[]> {
  return (await fetchMarginsEx(code, market, dates, days, opts)).rows;
}

export async function fetchMarginsEx(
  code: string,
  market: "TWSE" | "TPEX",
  dates: string[],
  days = 20,
  opts: TabFetchOpts = {},
): Promise<{ rows: MarginDay[]; pending: number }> {
  const ds = dates.slice(-days);
  const load = (d: string) => marginDay(market, d, opts.store, opts.priority);
  const maps = opts.deadline !== undefined ? await settleBy(ds.map(load), opts.deadline) : await pool(ds, 4, load);
  const out: MarginDay[] = [];
  let pending = 0;
  ds.forEach((d, i) => {
    if (maps[i] === undefined) pending++;
    const row = maps[i]?.get(code);
    if (row) out.push({ date: d, ...row });
  });
  return { rows: out.sort((a, b) => (a.date < b.date ? -1 : 1)), pending };
}

// ---------------------------------------------------------------- day trading (當沖)

const daytradeDayCache = new Map<string, Promise<Map<string, number>>>();

function daytradeDay(market: "TWSE" | "TPEX", dateIso: string, store?: KvStore, priority = false): Promise<Map<string, number>> {
  return sharedDay(daytradeDayCache, "daytrade", market, dateIso, store, (v: number) => v, (x) => x as number, async () => {
    const out = new Map<string, number>();
    try {
      const url =
        market === "TWSE"
          ? `https://www.twse.com.tw/exchangeReport/TWTB4U?response=json&date=${dateIso.replace(/-/g, "")}&selectType=All`
          : `https://www.tpex.org.tw/www/zh-tw/intraday/stat?type=Daily&date=${dateIso.replace(/-/g, "/")}&response=json`;
      const j = (await fetchRaw(url, { priority })) as { tables?: { fields?: string[]; data?: string[][] }[] };
      const table = (j.tables ?? []).find((t) => (t.data?.length ?? 0) > 5 && (t.fields?.length ?? 0) >= 4);
      for (const r of table?.data ?? []) {
        if (r.length < 4) continue;
        const v = pnum(r[3]);
        if (v !== null) out.set(String(r[0]).trim(), v / 1000);
      }
    } catch {
      return out;
    }
    return out;
  });
}

/** Latest published day-trade share of volume, or null. */
export async function fetchDaytrade(
  code: string,
  market: "TWSE" | "TPEX",
  rows: { date: string; vol: number }[],
  opts: TabFetchOpts = {},
): Promise<{ date: string; lots: number; ratio: number } | null> {
  return (await fetchDaytradeEx(code, market, rows, opts)).value;
}

/** `pending` = a newer day's file was still loading at the deadline, so
 * the answer is not decided yet (an older day must not stand in for it). */
export async function fetchDaytradeEx(
  code: string,
  market: "TWSE" | "TPEX",
  rows: { date: string; vol: number }[],
  opts: TabFetchOpts = {},
): Promise<{ value: { date: string; lots: number; ratio: number } | null; pending: boolean }> {
  const cands = rows.slice(-3).reverse();
  const load = (r: { date: string }) => daytradeDay(market, r.date, opts.store, opts.priority);
  const maps = opts.deadline !== undefined ? await settleBy(cands.map(load), opts.deadline) : await pool(cands, 3, load);
  for (let i = 0; i < cands.length; i++) {
    if (maps[i] === undefined) return { value: null, pending: true };
    const v = maps[i]?.get(code);
    const volLots = cands[i]!.vol / 1000;
    if (v !== undefined && volLots > 0) return { value: { date: cands[i]!.date, lots: v, ratio: v / volLots }, pending: false };
  }
  return { value: null, pending: false };
}

// ---------------------------------------------------------------- news (Google News RSS)

const newsCache = new Map<string, { at: number; v: NewsItem[] }>();

export function fetchNews(name: string, days = 20): Promise<NewsItem[]> {
  return memo(newsCache, name, 30 * 60 * 1000, async () => {
    const q = encodeURIComponent(`"${name}" 股 when:${days}d`);
    const xml = (await fetchRaw(`https://news.google.com/rss/search?q=${q}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`, { text: true })) as string;
    if (!xml.includes("<rss")) throw new Error("Google News 沒有回傳資料");
    const out: NewsItem[] = [];
    const seen = new Set<string>();
    for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      const block = m[1]!;
      const pick = (tag: string) => {
        const mm = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
        return (mm?.[1] ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim();
      };
      const rawTitle = pick("title");
      if (!rawTitle || seen.has(rawTitle)) continue;
      seen.add(rawTitle);
      const cut = rawTitle.lastIndexOf(" - ");
      const title = cut > 0 ? rawTitle.slice(0, cut) : rawTitle;
      const source = cut > 0 ? rawTitle.slice(cut + 3) : "";
      const ts = Date.parse(pick("pubDate"));
      if (!Number.isFinite(ts)) continue;
      const date = new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
      out.push({ date, title, source, link: pick("link") });
    }
    out.sort((a, b) => (a.date < b.date ? 1 : -1));
    return out;
  });
}

// ---------------------------------------------------------------- fundamentals (基本面)

export const REV_URL: Record<"TWSE" | "TPEX", string> = {
  TWSE: "https://openapi.twse.com.tw/v1/opendata/t187ap05_L",
  TPEX: "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap05_O",
};

// ---------------------------------------------------------------- shared files with a persistent copy
// Whole files (market-wide open data, or one stock's filings) kept in memory
// AND in diag_cache under `key`, with the same TTL the in-memory memo always
// had — so a new process (or a stock nobody opened in this process) reads
// the DB instead of the network. A copy past its TTL is handed back as
// `stale` next to the refresh, so a budget-bounded tab can serve it LABELLED
// as being updated instead of waiting (TPEx 月營收 file measured 11.4 s).
type SharedEntry<T> = { at: number; v: T };
const sharedMem = new Map<string, SharedEntry<unknown>>();
const sharedInflight = new Map<string, Promise<unknown>>();

async function sharedFile<T>(
  key: string,
  ttlMs: number,
  store: KvStore | undefined,
  load: () => Promise<T>,
  keep: (v: T) => boolean = () => true,
): Promise<{ fresh: Promise<T>; stale: SharedEntry<T> | null }> {
  let mem = (sharedMem.get(key) as SharedEntry<T> | undefined) ?? null;
  if (mem && Date.now() - mem.at < ttlMs) return { fresh: Promise.resolve(mem.v), stale: null };
  if (store) {
    try {
      const hit = await store.get(key);
      if (hit) {
        const e = JSON.parse(hit.payload) as SharedEntry<T>;
        if (typeof e.at === "number" && (!mem || e.at > mem.at)) {
          mem = e;
          sharedMem.set(key, e);
        }
      }
    } catch {
      // fall through to a fetch
    }
  }
  if (mem && Date.now() - mem.at < ttlMs) return { fresh: Promise.resolve(mem.v), stale: null };
  let p = sharedInflight.get(key) as Promise<T> | undefined;
  if (!p) {
    p = load()
      .then((v) => {
        if (keep(v)) {
          const e: SharedEntry<T> = { at: Date.now(), v };
          sharedMem.set(key, e);
          persistLater(key, new Date(e.at).toISOString(), JSON.stringify(e));
        }
        return v;
      })
      .finally(() => sharedInflight.delete(key));
    sharedInflight.set(key, p);
  }
  return { fresh: p, stale: mem };
}

/** Wait for a shared file's fresh copy until `deadline`; past it, fall back
 * to the stale copy (flagged) or report it pending. Without a deadline it
 * simply waits, as before. */
async function sharedWithin<T>(
  sf: Promise<{ fresh: Promise<T>; stale: SharedEntry<T> | null }>,
  deadline: number | undefined,
): Promise<{ v: T | null; staleAt: number | null; pending: boolean; error: unknown }> {
  const { fresh, stale } = await sf;
  if (deadline === undefined) {
    try {
      return { v: await fresh, staleAt: null, pending: false, error: null };
    } catch (e) {
      return { v: null, staleAt: null, pending: false, error: e };
    }
  }
  let error: unknown = null;
  const [v] = await settleBy([fresh.catch((e) => ((error = e), Promise.reject(e)))], deadline);
  if (v !== undefined) return { v, staleAt: null, pending: false, error: null };
  if (error) return { v: null, staleAt: null, pending: false, error };
  if (stale) return { v: stale.v, staleAt: stale.at, pending: true, error: null };
  return { v: null, staleAt: null, pending: true, error: null };
}

const FUND_TTL_MS = 12 * 3600 * 1000;

function revenueFile(market: "TWSE" | "TPEX", store?: KvStore, priority = false) {
  return sharedFile(`mkt:rev:${market}`, FUND_TTL_MS, store, async () => {
    const j = await fetchRaw(REV_URL[market], { priority });
    if (!Array.isArray(j) || !j.length) throw new Error("月營收報表沒有回傳資料");
    return j as Record<string, unknown>[];
  });
}

export interface MonthRevenue {
  ym: string;
  rev: number | null;
  revPrevYear: number | null;
  mom: number | null;
  yoy: number | null;
  ytd: number | null;
  ytdYoy: number | null;
  note: string;
}

export async function fetchMonthRevenue(code: string, market: "TWSE" | "TPEX", store?: KvStore): Promise<MonthRevenue | null> {
  return (await fetchMonthRevenueEx(code, market, { store })).value;
}

/** `pending` = the file was still loading at the deadline; `staleAt` = the
 * value comes from a copy past its TTL (fetch time, epoch ms). */
export async function fetchMonthRevenueEx(
  code: string,
  market: "TWSE" | "TPEX",
  opts: TabFetchOpts = {},
): Promise<{ value: MonthRevenue | null; pending: boolean; staleAt: number | null }> {
  const r0 = await sharedWithin(revenueFile(market, opts.store, opts.priority), opts.deadline);
  if (!r0.v) return { value: null, pending: r0.pending, staleAt: null };
  return { value: monthRevenueOf(code, r0.v), pending: r0.pending, staleAt: r0.staleAt };
}

function monthRevenueOf(code: string, rows: Record<string, unknown>[]): MonthRevenue | null {
  const r = rows.find((x) => String(x["公司代號"] ?? "").trim() === code);
  if (!r) return null;
  const pick = (...keys: string[]): number | null => {
    for (const k of keys) {
      const v = pnum(r[k]);
      if (v !== null) return v;
    }
    return null;
  };
  const ymRaw = String(r["資料年月"] ?? "").trim();
  const ym = /^\d{5,}$/.test(ymRaw) ? `${Number(ymRaw.slice(0, -2)) + 1911}-${ymRaw.slice(-2)}` : ymRaw;
  return {
    ym,
    rev: pick("營業收入-當月營收"),
    revPrevYear: pick("營業收入-去年當月營收"),
    mom: pick("營業收入-上月比較增減(%)"),
    yoy: pick("營業收入-去年同月增減(%)"),
    ytd: pick("累計營業收入-當月累計營收"),
    ytdYoy: pick("累計營業收入-前期比較增減(%)"),
    note: String(r["備註"] ?? "").trim(),
  };
}

export interface QuarterRow {
  date: string;
  q: string;
  rev: number | null;
  gp: number | null;
  oi: number | null;
  ni: number | null;
  eps: number | null;
  gm: number | null;
  om: number | null;
  revYoy: number | null;
  gmPrev: number | null;
  epsPrev: number | null;
  debt: number | null;
  equity: number | null;
}

// ---------------------------------------------------------- announced filings
// EPS (and the rest of the income statement) comes from the company's own
// MOPS filings, NOT from Yahoo: Yahoo's BasicEPS uses a different share
// count (6173 2026Q3: Yahoo 2.65 vs announced 2.49; YTD Yahoo 5.82 vs
// announced 5.44). MOPS itself bot-blocks this network, so the filings are
// read through FinMind's transcription of the same MOPS statements
// (基本每股盈餘 etc.), cross-checked against the exchanges' official
// t187ap14 open data, whose cumulative EPS for 6173 2026Q3 is exactly the
// announced 5.44.

export interface AnnouncedIncome {
  date: string;
  rev: number | null;
  gp: number | null;
  oi: number | null;
  ni: number | null;
  eps: number | null;
}

const annMapOf = new WeakMap<object, Map<string, AnnouncedIncome>>();

/** Quarterly income statement as filed with MOPS, keyed by quarter-end date.
 * Persisted per stock (`fm:{code}`, same 12 h TTL as before). */
export async function fetchAnnouncedIncome(code: string, store?: KvStore): Promise<Map<string, AnnouncedIncome>> {
  const sf = await sharedFile(`fm:${code}`, FUND_TTL_MS, store, () => loadAnnouncedIncome(code));
  const arr = await sf.fresh;
  let m = annMapOf.get(arr);
  if (!m) {
    m = new Map(arr.map((r) => [r.date, r]));
    annMapOf.set(arr, m);
  }
  return m;
}

async function loadAnnouncedIncome(code: string): Promise<AnnouncedIncome[]> {
  {
    const start = new Date();
    start.setFullYear(start.getFullYear() - 3);
    const startIso = start.toISOString().slice(0, 10);
    const j = (await fetchRaw(
      `https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockFinancialStatements&data_id=${code}&start_date=${startIso}`,
    )) as { data?: { date?: string; type?: string; value?: number }[] };
    const field: Record<string, "rev" | "gp" | "oi" | "ni" | "eps"> = {
      Revenue: "rev",
      GrossProfit: "gp",
      OperatingIncome: "oi",
      IncomeAfterTaxes: "ni",
      EPS: "eps",
    };
    const out = new Map<string, AnnouncedIncome>();
    for (const r of j.data ?? []) {
      if (!r.date || !r.type) continue;
      const k = field[r.type];
      if (!k) continue;
      const rec = out.get(r.date) ?? { date: r.date, rev: null, gp: null, oi: null, ni: null, eps: null };
      if (typeof r.value === "number" && Number.isFinite(r.value)) rec[k] = r.value;
      out.set(r.date, rec);
    }
    if (!out.size) throw new Error("公司公告財報沒有回傳資料");
    return [...out.values()];
  }
}

/** Sum of the last 4 quarters of announced EPS (TTM), or null. */
export async function announcedEpsTtm(code: string, store?: KvStore): Promise<number | null> {
  const ann = await fetchAnnouncedIncome(code, store);
  const rows = [...ann.values()]
    .filter((r) => r.eps !== null)
    .sort((a, b) => (a.date < b.date ? -1 : 1))
    .slice(-4);
  if (rows.length < 4) return null;
  return rows.reduce((a, r) => a + (r.eps ?? 0), 0);
}

export interface AnnouncedYtd {
  q: string;
  epsYtd: number;
}

const T187AP14_URL: Record<"TWSE" | "TPEX", string> = {
  TWSE: "https://openapi.twse.com.tw/v1/opendata/t187ap14_L",
  TPEX: "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap14_O",
};

/** Market-wide t187ap14 as {code: AnnouncedYtd}, persisted `mkt:ytd:{market}`. */
function announcedYtdFile(market: "TWSE" | "TPEX", store?: KvStore, priority = false) {
  return sharedFile(`mkt:ytd:${market}`, FUND_TTL_MS, store, async () => {
    const m = await loadAnnouncedYtd(market, priority);
    return Object.fromEntries(m) as Record<string, AnnouncedYtd>;
  });
}

async function loadAnnouncedYtd(market: "TWSE" | "TPEX", priority: boolean): Promise<Map<string, AnnouncedYtd>> {
  {
    const j = await fetchRaw(T187AP14_URL[market], { priority });
    const out = new Map<string, AnnouncedYtd>();
    if (!Array.isArray(j)) return out;
    for (const r of j as Record<string, unknown>[]) {
      const codeRaw = market === "TWSE" ? r["公司代號"] : r["SecuritiesCompanyCode"];
      const code = String(codeRaw ?? "").trim();
      const year = pnum(market === "TWSE" ? r["年度"] : r["Year"]);
      const season = pnum(r["季別"]);
      const epsKey = Object.keys(r).find((k) => k.startsWith("基本每股盈餘"));
      const eps = epsKey ? pnum(r[epsKey]) : null;
      if (!code || year === null || season === null || eps === null) continue;
      out.set(code, { q: `${year + 1911}Q${season}`, epsYtd: eps });
    }
    return out;
  }
}

/** Latest reported quarter's cumulative (YTD) EPS from the exchange's
 * official income-statement open data (the announced figure). */
export async function fetchAnnouncedYtd(code: string, market: "TWSE" | "TPEX", store?: KvStore): Promise<AnnouncedYtd | null> {
  const r = await fetchAnnouncedYtdEx(code, market, { store });
  if (r.error) throw r.error;
  return r.value;
}

export async function fetchAnnouncedYtdEx(
  code: string,
  market: "TWSE" | "TPEX",
  opts: TabFetchOpts = {},
): Promise<{ value: AnnouncedYtd | null; pending: boolean; staleAt: number | null; error: unknown }> {
  const r = await sharedWithin(announcedYtdFile(market, opts.store, opts.priority), opts.deadline);
  if (!r.v) return { value: null, pending: r.pending, staleAt: null, error: r.error };
  // Same lookup as the old Map#get (own keys only).
  const value = Object.prototype.hasOwnProperty.call(r.v, code) ? r.v[code]! : null;
  return { value, pending: r.pending, staleAt: r.staleAt, error: null };
}

const FUND_TYPES =
  "quarterlyTotalRevenue,quarterlyGrossProfit,quarterlyOperatingIncome,quarterlyNetIncome,quarterlyTotalAssets,quarterlyTotalLiabilitiesNetMinorityInterest,quarterlyStockholdersEquity";

interface YahooQuarter {
  rev: number | null;
  gp: number | null;
  oi: number | null;
  ni: number | null;
  debt: number | null;
  equity: number | null;
}

/** Yahoo fundamentals-timeseries, used only for the balance sheet (debt
 * ratio, equity) and as a fallback for income-statement amounts — never
 * for EPS, whose announced value comes from the MOPS filings above. */
async function yahooQuarterMap(code: string, market: "TWSE" | "TPEX"): Promise<Map<string, YahooQuarter>> {
  const sym = `${code}.${market === "TWSE" ? "TW" : "TWO"}`;
  const now = Math.floor(Date.now() / 1000);
  const j = (await fetchRaw(
    `https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${sym}?symbol=${sym}&type=${FUND_TYPES}&period1=1420070400&period2=${now}`,
  )) as { timeseries?: { result?: Record<string, unknown>[] } };
  const byDate = new Map<string, Record<string, number | null>>();
  for (const x of j.timeseries?.result ?? []) {
    const meta = x["meta"] as { type?: string[] } | undefined;
    const t = meta?.type?.[0];
    if (!t) continue;
    const arr = x[t] as { asOfDate?: string; reportedValue?: { raw?: number } }[] | undefined;
    for (const a of arr ?? []) {
      if (!a.asOfDate) continue;
      const rec = byDate.get(a.asOfDate) ?? {};
      rec[t.replace("quarterly", "")] = a.reportedValue?.raw ?? null;
      byDate.set(a.asOfDate, rec);
    }
  }
  const ratio = (a: number | null | undefined, b: number | null | undefined) => (a != null && b ? a / b : null);
  const out = new Map<string, YahooQuarter>();
  for (const [d, v] of byDate) {
    out.set(d, {
      rev: v["TotalRevenue"] ?? null,
      gp: v["GrossProfit"] ?? null,
      oi: v["OperatingIncome"] ?? null,
      ni: v["NetIncome"] ?? null,
      debt: ratio(v["TotalLiabilitiesNetMinorityInterest"], v["TotalAssets"]),
      equity: v["StockholdersEquity"] ?? null,
    });
  }
  return out;
}

/** Last 8 reported quarters, oldest first. Income statement + EPS from the
 * announced MOPS filings; balance-sheet fields from Yahoo. */
export async function fetchQuarters(code: string, market: "TWSE" | "TPEX", store?: KvStore): Promise<QuarterRow[]> {
  // Persisted per stock (`fq:{code}`, the same 12 h TTL as the old memo).
  // An empty result (both sources failed) is not kept, so it is retried.
  const sf = await sharedFile(`fq:${code}`, FUND_TTL_MS, store, () => loadQuarters(code, market, store), (v) => v.length > 0);
  return sf.fresh;
}

async function loadQuarters(code: string, market: "TWSE" | "TPEX", store?: KvStore): Promise<QuarterRow[]> {
  {
    const [yq, ann] = await Promise.all([
      yahooQuarterMap(code, market).catch(() => new Map<string, YahooQuarter>()),
      fetchAnnouncedIncome(code, store).catch(() => new Map<string, AnnouncedIncome>()),
    ]);
    const dates = [...new Set([...yq.keys(), ...ann.keys()])].sort();
    const raw = new Map<string, { rev: number | null; gp: number | null; oi: number | null; ni: number | null; eps: number | null; debt: number | null; equity: number | null }>();
    for (const d of dates) {
      const y = yq.get(d);
      const a = ann.get(d);
      raw.set(d, {
        rev: a?.rev ?? y?.rev ?? null,
        gp: a?.gp ?? y?.gp ?? null,
        oi: a?.oi ?? y?.oi ?? null,
        ni: a?.ni ?? y?.ni ?? null,
        eps: a?.eps ?? null,
        debt: y?.debt ?? null,
        equity: y?.equity ?? null,
      });
    }
    const ratio = (a: number | null | undefined, b: number | null | undefined) => (a != null && b ? a / b : null);
    const growth = (cur: number | null | undefined, prev: number | null | undefined) =>
      cur == null || !prev || prev <= 0 ? null : cur / prev - 1;
    const out: QuarterRow[] = dates.map((d) => {
      const v = raw.get(d)!;
      const yr = Number(d.slice(0, 4));
      const mo = Number(d.slice(5, 7));
      const prev = raw.get(`${yr - 1}${d.slice(4)}`);
      return {
        date: d,
        q: `${yr}Q${Math.floor((mo - 1) / 3) + 1}`,
        rev: v.rev,
        gp: v.gp,
        oi: v.oi,
        ni: v.ni,
        eps: v.eps,
        gm: ratio(v.gp, v.rev),
        om: ratio(v.oi, v.rev),
        revYoy: growth(v.rev, prev?.rev),
        gmPrev: prev ? ratio(prev.gp, prev.rev) : null,
        epsPrev: prev?.eps ?? null,
        debt: v.debt,
        equity: v.equity,
      };
    });
    return out.slice(-8);
  }
}

// ---------------------------------------------------------------- industry (產業分析)
// 產業別 + 主要經營業務 from MOPS 公司基本資料 (new site JSON API, tested
// 2026-12-01): POST https://mops.twse.com.tw/mops/api/t05st03
// body {"companyId":"2330"} → { code: 200, result: { industryCategory:
// { value: "半導體業" }, mainBusiness: { value: "依客戶之訂單…" }, … } }.
// Unknown codes answer { code: 500, message: "公司代號格式錯誤" }. The host
// sometimes answers an HTML security page instead (seen once in 8 calls);
// that is retried. If MOPS stays unavailable, 產業別 falls back to FinMind
// TaiwanStockInfo `industry_category` (no business text there). Nothing is
// written from model knowledge: a missing field stays null (UI: 未說明).

export interface IndustryInfo {
  category: string | null;
  business: string | null;
  source: "mops" | "finmind" | "none";
  /** MOPS answered that it has no company under this code (ETF…): final. */
  noMopsRecord?: boolean;
}

/** 產業別 / 營業項目 hardly ever change: a MOPS answer is kept 30 days. */
const IND_TTL_MS = 30 * 24 * 3600 * 1000;
const MOPS_T05ST03 = "https://mops.twse.com.tw/mops/api/t05st03";

function cleanText(v: unknown): string | null {
  const s = String(v ?? "")
    .replace(/[\s　]+/g, " ")
    .trim();
  return s && s !== "-" && s !== "—" ? s : null;
}

async function mopsCompany(code: string, priority: boolean): Promise<{ found: boolean; category: string | null; business: string | null }> {
  const host = new URL(MOPS_T05ST03).hostname;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await throttle(host, priority);
      const res = await fetch(MOPS_T05ST03, {
        method: "POST",
        headers: { "User-Agent": UA, Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ companyId: code }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const raw = await res.text();
      // The security block page is HTML; JSON.parse throws and we retry.
      const j = JSON.parse(raw.replace(/^﻿/, "")) as {
        code?: number;
        message?: string;
        result?: Record<string, { value?: unknown } | undefined> | null;
      };
      if (j.code === 200 && j.result) {
        return {
          found: true,
          category: cleanText(j.result.industryCategory?.value),
          business: cleanText(j.result.mainBusiness?.value),
        };
      }
      // A definitive "no such company" (ETF, delisted code…).
      if (j.code === 500 && /代號/.test(j.message ?? "")) return { found: false, category: null, business: null };
      throw new Error(j.message || "公開資訊觀測站沒有回傳資料");
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await sleep(1500);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("公開資訊觀測站讀取失敗");
}

async function finmindCategory(code: string): Promise<string | null> {
  const j = (await fetchRaw(`https://api.finmindtrade.com/api/v4/data?dataset=TaiwanStockInfo&data_id=${code}`, {
    attempts: 2,
    retryGapMs: 1000,
    timeoutMs: 15_000,
  })) as { data?: { industry_category?: string }[] };
  const cats = [...new Set((j.data ?? []).map((r) => cleanText(r.industry_category)).filter((c): c is string => !!c))];
  return cats.length ? cats.join("／") : null;
}

async function loadIndustry(code: string, priority: boolean): Promise<IndustryInfo> {
  let mops: Awaited<ReturnType<typeof mopsCompany>> | null = null;
  try {
    mops = await mopsCompany(code, priority);
  } catch {
    mops = null;
  }
  if (mops?.found) return { category: mops.category, business: mops.business, source: "mops" };
  // MOPS unavailable, or no MOPS record: FinMind's 產業別 only.
  const cat = await finmindCategory(code).catch(() => null);
  const noMopsRecord = !!mops && !mops.found;
  if (cat) return { category: cat, business: null, source: "finmind", noMopsRecord };
  if (noMopsRecord) return { category: null, business: null, source: "none", noMopsRecord };
  throw new Error("產業資料暫時讀不到");
}

/** FinMind fallbacks served while MOPS is unreachable: memory only, 10 min,
 * so polls don't restart the whole MOPS retry cycle and MOPS is retried
 * on a later open rather than every 1.5 s. */
const indFallback = new Map<string, { at: number; v: IndustryInfo }>();
const IND_FALLBACK_MS = 10 * 60 * 1000;

/** Industry for one stock, persisted as `ind:{code}` for 30 days. Only a
 * definitive MOPS answer is kept long-term (a FinMind fallback is served
 * but not stored, so the next open tries MOPS again). With `deadline` a
 * slow fetch reports `pending` (it keeps running; the next call picks it
 * up); a copy older than 30 days is served while it refreshes. */
export async function fetchIndustry(
  code: string,
  opts: { store?: KvStore; deadline?: number; priority?: boolean } = {},
): Promise<{ value: IndustryInfo | null; pending: boolean; error: string | null }> {
  const fb = indFallback.get(code);
  if (fb && Date.now() - fb.at < IND_FALLBACK_MS) return { value: fb.v, pending: false, error: null };
  const load = async () => {
    const v = await loadIndustry(code, opts.priority ?? false);
    if (v.source === "finmind" && !v.noMopsRecord) indFallback.set(code, { at: Date.now(), v });
    return v;
  };
  // Kept for 30 days: a MOPS answer, or MOPS's definitive "no such company".
  const sf = sharedFile(`ind:${code}`, IND_TTL_MS, opts.store, load, (v) => v.source === "mops" || !!v.noMopsRecord);
  const r = await sharedWithin(sf, opts.deadline);
  if (r.v) return { value: r.v, pending: r.pending && r.staleAt === null, error: null };
  if (r.pending) return { value: null, pending: true, error: null };
  return { value: null, pending: false, error: r.error instanceof Error ? r.error.message : "產業資料暫時讀不到" };
}

export interface FundVerdict {
  tone: "good" | "ok" | "bad" | "none";
  label: string;
  text: string;
}

/** Three one-line reads: revenue momentum, profit quality, balance-sheet health (fundamentals.verdicts). */
export function fundamentalVerdicts(m: MonthRevenue | null, qs: QuarterRow[]): { revenue: FundVerdict; profit: FundVerdict; health: FundVerdict } {
  const out = {} as { revenue: FundVerdict; profit: FundVerdict; health: FundVerdict };
  if (m && m.yoy !== null) {
    const y = m.yoy;
    const ytd = m.ytdYoy;
    const [tone, label] =
      y >= 20 && (ytd ?? 0) >= 10
        ? (["good", "強勁成長"] as const)
        : y > 0 && (ytd === null || ytd > 0)
          ? (["good", "成長"] as const)
          : y > -10
            ? (["ok", "持平或小幅下滑"] as const)
            : (["bad", "明顯衰退"] as const);
    out.revenue = { tone, label, text: `${m.ym} 月營收年增 ${y >= 0 ? "+" : ""}${y.toFixed(0)}%` + (ytd !== null ? `，今年累計 ${ytd >= 0 ? "+" : ""}${ytd.toFixed(0)}%` : "") };
  } else {
    out.revenue = { tone: "none", label: "無資料", text: "交易所月營收報表沒有這檔" };
  }
  const q = [...qs].reverse().find((x) => x.eps !== null);
  if (q && q.eps !== null) {
    const gmChg = q.gm === null || q.gmPrev === null ? null : (q.gm - q.gmPrev) * 100;
    const ey = q.epsPrev === null ? null : q.eps - q.epsPrev;
    let tone: FundVerdict["tone"];
    let label: string;
    if (q.eps <= 0) {
      [tone, label] = ey !== null && ey > 0 ? ["ok", "虧損縮小"] : ["bad", "虧損"];
    } else if ((ey === null || ey >= 0) && (gmChg === null || gmChg >= 0)) {
      [tone, label] = ["good", "獲利改善"];
    } else if (ey !== null && ey < 0 && gmChg !== null && gmChg < 0) {
      [tone, label] = ["bad", "獲利與毛利率下滑"];
    } else {
      [tone, label] = ["ok", "獲利持平"];
    }
    const bits = [`${q.q} EPS ${q.eps.toFixed(2)}`];
    if (ey !== null) bits.push(`年增 ${ey >= 0 ? "+" : ""}${ey.toFixed(2)}`);
    if (gmChg !== null && q.gm !== null) bits.push(`毛利率 ${(q.gm * 100).toFixed(1)}%（年變 ${gmChg >= 0 ? "+" : ""}${gmChg.toFixed(1)} 點）`);
    out.profit = { tone, label, text: bits.join("，") };
  } else {
    out.profit = { tone: "none", label: "無資料", text: "查不到財報資料" };
  }
  const last = qs[qs.length - 1];
  const ttmNi = qs.slice(-4).map((x) => x.ni);
  const roe = last?.equity && ttmNi.length === 4 && ttmNi.every((x) => x !== null)
    ? (ttmNi as number[]).reduce((a, b) => a + b, 0) / last.equity
    : null;
  if (last && last.debt !== null) {
    const d = last.debt * 100;
    const [tone, label] = d < 40 ? (["good", "穩健"] as const) : d < 60 ? (["ok", "普通"] as const) : (["bad", "負債偏高"] as const);
    out.health = { tone, label, text: `負債比 ${d.toFixed(0)}%` + (roe !== null ? `，近四季 ROE ${(roe * 100).toFixed(1)}%` : "") };
  } else {
    out.health = { tone: "none", label: "無資料", text: "查不到資產負債資料" };
  }
  return out;
}

// ---------------------------------------------------------------- valuation rivers (valuation.py)

export interface River {
  dates: string[];
  price: number[];
  /** The day's own PE (or PB) ratio, for the river chart's pointer readout. */
  ratio: (number | null)[];
  bands: { pct: number; mult: number; line: (number | null)[] }[];
  current: number | null;
  rank: number | null;
  lo: number;
  hi: number;
  perShare: number | null;
}

export interface ForwardEps {
  price: number | null;
  epsTtm: number | null;
  source: "consensus" | "revenue" | null;
  eps: number | null;
  epsNext: number | null;
  note: string;
  growth: number | null;
  peFwd: number | null;
  bands: { pct: number; mult: number; price: number }[] | null;
  verdict: "low" | "mid" | "high" | null;
}

export interface ValuationResult {
  supported: boolean;
  pe: River | null;
  pb: River | null;
  peNow: number | null;
  pbNow: number | null;
  yieldNow: number | null;
  fwd: ForwardEps;
}

const PCTS = [10, 30, 50, 70, 90];
const YEARS = 5;

function pctOf(vals: number[], p: number): number {
  const s = [...vals].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.round(((s.length - 1) * p) / 100))]!;
}

function riverFrom(rows: [string, number | null, number | null][], prices: Map<string, number>, idx: 1 | 2): River | null {
  const pts = rows.filter((r) => prices.has(r[0])).map((r) => ({ d: r[0], px: prices.get(r[0])!, v: r[idx] }));
  const vals = pts.map((p) => p.v).filter((v): v is number => v !== null);
  if (vals.length < 120) return null;
  const mult = new Map(PCTS.map((p) => [p, pctOf(vals, p)]));
  const base = pts.map((p) => (p.v ? p.px / p.v : null));
  const cur = pts[pts.length - 1]!;
  const rank = cur.v ? Math.round((vals.filter((v) => v <= cur.v!).length / vals.length) * 100) : null;
  const r2 = (x: number) => Math.round(x * 100) / 100;
  return {
    dates: pts.map((p) => p.d),
    price: pts.map((p) => r2(p.px)),
    ratio: pts.map((p) => (p.v ? r2(p.v) : null)),
    bands: PCTS.map((p) => ({
      pct: p,
      mult: r2(mult.get(p)!),
      line: base.map((b) => (b === null ? null : r2(b * mult.get(p)!))),
    })),
    current: cur.v,
    rank,
    lo: r2(Math.min(...vals)),
    hi: r2(Math.max(...vals)),
    perShare: cur.v ? r2(cur.px / cur.v) : null,
  };
}

function fillDaily(sampled: [string, number | null, number | null][], prices: Map<string, number>): [string, number | null, number | null][] {
  const known = sampled
    .filter(([d]) => prices.has(d))
    .map(([d, pe, pb]) => ({ d, eps: pe ? prices.get(d)! / pe : null, bv: pb ? prices.get(d)! / pb : null }))
    .sort((a, b) => (a.d < b.d ? -1 : 1));
  if (!known.length) return sampled;
  const out: [string, number | null, number | null][] = [];
  let k = 0;
  for (const d of [...prices.keys()].sort()) {
    while (k + 1 < known.length && known[k + 1]!.d <= d) k++;
    const { eps, bv } = known[k]!;
    const px = prices.get(d)!;
    out.push([d, eps ? Math.round((px / eps) * 100) / 100 : null, bv ? Math.round((px / bv) * 100) / 100 : null]);
  }
  return out;
}

// Yahoo quote (analyst EPS) with crumb + cookie, cached ~50 min.
let yahooAuth: { cookie: string; crumb: string; at: number } | null = null;

async function yahooQuote(code: string, market: "TWSE" | "TPEX"): Promise<Record<string, unknown>> {
  if (!yahooAuth || Date.now() - yahooAuth.at > 50 * 60 * 1000) {
    const res = await fetch("https://fc.yahoo.com", { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    const cookies = (res?.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).filter(Boolean).join("; ");
    const crumbRes = await fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", {
      headers: { "User-Agent": UA, Cookie: cookies },
      signal: AbortSignal.timeout(15_000),
    });
    const crumb = await crumbRes.text();
    yahooAuth = { cookie: cookies, crumb, at: Date.now() };
  }
  const sym = `${code}.${market === "TWSE" ? "TW" : "TWO"}`;
  const res = await fetch(
    `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(sym)}&crumb=${encodeURIComponent(yahooAuth.crumb)}`,
    { headers: { "User-Agent": UA, Cookie: yahooAuth.cookie }, signal: AbortSignal.timeout(15_000) },
  );
  if (!res.ok) throw new Error(`Yahoo quote HTTP ${res.status}`);
  const j = (await res.json()) as { quoteResponse?: { result?: Record<string, unknown>[] } };
  return j.quoteResponse?.result?.[0] ?? {};
}

/** The per-stock inputs of the forward-EPS block, fetched in parallel (the
 * old code fetched them one after another AFTER the river, ~3 s serial).
 * Same sources and the same failure fallbacks as before. */
interface FwdInputs {
  q: Record<string, unknown>;
  ttm: number | null;
  g: number | null;
}

async function forwardInputs(code: string, market: "TWSE" | "TPEX", store?: KvStore, priority = false): Promise<FwdInputs> {
  const [q, ttm, m] = await Promise.all([
    yahooQuote(code, market).catch(() => ({}) as Record<string, unknown>),
    // TTM EPS = sum of the last 4 quarters of announced (MOPS-filed) EPS —
    // never Yahoo's epsTrailingTwelveMonths, which uses a different share count.
    announcedEpsTtm(code, store).catch(() => null),
    fetchMonthRevenueEx(code, market, { store, priority }).then((r) => r.value).catch(() => null),
  ]);
  const g = m?.ytdYoy !== null && m?.ytdYoy !== undefined ? m.ytdYoy / 100 : null;
  return { q, ttm, g };
}

function forwardFrom(inp: FwdInputs, riverPe: River | null): ForwardEps {
  const q = inp.q;
  const price = typeof q["regularMarketPrice"] === "number" ? (q["regularMarketPrice"] as number) : null;
  const ttm = inp.ttm;
  const epsCur = typeof q["epsCurrentYear"] === "number" ? (q["epsCurrentYear"] as number) : null;
  const epsFwd = typeof q["epsForward"] === "number" ? (q["epsForward"] as number) : null;
  const out: ForwardEps = { price, epsTtm: ttm, source: null, eps: null, epsNext: epsFwd, note: "", growth: null, peFwd: null, bands: null, verdict: null };
  if (epsCur && epsCur > 0) {
    out.source = "consensus";
    out.eps = epsCur;
    out.note = "分析師預估（Yahoo 彙整的今年預估 EPS）";
  } else {
    let g = inp.g;
    if (g !== null && ttm && ttm > 0) {
      g = Math.max(-0.5, Math.min(1.5, g));
      out.source = "revenue";
      out.eps = ttm * (1 + g);
      out.growth = g;
      out.epsNext = null;
      out.note = `營收推估：近四季 EPS（公司公告）${ttm.toFixed(2)} × (1 + 今年累計營收年增 ${(g * 100).toFixed(0)}%)，假設獲利率不變`;
    }
  }
  if (out.eps && price) {
    out.peFwd = price / out.eps;
    if (riverPe) {
      out.bands = riverPe.bands.map((b) => ({ pct: b.pct, mult: b.mult, price: Math.round(b.mult * out.eps! * 100) / 100 }));
      const lo = out.bands[1]!.price;
      const hi = out.bands[3]!.price;
      out.verdict = price < lo ? "low" : price > hi ? "high" : "mid";
    }
  }
  return out;
}

// One BWIBBU month file per stock, memoised like the original app's disk
// cache (bw_<code>_<yyyymm>.json): a past month's PE/PB history never
// changes, so it is kept for the life of the process; only the current
// month expires (6 h). Without this, every new close made the river
// recompute re-fetch all 16 sampled months through the 1.2 s TWSE
// throttle — the main reason a cold valuation took 1–2 minutes while the
// app, reading its disk cache, felt instant.
const bwibbuCache = new Map<string, { at: number; v: [string, number | null, number | null][] }>();

/** Epoch ms of 00:00 Taipei on the first day of the month after (y, m):
 * a month file fetched after this is complete. */
function monthEndMs(y: number, m: number): number {
  return Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) - 8 * 3600 * 1000;
}

/** A past month's copy is final only if it was fetched after that month
 * ended; one fetched while it was still the current month is partial. */
function bwEntryFinal(y: number, m: number, at: number): boolean {
  return at >= monthEndMs(y, m);
}

function bwibbuMonth(code: string, y: number, m: number, priority = false): Promise<[string, number | null, number | null][]> {
  const t = taipeiToday();
  const cur = y === t.y && m === t.m;
  const ttl = cur ? 6 * 3600 * 1000 : Number.POSITIVE_INFINITY;
  const key = `${code}|${y}${String(m).padStart(2, "0")}`;
  const hit = bwibbuCache.get(key);
  if (hit && !cur && !bwEntryFinal(y, m, hit.at)) bwibbuCache.delete(key);
  return memo(bwibbuCache, key, ttl, async () => {
    const ymd = `${y}${String(m).padStart(2, "0")}01`;
    const j = (await fetchRaw(`https://www.twse.com.tw/rwd/zh/afterTrading/BWIBBU?stockNo=${code}&date=${ymd}&response=json`, { priority })) as {
      stat?: string;
      data?: string[][];
    };
    if (j.stat !== "OK") return [];
    const rows: [string, number | null, number | null][] = [];
    for (const r of j.data ?? []) {
      const d = rocToIso(String(r[0]).replace("年", "/").replace("月", "/").replace("日", ""));
      if (!d) continue;
      const pe = pnum(r[3]);
      const pb = pnum(r[4]);
      rows.push([d, pe && pe > 0 ? pe : null, pb && pb > 0 ? pb : null]);
    }
    return rows;
  });
}

/** Seed this stock's BWIBBU months from its persisted copy (`bw:{code}`,
 * month → {at, rows}). Same validity as the in-process memo: past months
 * are final (if fetched after they ended), the current month 6 h. */
async function seedBwibbu(code: string, store?: KvStore): Promise<void> {
  if (!store) return;
  try {
    const hit = await store.get(`bw:${code}`);
    if (!hit) return;
    const obj = JSON.parse(hit.payload) as Record<string, { at: number; rows: [string, number | null, number | null][] }>;
    for (const [ym, e] of Object.entries(obj)) {
      const key = `${code}|${ym}`;
      const have = bwibbuCache.get(key);
      if (!Array.isArray(e.rows) || typeof e.at !== "number" || (have && have.at >= e.at)) continue;
      // A persisted CURRENT month is reused only if it already has the
      // latest close day (stricter than the 6 h memo: a copy taken before
      // today's file was published must not stand in for it).
      const t = taipeiToday();
      if (ym === `${t.y}${String(t.m).padStart(2, "0")}` && (e.rows[e.rows.length - 1]?.[0] ?? "") < lastCloseDay()) continue;
      bwibbuCache.set(key, { at: e.at, v: e.rows });
    }
  } catch {
    // fetch as before
  }
}

function persistBwibbu(code: string): void {
  const obj: Record<string, { at: number; rows: [string, number | null, number | null][] }> = {};
  for (const [k, e] of bwibbuCache) {
    if (!k.startsWith(`${code}|`) || !e.v.length) continue; // empty months are re-fetched, not pinned
    obj[k.slice(code.length + 1)] = { at: e.at, rows: e.v };
  }
  if (Object.keys(obj).length) persistLater(`bw:${code}`, new Date().toISOString(), JSON.stringify(obj));
}

/** The sampled BWIBBU months, NEWEST first (the result is date-sorted, so
 * the order only decides which months arrive first: the newest ones carry
 * the current PE / PB for the partial answer). */
function twseSampleMonths(): [number, number][] {
  const t = taipeiToday();
  const all = monthStarts(YEARS * 12, t.y, t.m);
  return all.filter((_, i) => i % 4 === 0 || i === all.length - 1).reverse();
}

async function pePbTwse(code: string, progress: (done: number, total: number) => void, priority = false): Promise<[string, number | null, number | null][]> {
  const ms = twseSampleMonths();
  let done = 0;
  const parts = await pool(ms, 4, async ([y, m]) => {
    const rows = await bwibbuMonth(code, y, m, priority);
    done++;
    progress(done, ms.length);
    return rows;
  });
  return parts.flatMap((p) => p ?? []).sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

const TPEX_PE_URL = "https://www.tpex.org.tw/www/zh-tw/afterTrading/peQryDate?date={d}&id=&response=json";
const tpexPeDayCache = new Map<string, Promise<Map<string, [number | null, number | null]>>>();

/** Market-wide TPEx PE/PB day file, shared by every TPEx stock's river and
 * persisted as `day:tpexpe:TPEX:{date}` (21 files per cold river, 28 s
 * measured, were re-fetched for every stock). */
function tpexPeDay(dateIso: string, store?: KvStore, priority = false): Promise<Map<string, [number | null, number | null]>> {
  const enc = (v: [number | null, number | null]) => v;
  const dec = (x: unknown) => x as [number | null, number | null];
  return sharedDay(tpexPeDayCache, "tpexpe", "TPEX", dateIso, store, enc, dec, async () => {
    const out = new Map<string, [number | null, number | null]>();
    try {
      const j = (await fetchRaw(TPEX_PE_URL.replace("{d}", dateIso.replace(/-/g, "/")), { priority })) as { tables?: { data?: string[][] }[] };
      const table = (j.tables ?? []).find((t) => (t.data?.length ?? 0) > 50);
      for (const r of table?.data ?? []) {
        const pe = pnum(r[2]);
        const pb = pnum(r[6]);
        out.set(String(r[0]).trim(), [pe && pe > 0 ? pe : null, pb && pb > 0 ? pb : null]);
      }
    } catch {
      return out;
    }
    return out;
  });
}

function tpexPicks(prices: Map<string, number>): string[] {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 365 * YEARS);
  const cutoffIso = cutoff.toISOString().slice(0, 10);
  const days = [...prices.keys()].filter((d) => d >= cutoffIso).sort();
  const seen = new Set<string>();
  const pick: string[] = [];
  for (let i = days.length - 1; i >= 0; i--) {
    const d = days[i]!;
    const q = `${d.slice(0, 4)}-${Math.floor((Number(d.slice(5, 7)) - 1) / 3)}`;
    if (!seen.has(q)) {
      seen.add(q);
      pick.push(d);
    }
  }
  pick.sort();
  return pick;
}

async function pePbTpex(
  code: string,
  prices: Map<string, number>,
  progress: (done: number, total: number) => void,
  store?: KvStore,
  priority = false,
): Promise<[string, number | null, number | null][]> {
  const pick = tpexPicks(prices);
  let done = 0;
  const parts = await pool(pick, 4, async (d) => {
    const day = await tpexPeDay(d, store, priority);
    done++;
    progress(done, pick.length);
    const row = day.get(code);
    return row ? ([d, row[0], row[1]] as [string, number | null, number | null]) : null;
  });
  return parts.filter((r): r is [string, number | null, number | null] => r !== null).sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

export interface ValuationJob {
  status: "loading" | "ok" | "error";
  done: number;
  total: number;
  result: ValuationResult | null;
  error: string | null;
  at: number;
  /** The latest-close day this job was started for (lastCloseDay() at
   * creation). An "ok" job is reused only while that day is still the
   * latest close, so a new close always triggers a recompute — the old
   * 20 h wall-clock window could serve yesterday's river under today's
   * date. (Keyed on the target day, not the last bar date, so holidays —
   * which lastCloseDay() ignores — don't cause endless recomputes.) */
  target: string;
  /** Fields available before the river is done (cold first open): the
   * current PE/PB and the forward-EPS block without river bands. Only
   * meaningful while status is "loading"; the client labels them as
   * partial. null until any of them is known. */
  partial: { peNow: number | null; pbNow: number | null; fwd: ForwardEps | null } | null;
  /** Resolves when the job leaves "loading". */
  settled: Promise<void>;
}

const valuationJobs = new Map<string, ValuationJob>();

/** Newest non-null pe (idx 1) or pb (idx 2) of a date-sorted sample series. */
function latestOf(rows: [string, number | null, number | null][], idx: 1 | 2): number | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const v = rows[i]![idx];
    if (v !== null && v !== undefined) return v;
  }
  return null;
}

async function computeValuation(code: string, market: "TWSE" | "TPEX", job: ValuationJob, store?: KvStore, priority = false): Promise<void> {
  const setPartial = (p: Partial<NonNullable<ValuationJob["partial"]>>) => {
    if (job.status !== "loading") return;
    job.partial = { peNow: null, pbNow: null, fwd: null, ...(job.partial ?? {}), ...p };
  };
  // Forward-EPS inputs and the 5-year bars start together with the river
  // (they used to run one after another, after it).
  const fwdP = forwardInputs(code, market, store, priority);
  fwdP.then((inp) => setPartial({ fwd: forwardFrom(inp, null) }), () => undefined);
  const barsP = fetchChart5y(code, market);
  barsP.catch(() => undefined);
  if (market !== "TWSE") {
    const bars = await barsP;
    const prices = new Map(bars.map((b) => [b.date, b.c]));
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 365 * YEARS);
    const cutoffIso = cutoff.toISOString().slice(0, 10);
    const recentPrices = new Map([...prices.entries()].filter(([d]) => d >= cutoffIso));
    const picks = tpexPicks(prices);
    const newest = picks[picks.length - 1];
    if (newest) {
      tpexPeDay(newest, store, priority).then((m) => {
        const r = m.get(code);
        if (r) setPartial({ peNow: r[0], pbNow: r[1] });
      }, () => undefined);
    }
    const raw = await pePbTpex(code, prices, (d, t) => {
      job.done = d;
      job.total = t;
    }, store, priority);
    const rows = raw.length ? fillDaily(raw, recentPrices) : [];
    const pe = rows.length ? riverFrom(rows, prices, 1) : null;
    const pb = rows.length ? riverFrom(rows, prices, 2) : null;
    if (pe || pb) {
      const fwd = forwardFrom(await fwdP, pe);
      // result before status: a poll must never see "ok" with no result
      // (the old code set status first and awaited forwardEps after).
      job.result = { supported: true, pe, pb, peNow: latestOf(raw, 1), pbNow: latestOf(raw, 2), yieldNow: null, fwd };
      job.status = "ok";
      return;
    }
    let cur: Record<string, unknown> | undefined;
    let curError: string | null = null;
    try {
      const rowsNow = (await fetchRaw("https://www.tpex.org.tw/openapi/v1/tpex_mainboard_peratio_analysis", { priority })) as Record<string, unknown>[];
      cur = rowsNow.find((r) => r["SecuritiesCompanyCode"] === code);
      if (!cur) curError = "櫃買本益比資料沒有這檔";
    } catch (e) {
      cur = undefined;
      curError = e instanceof Error ? e.message : String(e);
    }
    // Neither a river series nor a current value: a failure, not an
    // empty success (it used to be persisted as "ok" for the whole day).
    if (!cur) throw new Error(`估值資料取得失敗：${curError ?? "無資料"}`);
    const fwd = forwardFrom(await fwdP, null);
    job.result = {
      supported: false,
      pe: null,
      pb: null,
      peNow: pnum(cur?.["PriceEarningRatio"]),
      pbNow: pnum(cur?.["PriceBookRatio"]),
      yieldNow: pnum(cur?.["YieldRatio"]),
      fwd,
    };
    job.status = "ok";
    return;
  }
  await seedBwibbu(code, store);
  // Partial current PE / PB, exactly as latestOf(sampled) will give it: walk
  // the sampled months newest first (they share the river's fetches) and
  // take the newest non-null value of each once every newer month is in.
  void (async () => {
    let peNow: number | null = null;
    let pbNow: number | null = null;
    for (const [y, m] of twseSampleMonths()) {
      if (job.status !== "loading" || (peNow !== null && pbNow !== null)) return;
      const rows = await bwibbuMonth(code, y, m, priority);
      if (peNow === null) peNow = latestOf(rows, 1);
      if (pbNow === null) pbNow = latestOf(rows, 2);
      if (peNow !== null || pbNow !== null) setPartial({ peNow, pbNow });
    }
  })().catch(() => undefined);
  const sampledP = pePbTwse(code, (d, tt) => {
    job.done = d;
    job.total = tt;
  }, priority);
  sampledP.catch(() => undefined);
  const bars = await barsP;
  const prices = new Map(bars.map((b) => [b.date, b.c]));
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 365 * YEARS);
  const cutoffIso = cutoff.toISOString().slice(0, 10);
  const recentPrices = new Map([...prices.entries()].filter(([d]) => d >= cutoffIso));
  const sampled = await sampledP;
  persistBwibbu(code);
  if (!sampled.length) throw new Error("估值資料取得失敗：交易所沒有回傳本益比／淨值比資料");
  const rows = fillDaily(sampled, recentPrices);
  const pe = riverFrom(rows, prices, 1);
  const pb = riverFrom(rows, prices, 2);
  // Loss-makers have pe filtered to null and a river can be empty; with
  // neither river nor a current value there is nothing worth persisting.
  if (!pe && !pb) throw new Error("估值資料不足：本益比與淨值比都沒有可用序列");
  const fwd = forwardFrom(await fwdP, pe);
  job.result = { supported: true, pe, pb, peNow: latestOf(sampled, 1), pbNow: latestOf(sampled, 2), yieldNow: null, fwd };
  job.status = "ok";
}

/** Start (or poll) the background PE/PB river computation for one stock.
 * `store` lets the job read / queue the persisted shared files; `priority`
 * puts an interactive job's exchange requests ahead of background work. */
export function valuationJob(code: string, market: "TWSE" | "TPEX", opts: { store?: KvStore; priority?: boolean } = {}): ValuationJob {
  const existing = valuationJobs.get(code);
  if (existing && !(existing.status === "error" && Date.now() - existing.at > 60_000)) {
    if (existing.status !== "ok" || existing.target === lastCloseDay()) return existing;
  }
  const job: ValuationJob = {
    status: "loading",
    done: 0,
    total: 0,
    result: null,
    error: null,
    at: Date.now(),
    target: lastCloseDay(),
    partial: null,
    settled: Promise.resolve(),
  };
  valuationJobs.set(code, job);
  job.settled = (async () => {
    try {
      await computeValuation(code, market, job, opts.store, opts.priority ?? false);
      job.at = Date.now();
    } catch (e) {
      job.error = e instanceof Error ? e.message : "估值資料讀取失敗";
      job.status = "error";
      job.at = Date.now();
    }
  })();
  return job;
}

// ---------------------------------------------------------------- TDCC big holders (大戶)

export const LEVEL_LABELS = [
  "1–999 股", "1–5 張", "5–10 張", "10–15 張", "15–20 張", "20–30 張", "30–40 張", "40–50 張",
  "50–100 張", "100–200 張", "200–400 張", "400–600 張", "600–800 張", "800–1,000 張", "1,000 張以上",
];

export interface HolderWeek {
  date: string;
  bigPct: number;
  bigShares: number;
  bigPeople: number;
  kPct: number;
  kShares: number;
  kPeople: number;
  totalShares: number;
  totalPeople: number;
  levels: { level: number; label: string; people: number; shares: number; pct: number }[];
}

const TDCC_URL = "https://www.tdcc.com.tw/portal/zh/smWeb/qryStock";
let tdccCookies = "";
let tdccToken: string | null = null;
let tdccChain: Promise<unknown> = Promise.resolve();

function tdccSerial<T>(fn: () => Promise<T>): Promise<T> {
  const run = tdccChain.then(fn, fn);
  tdccChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function tdccOpen(body?: string): Promise<string> {
  await throttle("www.tdcc.com.tw");
  const res = await fetch(TDCC_URL, {
    method: body ? "POST" : "GET",
    headers: {
      "User-Agent": UA,
      ...(tdccCookies ? { Cookie: tdccCookies } : {}),
      ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
    },
    body,
    signal: AbortSignal.timeout(40_000),
  });
  const setCookies = res.headers.getSetCookie?.() ?? [];
  if (setCookies.length) tdccCookies = setCookies.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
  if (!res.ok) throw new Error(`TDCC HTTP ${res.status}`);
  return res.text();
}

/** The TDCC week list (newest first): same 6 h validity as before, now
 * also persisted (`tdcc:dates`) so a new process does not have to open the
 * TDCC page (~2 s) before it can even look up the stored weeks. A copy from
 * the DB carries no session token; tdccWeek opens a session itself. */
async function tdccDates(store?: KvStore): Promise<string[]> {
  const sf = await sharedFile(
    "tdcc:dates",
    6 * 3600 * 1000,
    store,
    () =>
      tdccSerial(async () => {
        const page = await tdccOpen();
        const dates = [...page.matchAll(/<option value="(\d{8})"/g)].map((m) => m[1]!);
        const tok = page.match(/name="SYNCHRONIZER_TOKEN" value="([^"]+)"/);
        tdccToken = tok?.[1] ?? null;
        return dates;
      }),
    (v) => v.length > 0,
  );
  return sf.fresh;
}

export type TdccLevels = { level: number; people: number; shares: number; pct: number }[];
const tdccWeekCache = new Map<string, TdccLevels>();

function tdccWeek(code: string, date: string, newest: string): Promise<{ level: number; people: number; shares: number; pct: number }[] | null> {
  const key = `${code}|${date}`;
  const hit = tdccWeekCache.get(key);
  if (hit !== undefined) return Promise.resolve(hit);
  return tdccSerial(async () => {
    const cached = tdccWeekCache.get(key);
    if (cached !== undefined) return cached;
    if (!tdccToken) {
      const page = await tdccOpen();
      const tok = page.match(/name="SYNCHRONIZER_TOKEN" value="([^"]+)"/);
      tdccToken = tok?.[1] ?? null;
    }
    const body = new URLSearchParams({
      SYNCHRONIZER_TOKEN: tdccToken ?? "",
      SYNCHRONIZER_URI: "/portal/zh/smWeb/qryStock",
      method: "submit",
      firDate: newest,
      scaDate: date,
      sqlMethod: "StockNo",
      stockNo: code,
      stockName: "",
    }).toString();
    const html = await tdccOpen(body);
    const tok = html.match(/name="SYNCHRONIZER_TOKEN" value="([^"]+)"/);
    tdccToken = tok?.[1] ?? tdccToken;
    const levels: { level: number; people: number; shares: number; pct: number }[] = [];
    for (const tr of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
      const cells = [...tr[1]!.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/g)].map((c) =>
        c[1]!.replace(/<[^>]+>|\s+/g, " ").trim(),
      );
      if (cells.length >= 5 && /^\d+$/.test(cells[0]!)) {
        const lv = Number(cells[0]);
        if (lv >= 1 && lv <= 15) {
          levels.push({ level: lv, people: num0(cells[2]), shares: num0(cells[3]), pct: num0(cells[4]) });
        }
      }
    }
    const out = levels.length === 15 ? levels : null;
    // Only a fully parsed week is memoised: a parse failure (token
    // expired, page not as expected) used to be pinned as null for the
    // whole process lifetime.
    if (out) tdccWeekCache.set(key, out);
    else tdccToken = null; // force a fresh session token on the next try
    return out;
  });
}

function holderWeekOf(d: string, raw: TdccLevels): HolderWeek {
  const levels = raw.map((lv) => ({ level: lv.level, label: LEVEL_LABELS[lv.level - 1]!, people: lv.people, shares: lv.shares, pct: lv.pct }));
  const big = levels.filter((lv) => lv.level >= 12);
  const k = levels[14]!;
  return {
    date: `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`,
    bigPct: big.reduce((a, lv) => a + lv.pct, 0),
    bigShares: big.reduce((a, lv) => a + lv.shares, 0),
    bigPeople: big.reduce((a, lv) => a + lv.people, 0),
    kPct: k.pct,
    kShares: k.shares,
    kPeople: k.people,
    totalShares: levels.reduce((a, lv) => a + lv.shares, 0),
    totalPeople: levels.reduce((a, lv) => a + lv.people, 0),
    levels,
  };
}

export interface HolderFetch {
  /** Oldest first. */
  weeks: HolderWeek[];
  /** Raw per-week levels keyed YYYYMMDD (known + newly fetched) — what the
   * caller persists; historical weeks never change. */
  levelsByDate: Record<string, TdccLevels>;
  /** Weeks of the requested window still not available. */
  missing: number;
  /** Weeks fetched from TDCC in this call. */
  fetched: number;
}

/** Weekly big-holder history. Big holder = level 12+ (400 lots and above).
 * `known` carries weeks already persisted (they never change, so only
 * the missing weeks are fetched, newest first); `budgetMs` bounds this
 * call so a cold 30-week fetch (~30 × 1.2 s serialised) can be spread
 * over several requests instead of blocking one for 40–110 s. */
export async function fetchHolders(
  code: string,
  weeks = 30,
  opts: { known?: Record<string, TdccLevels>; budgetMs?: number; peek?: boolean; store?: KvStore } = {},
): Promise<HolderFetch> {
  let all: string[] | undefined;
  if (opts.peek) {
    // Peek: never wait on TDCC. No week list yet (still loading) = nothing known.
    const [d] = await settleBy([tdccDates(opts.store)], Date.now() + (opts.budgetMs ?? 0));
    all = d;
    if (!all) return { weeks: [], levelsByDate: {}, missing: weeks, fetched: 0 };
  } else all = await tdccDates(opts.store);
  const dates = all.slice(0, weeks);
  const levelsByDate: Record<string, TdccLevels> = {};
  const deadline = opts.budgetMs !== undefined ? Date.now() + opts.budgetMs : Number.POSITIVE_INFINITY;
  let fetched = 0;
  let consecutiveFail = 0;
  for (const d of dates) {
    const k = opts.known?.[d];
    if (k && k.length === 15) {
      levelsByDate[d] = k;
      continue;
    }
    if (opts.peek) {
      // Weeks the background fill has fetched in this process.
      const mem = tdccWeekCache.get(`${code}|${d}`);
      if (mem) {
        levelsByDate[d] = mem;
        fetched++;
      }
      continue;
    }
    if (Date.now() >= deadline || consecutiveFail >= 3) continue;
    try {
      const raw = await tdccWeek(code, d, dates[0]!);
      if (raw) {
        levelsByDate[d] = raw;
        fetched++;
        consecutiveFail = 0;
      } else consecutiveFail++;
    } catch {
      consecutiveFail++;
    }
  }
  const out = dates.filter((d) => levelsByDate[d]).map((d) => holderWeekOf(d, levelsByDate[d]!));
  out.sort((a, b) => (a.date < b.date ? -1 : 1));
  return { weeks: out, levelsByDate, missing: dates.length - out.length, fetched };
}

const holdersFills = new Map<string, Promise<unknown>>();

/** Fetch all missing big-holder weeks of one stock in the background
 * (newest first, serialised + throttled as before), at most one fill per
 * stock. Results land in the in-process week memo; tab calls read them with
 * `peek` and persist them (`tdcc:{code}`) while their request is live. */
export function startHoldersFill(code: string, known: Record<string, TdccLevels>, store?: KvStore): void {
  if (holdersFills.has(code)) return;
  const p = fetchHolders(code, 30, { known, store })
    .catch(() => undefined)
    .finally(() => holdersFills.delete(code));
  holdersFills.set(code, p);
}

export function holdersFillRunning(code: string): boolean {
  return holdersFills.has(code);
}

