// Actions for 強勢股診斷: the daily strong-stock list, single-stock
// diagnosis (five tabs, aligned with the user's tw-stock-claude v1.25),
// holdings / watch list / re-entry watch, settings and backup. Trading
// rules are the user's own backtested ones — see market.ts (strong-stock
// screen + E2 entry) and rules.ts (wide defense-price ladder).

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { desc, eq, inArray, like } from "drizzle-orm";
import * as schema from "./schema";
import {
  entryStatus,
  entryStop,
  featuresAt,
  fetchMarketMaps,
  fetchTwii,
  marketMapsFresh,
  peekMarketMaps,
  qualifiesWithThreshold,
  runMarketScan,
  type EntryStatus,
  type StockInfo,
} from "./market";
import {
  adjustEvents,
  factorAfter,
  fetchAnnouncedYtdEx,
  fetchChips,
  fetchChipsEx,
  fetchDaytrade,
  fetchDaytradeEx,
  fetchHistory,
  fetchHolders,
  fetchIndustry,
  fetchMargins,
  fetchMarginsEx,
  fetchMonthRevenueEx,
  fetchNews,
  flushPendingWrites,
  holdersFillRunning,
  sleep,
  startHoldersFill,
  fetchQuarters,
  fetchRaw,
  fundamentalVerdicts,
  isProvisional,
  lastCloseDay,
  setScanHint,
  valuationJob,
  type AdjBar,
  type KvStore,
  type TdccLevels,
  type ValuationJob,
} from "./detail";
import {
  DEFAULT_CFG,
  diagnosePosition,
  flowRows,
  newsSummary,
  reentryStatus,
  replay,
  temperature,
  tierName,
  trailStep,
  trendText,
  type Cfg,
} from "./rules";

// ---------------------------------------------------------------- settings

export interface Account {
  id: string;
  name: string;
  capital: number;
}

interface AppSettings {
  accounts: Account[];
  risk: number;
}

const DEFAULT_SETTINGS: AppSettings = {
  accounts: [{ id: "a1", name: "帳戶 1", capital: 0 }],
  risk: 0.01,
};

async function loadSettings(ctx: Ctx): Promise<AppSettings> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.settings).where(eq(schema.settings.id, 1));
  if (!rows[0]) return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as AppSettings;
  try {
    const parsed = JSON.parse(rows[0].json) as Partial<AppSettings>;
    const accounts =
      Array.isArray(parsed.accounts) && parsed.accounts.length
        ? parsed.accounts.map((a, i) => ({
            id: String(a.id || `a${i + 1}`),
            name: String(a.name || `帳戶 ${i + 1}`),
            capital: typeof a.capital === "number" && a.capital >= 0 ? a.capital : 0,
          }))
        : DEFAULT_SETTINGS.accounts;
    const risk = typeof parsed.risk === "number" && parsed.risk >= 0.001 && parsed.risk <= 0.05 ? parsed.risk : 0.01;
    return { accounts, risk };
  } catch {
    return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as AppSettings;
  }
}

async function saveSettings(ctx: Ctx, s: AppSettings): Promise<void> {
  const db = ctx.db<typeof schema>();
  const json = JSON.stringify(s);
  const rows = await db.select().from(schema.settings).where(eq(schema.settings.id, 1));
  if (rows[0]) await db.update(schema.settings).set({ json }).where(eq(schema.settings.id, 1));
  else await db.insert(schema.settings).values({ id: 1, json });
}

function cfgOf(s: AppSettings): Cfg {
  return { ...DEFAULT_CFG, riskPerTrade: s.risk };
}

const totalCapital = (s: AppSettings) => s.accounts.reduce((a, x) => a + x.capital, 0);

// ---------------------------------------------------------------- position ratchet (positions.advance)

/** Observation-only companion to rules.replay: runs the same trailStep
 * sequence over a window of NEW bars (seeded with the stored ratchet
 * state) and reports the most recent bar on which the stop rose and the
 * stop value just before that rise. Its stop / peak / tier outputs are
 * discarded — advancePosition always takes those from rules.replay, so
 * the defense-price algorithm itself is untouched. Used solely to
 * record genuine, newly-observed stop raises into position_states;
 * history that was never recorded is never reconstructed. */
function replayTrack(
  rows: AdjBar[],
  cost: number,
  cfg: Cfg,
  start: number,
  peak: number | null = null,
  stop: number | null = null,
): { stop: number; peak: number; tier: string; prevStop: number | null; changedOn: string | null } {
  let tier = tierName(peak === null ? 0 : peak / cost - 1);
  let pk = peak;
  let st = stop;
  let prevStop: number | null = null;
  let changedOn: string | null = null;
  for (let i = Math.max(start, 14); i < rows.length; i++) {
    const r = trailStep(rows.slice(Math.max(0, i - 45), i + 1), cost, cfg, pk, st);
    if (st !== null && r.stop !== st) {
      prevStop = st;
      changedOn = rows[i]!.date;
    }
    st = r.stop;
    pk = r.peak;
    tier = r.tier;
  }
  if (st === null || pk === null) {
    const r = trailStep(rows.slice(-46), cost, cfg, pk, st);
    return { ...r, prevStop: null, changedOn: null };
  }
  return { stop: st, peak: pk, tier, prevStop, changedOn };
}

async function advancePosition(
  ctx: Ctx,
  code: string,
  account: string,
  rows: AdjBar[],
  cost: number,
  buy: string | null,
  events: { date: string; factor: number }[],
  cfg: Cfg,
): Promise<{ stop: number; peak: number; tier: string }> {
  const db = ctx.db<typeof schema>();
  const key = `${code}|${account}`;
  const found = await db.select().from(schema.positionStates).where(eq(schema.positionStates.key, key));
  const state = found[0];
  const lastDate = rows[rows.length - 1]!.date;
  const upsert = async (stop: number, peak: number, adj: number, prevStop: number | null, stopChangedOn: string | null) => {
    const values = { key, cost, buy, peak, stop, asof: lastDate, adj, prevStop, stopChangedOn };
    if (state) await db.update(schema.positionStates).set(values).where(eq(schema.positionStates.key, key));
    else await db.insert(schema.positionStates).values(values);
  };
  if (!state || state.cost !== cost || state.buy !== buy) {
    let start = rows.length - 1;
    if (buy) {
      const i = rows.findIndex((r) => r.date >= buy);
      start = i === -1 ? rows.length - 1 : i;
    }
    const adj = buy ? factorAfter(events, buy) : 1;
    const r = replay(rows, cost * adj, cfg, start);
    // A fresh (re)computation establishes the current stop; it is not an
    // observed raise, so the change record starts empty. Past raises of
    // an existing position were never stored anywhere and are not
    // reconstructed — the record only fills from real raises observed
    // by the incremental path below from now on.
    await upsert(r.stop, r.peak, adj, null, null);
    return r;
  }
  const F = factorAfter(events, state.asof);
  const adj = state.adj * F;
  let stop = state.stop * F;
  let peak = state.peak * F;
  let tier = tierName(peak / (cost * adj) - 1);
  // Carried-over change record, rescaled into the current adjusted-price
  // basis; an ex-dividend rescale alone is not a ratchet raise.
  let prevStop = state.prevStop !== null && state.prevStop !== undefined ? state.prevStop * F : null;
  let stopChangedOn = state.stopChangedOn ?? null;
  let start = rows.findIndex((r) => r.date > state.asof);
  if (start === -1) start = rows.length;
  if (start < rows.length) {
    // Seeds BEFORE the new bars are applied — the observation below must
    // start from these, not from replay's result, or it would see the
    // stop already at its final value and never register a raise.
    const seedPeak = peak;
    const seedStop = stop;
    const r = replay(rows, cost * adj, cfg, start, seedPeak, seedStop);
    stop = r.stop;
    peak = r.peak;
    tier = r.tier;
    // Record a raise only when one genuinely happens across these new
    // bars: replayTrack observes the same steps replay just applied and
    // reports the last bar whose step lifted the stop.
    const observed = replayTrack(rows, cost * adj, cfg, start, seedPeak, seedStop);
    if (observed.changedOn !== null) {
      prevStop = observed.prevStop;
      stopChangedOn = observed.changedOn;
    }
  }
  await upsert(stop, peak, adj, prevStop, stopChangedOn);
  return { stop, peak, tier };
}

async function deletePositionState(ctx: Ctx, code: string, account: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  await db.delete(schema.positionStates).where(eq(schema.positionStates.key, `${code}|${account}`));
}

async function renamePositionState(ctx: Ctx, code: string, from: string, to: string): Promise<void> {
  const db = ctx.db<typeof schema>();
  const oldKey = `${code}|${from}`;
  const newKey = `${code}|${to}`;
  const found = await db.select().from(schema.positionStates).where(eq(schema.positionStates.key, oldKey));
  if (!found[0]) return;
  const clash = await db.select().from(schema.positionStates).where(eq(schema.positionStates.key, newKey));
  if (clash[0]) return;
  await db.update(schema.positionStates).set({ key: newKey }).where(eq(schema.positionStates.key, oldKey));
}

// ---------------------------------------------------------------- shared bits

const r2 = (x: number) => Math.round(x * 100) / 100;

function stockOrThrow(maps: StockInfo[], code: string): StockInfo {
  const info = maps.find((m) => m.code === code);
  if (!info) throw new Error("找不到這個代號，請確認是上市或上櫃的股票代號");
  return info;
}

const markSchema = z
  .object({
    note: z.string().nullable(),
    alert_price: z.number().nullable(),
    alert_dir: z.string().nullable(),
    log: z.array(z.object({ d: z.string(), t: z.string() })),
  })
  .nullable();

type MarkOut = z.infer<typeof markSchema>;

async function loadMark(ctx: Ctx, code: string, account: string): Promise<MarkOut> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.marks).where(eq(schema.marks.key, `${code}@${account}`));
  const m = rows[0];
  if (!m) return null;
  let log: { d: string; t: string }[] = [];
  try {
    const parsed = JSON.parse(m.logJson) as unknown;
    if (Array.isArray(parsed)) log = parsed as { d: string; t: string }[];
  } catch {
    log = [];
  }
  return { note: m.note, alert_price: m.alertPrice, alert_dir: m.alertDir, log };
}

function addDaysStr(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function taipeiTodayIso(): string {
  const t = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
  const p = (x: number) => String(x).padStart(2, "0");
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

async function poolMap<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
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

/** Race a promise against a timeout; resolves null on timeout (the fetch keeps warming its cache). */
function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return Promise.race([p, new Promise<null>((res) => setTimeout(() => res(null), ms))]);
}

// ---------------------------------------------------------------------------
// Intraday quotes (display only) — deliberately isolated from every
// close-based path. This never reads or writes diag_cache (`ov:`, `fund:`,
// ...), position_states, holdings or any other table, and never calls
// getPortfolio / diagnosePosition / advancePosition, so the close-based
// verdicts, ratcheted stops and fee/tax P&L cannot be polluted by a
// mid-session price. Source is the Yahoo chart v8 `meta` block (the same
// host the daily bars already use); the v7 quote endpoint returns 401
// Unauthorized from this environment, so it is not used.
// regularMarketPrice is Yahoo's delayed (~15 min) Taiwan quote and
// regularMarketTime is its quote time — both are shown on the card, never
// presented as real-time. One chart request per symbol (range=1d, the
// lightest payload); results are memoised in memory for 60 s so the
// holdings page's 3-minute poll and concurrent renders share one fetch.

function taipeiHm(d: Date): string {
  const p = (x: number) => String(x).padStart(2, "0");
  const t = new Date(d.toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
  return `${p(t.getHours())}:${p(t.getMinutes())}`;
}

function taipeiSessionOpen(nowMs: number): boolean {
  const t = new Date(new Date(nowMs).toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
  const dow = t.getDay();
  if (dow === 0 || dow === 6) return false;
  const mins = t.getHours() * 60 + t.getMinutes();
  return mins >= 9 * 60 && mins < 13 * 60 + 30;
}

async function fetchIntradayMeta(
  code: string,
  market: "TWSE" | "TPEX",
): Promise<{
  price: number | null;
  prevClose: number | null;
  quoteTime: string | null;
  marketOpen: boolean;
}> {
  const symbol = `${code}.${market === "TWSE" ? "TW" : "TWO"}`;
  let lastErr: unknown = null;
  for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
    try {
      const j = (await fetchRaw(
        `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=1d`,
        { timeoutMs: 15_000 },
      )) as {
        chart?: {
          result?: {
            meta?: {
              regularMarketPrice?: unknown;
              regularMarketTime?: unknown;
              chartPreviousClose?: unknown;
              currentTradingPeriod?: { regular?: { start?: unknown; end?: unknown } };
            };
          }[];
        };
      };
      const meta = j.chart?.result?.[0]?.meta;
      if (!meta) throw new Error("Yahoo 沒有回傳報價");
      const price = typeof meta.regularMarketPrice === "number" ? meta.regularMarketPrice : null;
      const prevClose = typeof meta.chartPreviousClose === "number" ? meta.chartPreviousClose : null;
      const qt = typeof meta.regularMarketTime === "number" ? meta.regularMarketTime * 1000 : null;
      const period = meta.currentTradingPeriod?.regular;
      const start = typeof period?.start === "number" ? period.start * 1000 : null;
      const end = typeof period?.end === "number" ? period.end * 1000 : null;
      const nowMs = Date.now();
      const marketOpen =
        start !== null && end !== null ? nowMs >= start && nowMs < end : taipeiSessionOpen(nowMs);
      return {
        price,
        prevClose,
        quoteTime: qt !== null ? taipeiHm(new Date(qt)) : null,
        marketOpen,
      };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Yahoo 報價沒有回傳");
}

// 60-second in-memory memo keyed by the requested symbols, so the holdings
// page's poll and any concurrent renders share one Yahoo round-trip.
let quotesMemo: { at: number; key: string; res: z.infer<typeof intradayResponse> } | null = null;
const QUOTES_TTL_MS = 60_000;

// ---------------------------------------------------------------- persistent diagnosis cache
// Computed diagnosis payloads are stored in `diag_cache` keyed by section
// + code (+ account where the payload depends on a holding). A row is
// served only while its asof is still the latest close day, so yesterday's
// close is never passed off as today's. The daily scan prewarms the rows
// for every candidate and holding right after the close.

async function cacheGet(ctx: Ctx, key: string): Promise<{ asof: string; payload: string } | null> {
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db.select().from(schema.diagCache).where(eq(schema.diagCache.key, key));
    return rows[0] ? { asof: rows[0].asof, payload: rows[0].payload } : null;
  } catch {
    return null; // cache is an optimisation; a read failure must not break diagnosis
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Cache-write failures used to be swallowed silently, which made a
// broken write path indistinguishable from a slow data source (a stock
// whose ov:/chips: row never landed looked exactly like a cold fetch on
// every single open). Failures are now recorded in a small in-process
// log — surfaced in getPortfolio's debug block — and cacheSet reports
// success/failure to its caller.
const cacheWriteFailures: { key: string; at: string; error: string }[] = [];
function noteCacheWriteFailure(key: string, e: unknown): void {
  cacheWriteFailures.push({ key, at: new Date().toISOString(), error: errText(e) });
  if (cacheWriteFailures.length > 50) cacheWriteFailures.splice(0, cacheWriteFailures.length - 50);
}

async function cacheSet(ctx: Ctx, key: string, asof: string, payload: string): Promise<boolean> {
  try {
    const db = ctx.db<typeof schema>();
    // Atomic upsert: the old select-then-insert raced when the prewarm and
    // a user action wrote the same key, and the loser's insert hit the
    // primary key and was recorded as a (false) write failure.
    await db
      .insert(schema.diagCache)
      .values({ key, asof, payload })
      .onConflictDoUpdate({ target: schema.diagCache.key, set: { asof, payload, updatedAt: new Date() } });
    return true;
  } catch (e) {
    noteCacheWriteFailure(key, e);
    return false;
  }
}

/** diag_cache as the detail layer's key/value store (shared, market-wide
 * ex-dividend tables live under `adjtbl:` keys). */
function kvOf(ctx: Ctx): KvStore {
  return { get: (k) => cacheGet(ctx, k), set: (k, a, p) => cacheSet(ctx, k, a, p) };
}

/** Housekeeping for the persisted market-wide day files (`day:` rows, ~115
 * KB per trading day for both markets), at most once per process per day.
 * Keeps exactly what can still be read: the chips / day-trade files of the
 * last 60 calendar days (the tabs read the last 20 trading days), and for
 * the TPEx PE/PB files each quarter's latest stored day plus the last 10
 * days (the river reads one day per quarter: the quarter's last trading
 * day, or the newest day for the current quarter). */
let dayPrunedOn = "";
async function pruneDayFiles(ctx: Ctx): Promise<void> {
  const today = taipeiTodayIso();
  if (dayPrunedOn === today) return;
  dayPrunedOn = today;
  try {
    const db = ctx.db<typeof schema>();
    const rows = await db.select({ key: schema.diagCache.key }).from(schema.diagCache).where(like(schema.diagCache.key, "day:%"));
    const flowCut = addDaysStr(today, -60);
    const recentCut = addDaysStr(today, -10);
    const newestOfQuarter = new Map<string, string>();
    for (const { key } of rows) {
      const m = key.match(/^day:tpexpe:TPEX:(\d{4})-(\d{2})-\d{2}$/);
      if (!m) continue;
      const q = `${m[1]}-${Math.floor((Number(m[2]) - 1) / 3)}`;
      const d = key.slice(-10);
      if ((newestOfQuarter.get(q) ?? "") < d) newestOfQuarter.set(q, d);
    }
    const drop: string[] = [];
    for (const { key } of rows) {
      const d = key.slice(-10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
      if (/^day:(inst|margin|daytrade):/.test(key)) {
        if (d < flowCut) drop.push(key);
      } else if (key.startsWith("day:tpexpe:")) {
        const q = `${d.slice(0, 4)}-${Math.floor((Number(d.slice(5, 7)) - 1) / 3)}`;
        if (d < recentCut && newestOfQuarter.get(q) !== d) drop.push(key);
      }
    }
    for (let i = 0; i < drop.length; i += 200) {
      await db.delete(schema.diagCache).where(inArray(schema.diagCache.key, drop.slice(i, i + 200)));
    }
  } catch {
    dayPrunedOn = ""; // housekeeping only; try again on a later call
  }
}

/** Market maps without the cold-start wait. Lookups by code / name only
 * need code, name and market, which do not change day to day, so a stale
 * copy (in memory, else the persisted `maps:all` row) is served at once
 * and refreshed in the background. A fresh fetch is awaited only when no
 * copy exists or the requested code is missing from it (new listing).
 * Measured 2026-12-01: the maps fetch took 1.5–23 s (TPEx open API). */
const MAPS_KEY = "maps:all";
let mapsPersistedAt = 0;

async function persistMaps(ctx: Ctx): Promise<void> {
  const mem = peekMarketMaps();
  if (!mem || mem.at === mapsPersistedAt) return;
  const compact = mem.rows.map((r) => [r.code, r.name, r.market === "TWSE" ? 0 : 1, r.tradeValue, r.close]);
  if (await cacheSet(ctx, MAPS_KEY, new Date(mem.at).toISOString(), JSON.stringify({ at: mem.at, rows: compact }))) {
    mapsPersistedAt = mem.at;
  }
}

async function mapsFast(ctx: Ctx, needCode?: string): Promise<StockInfo[]> {
  const has = (rows: StockInfo[]) => !needCode || rows.some((r) => r.code === needCode);
  if (marketMapsFresh()) {
    await persistMaps(ctx);
    return fetchMarketMaps();
  }
  let rows: StockInfo[] | null = peekMarketMaps()?.rows ?? null;
  if (!rows || !has(rows)) {
    const hit = await cacheGet(ctx, MAPS_KEY);
    if (hit) {
      try {
        const j = JSON.parse(hit.payload) as { rows: [string, string, number, number, number][] };
        const parsed = j.rows.map(
          ([code, name, mk, tradeValue, close]): StockInfo => ({ code, name, market: mk === 0 ? "TWSE" : "TPEX", tradeValue, close }),
        );
        if (parsed.length && has(parsed)) rows = parsed;
      } catch {
        // ignore a corrupt row
      }
    }
  }
  if (rows && rows.length && has(rows)) {
    // Refresh in memory only; the next call persists it (needs a live ctx).
    void fetchMarketMaps().catch(() => undefined);
    return rows;
  }
  const fresh = await fetchMarketMaps();
  await persistMaps(ctx);
  return fresh;
}

/** Stocks the picker can suggest (4-digit codes), by latest turnover desc
 * (stable sort, so ties keep exchange order). Shared by searchStocks and
 * searchIndex so server and client-side search return the same list. */
function searchableSorted(maps: StockInfo[]): StockInfo[] {
  return maps
    .filter((m) => /^[1-9]\d{3}$/.test(m.code) || /^\d{4}$/.test(m.code))
    .sort((a, b) => b.tradeValue - a.tradeValue);
}

async function stockInfoFast(ctx: Ctx, code: string): Promise<StockInfo> {
  return stockOrThrow(await mapsFast(ctx, code), code);
}

/** Teach the date basis (detail.ts lastCloseDay) about the newest scan, so
 * a market holiday — when the newest bar date is older than the expected
 * weekday close — does not make every cache check fail. Cheap, so it is
 * refreshed at most every 10 s per process. */
let closeDayPrimedAt = 0;
async function primeCloseDay(ctx: Ctx, force = false): Promise<void> {
  if (!force && Date.now() - closeDayPrimedAt < 10_000) return;
  try {
    const db = ctx.db<typeof schema>();
    const r = await db.select().from(schema.scans).orderBy(desc(schema.scans.id)).limit(1);
    setScanHint(r[0]?.asof ?? null, r[0] ? r[0].createdAt.getTime() : null);
    closeDayPrimedAt = Date.now();
  } catch {
    // keep the previous hint
  }
}

/** Write, then read the row back and confirm it is really there with
 * the expected asof. Used by the scan prewarm so its coverage claims
 * are verified, not assumed. */
async function cacheSetVerified(ctx: Ctx, key: string, asof: string, payload: string): Promise<boolean> {
  if (!(await cacheSet(ctx, key, asof, payload))) return false;
  const back = await cacheGet(ctx, key);
  if (!back || back.asof !== asof) {
    noteCacheWriteFailure(key, new Error(`寫入後讀回驗證失敗（讀回 asof ${back?.asof ?? "無此鍵"} ≠ ${asof}）`));
    return false;
  }
  return true;
}

/** Typed null for stage-1 placeholders (a plain `= null` const would be
 * narrowed to `never` at the use sites). */
function nullOf<T>(): T | null {
  return null;
}

// ---------------------------------------------------------------- schemas

const verdictEnum = z.enum(["buy", "late", "market", "wait", "skip"]);

const itemSchema = z.object({
  code: z.string(),
  name: z.string(),
  market: z.string(),
  verdict: verdictEnum,
  reason: z.string().nullable(),
  close: z.number(),
  ret60: z.number(),
  rs: z.number(),
  bias: z.number(),
  from_high: z.number(),
  rsi: z.number(),
  vr: z.number(),
  stop: z.number().nullable(),
  days_left: z.number().nullable(),
  qual_date: z.string().nullable(),
  qualified_today: z.boolean(),
  level: z.number().nullable(),
  vol_need: z.number().nullable(),
  ma20: z.number().nullable(),
  trigger_date: z.string().nullable(),
  trigger_close: z.number().nullable(),
  buy_min: z.number().nullable(),
  buy_max: z.number().nullable(),
  age_trigger: z.number().nullable(),
  spark: z.array(z.number()),
});

const overviewResponse = z.object({
  scan: z
    .object({
      asof: z.string(),
      scanned_at: z.string(),
      market_weak: z.boolean(),
      twii_close: z.number().nullable(),
      twii_ma60: z.number().nullable(),
      universe_size: z.number(),
      qualified_today: z.number(),
      candidate_count: z.number(),
    })
    .nullable(),
  items: z.array(itemSchema),
});

let scanRunningSince: number | null = null;

const accountSchema = z.object({ id: z.string(), name: z.string(), capital: z.number() });

const holdingCardSchema = z.object({
  id: z.number(),
  code: z.string(),
  name: z.string(),
  market: z.string(),
  account: z.string(),
  account_name: z.string(),
  lots: z.number(),
  cost: z.number(),
  buy: z.string().nullable(),
  error: z.string().nullable(),
  date: z.string().nullable(),
  close: z.number().nullable(),
  change_pct: z.number().nullable(),
  status: z.string().nullable(),
  why: z.string().nullable(),
  stop: z.number().nullable(),
  stop_gap: z.number().nullable(),
  /** Recorded defense-price history from position_states: the stop just
   * before its most recent raise and that raise's trading date. Null
   * when no raise has been recorded for this holding. */
  stop_prev: z.number().nullable(),
  stop_changed_on: z.string().nullable(),
  gain: z.number().nullable(),
  pnl: z.number().nullable(),
  pnl_pct: z.number().nullable(),
  value: z.number().nullable(),
  tier: z.string().nullable(),
  spark: z.array(z.number()),
  mark: markSchema,
});

/** Per-card cache diagnostics for getPortfolio: whether each card was
 * served from the persistent overview cache, why not (asof / scan /
 * fingerprint / capital mismatch, missing key, …), how long that card
 * took, the server-side total, any cache-write failures recorded since
 * the server started, and the latest scan prewarm's coverage report.
 * This is what makes a slow holdings page explain itself instead of
 * being guessed at. */
const portfolioDebugSchema = z.object({
  server_ms: z.number(),
  close_day: z.string(),
  scan_id: z.number(),
  hits: z.number(),
  misses: z.number(),
  cards: z.array(
    z.object({
      code: z.string(),
      account: z.string(),
      hit: z.boolean(),
      reason: z.string().nullable(),
      ms: z.number(),
      write_verified: z.boolean().nullable(),
    }),
  ),
  cache_write_failures: z.array(z.object({ key: z.string(), at: z.string(), error: z.string() })),
  prewarm: z
    .object({
      at: z.string(),
      codes: z.number(),
      sections: z.record(z.string(), z.object({ ok: z.number(), fail: z.number() })),
      failures: z.array(z.object({ code: z.string(), section: z.string(), error: z.string() })),
      remaining: z.number().optional(),
      complete: z.boolean().optional(),
    })
    .nullable(),
});

const portfolioResponse = z.object({
  accounts: z.array(accountSchema),
  total_capital: z.number(),
  total_value: z.number(),
  total_pnl: z.number(),
  total_cost: z.number(),
  holdings: z.array(holdingCardSchema),
  debug: portfolioDebugSchema,
});

const okResponse = z.object({ ok: z.literal(true) });
type OkResponse = z.infer<typeof okResponse>;
const ok = (): OkResponse => ({ ok: true as const });

// ---------------------------------------------------------------------------
// Intraday (盤中) quote schemas — display only. The response carries no
// close-based field, so it cannot be mistaken for a verdict input.
const intradayQuoteSchema = z.object({
  code: z.string(),
  price: z.number().nullable(),
  prev_close: z.number().nullable(),
  change_pct: z.number().nullable(),
  quote_time: z.string().nullable(), // "HH:MM" Asia/Taipei, from Yahoo regularMarketTime
  market_open: z.boolean(),
  ok: z.boolean(),
  error: z.string().nullable(),
});

const intradayResponse = z.object({
  asof: z.string(), // Taipei date YYYY-MM-DD
  fetched_at: z.string(), // "HH:MM" Asia/Taipei
  delayed_minutes: z.literal(20),
  quotes: z.array(intradayQuoteSchema),
});

// ---------------------------------------------------------------- diagnosis section computes
// Shared by the section actions and by the daily scan's prewarm, so both
// paths produce (and cache) identical payloads.

type HoldingRow = typeof schema.holdings.$inferSelect;

/** Stage 2 of the diagnosis: the slow sections (法人／融資／當沖／新聞）
 * that must never block the overview. Fetched in parallel; each source
 * degrades independently. News is raced short — the underlying fetch
 * keeps warming its cache for the next call. Big-holder (TDCC) data is
 * deliberately NOT fetched here: it lives only in the chips tab, which
 * loads it on entry, so the overview's 千張大戶 cell stays 尚未取得. */
async function computeExtras(ctx: Ctx, info: StockInfo, holding: HoldingRow | null) {
  const settings = await loadSettings(ctx);
  const cfg = cfgOf(settings);
  const rows = await fetchHistory(info.code, info.market, 24, kvOf(ctx));
  if (rows.length < 25) throw new Error("這檔股票的歷史資料不足，無法診斷");
  const dates = rows.map((r) => r.date);
  const last = rows[rows.length - 1]!;
  const kv = kvOf(ctx);
  const [chips, margins, daytrade, newsItems] = await Promise.all([
    fetchChips(info.code, info.market, dates, 20, { store: kv }).catch(() => [] as Awaited<ReturnType<typeof fetchChips>>),
    fetchMargins(info.code, info.market, dates, 20, { store: kv }).catch(() => [] as Awaited<ReturnType<typeof fetchMargins>>),
    fetchDaytrade(info.code, info.market, rows, { store: kv }).catch(() => null),
    raceTimeout(fetchNews(info.name).catch(() => null), 4000),
  ]);
  await flushPendingWrites(kv);
  // stop/peak do not affect the fields taken from diag here (chip notes,
  // risk notes, temperature inputs), so the close stands in for them.
  const diag = diagnosePosition(rows, chips, holding ? holding.cost : last.c, holding ? holding.lots : 1, cfg, last.c, last.c);
  const temp = temperature(diag, rows, margins, newsItems);
  return {
    date: last.date,
    temp: temp.temp,
    temp_label: temp.label,
    temp_parts: temp.parts.map((p) => ({ name: p.name, score: Math.round(p.score * 100) / 100, text: p.text })),
    news_sentiment: temp.news ? temp.news.sentiment : null,
    margin: temp.margin
      ? {
          fin: temp.margin.fin,
          fin_chg5: temp.margin.finChg5,
          fin_pct5: temp.margin.finPct5,
          short: temp.margin.short,
          short_chg5: temp.margin.shortChg5,
          short_ratio: temp.margin.shortRatio,
          fin_use: temp.margin.finUse,
        }
      : null,
    daytrade,
    // Big-holder data is chips-tab only (see the note above); the
    // overview cell renders 尚未取得 for a null card.
    holders_card: nullOf<{
      date: string;
      k_people: number;
      k_pct: number;
      big_people: number;
      big_pct: number;
      total_people: number;
    }>(),
    chip_note: diag.chipNote,
    risk_note: diag.riskNote,
    warn_tags: temp.warnTags,
    good_tags: temp.goodTags,
    section_errors: {
      chips: chips.length ? null : "法人資料尚未取得",
      margin: margins.length ? null : "融資融券資料尚未取得",
      news: newsItems ? null : "新聞資料尚未取得",
      daytrade: daytrade ? null : "當沖資料尚未取得",
      // Not an error: big-holder data lives in the chips tab; the
      // overview cell just shows 尚未取得 for it.
      holders: null,
    },
  };
}

/** How long a tab call waits for slow sources before answering with what
 * it has (pending parts are flagged, never shown as "no data"). The tab
 * target is 3 s per call; the rest is history / DB / JSON overhead. */
const TAB_BUDGET_MS = 2600;

type FundPending = "month" | "quarters" | "announced";

/** Settle `p`, giving up waiting at `deadline` (it keeps running). No deadline = wait. */
async function within<T>(
  p: Promise<T>,
  deadline: number | undefined,
): Promise<{ state: "ok"; v: T } | { state: "err"; e: unknown } | { state: "pending" }> {
  const settled = p.then(
    (v) => ({ state: "ok" as const, v }),
    (e: unknown) => ({ state: "err" as const, e }),
  );
  if (deadline === undefined) return settled;
  return Promise.race([settled, sleep(deadline - Date.now()).then(() => ({ state: "pending" as const }))]);
}

/** Fundamentals tab payload. The three sources now load in parallel (they
 * were awaited one after another). With `deadline` (interactive tab call)
 * a source still loading at the deadline is reported in `pending` and the
 * payload is not cached; a market-wide file past its TTL is served from
 * its persisted copy, flagged in `pending` with `stale_note`, while the
 * refresh finishes. Without `deadline` (prewarm) it waits, as before. */
async function computeFundamentals(info: StockInfo, opts: { store?: KvStore; deadline?: number } = {}) {
  const tabOpts = { store: opts.store, deadline: opts.deadline, priority: opts.deadline !== undefined };
  const monthP = fetchMonthRevenueEx(info.code, info.market, tabOpts).catch(() => ({ value: null, pending: false, staleAt: null }));
  const annP = fetchAnnouncedYtdEx(info.code, info.market, tabOpts).catch(() => ({ value: null, pending: false, staleAt: null, error: null }));
  const quartersP = fetchQuarters(info.code, info.market, opts.store);
  quartersP.catch(() => undefined);
  const pending: FundPending[] = [];
  const staleAts: number[] = [];
  let quarters: Awaited<ReturnType<typeof fetchQuarters>> = [];
  let quartersError: string | null = null;
  const qr = await within(quartersP, opts.deadline);
  const quartersPending = qr.state === "pending";
  if (qr.state === "ok") quarters = qr.v;
  else if (qr.state === "err") {
    quartersError = qr.e instanceof Error ? `財報資料讀取失敗：${qr.e.message}` : "財報資料讀取失敗";
  }
  if (quartersPending) {
    pending.push("quarters");
    quartersError = "財報資料載入中（會自動補齊）";
  } else if (!quartersError && !quarters.length) quartersError = "財報資料尚未取得";
  const mr = await monthP;
  const month = mr.value;
  if (mr.pending) pending.push("month");
  if (mr.staleAt !== null) staleAts.push(mr.staleAt);
  const v = fundamentalVerdicts(month, quarters);
  const ar = await annP;
  const announced = ar.value;
  if (ar.pending) pending.push("announced");
  if (ar.staleAt !== null) staleAts.push(ar.staleAt);
  const taipeiStamp = (ms: number) => new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
  const staleNote = staleAts.length
    ? `交易所報表更新中，暫時顯示 ${taipeiStamp(Math.min(...staleAts))} 取得的版本`
    : null;
  return {
    code: info.code,
    announced: announced ? { q: announced.q, eps_ytd: announced.epsYtd } : null,
    month: month
      ? {
          ym: month.ym,
          rev: month.rev,
          rev_prev_year: month.revPrevYear,
          mom: month.mom,
          yoy: month.yoy,
          ytd: month.ytd,
          ytd_yoy: month.ytdYoy,
          note: month.note,
        }
      : null,
    quarters: quarters.map((q) => ({
      date: q.date,
      q: q.q,
      rev: q.rev,
      gp: q.gp,
      oi: q.oi,
      ni: q.ni,
      eps: q.eps,
      gm: q.gm,
      om: q.om,
      rev_yoy: q.revYoy,
      gm_prev: q.gmPrev,
      eps_prev: q.epsPrev,
      debt: q.debt,
      equity: q.equity,
    })),
    verdicts: v,
    quarters_error: quartersError,
    /** Sections still loading (tab call hit its time budget); the client
     * labels them and asks again. Empty = complete. */
    pending,
    stale_note: staleNote,
  };
}

/** Big-holder (TDCC) weeks are immutable once published, so the raw
 * per-week levels live in diag_cache as `tdcc:{code}` (one row, ≤30
 * weeks) and only missing weeks are fetched — newest first, within a
 * time budget, so a cold 30-week fetch (serialised, ~1.2 s each) is
 * spread over several requests instead of blocking one for 40–110 s. */
async function loadTdccKnown(ctx: Ctx, code: string): Promise<Record<string, TdccLevels>> {
  const hit = await cacheGet(ctx, `tdcc:${code}`);
  if (!hit) return {};
  try {
    return JSON.parse(hit.payload) as Record<string, TdccLevels>;
  } catch {
    return {};
  }
}

/** Interactive tab calls: start the stock's background big-holder fill
 * (deduped per stock) as early as possible, so it overlaps the history
 * fetch. Returns the persisted weeks it was started with. */
async function primeHolders(ctx: Ctx, code: string): Promise<Record<string, TdccLevels>> {
  const known = await loadTdccKnown(ctx, code);
  startHoldersFill(code, known, kvOf(ctx));
  return known;
}

/** `deadline` set = interactive: never fetch TDCC inline; wait for the
 * background fill until the deadline, then answer with the persisted weeks
 * plus whatever the fill has fetched so far (and persist those). Without a
 * deadline (prewarm) the old budget-bounded inline fetch is used. */
async function computeHoldersPart(
  ctx: Ctx,
  code: string,
  rows: AdjBar[],
  budgetMs: number,
  deadline?: number,
  knownIn?: Record<string, TdccLevels>,
) {
  const known = knownIn ?? (await loadTdccKnown(ctx, code));
  try {
    let hf: Awaited<ReturnType<typeof fetchHolders>>;
    if (deadline !== undefined) {
      startHoldersFill(code, known, kvOf(ctx));
      const peekNow = () => fetchHolders(code, 30, { known, peek: true, budgetMs: 0, store: kvOf(ctx) });
      hf = await peekNow();
      // With no week at all to show yet, wait (up to the deadline) for the
      // first one the fill brings in; otherwise answer at once — the client
      // keeps asking while holders_partial, and the fill keeps going.
      while (!hf.weeks.length && holdersFillRunning(code) && Date.now() < deadline) {
        await sleep(Math.min(150, deadline - Date.now()));
        hf = await peekNow();
      }
    } else hf = await fetchHolders(code, 30, { known, budgetMs, store: kvOf(ctx) });
    if (hf.fetched > 0) {
      const newest = Object.keys(hf.levelsByDate).sort().pop() ?? "";
      const iso = `${newest.slice(0, 4)}-${newest.slice(4, 6)}-${newest.slice(6, 8)}`;
      await cacheSet(ctx, `tdcc:${code}`, iso, JSON.stringify(hf.levelsByDate));
    }
    const partial = hf.missing > 0;
    if (!hf.weeks.length) {
      return {
        holders: null,
        holders_error: partial ? "大戶資料載入中（集保網站較慢，會自動補齊）" : "集保股權分散表沒有這檔的資料",
        holders_partial: partial,
      };
    }
    const holders = hf.weeks.map((w) => {
      let close: number | null = null;
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i]!.date <= w.date) {
          close = rows[i]!.rawC;
          break;
        }
      }
      return {
        date: w.date,
        close,
        big_pct: r2(w.bigPct),
        big_shares: w.bigShares,
        big_people: w.bigPeople,
        k_pct: r2(w.kPct),
        k_shares: w.kShares,
        k_people: w.kPeople,
        total_shares: w.totalShares,
        total_people: w.totalPeople,
        levels: w.levels,
      };
    });
    return { holders, holders_error: null as string | null, holders_partial: partial };
  } catch (e) {
    return {
      holders: null,
      holders_error: e instanceof Error ? `大戶資料讀取失敗：${e.message}` : "大戶資料讀取失敗",
      holders_partial: true,
    };
  }
}

/** Chips tab payload. Segmented: the flows (法人／融資／當沖) come back
 * with whatever big-holder weeks fit in `holdersBudgetMs`; `holders_partial`
 * tells the client to call again for the rest.
 *
 * With `deadline` (interactive tab call) nothing waits past it: day files
 * come from the persisted market-wide copies (or are fetched on the
 * priority lane); a day still loading → `flows_error` 載入中 + flows null
 * (an older day must never stand in for today's); news or day-trade still
 * loading → `flows_partial`. A payload with `flows_partial` is not cached
 * and the client asks again. */
async function computeChipsPayload(
  ctx: Ctx,
  info: StockInfo,
  rows: AdjBar[],
  holdersBudgetMs = 15_000,
  deadline?: number,
  knownHolders?: Record<string, TdccLevels>,
) {
  const dates = rows.map((r) => r.date);
  const kv = kvOf(ctx);
  const opts = { store: kv, deadline, priority: deadline !== undefined };
  const newsP = fetchNews(info.name).catch(() => null);
  const [chipsR, marginsR, newsR, daytradeR, holdersPart] = await Promise.all([
    fetchChipsEx(info.code, info.market, dates, 20, opts).catch(() => ({ rows: [] as Awaited<ReturnType<typeof fetchChips>>, pending: 0 })),
    fetchMarginsEx(info.code, info.market, dates, 20, opts).catch(() => ({ rows: [] as Awaited<ReturnType<typeof fetchMargins>>, pending: 0 })),
    deadline !== undefined ? within(newsP, deadline) : raceTimeout(newsP, 10_000).then((v) => ({ state: "ok" as const, v })),
    fetchDaytradeEx(info.code, info.market, rows, opts).catch(() => ({ value: null, pending: false })),
    computeHoldersPart(ctx, info.code, rows, holdersBudgetMs, deadline, knownHolders),
  ]);
  const chips = chipsR.rows;
  const margins = marginsR.rows;
  const newsItems = newsR.state === "ok" ? newsR.v : null;
  const daytrade = daytradeR.value;
  const dayPending = chipsR.pending + marginsR.pending;
  const ns = newsItems ? newsSummary(newsItems, dates.slice(-20), dates[dates.length - 1]!) : null;
  const flows = flowRows(rows, chips, margins, ns);
  const flowsError = dayPending
    ? `法人與融資融券資料載入中（還有 ${dayPending} 個交易日檔案，會自動補齊）`
    : chips.length || margins.length
      ? null
      : "法人與融資融券資料尚未取得";
  await flushPendingWrites(kv);
  return {
    code: info.code,
    date: dates[dates.length - 1]!,
    flows: dayPending ? null : flows,
    flows_error: flowsError,
    /** Some flow inputs (day files, news counts, day-trade) were still
     * loading at the tab's time budget; call again. */
    flows_partial: dayPending > 0 || newsR.state === "pending" || daytradeR.pending,
    holders: holdersPart.holders,
    holders_error: holdersPart.holders_error,
    holders_partial: holdersPart.holders_partial,
    daytrade,
  };
}

/** A chips payload worth persisting for the whole day: the day-file
 * flows arrived. (Big-holder partials are persisted with their flag and
 * completed on later reads.) */
function chipsPersistable(c: { flows_error: string | null; flows_partial?: boolean }): boolean {
  return c.flows_error === null && !c.flows_partial;
}

async function computeNewsPayload(info: StockInfo, rows: AdjBar[], staleHit: { payload: string } | null) {
  const trading = rows.slice(-20).map((r) => r.date);
  const lastDate = rows[rows.length - 1]!.date;
  // Google News RSS is intermittently very slow (measured 2s vs 62s):
  // cap the wait; on timeout serve the previous cached payload rather
  // than hanging the tab — the fetch keeps warming the memo cache and
  // the payload's own dates keep it honest.
  const items = await raceTimeout(fetchNews(info.name).catch(() => null), 10_000);
  if (items === null) {
    if (staleHit) {
      try {
        return JSON.parse(staleHit.payload);
      } catch {
        // fall through to the error
      }
    }
    throw new Error("新聞讀取逾時，請稍後重試");
  }
  const s = newsSummary(items, trading, lastDate);
  const recent = items.filter((n) => n.date >= addDaysStr(lastDate, -20)).slice(0, 30);
  return {
    code: info.code,
    date: lastDate,
    total: s.total,
    ratio: s.ratio,
    sentiment: s.sentiment,
    risk: s.risk,
    counts: s.counts,
    dates: trading,
    headlines: s.headlines,
    items: recent,
  };
}

const riverPayloadSchema = z.object({
  dates: z.array(z.string()),
  price: z.array(z.number()),
  ratio: z.array(z.number().nullable()),
  bands: z.array(z.object({ pct: z.number(), mult: z.number(), line: z.array(z.number().nullable()) })),
  current: z.number().nullable(),
  rank: z.number().nullable(),
  lo: z.number(),
  hi: z.number(),
  per_share: z.number().nullable(),
});

const fwdSchema = z.object({
  price: z.number().nullable(),
  eps_ttm: z.number().nullable(),
  source: z.enum(["consensus", "revenue"]).nullable(),
  eps: z.number().nullable(),
  eps_next: z.number().nullable(),
  note: z.string(),
  growth: z.number().nullable(),
  pe_fwd: z.number().nullable(),
  bands: z.array(z.object({ pct: z.number(), mult: z.number(), price: z.number() })).nullable(),
  verdict: z.enum(["low", "mid", "high"]).nullable(),
});

const valuationResponse = z.object({
  /** While status is "loading": fields already known (current PE/PB, the
   * forward-EPS block without river bands). null = nothing known yet. */
  partial: z
    .object({ pe_now: z.number().nullable(), pb_now: z.number().nullable(), fwd: fwdSchema.nullable() })
    .nullable()
    .optional(),
  status: z.enum(["loading", "ok", "error"]),
  done: z.number(),
  total: z.number(),
  error: z.string().nullable(),
  result: z
    .object({
      supported: z.boolean(),
      pe: riverPayloadSchema.nullable(),
      pb: riverPayloadSchema.nullable(),
      pe_now: z.number().nullable(),
      pb_now: z.number().nullable(),
      yield_now: z.number().nullable(),
      fwd: fwdSchema,
    })
    .nullable(),
});

type ValuationPayload = z.infer<typeof valuationResponse>;

/** Map a finished (or in-flight) valuation job to the wire payload. Used
 * by the diagnoseValuation action and by the scan prewarm, which persists
 * the same payload so a first open never replays the progress bar. */
function fwdWire(f: NonNullable<ValuationJob["result"]>["fwd"]): z.infer<typeof fwdSchema> {
  return {
    price: f.price,
    eps_ttm: f.epsTtm,
    source: f.source,
    eps: f.eps,
    eps_next: f.epsNext,
    note: f.note,
    growth: f.growth,
    pe_fwd: f.peFwd,
    bands: f.bands,
    verdict: f.verdict,
  };
}

function buildValuationPayload(job: ValuationJob): ValuationPayload {
  return {
    partial:
      job.status === "loading" && job.partial
        ? { pe_now: job.partial.peNow, pb_now: job.partial.pbNow, fwd: job.partial.fwd ? fwdWire(job.partial.fwd) : null }
        : null,
    status: job.status,
    done: job.done,
    total: job.total,
    error: job.error,
    result: job.result
      ? {
          supported: job.result.supported,
          pe: job.result.pe
            ? { dates: job.result.pe.dates, price: job.result.pe.price, ratio: job.result.pe.ratio, bands: job.result.pe.bands, current: job.result.pe.current, rank: job.result.pe.rank, lo: job.result.pe.lo, hi: job.result.pe.hi, per_share: job.result.pe.perShare }
            : null,
          pb: job.result.pb
            ? { dates: job.result.pb.dates, price: job.result.pb.price, ratio: job.result.pb.ratio, bands: job.result.pb.bands, current: job.result.pb.current, rank: job.result.pb.rank, lo: job.result.pb.lo, hi: job.result.pb.hi, per_share: job.result.pb.perShare }
            : null,
          pe_now: job.result.peNow,
          pb_now: job.result.pbNow,
          yield_now: job.result.yieldNow,
          fwd: fwdWire(job.result.fwd),
        }
      : null,
  };
}

type PrewarmSection = "ov" | "ex" | "fund" | "chips" | "news" | "val";
interface PrewarmReport {
  at: string;
  codes: number;
  sections: Record<PrewarmSection, { ok: number; fail: number }>;
  failures: { code: string; section: string; error: string }[];
  /** Codes that still have a section missing / failed after this slice. */
  remaining: number;
  /** True when every code has every section verified for the close day. */
  complete: boolean;
}

let prewarmRunningSince: number | null = null;

/** Warm the persistent diagnosis cache for every holding, favourite and
 * candidate (overview + extras + fundamentals per code; chips + news;
 * valuation) — in bounded, RESUMABLE slices.
 *
 * Why slices: one monolithic prewarm inside runScan ran for tens of
 * minutes (43 codes × a 30-week serialised TDCC fetch, 16 BWIBBU months
 * per valuation), got cut off, and left chips 3/43, news 3/43, val 0/43.
 * Now each call works until `budgetMs` is used up, never starts new work
 * after that, SKIPS every key that is already fresh for the close day
 * (so a repeat call continues where the last one stopped), writes each
 * valuation the moment its job finishes, and persists the coverage
 * report (`meta:prewarm`) after every item. Callers (runScan's first
 * slice, the prewarmCache action, the client) repeat until
 * `complete`. Accounting: ok = verified present for the close day
 * (including skipped-because-fresh), fail = attempted and not stored —
 * chips and news are tried and recorded independently.
 * Best effort throughout: one stock's failure never fails the others. */
async function prewarmDiagnoses(ctx: Ctx, budgetMs: number): Promise<{ report: PrewarmReport; busy: boolean }> {
  const report: PrewarmReport = {
    at: new Date().toISOString(),
    codes: 0,
    sections: {
      ov: { ok: 0, fail: 0 },
      ex: { ok: 0, fail: 0 },
      fund: { ok: 0, fail: 0 },
      chips: { ok: 0, fail: 0 },
      news: { ok: 0, fail: 0 },
      val: { ok: 0, fail: 0 },
    },
    failures: [],
    remaining: 0,
    complete: false,
  };
  if (prewarmRunningSince !== null && Date.now() - prewarmRunningSince < 10 * 60 * 1000) {
    const prev = await cacheGet(ctx, "meta:prewarm");
    try {
      return { report: prev ? (JSON.parse(prev.payload) as PrewarmReport) : report, busy: true };
    } catch {
      return { report, busy: true };
    }
  }
  prewarmRunningSince = Date.now();
  try {
    await primeCloseDay(ctx, true);
    const deadline = Date.now() + budgetMs;
    const timeUp = () => Date.now() >= deadline;
    const closeDay = lastCloseDay();
    const incomplete = new Set<string>();
    const note = (code: string, section: PrewarmSection, ok: boolean, error?: string) => {
      report.sections[section][ok ? "ok" : "fail"]++;
      if (!ok) {
        incomplete.add(code);
        if (report.failures.length < 100) report.failures.push({ code, section, error: error ?? "寫入失敗" });
      }
    };
    const flush = async () => {
      await flushPendingWrites(kvOf(ctx));
      report.at = new Date().toISOString();
      report.remaining = incomplete.size;
      await cacheSet(ctx, "meta:prewarm", closeDay, JSON.stringify(report));
    };
    const fresh = async (key: string): Promise<{ asof: string; payload: string } | null> => {
      const h = await cacheGet(ctx, key);
      return h && h.asof === closeDay ? h : null;
    };
    const db = ctx.db<typeof schema>();
    const maps = await fetchMarketMaps().catch(() => [] as StockInfo[]);
    if (!maps.length) {
      report.failures.push({ code: "-", section: "ov", error: "市場代號表讀取失敗，預熱未執行" });
      report.remaining = -1;
      await flush();
      return { report, busy: false };
    }
    const settings = await loadSettings(ctx);
    const holdingRows = await db.select().from(schema.holdings);
    const favoriteRows = await db.select().from(schema.favorites);
    const scanRow = (await db.select().from(schema.scans).orderBy(desc(schema.scans.id)).limit(1))[0];
    const candidateCodes = scanRow
      ? (await db.select({ code: schema.verdicts.code }).from(schema.verdicts).where(eq(schema.verdicts.scanId, scanRow.id))).map((r) => r.code)
      : [];
    // Holdings first, then the watch list, then scan candidates.
    const codes = [...new Set([...holdingRows.map((h) => h.code), ...favoriteRows.map((f) => f.code), ...candidateCodes])];
    report.codes = codes.length;
    const touched = new Set<string>(); // codes whose every section got looked at

    // Pass 1 — fast sections (overview + extras per holding target, then
    // fundamentals). Day files are promise-memoised across stocks.
    await poolMap(codes, 3, async (code) => {
      const info = maps.find((m) => m.code === code);
      if (!info) return;
      if (timeUp()) {
        incomplete.add(code);
        return;
      }
      const holds = holdingRows.filter((h) => h.code === code);
      const targets: (HoldingRow | null)[] = holds.length ? holds : [null];
      for (const holding of targets) {
        const acct = holding?.account ?? "-";
        try {
          // computeOverview serves a fresh matching `ov:` row itself, so
          // a repeat slice costs one DB read here.
          await computeOverview(ctx, info, holding, settings);
          const back = await cacheGet(ctx, `ov:${code}:${acct}`);
          note(code, "ov", !!back && back.asof === closeDay, back ? `ov 快取 asof ${back.asof} ≠ 最新收盤 ${closeDay}` : "ov 快取寫入後讀不到");
        } catch (e) {
          note(code, "ov", false, errText(e));
        }
        try {
          if (await fresh(`ex:${code}:${acct}`)) {
            note(code, "ex", true);
          } else {
            const ex = await computeExtras(ctx, info, holding);
            if (!extrasPersistable(ex)) note(code, "ex", false, `法人資料尚未取得（${ex.section_errors.chips}），未寫入快取`);
            else note(code, "ex", await cacheSetVerified(ctx, `ex:${code}:${acct}`, ex.date, JSON.stringify(ex)));
          }
        } catch (e) {
          note(code, "ex", false, errText(e));
        }
      }
      try {
        if (await fresh(`fund:${code}`)) note(code, "fund", true);
        else {
          const f = await computeFundamentals(info, { store: kvOf(ctx) });
          note(code, "fund", await cacheSetVerified(ctx, `fund:${code}`, closeDay, JSON.stringify(f)));
        }
      } catch (e) {
        note(code, "fund", false, errText(e));
      }
      touched.add(code);
      await flush();
    });

    // Pass 2 (chips + news; TDCC is serialised, so low concurrency) and
    // pass 3 (valuation; a different host, so it runs alongside) run
    // concurrently. Each item is flushed as soon as it lands.
    const chipsPass = poolMap(codes, 2, async (code) => {
      const info = maps.find((m) => m.code === code);
      if (!info) return;
      if (timeUp()) {
        incomplete.add(code);
        return;
      }
      let rows: AdjBar[] | null = null;
      let asof = closeDay;
      try {
        rows = await fetchHistory(code, info.market, 24, kvOf(ctx));
        asof = rows.length ? rows[rows.length - 1]!.date : closeDay;
      } catch (e) {
        note(code, "chips", false, `日線讀取失敗：${errText(e)}`);
        note(code, "news", false, `日線讀取失敗：${errText(e)}`);
        await flush();
        return;
      }
      // chips and news are independent: one's failure must not be booked
      // against (or hide) the other.
      try {
        const hit = await fresh(`chips:${code}`);
        let partialHit = false;
        if (hit) {
          try {
            partialHit = (JSON.parse(hit.payload) as { holders_partial?: boolean }).holders_partial === true;
          } catch {
            partialHit = true;
          }
        }
        if (hit && !partialHit) note(code, "chips", true);
        else {
          const c = await computeChipsPayload(ctx, info, rows, Math.max(1000, Math.min(30_000, deadline - Date.now())));
          if (!chipsPersistable(c)) note(code, "chips", false, `${c.flows_error}，未寫入快取`);
          else if (!(await cacheSetVerified(ctx, `chips:${code}`, asof, JSON.stringify(c)))) note(code, "chips", false);
          else if (c.holders_partial) note(code, "chips", false, `大戶資料只補到部分週（${c.holders?.length ?? 0}／30），下一批繼續`);
          else note(code, "chips", true);
        }
      } catch (e) {
        note(code, "chips", false, errText(e));
      }
      try {
        if (await fresh(`news:${code}`)) note(code, "news", true);
        else {
          const n = await computeNewsPayload(info, rows, null);
          if (n.date !== asof) note(code, "news", false, `新聞 payload 日期 ${n.date} ≠ 資料日 ${asof}`);
          else note(code, "news", await cacheSetVerified(ctx, `news:${code}`, asof, JSON.stringify(n)));
        }
      } catch (e) {
        note(code, "news", false, errText(e));
      }
      await flush();
    });
    const valPass = poolMap(codes, 2, async (code) => {
      const info = maps.find((m) => m.code === code);
      if (!info) return;
      if (timeUp()) {
        incomplete.add(code);
        return;
      }
      try {
        const hit = await fresh(`val:${code}`);
        if (hit) {
          note(code, "val", true);
          return;
        }
        // A cap of 2 concurrent jobs (instead of all codes at once) stops
        // the valuations fighting chips for the same host throttle. Each
        // result is persisted the moment its job finishes.
        const job = valuationJob(code, info.market, { store: kvOf(ctx) });
        while (job.status === "loading" && !timeUp()) await new Promise((r) => setTimeout(r, 1000));
        if (job.status === "loading") {
          note(code, "val", false, "估值計算尚未完成（時間用完，下一批繼續）");
        } else if (job.status !== "ok" || !valuationPersistable(job)) {
          note(code, "val", false, job.error ?? "估值結果沒有可用內容，未寫入快取");
        } else {
          note(code, "val", await cacheSetVerified(ctx, `val:${code}`, job.target, JSON.stringify(buildValuationPayload(job))));
        }
      } catch (e) {
        note(code, "val", false, errText(e));
      }
      await flush();
    });
    await Promise.all([chipsPass, valPass]);
    report.complete = incomplete.size === 0 && touched.size > 0;
    await flush();
    return { report, busy: false };
  } finally {
    prewarmRunningSince = null;
  }
}

/** Extras payload is persisted for the day only if the 法人 file arrived. */
function extrasPersistable(ex: { section_errors: { chips: string | null } }): boolean {
  return ex.section_errors.chips === null;
}

/** A valuation job result is worth persisting only with some content. */
function valuationPersistable(job: ValuationJob): boolean {
  const r = job.result;
  if (!r) return false;
  return !!(r.pe || r.pb || r.peNow !== null || r.pbNow !== null);
}

/** Stage 1 of the diagnosis (總覽), shared by the diagnose action
 * and the scan prewarm: bars-only compute (status / stop / P&L /
 * verdict / 8 checks / kline) behind the persistent `ov:` cache.
 * The cache wrapper also carries the holding card's 40-day raw-close
 * sparkline so getPortfolio can build a card from the same payload
 * without re-fetching history. */
const ovInflight = new Map<string, Promise<Awaited<ReturnType<typeof computeOverviewImpl>>>>();

async function computeOverview(ctx: Ctx, info: StockInfo, holding: HoldingRow | null, settings: AppSettings) {
  await primeCloseDay(ctx);
  // In-flight de-dup: the prewarm and a page load (or two cards) asking
  // for the same overview used to compute it twice in parallel.
  const k = `${info.code}:${holding?.id ?? "-"}:${holding?.lots ?? ""}:${holding?.cost ?? ""}:${holding?.buy ?? ""}:${totalCapital(settings)}`;
  let p = ovInflight.get(k);
  if (!p) {
    p = computeOverviewImpl(ctx, info, holding, settings).finally(() => ovInflight.delete(k));
    ovInflight.set(k, p);
  }
  const data = await p;
  // `extras_pending` is stored as true inside the cached ov payload (the
  // extras did not exist yet at write time) — derive the real value from
  // whether a fresh `ex:` row exists now instead of echoing the stale flag.
  const exHit = await cacheGet(ctx, `ex:${info.code}:${holding?.account ?? "-"}`);
  return { ...data, extras_pending: !(exHit && exHit.asof === lastCloseDay()) };
}

async function computeOverviewImpl(ctx: Ctx, info: StockInfo, holding: HoldingRow | null, settings: AppSettings) {
  const cfg = cfgOf(settings);
  const db = ctx.db<typeof schema>();

  // Persistent warm cache: a payload computed for the latest close is
  // served straight from the DB (the daily scan prewarms it, so the
  // first open after the close costs one DB read). The fingerprint
  // guards against holding / settings / scan changes; the mark is
  // re-read so note / alert edits show immediately.
  const ovKey = `ov:${info.code}:${holding?.account ?? "-"}`;
  const fpNow = holding ? `${holding.id}|${holding.lots}|${holding.cost}|${holding.buy ?? ""}` : "-";
  const scanRows0 = await db.select().from(schema.scans).orderBy(desc(schema.scans.id)).limit(1);
  const scanIdNow = scanRows0[0]?.id ?? 0;
  const ovHit = await cacheGet(ctx, ovKey);
  if (ovHit && ovHit.asof === lastCloseDay()) {
    try {
      const w = JSON.parse(ovHit.payload);
      if (w.scanId === scanIdNow && w.fp === fpNow && w.capital === totalCapital(settings)) {
        const data = w.data;
        data.mark = holding ? await loadMark(ctx, info.code, holding.account) : null;
        return data;
      }
    } catch {
      // fall through to a fresh compute
    }
  }

  // One shared events fetch: fetchHistory joins the same in-flight
  // promise (memo de-dup), and both read the persisted market-wide tables.
  const store = kvOf(ctx);
  // The index check is independent of the bars: start it alongside them
  // (it used to start only after both had arrived, ~1 s serial).
  const twiiPromise = fetchTwii();
  const [rows, events] = await Promise.all([
    // A holding's ratcheted stop is persisted by advancePosition, so it
    // never runs on provisional adjustment: holdings wait for the refresh.
    fetchHistory(info.code, info.market, 24, store, !!holding),
    adjustEvents(info.code, info.market, store, !!holding).catch(() => []),
  ]);
  // Bars adjusted with a not-yet-refreshed ex-dividend table (the refresh
  // overran its wait budget) are served but not stored as the day's `ov:`.
  const provisional = isProvisional(events) || isProvisional(rows);
  if (rows.length < 25) throw new Error("這檔股票的歷史資料不足，無法診斷");
  const last = rows[rows.length - 1]!;
  const prev = rows[rows.length - 2]!;

  // Stage 1 is bars-only. Chips / margins / day-trade / news / holders
  // are slow (whole-market day files behind a per-host throttle, a
  // serial TDCC session, an intermittently slow RSS feed) and load in
  // the background via diagnoseExtras; they must never block the
  // overview conclusion. Empty inputs degrade exactly like a failed
  // fetch did before the split.
  const chips: Awaited<ReturnType<typeof fetchChips>> = [];
  const margins: Awaited<ReturnType<typeof fetchMargins>> = [];
  const daytrade = nullOf<Awaited<ReturnType<typeof fetchDaytrade>>>();
  const newsItems = nullOf<Awaited<ReturnType<typeof fetchNews>>>();
  const holdersWeeks = nullOf<Awaited<ReturnType<typeof fetchHolders>>["weeks"]>();

  let stop: number;
  let peak: number;
  let tier: string;
  if (holding) {
    const adv = await advancePosition(ctx, info.code, holding.account, rows, holding.cost, holding.buy, events, cfg);
    stop = adv.stop;
    peak = adv.peak;
    tier = adv.tier;
  } else {
    const t = trailStep(rows.slice(-46), last.c, cfg, null, null);
    stop = t.stop;
    peak = t.peak;
    tier = t.tier;
  }
  const diag = diagnosePosition(rows, chips, holding ? holding.cost : last.c, holding ? holding.lots : 1, cfg, stop, peak);
  const temp = temperature(diag, rows, margins, newsItems);
  const twii = await twiiPromise;
  const weak = twii?.weak ?? false;

  // Strong-stock block (same screen + E2 logic as the list page).
  const scans = await db.select().from(schema.scans).orderBy(desc(schema.scans.id)).limit(1);
  const scan = scans[0];
  let thresholds: number[] | null = null;
  if (scan) {
    try {
      const parsed = JSON.parse(scan.rsThresholds) as unknown;
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === "number")) thresholds = parsed as number[];
    } catch {
      thresholds = null;
    }
  }
  const li = rows.length - 1;
  const f = featuresAt(rows, li);
  if (!f) throw new Error("資料不足，無法計算指標");
  let qualK: number | null = null;
  for (let k = 0; k < 10; k++) {
    if (rows.length - k <= 131) continue;
    const fk = featuresAt(rows, li - k);
    if (fk && qualifiesWithThreshold(fk, thresholds ? (thresholds[k] ?? null) : null)) qualK = k;
  }
  let entry: EntryStatus | null = null;
  if (qualK !== null) entry = entryStatus(rows, qualK, weak);
  const pct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
  const money = (x: number) => (x >= 1e8 ? `${(x / 1e8).toFixed(2)} 億` : `${Math.round(x / 1e4).toLocaleString()} 萬`);
  // Labels are bare result names only — the rule thresholds stay in the
  // backend (pass/value carry the verdict and the actual figure).
  const checks = [
    {
      key: "rs",
      label: "相對強度",
      pass: thresholds ? f.ret60 >= (thresholds[0] ?? Infinity) : null,
      value: `60 日報酬 ${pct(f.ret60)}`,
      target: thresholds ? `門檻 ${pct(thresholds[0] ?? 0)}（最近一次掃描的同日分布）` : "尚無掃描基準，先跑一次清單掃描",
    },
    {
      key: "trend",
      label: "趨勢",
      pass: f.trend,
      value: `收盤 ${f.close}／月線 ${f.ma20.toFixed(2)}／季線 ${f.ma60.toFixed(2)}`,
      target: "三者依序排列且月線往上",
    },
    { key: "high", label: "貼近高點", pass: f.fromHigh >= -0.05, value: `距高點 ${pct(f.fromHigh)}`, target: "≥ -5%" },
    { key: "bias", label: "乖離率", pass: f.bias < 0.15, value: `乖離 ${pct(f.bias)}`, target: "< +15%" },
    { key: "rsi", label: "RSI", pass: f.rsi < 80, value: `RSI ${f.rsi.toFixed(1)}`, target: "< 80" },
    { key: "vr", label: "量能", pass: f.vr >= 1.0, value: `量比 ${f.vr.toFixed(2)}`, target: "≥ 1.00" },
    { key: "price", label: "股價", pass: f.close > 25, value: `${f.close} 元`, target: "> 25 元" },
    {
      key: "turnover",
      label: "成交額",
      pass: f.turnover >= 3e7,
      value: `日均 ${money(f.turnover)}`,
      target: "≥ 3,000 萬",
    },
  ];

  const closes = rows.map((r) => r.c);
  const maAt = (i: number, n: number) =>
    i + 1 >= n ? Math.round((closes.slice(i - n + 1, i + 1).reduce((a, b) => a + b, 0) / n) * 100) / 100 : null;
  const kline = rows.slice(-260).map((r, j) => {
    const i = rows.length - Math.min(260, rows.length) + j;
    return {
      d: r.date,
      o: r2(r.o),
      h: r2(r.h),
      l: r2(r.l),
      c: r2(r.c),
      v: Math.round(r.vol / 1000),
      ma5: maAt(i, 5),
      ma10: maAt(i, 10),
      ma20: maAt(i, 20),
      ma60: maAt(i, 60),
    };
  });

  const latestWeek = holdersWeeks && holdersWeeks.length ? holdersWeeks[holdersWeeks.length - 1]! : null;
  const capital = totalCapital(settings);
  const accountName = holding ? (settings.accounts.find((a) => a.id === holding.account)?.name ?? holding.account) : null;

  const result = {
    code: info.code,
    name: info.name,
    market: info.market === "TWSE" ? "上市" : "上櫃",
    date: last.date,
    close: last.c,
    change_pct: last.c / prev.c - 1,
    open: last.o,
    high: last.h,
    low: last.l,
    vol_lots: Math.round(last.vol / 1000),
    market_weak: weak,
    holding: holding
      ? { id: holding.id, account: holding.account, account_name: accountName ?? holding.account, lots: holding.lots, cost: holding.cost, buy: holding.buy }
      : null,
    status: holding ? diag.status : "買進參考",
    why: holding ? diag.why : "尚未持有：以下是假設今天收盤買進時的參考防守價，僅供參考。",
    tier,
    stop: r2(stop),
    stop_gap: diag.stopGap,
    peak: r2(peak),
    gain: holding ? diag.gain : null,
    pnl: holding ? Math.round(diag.pnl) : null,
    pnl_pct: holding ? diag.pnlPct : null,
    value: holding ? Math.round(diag.value) : null,
    pct_of_capital: holding && capital > 0 ? diag.value / capital : null,
    limit_down: diag.limitDown,
    rsi: diag.rsi,
    bias20: diag.bias20,
    ma5: diag.ma5,
    ma10: diag.ma10,
    ma20: diag.ma20,
    ma60: closes.slice(-60).reduce((a, b) => a + b, 0) / 60,
    trend: trendText(diag.close, diag.ma5, diag.ma20),
    heat_tags: diag.heatTags,
    chip_note: diag.chipNote,
    risk_note: diag.riskNote,
    warn_tags: temp.warnTags,
    good_tags: temp.goodTags,
    temp: temp.temp,
    temp_label: temp.label,
    temp_parts: temp.parts.map((p) => ({ name: p.name, score: Math.round(p.score * 100) / 100, text: p.text })),
    news_sentiment: temp.news ? temp.news.sentiment : null,
    margin: temp.margin
      ? {
          fin: temp.margin.fin,
          fin_chg5: temp.margin.finChg5,
          fin_pct5: temp.margin.finPct5,
          short: temp.margin.short,
          short_chg5: temp.margin.shortChg5,
          short_ratio: temp.margin.shortRatio,
          fin_use: temp.margin.finUse,
        }
      : null,
    daytrade,
    holders_card: latestWeek
      ? {
          date: latestWeek.date,
          k_people: latestWeek.kPeople,
          k_pct: r2(latestWeek.kPct),
          big_people: latestWeek.bigPeople,
          big_pct: r2(latestWeek.bigPct),
          total_people: latestWeek.totalPeople,
        }
      : null,
    section_errors: {
      chips: "法人資料載入中",
      margin: "融資融券資料載入中",
      news: "新聞語氣載入中",
      daytrade: "當沖資料載入中",
      holders: "大戶資料在籌碼分頁（完整 30 週）",
    },
    extras_pending: true,
    mark: holding ? await loadMark(ctx, info.code, holding.account) : null,
    kline,
    strong: {
      verdict: entry ? entry.verdict : ("none" as const),
      reason: entry?.reason ?? null,
      qualified: qualK !== null,
      qual_date: entry?.qualDate ?? null,
      days_left: entry?.daysLeft ?? null,
      buy_min: entry?.buyMin ?? null,
      buy_max: entry?.buyMax ?? null,
      entry_stop: entry ? r2(entryStop(f.close, f.atr)) : null,
      trigger_date: entry?.triggerDate ?? null,
      level: entry?.level ?? Math.max(...rows.slice(li - 9).map((r) => r.h)),
      vol_need_lots: Math.round(
        (entry?.volNeed ?? 1.2 * (rows.slice(li - 19).reduce((a, r) => a + r.vol, 0) / 20)) / 1000,
      ),
      today_vol_lots: Math.round(last.vol / 1000),
      has_rs_baseline: thresholds !== null,
      checks,
    },
  };
  if (!provisional) await cacheSet(
    ctx,
    ovKey,
    result.date,
    JSON.stringify({
      scanId: scanIdNow,
      fp: fpNow,
      capital: totalCapital(settings),
      spark: rows.slice(-40).map((r) => r2(r.rawC)),
      data: result,
    }),
  );
  return result;
}

// ---------------------------------------------------------------- actions

export const Actions = {
  getOverview: defineAction({
    description: "讀取最近一次強勢股掃描的結果：大盤狀態、資料日期與完整候選清單（含買點判定）。",
    request: z.object({}),
    response: overviewResponse,
    async handler(ctx): Promise<z.infer<typeof overviewResponse>> {
      const db = ctx.db<typeof schema>();
      const scans = await db.select().from(schema.scans).orderBy(desc(schema.scans.id)).limit(1);
      const scan = scans[0];
      if (!scan) return { scan: null, items: [] };
      const rows = await db
        .select()
        .from(schema.verdicts)
        .where(eq(schema.verdicts.scanId, scan.id))
        .orderBy(schema.verdicts.id);
      return {
        scan: {
          asof: scan.asof,
          scanned_at: scan.createdAt.toISOString(),
          market_weak: scan.marketWeak === 1,
          twii_close: scan.twiiClose,
          twii_ma60: scan.twiiMa60,
          universe_size: scan.universeSize,
          qualified_today: scan.qualifiedToday,
          candidate_count: scan.candidateCount,
        },
        items: rows.map((r) => ({
          code: r.code,
          name: r.name,
          market: r.market,
          verdict: r.verdict,
          reason: r.reason,
          close: r.close,
          ret60: r.ret60,
          rs: r.rs,
          bias: r.bias,
          from_high: r.fromHigh,
          rsi: r.rsi,
          vr: r.vr,
          stop: r.stop,
          days_left: r.daysLeft,
          qual_date: r.qualDate,
          qualified_today: r.qualifiedToday === 1,
          level: r.level,
          vol_need: r.volNeed,
          ma20: r.ma20,
          trigger_date: r.triggerDate,
          trigger_close: r.triggerClose,
          buy_min: r.buyMin,
          buy_max: r.buyMax,
          age_trigger: r.ageTrigger,
          spark: JSON.parse(r.spark) as number[],
        })),
      };
    },
  }),

  runScan: defineAction({
    description: "重新掃描全市場強勢股（抓最新收盤資料，依 E2 規則判定買點），結果存入資料庫供清單讀取。",
    request: z.object({}),
    response: z.object({
      asof: z.string(),
      candidate_count: z.number(),
      buy_count: z.number(),
      market_weak: z.boolean(),
    }),
    async handler(ctx) {
      if (scanRunningSince !== null && Date.now() - scanRunningSince < 5 * 60 * 1000) {
        throw new Error("掃描進行中，請等這次掃描完成");
      }
      scanRunningSince = Date.now();
      try {
        const result = await runMarketScan();
        if (!result.asof || result.universeSize === 0) {
          throw new Error("這次掃描沒有抓到足夠的行情資料，請稍後再試");
        }
        const db = ctx.db<typeof schema>();
        const inserted = await db
          .insert(schema.scans)
          .values({
            asof: result.asof,
            marketWeak: result.marketWeak ? 1 : 0,
            twiiClose: result.twiiClose,
            twiiMa60: result.twiiMa60,
            universeSize: result.universeSize,
            qualifiedToday: result.qualifiedToday,
            candidateCount: result.items.length,
            rsThresholds: JSON.stringify(result.rsThresholds),
          })
          .returning({ id: schema.scans.id });
        const scanId = inserted[0]?.id;
        if (scanId == null) throw new Error("掃描結果存檔失敗");
        if (result.items.length > 0) {
          await db.insert(schema.verdicts).values(
            result.items.map((it) => ({
              scanId,
              code: it.code,
              name: it.name,
              market: it.marketLabel,
              verdict: it.entry.verdict,
              reason: it.entry.reason,
              close: it.close,
              ret60: it.ret60,
              rs: it.rs,
              bias: it.bias,
              fromHigh: it.fromHigh,
              rsi: it.rsi,
              vr: it.vr,
              stop: it.stop,
              daysLeft: it.entry.daysLeft,
              qualDate: it.entry.qualDate,
              qualifiedToday: it.qualifiedToday ? 1 : 0,
              level: it.entry.level,
              volNeed: it.entry.volNeed,
              ma20: it.entry.ma20,
              triggerDate: it.entry.triggerDate,
              triggerClose: it.entry.triggerClose,
              buyMin: it.entry.buyMin,
              buyMax: it.entry.buyMax,
              ageTrigger: it.entry.ageTrigger,
              spark: JSON.stringify(it.spark),
            })),
          );
        }
        // The scan itself is done: publish it now. The cache prewarm used
        // to run to completion here (tens of minutes, then cut off) and
        // invalidateQueries only fired after it. Now one bounded slice
        // (holdings first) runs inline and the rest is resumable through
        // the prewarmCache action, which the client keeps calling until
        // the report says `complete`.
        await primeCloseDay(ctx, true);
        ctx.invalidateQueries();
        await prewarmDiagnoses(ctx, 45_000).catch(() => undefined);
        ctx.invalidateQueries();
        return {
          asof: result.asof,
          candidate_count: result.items.length,
          buy_count: result.items.filter((i) => i.entry.verdict === "buy").length,
          market_weak: result.marketWeak,
        };
      } finally {
        scanRunningSince = null;
      }
    },
  }),

  prewarmCache: defineAction({
    description: "分批預熱診斷快取（可續跑）：每次最多約 50 秒，從持股、自選、候補依序補齊尚未有最新收盤資料的區段，已有的直接跳過。回傳剩餘檔數與是否完成；未完成時請再呼叫一次。",
    request: z.object({}),
    response: z.object({
      busy: z.boolean(),
      complete: z.boolean(),
      remaining: z.number(),
      codes: z.number(),
      sections: z.record(z.string(), z.object({ ok: z.number(), fail: z.number() })),
    }),
    async handler(ctx) {
      const { report, busy } = await prewarmDiagnoses(ctx, 50_000);
      return { busy, complete: report.complete, remaining: report.remaining, codes: report.codes, sections: report.sections };
    },
  }),

  searchStocks: defineAction({
    description: "用代號或名稱搜尋上市／上櫃股票，回傳符合的前 10 檔。",
    request: z.object({ q: z.string().trim().min(1).max(20) }),
    response: z.object({
      matches: z.array(z.object({ code: z.string(), name: z.string(), market: z.string() })),
    }),
    async handler(ctx, args) {
      // Name lookup only: a stale / persisted copy is fine (see mapsFast).
      const maps = await mapsFast(ctx);
      const q = args.q;
      // Same rows/order as searchIndex (the client searches that locally);
      // filtering the stably sorted list equals the old filter-then-sort.
      const matches = searchableSorted(maps)
        .filter((m) => m.code.startsWith(q) || m.name.includes(q))
        .slice(0, 10)
        .map((m) => ({ code: m.code, name: m.name, market: m.market === "TWSE" ? "上市" : "上櫃" }));
      return { matches };
    },
  }),

  searchIndex: defineAction({
    description:
      "股票搜尋用的輕量索引：所有 4 位數代號的上市／上櫃股票（代號、名稱、市場 0=上市 1=上櫃），已依最新成交值由大到小排序。前端載入一次後在本機比對，輸入時不必每個字都打伺服器；比對規則與 searchStocks 相同（代號開頭或名稱包含，取前 10）。",
    request: z.object({}),
    response: z.object({ rows: z.array(z.tuple([z.string(), z.string(), z.number()])) }),
    async handler(ctx) {
      const maps = await mapsFast(ctx);
      return {
        rows: searchableSorted(maps).map((m): [string, string, number] => [m.code, m.name, m.market === "TWSE" ? 0 : 1]),
      };
    },
  }),

  diagnose: defineAction({
    description:
      "診斷單一股票・第一階段（總覽＋走勢＋強勢股檢核）：只用 K 線計算防守價與出場／續抱狀態、損益、8 項條件、近 260 日 K 線，不等法人／融資／新聞／大戶等慢來源（由 diagnoseExtras 背景補齊）。結果依資料日期存入持久快取，暖快取直接回。持股的防守價只升不降並跨次保存。",
    request: z.object({
      code: z.string().trim().regex(/^\d{4}$/, "請輸入 4 位數股票代號"),
      account: z.string().max(20).optional(),
    }),
    response: z.object({
      code: z.string(),
      name: z.string(),
      market: z.string(),
      date: z.string(),
      close: z.number(),
      change_pct: z.number(),
      open: z.number(),
      high: z.number(),
      low: z.number(),
      vol_lots: z.number(),
      market_weak: z.boolean(),
      extras_pending: z.boolean(),
      holding: z
        .object({
          id: z.number(),
          account: z.string(),
          account_name: z.string(),
          lots: z.number(),
          cost: z.number(),
          buy: z.string().nullable(),
        })
        .nullable(),
      status: z.string(),
      why: z.string(),
      tier: z.string(),
      stop: z.number(),
      stop_gap: z.number(),
      peak: z.number(),
      gain: z.number().nullable(),
      pnl: z.number().nullable(),
      pnl_pct: z.number().nullable(),
      value: z.number().nullable(),
      pct_of_capital: z.number().nullable(),
      limit_down: z.number(),
      rsi: z.number(),
      bias20: z.number(),
      ma5: z.number(),
      ma10: z.number(),
      ma20: z.number(),
      ma60: z.number(),
      trend: z.string(),
      heat_tags: z.array(z.string()),
      chip_note: z.array(z.string()),
      risk_note: z.array(z.string()),
      warn_tags: z.array(z.string()),
      good_tags: z.array(z.string()),
      temp: z.number(),
      temp_label: z.string(),
      temp_parts: z.array(z.object({ name: z.string(), score: z.number(), text: z.string() })),
      news_sentiment: z.string().nullable(),
      margin: z
        .object({
          fin: z.number(),
          fin_chg5: z.number(),
          fin_pct5: z.number(),
          short: z.number(),
          short_chg5: z.number(),
          short_ratio: z.number(),
          fin_use: z.number().nullable(),
        })
        .nullable(),
      daytrade: z.object({ date: z.string(), lots: z.number(), ratio: z.number() }).nullable(),
      holders_card: z
        .object({
          date: z.string(),
          k_people: z.number(),
          k_pct: z.number(),
          big_people: z.number(),
          big_pct: z.number(),
          total_people: z.number(),
        })
        .nullable(),
      section_errors: z.object({
        chips: z.string().nullable(),
        margin: z.string().nullable(),
        news: z.string().nullable(),
        daytrade: z.string().nullable(),
        holders: z.string().nullable(),
      }),
      mark: markSchema,
      kline: z.array(
        z.object({
          d: z.string(),
          o: z.number(),
          h: z.number(),
          l: z.number(),
          c: z.number(),
          v: z.number(),
          ma5: z.number().nullable(),
          ma10: z.number().nullable(),
          ma20: z.number().nullable(),
          ma60: z.number().nullable(),
        }),
      ),
      strong: z.object({
        verdict: z.enum(["buy", "late", "market", "wait", "skip", "none"]),
        reason: z.string().nullable(),
        qualified: z.boolean(),
        qual_date: z.string().nullable(),
        days_left: z.number().nullable(),
        buy_min: z.number().nullable(),
        buy_max: z.number().nullable(),
        entry_stop: z.number().nullable(),
        trigger_date: z.string().nullable(),
        level: z.number(),
        vol_need_lots: z.number(),
        today_vol_lots: z.number(),
        has_rs_baseline: z.boolean(),
        checks: z.array(
          z.object({ key: z.string(), label: z.string(), pass: z.boolean().nullable(), value: z.string(), target: z.string() }),
        ),
      }),
    }),
    async handler(ctx, args) {
      const info = await stockInfoFast(ctx, args.code);
      const settings = await loadSettings(ctx);
      const db = ctx.db<typeof schema>();
      const holdingRows = await db.select().from(schema.holdings).where(eq(schema.holdings.code, args.code));
      const holding = args.account
        ? (holdingRows.find((h) => h.account === args.account) ?? null)
        : (holdingRows[0] ?? null);
      return computeOverview(ctx, info, holding, settings);
    },
  }),

  diagnoseExtras: defineAction({
    description:
      "診斷總覽的第二階段（背景補齊）：法人近 5 日摘要與籌碼註記、融資融券與短線溫度（含新聞語氣）、當沖比、大戶精簡卡。與 diagnose 分開載入，不擋總覽結論；結果依資料日期存入持久快取。",
    request: z.object({
      code: z.string().trim().regex(/^\d{4}$/, "請輸入 4 位數股票代號"),
      account: z.string().max(20).optional(),
    }),
    response: z.object({
      date: z.string(),
      temp: z.number(),
      temp_label: z.string(),
      temp_parts: z.array(z.object({ name: z.string(), score: z.number(), text: z.string() })),
      news_sentiment: z.string().nullable(),
      margin: z
        .object({
          fin: z.number(),
          fin_chg5: z.number(),
          fin_pct5: z.number(),
          short: z.number(),
          short_chg5: z.number(),
          short_ratio: z.number(),
          fin_use: z.number().nullable(),
        })
        .nullable(),
      daytrade: z.object({ date: z.string(), lots: z.number(), ratio: z.number() }).nullable(),
      holders_card: z
        .object({
          date: z.string(),
          k_people: z.number(),
          k_pct: z.number(),
          big_people: z.number(),
          big_pct: z.number(),
          total_people: z.number(),
        })
        .nullable(),
      chip_note: z.array(z.string()),
      risk_note: z.array(z.string()),
      warn_tags: z.array(z.string()),
      good_tags: z.array(z.string()),
      section_errors: z.object({
        chips: z.string().nullable(),
        margin: z.string().nullable(),
        news: z.string().nullable(),
        daytrade: z.string().nullable(),
        holders: z.string().nullable(),
      }),
    }),
    async handler(ctx, args) {
      // Cache first (two cheap DB reads): the market maps are only
      // needed on a miss. Fetching them first made even a fully
      // prewarmed extras payload pay the whole-market files' cost.
      const db = ctx.db<typeof schema>();
      const holdingRows = await db.select().from(schema.holdings).where(eq(schema.holdings.code, args.code));
      const holding = args.account
        ? (holdingRows.find((h) => h.account === args.account) ?? null)
        : (holdingRows[0] ?? null);
      const key = `ex:${args.code}:${holding?.account ?? "-"}`;
      await primeCloseDay(ctx);
      const hit = await cacheGet(ctx, key);
      if (hit && hit.asof === lastCloseDay()) {
        try {
          return JSON.parse(hit.payload);
        } catch {
          // fall through to a fresh compute
        }
      }
      const info = await stockInfoFast(ctx, args.code);
      const data = await computeExtras(ctx, info, holding);
      // A payload whose 法人 file had not arrived yet is returned (with
      // its section error) but not stored, so the next call retries.
      if (extrasPersistable(data)) await cacheSet(ctx, key, data.date, JSON.stringify(data));
      return data;
    },
  }),

  diagnoseFundamentals: defineAction({
    description: "診斷的基本面分頁：月營收、近 8 季財報與三張結論卡（營收動能／獲利品質／財務體質）。EPS 為公司公告數（公開資訊觀測站財報），另附交易所公告的最新季累計 EPS。只是背景參考，不改變續抱／出場。",
    request: z.object({ code: z.string().trim().regex(/^\d{4}$/) }),
    response: z.object({
      code: z.string(),
      announced: z.object({ q: z.string(), eps_ytd: z.number() }).nullable(),
      month: z
        .object({
          ym: z.string(),
          rev: z.number().nullable(),
          rev_prev_year: z.number().nullable(),
          mom: z.number().nullable(),
          yoy: z.number().nullable(),
          ytd: z.number().nullable(),
          ytd_yoy: z.number().nullable(),
          note: z.string(),
        })
        .nullable(),
      quarters: z.array(
        z.object({
          date: z.string(),
          q: z.string(),
          rev: z.number().nullable(),
          gp: z.number().nullable(),
          oi: z.number().nullable(),
          ni: z.number().nullable(),
          eps: z.number().nullable(),
          gm: z.number().nullable(),
          om: z.number().nullable(),
          rev_yoy: z.number().nullable(),
          gm_prev: z.number().nullable(),
          eps_prev: z.number().nullable(),
          debt: z.number().nullable(),
          equity: z.number().nullable(),
        }),
      ),
      verdicts: z.object({
        revenue: z.object({ tone: z.string(), label: z.string(), text: z.string() }),
        profit: z.object({ tone: z.string(), label: z.string(), text: z.string() }),
        health: z.object({ tone: z.string(), label: z.string(), text: z.string() }),
      }),
      quarters_error: z.string().nullable(),
      /** Sections still loading when the call's time budget ran out ("month" / "quarters" / "announced"); call again. */
      pending: z.array(z.string()).optional(),
      /** Set when a market-wide report is shown from its previous copy while it refreshes. */
      stale_note: z.string().nullable().optional(),
    }),
    async handler(ctx, args) {
      const deadline = Date.now() + TAB_BUDGET_MS;
      // Cache first: the market maps are only needed on a miss.
      await primeCloseDay(ctx);
      const kv = kvOf(ctx);
      const hit = await cacheGet(ctx, `fund:${args.code}`);
      if (hit && hit.asof === lastCloseDay()) {
        try {
          const parsed = JSON.parse(hit.payload);
          await flushPendingWrites(kv);
          return parsed;
        } catch {
          // fall through to a fresh compute
        }
      }
      const info = await stockInfoFast(ctx, args.code);
      const data = await computeFundamentals(info, { store: kv, deadline });
      await flushPendingWrites(kv);
      // Only a complete payload is cached for the day.
      if (!data.pending.length) await cacheSet(ctx, `fund:${info.code}`, lastCloseDay(), JSON.stringify(data));
      return data;
    },
  }),

  diagnoseIndustry: defineAction({
    description: "診斷的基本面分頁：產業分析（產業別＋主要經營業務），來源為公開資訊觀測站公司基本資料；讀不到時產業別改用 FinMind 產業分類，業務留空。不改變續抱／出場。",
    request: z.object({ code: z.string().trim().regex(/^\d{4}$/) }),
    response: z.object({
      code: z.string(),
      /** 產業別, e.g. 半導體業; null = the source did not say. */
      category: z.string().nullable(),
      /** 主要經營業務 as filed with MOPS; null = not available. */
      business: z.string().nullable(),
      source: z.enum(["mops", "finmind", "none"]).nullable(),
      /** Still loading when the time budget ran out; call again. */
      pending: z.boolean(),
      error: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const deadline = Date.now() + TAB_BUDGET_MS;
      const kv = kvOf(ctx);
      const r = await fetchIndustry(args.code, { store: kv, deadline, priority: true });
      await flushPendingWrites(kv);
      return {
        code: args.code,
        category: r.value?.category ?? null,
        business: r.value?.business ?? null,
        source: r.value?.source ?? null,
        pending: r.pending,
        error: r.error,
      };
    },
  }),

  diagnoseChips: defineAction({
    description: "診斷的籌碼分頁：近 20 日法人／融資／融券流量、大戶金字塔（集保 15 級，可與上週或 4 週前比較）、當沖比。各區塊獨立降級。",
    request: z.object({ code: z.string().trim().regex(/^\d{4}$/) }),
    response: z.object({
      code: z.string(),
      date: z.string(),
      flows: z
        .object({
          dates: z.array(z.string()),
          price: z.array(z.number().nullable()),
          rows: z.array(
            z.object({
              key: z.string(),
              label: z.string(),
              unit: z.string(),
              kind: z.string(),
              values: z.array(z.number().nullable()),
            }),
          ),
        })
        .nullable(),
      flows_error: z.string().nullable(),
      holders: z
        .array(
          z.object({
            date: z.string(),
            close: z.number().nullable(),
            big_pct: z.number(),
            big_shares: z.number(),
            big_people: z.number(),
            k_pct: z.number(),
            k_shares: z.number(),
            k_people: z.number(),
            total_shares: z.number(),
            total_people: z.number(),
            levels: z.array(
              z.object({ level: z.number(), label: z.string(), people: z.number(), shares: z.number(), pct: z.number() }),
            ),
          }),
        )
        .nullable(),
      holders_error: z.string().nullable(),
      /** True while some of the 30 big-holder weeks are still missing — call again to continue. */
      holders_partial: z.boolean().optional(),
      /** True while some flow inputs (day files / news counts / day-trade) are still loading — call again. */
      flows_partial: z.boolean().optional(),
      daytrade: z.object({ date: z.string(), lots: z.number(), ratio: z.number() }).nullable(),
    }),
    async handler(ctx, args) {
      const deadline = Date.now() + TAB_BUDGET_MS;
      // Fast path first: a persistent payload stored for the latest
      // close is served straight from the DB. The old order fetched the
      // market maps and a full price history before ever looking at
      // the cache, so even a fully prewarmed chips tab paid both cold
      // fetches (measured 10–25 s on stocks whose payload was already
      // cached) — the same fix diagnoseValuation already had.
      await primeCloseDay(ctx);
      const hit0 = await cacheGet(ctx, `chips:${args.code}`);
      let staleParsed: Awaited<ReturnType<typeof computeChipsPayload>> | null = null;
      if (hit0 && hit0.asof === lastCloseDay()) {
        try {
          const parsed = JSON.parse(hit0.payload) as Awaited<ReturnType<typeof computeChipsPayload>>;
          if (!parsed.holders_partial) return parsed;
          staleParsed = parsed; // flows are good; only the holder weeks are incomplete
        } catch {
          // fall through to a fresh compute
        }
      }
      const info = await stockInfoFast(ctx, args.code);
      // Big-holder fill and news start now, overlapping the history fetch.
      const knownP = primeHolders(ctx, info.code);
      void fetchNews(info.name).catch(() => null);
      const rows = await fetchHistory(info.code, info.market, 24, kvOf(ctx));
      const known = await knownP;
      const asof = rows.length ? rows[rows.length - 1]!.date : lastCloseDay();
      if (staleParsed && hit0 && hit0.asof === asof) {
        // Continue the big-holder weeks only (persisted weeks are reused).
        const h = await computeHoldersPart(ctx, info.code, rows, 25_000, deadline, known);
        const data = { ...staleParsed, holders: h.holders, holders_error: h.holders_error, holders_partial: h.holders_partial };
        await cacheSet(ctx, `chips:${info.code}`, asof, JSON.stringify(data));
        await flushPendingWrites(kvOf(ctx));
        return data;
      }
      const hit = await cacheGet(ctx, `chips:${info.code}`);
      if (hit && hit.asof === asof) {
        try {
          const parsed = JSON.parse(hit.payload) as Awaited<ReturnType<typeof computeChipsPayload>>;
          if (!parsed.holders_partial) return parsed;
        } catch {
          // fall through to a fresh compute
        }
      }
      const data = await computeChipsPayload(ctx, info, rows, 25_000, deadline, known);
      await pruneDayFiles(ctx);
      // Not stored when the day files had not arrived (flows_error) or
      // some flow input was still loading (flows_partial), so the next
      // call recomputes instead of replaying an incomplete payload.
      if (chipsPersistable(data)) await cacheSet(ctx, `chips:${info.code}`, asof, JSON.stringify(data));
      return data;
    },
  }),

  diagnoseNews: defineAction({
    description: "診斷的新聞分頁：近 20 日新聞篇數（對交易日）、新聞語氣粗略判讀與最新標題（含來源與連結）。",
    request: z.object({ code: z.string().trim().regex(/^\d{4}$/) }),
    response: z.object({
      code: z.string(),
      date: z.string(),
      total: z.number(),
      ratio: z.number().nullable(),
      sentiment: z.string(),
      risk: z.array(z.string()),
      counts: z.array(z.number()),
      dates: z.array(z.string()),
      headlines: z.array(z.object({ date: z.string(), title: z.string(), source: z.string(), link: z.string() })),
      items: z.array(z.object({ date: z.string(), title: z.string(), source: z.string(), link: z.string() })),
    }),
    async handler(ctx, args) {
      // Fast path first, same as diagnoseChips: serve a payload stored
      // for the latest close straight from the DB instead of paying the
      // market-maps and history fetches before the cache check.
      await primeCloseDay(ctx);
      const hit0 = await cacheGet(ctx, `news:${args.code}`);
      if (hit0 && hit0.asof === lastCloseDay()) {
        try {
          return JSON.parse(hit0.payload);
        } catch {
          // fall through to a fresh compute
        }
      }
      const info = await stockInfoFast(ctx, args.code);
      const rows = await fetchHistory(info.code, info.market, 24, kvOf(ctx));
      if (!rows.length) throw new Error("這檔股票的日線資料尚未取得");
      const lastDate = rows[rows.length - 1]!.date;
      const hit = await cacheGet(ctx, `news:${info.code}`);
      if (hit && hit.asof === lastDate) {
        try {
          return JSON.parse(hit.payload);
        } catch {
          // fall through to a fresh compute
        }
      }
      const data = await computeNewsPayload(info, rows, hit);
      // A stale payload served on an RSS timeout keeps its own older
      // date — never re-store it as today's.
      if (data.date === lastDate) await cacheSet(ctx, `news:${info.code}`, lastDate, JSON.stringify(data));
      return data;
    },
  }),

  diagnoseValuation: defineAction({
    description:
      "診斷的估值河流圖（背景計算，輪詢進度）：本益比／股價淨值比近 5 年河流（自己歷史 10/30/50/70/90 百分位）、預估 EPS 與合理價區間。上櫃股無歷史序列時只回目前值並註明。",
    request: z.object({ code: z.string().trim().regex(/^\d{4}$/) }),
    response: valuationResponse,
    async handler(ctx, args): Promise<ValuationPayload> {
      const deadline = Date.now() + TAB_BUDGET_MS;
      // Fast path: a persistent payload for the latest close (written by
      // the scan prewarm or an earlier completed poll) is served straight
      // from the DB. The old handler first awaited the market maps and a
      // full 2-year history fetch just to derive the cache date, so even
      // a fully cached valuation paid the cold history cost (~30–50 s on
      // a morning when Yahoo's last close was not yet backfilled).
      await primeCloseDay(ctx);
      const asof = lastCloseDay();
      const hit = await cacheGet(ctx, `val:${args.code}`);
      if (hit && hit.asof === asof) {
        try {
          const parsed = JSON.parse(hit.payload) as ValuationPayload;
          // Payloads persisted by older builds may lack fields the
          // current response schema requires (e.g. the river `ratio`
          // series); treat a shape mismatch as a miss and recompute
          // instead of failing response validation.
          const shapeOk =
            parsed.status === "ok" &&
            parsed.result &&
            (parsed.result.pe == null || Array.isArray(parsed.result.pe.ratio)) &&
            (parsed.result.pb == null || Array.isArray(parsed.result.pb.ratio));
          if (shapeOk) return parsed;
        } catch {
          // fall through to the job path
        }
      }
      const info = await stockInfoFast(ctx, args.code);
      const kv = kvOf(ctx);
      const job = valuationJob(info.code, info.market, { store: kv, priority: true });
      // Wait for the job up to the tab budget instead of answering
      // "loading" at once: with the shared files persisted it usually
      // finishes inside it; otherwise the partial fields go out.
      if (job.status === "loading") await Promise.race([job.settled, sleep(deadline - Date.now())]);
      const out = buildValuationPayload(job);
      await flushPendingWrites(kv);
      if (out.status === "ok" && valuationPersistable(job)) {
        await cacheSet(ctx, `val:${info.code}`, job.target, JSON.stringify(out));
      }
      return out;
    },
  }),

  getPortfolio: defineAction({
    description: "持股總覽：每個帳戶的持股卡（現價、防守價、距現價、已扣費稅損益、市值）與合計。優先讀診斷總覽的持久快取組卡（每日掃描預熱寫入）；未命中改走完整總覽計算並寫回快取，下次即命中。回應附 debug：逐檔命中／未命中原因與毫秒、伺服器總耗時、快取寫入失敗紀錄與最近一次預熱覆蓋報告。防守價只升不降，狀態跨次保存。",
    request: z.object({}),
    response: portfolioResponse,
    async handler(ctx): Promise<z.infer<typeof portfolioResponse>> {
      const t0 = Date.now();
      await primeCloseDay(ctx);
      const db = ctx.db<typeof schema>();
      const settings = await loadSettings(ctx);
      const rowsH = await db.select().from(schema.holdings).orderBy(schema.holdings.id);
      // Fingerprint context for the overview-cache fast path — the same
      // guard diagnose uses (latest scan id + holding + total capital),
      // so a holding edit, a settings change or a new scan falls back to
      // the compute below instead of serving a stale card.
      const scanRowsP = await db.select().from(schema.scans).orderBy(desc(schema.scans.id)).limit(1);
      const scanIdNowP = scanRowsP[0]?.id ?? 0;
      const capitalNowP = totalCapital(settings);
      const closeDayP = lastCloseDay();
      // Market maps are fetched lazily, only when a card actually
      // misses the persistent cache, so the all-hit warm path is pure
      // DB reads. (Fetching them eagerly cost two whole-market files —
      // the TPEx one alone is ~5 MB — before a single card was served.)
      let mapsP: Promise<StockInfo[]> | null = null;
      const getMaps = (): Promise<StockInfo[]> => (mapsP ??= fetchMarketMaps().catch(() => [] as StockInfo[]));
      type CardDebug = z.infer<typeof portfolioDebugSchema>["cards"][number];
      const debugCards: CardDebug[] = rowsH.map((h) => ({
        code: h.code,
        account: h.account,
        hit: false,
        reason: null,
        ms: 0,
        write_verified: null,
      }));
      const cards = await poolMap(
        rowsH.map((h, i) => ({ h, i })),
        4,
        async ({ h, i }): Promise<z.infer<typeof holdingCardSchema>> => {
        const cardT0 = Date.now();
        const dbg = debugCards[i]!;
        const accountName = settings.accounts.find((a) => a.id === h.account)?.name ?? h.account;
        const base = {
          id: h.id,
          code: h.code,
          name: h.name,
          market: "",
          account: h.account,
          account_name: accountName,
          lots: h.lots,
          cost: h.cost,
          buy: h.buy,
          spark: [] as number[],
          stop_prev: null as number | null,
          stop_changed_on: null as string | null,
          mark: await loadMark(ctx, h.code, h.account),
        };
        // Warm path: the overview payload for this exact holding is
        // already in diag_cache (written by the scan prewarm or by an
        // earlier diagnosis). Every card field comes from it — the
        // overview's stage-1 diagnosis uses the same bars, the same
        // ratcheted stop and the same fee/tax P&L, and its card fields
        // do not depend on chips data (those only feed chip notes,
        // which cards don't show). Every rejection below records its
        // exact reason in the debug block instead of silently falling
        // through, so a slow load names its own cause.
        type OvData = {
          market: string;
          date: string;
          close: number;
          change_pct: number;
          status: string;
          why: string;
          stop: number;
          stop_gap: number;
          gain: number | null;
          pnl: number | null;
          pnl_pct: number | null;
          value: number | null;
          tier: string;
        };
        const ovHitP = await cacheGet(ctx, `ov:${h.code}:${h.account}`);
        let missReason: string | null = null;
        let warm: { spark: number[]; data: OvData } | null = null;
        if (!ovHitP) {
          missReason = "快取無此鍵（ov 未寫入或已被清除）";
        } else if (ovHitP.asof !== closeDayP) {
          missReason = `asof 不符（快取 ${ovHitP.asof}／最新收盤 ${closeDayP}）`;
        } else {
          try {
            const w = JSON.parse(ovHitP.payload) as {
              scanId?: unknown;
              fp?: unknown;
              capital?: unknown;
              spark?: unknown;
              data?: OvData;
            };
            const fpP = `${h.id}|${h.lots}|${h.cost}|${h.buy ?? ""}`;
            if (w.scanId !== scanIdNowP) missReason = "掃描編號不符（已有新掃描）";
            else if (w.fp !== fpP) missReason = "持股指紋不符（張數／成本／買進日已改）";
            else if (w.capital !== capitalNowP) missReason = "資金設定不符";
            else if (!Array.isArray(w.spark)) missReason = "快取缺走勢線（舊格式）";
            else if (!w.data || w.data.value === null || w.data.value === undefined) missReason = "快取缺卡片資料";
            else warm = { spark: w.spark as number[], data: w.data };
          } catch {
            missReason = "快取內容解析失敗";
          }
        }
        if (warm) {
          dbg.hit = true;
          dbg.ms = Date.now() - cardT0;
          const d = warm.data;
          return {
            ...base,
            market: d.market,
            error: null,
            date: d.date,
            close: d.close,
            change_pct: d.change_pct,
            status: d.status,
            why: d.why,
            stop: d.stop,
            stop_gap: d.stop_gap,
            gain: d.gain,
            pnl: d.pnl,
            pnl_pct: d.pnl_pct,
            value: d.value,
            tier: d.tier,
            spark: warm.spark,
          };
        }
        dbg.reason = missReason;
        // Miss path: run the full overview computation — the same one
        // the diagnosis page runs — which writes the ov: cache row
        // itself, so this miss heals the cache and the next load hits.
        // (The previous inline live compute never wrote ov:, so a
        // holding whose row was missing paid the full fetch cost on
        // every single page load, forever.) The card is then built
        // from the returned payload — the same source the warm path
        // serves — and the write is verified by reading the row back.
        try {
          const maps = await getMaps();
          const info = maps.find((m) => m.code === h.code);
          if (!info) throw new Error("找不到這檔股票的行情");
          const data = await computeOverview(ctx, info, h, settings);
          const kline = data.kline as { c: number }[];
          let spark = kline.slice(-40).map((k) => k.c);
          let verified = false;
          const back = await cacheGet(ctx, `ov:${h.code}:${h.account}`);
          if (back && back.asof === closeDayP) {
            try {
              const w2 = JSON.parse(back.payload) as { spark?: unknown };
              if (Array.isArray(w2.spark)) {
                spark = w2.spark as number[];
                verified = true;
              }
            } catch {
              // keep the kline-derived sparkline
            }
          }
          dbg.write_verified = verified;
          dbg.ms = Date.now() - cardT0;
          return {
            ...base,
            market: data.market,
            error: null,
            date: data.date,
            close: data.close,
            change_pct: data.change_pct,
            status: data.status,
            why: data.why,
            stop: data.stop,
            stop_gap: data.stop_gap,
            gain: data.gain,
            pnl: data.pnl,
            pnl_pct: data.pnl_pct,
            value: data.value,
            tier: data.tier,
            spark,
          };
        } catch (e) {
          dbg.ms = Date.now() - cardT0;
          return {
            ...base,
            market: "",
            error: e instanceof Error ? e.message : "資料讀取失敗",
            date: null,
            close: null,
            change_pct: null,
            status: null,
            why: null,
            stop: null,
            stop_gap: null,
            gain: null,
            pnl: null,
            pnl_pct: null,
            value: null,
            tier: null,
          };
        }
        },
      );
      // Defense-price change history, read straight from position_states
      // (the live path above has just advanced and stored it; the warm
      // path serves the same stored record). Shown only when a raise was
      // actually recorded and the previous stop is below the current
      // one — never reconstructed or guessed here.
      const stateRowsH = await db.select().from(schema.positionStates);
      const stateByKey = new Map(stateRowsH.map((s) => [s.key, s]));
      for (const c of cards) {
        const st = stateByKey.get(`${c.code}|${c.account}`);
        if (st && st.prevStop !== null && st.prevStop !== undefined && st.stopChangedOn && c.stop !== null && st.prevStop < c.stop - 0.005) {
          c.stop_prev = r2(st.prevStop);
          c.stop_changed_on = st.stopChangedOn;
        }
      }
      const okCards = cards.filter((c) => c.value !== null);
      // Latest prewarm coverage report (written by runScan's prewarm
      // into diag_cache), so a caller can see from this one response
      // whether the cache was ever warmed and what failed.
      let prewarm: z.infer<typeof portfolioDebugSchema>["prewarm"] = null;
      const prewarmHit = await cacheGet(ctx, "meta:prewarm");
      if (prewarmHit) {
        try {
          const p = JSON.parse(prewarmHit.payload) as z.infer<typeof portfolioDebugSchema>["prewarm"];
          if (p && typeof p.at === "string" && typeof p.codes === "number" && p.sections && Array.isArray(p.failures)) {
            prewarm = p;
          }
        } catch {
          // no usable report yet
        }
      }
      return {
        accounts: settings.accounts,
        total_capital: totalCapital(settings),
        total_value: Math.round(okCards.reduce((a, c) => a + (c.value ?? 0), 0)),
        total_pnl: Math.round(okCards.reduce((a, c) => a + (c.pnl ?? 0), 0)),
        total_cost: Math.round(cards.reduce((a, c) => a + c.cost * c.lots * 1000, 0)),
        holdings: cards,
        debug: {
          server_ms: Date.now() - t0,
          close_day: closeDayP,
          scan_id: scanIdNowP,
          hits: debugCards.filter((d) => d.hit).length,
          misses: debugCards.filter((d) => !d.hit).length,
          cards: debugCards,
          cache_write_failures: cacheWriteFailures.slice(-10),
          prewarm,
        },
      };
    },
  }),

  getIntradayQuotes: defineAction({
    description:
      "持股頁盤中現價（僅顯示用）：Yahoo chart v8 meta 的 regularMarketPrice（台股約延遲 20 分鐘，附報價時間）。不讀不寫任何快取與持股資料，不影響收盤價判定、防守價與損益。",
    request: z.object({
      items: z
        .array(z.object({ code: z.string().trim().regex(/^\d{4}$/), market: z.enum(["TWSE", "TPEX"]) }))
        .min(1)
        .max(40),
    }),
    response: intradayResponse,
    async handler(_ctx, args): Promise<z.infer<typeof intradayResponse>> {
      const key = args.items.map((i) => `${i.code}.${i.market}`).join(",");
      if (quotesMemo && quotesMemo.key === key && Date.now() - quotesMemo.at < QUOTES_TTL_MS) {
        return quotesMemo.res;
      }
      const quotes = await poolMap(args.items, 6, async (it): Promise<z.infer<typeof intradayQuoteSchema>> => {
        try {
          const m = await fetchIntradayMeta(it.code, it.market);
          return {
            code: it.code,
            price: m.price,
            prev_close: m.prevClose,
            change_pct: m.price !== null && m.prevClose ? m.price / m.prevClose - 1 : null,
            quote_time: m.quoteTime,
            market_open: m.marketOpen,
            ok: m.price !== null,
            error: m.price === null ? "Yahoo 沒有回傳盤中價" : null,
          };
        } catch (e) {
          return {
            code: it.code,
            price: null,
            prev_close: null,
            change_pct: null,
            quote_time: null,
            market_open: taipeiSessionOpen(Date.now()),
            ok: false,
            error: e instanceof Error ? e.message : "盤中報價讀取失敗",
          };
        }
      });
      const res: z.infer<typeof intradayResponse> = {
        asof: taipeiTodayIso(),
        fetched_at: taipeiHm(new Date()),
        delayed_minutes: 20 as const,
        quotes,
      };
      quotesMemo = { at: Date.now(), key, res };
      return res;
    },
  }),

  addHolding: defineAction({
    description: "新增一筆持股（代號、張數、成本、買進日、帳戶）。同一帳戶同一檔只能有一筆。",
    request: z.object({
      code: z.string().trim().regex(/^\d{4}$/, "請輸入 4 位數股票代號"),
      lots: z.number().positive("張數必須大於 0").max(100000),
      cost: z.number().positive("成本必須大於 0").max(1000000),
      buy: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      account: z.string().min(1).max(20),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const settings = await loadSettings(ctx);
      if (!settings.accounts.some((a) => a.id === args.account)) throw new Error("帳戶不存在，請先到設定頁確認帳戶");
      const maps = await fetchMarketMaps();
      const info = stockOrThrow(maps, args.code);
      const db = ctx.db<typeof schema>();
      const dup = await db.select().from(schema.holdings).where(eq(schema.holdings.code, args.code));
      if (dup.some((h) => h.account === args.account)) throw new Error("這個帳戶已經有這檔持股了，請用編輯或加碼");
      await db.insert(schema.holdings).values({
        code: args.code,
        name: info.name,
        lots: args.lots,
        cost: args.cost,
        buy: args.buy ?? null,
        account: args.account,
      });
      ctx.invalidateQueries();
      return ok();
    },
  }),

  updateHolding: defineAction({
    description: "編輯持股（張數、成本、買進日、帳戶）。改帳戶時防守價跟著搬；改成本或買進日時防守價重新起算。",
    request: z.object({
      id: z.number().int().positive(),
      lots: z.number().positive("張數必須大於 0").max(100000),
      cost: z.number().positive("成本必須大於 0").max(1000000),
      buy: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
      account: z.string().min(1).max(20),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const settings = await loadSettings(ctx);
      if (!settings.accounts.some((a) => a.id === args.account)) throw new Error("帳戶不存在");
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.holdings).where(eq(schema.holdings.id, args.id));
      const old = rows[0];
      if (!old) throw new Error("找不到這筆持股");
      const dup = await db.select().from(schema.holdings).where(eq(schema.holdings.code, old.code));
      if (dup.some((h) => h.account === args.account && h.id !== args.id)) throw new Error("目標帳戶已經有這檔持股了");
      if (args.account !== old.account) await renamePositionState(ctx, old.code, old.account, args.account);
      if (args.cost !== old.cost || args.buy !== old.buy) await deletePositionState(ctx, old.code, args.account);
      await db
        .update(schema.holdings)
        .set({ lots: args.lots, cost: args.cost, buy: args.buy, account: args.account })
        .where(eq(schema.holdings.id, args.id));
      ctx.invalidateQueries();
      return ok();
    },
  }),

  addLots: defineAction({
    description: "加碼一筆持股：張數增加、成本改為加權平均；防守價保留不重算（只升不降）。",
    request: z.object({
      id: z.number().int().positive(),
      lots: z.number().positive("加碼張數必須大於 0").max(100000),
      price: z.number().positive("加碼價位必須大於 0").max(1000000),
    }),
    response: z.object({ lots: z.number(), cost: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.holdings).where(eq(schema.holdings.id, args.id));
      const h = rows[0];
      if (!h) throw new Error("找不到這筆持股");
      const newLots = Math.round((h.lots + args.lots) * 1000) / 1000;
      const newCost = Math.round(((h.lots * h.cost + args.lots * args.price) / newLots) * 100) / 100;
      await db.update(schema.holdings).set({ lots: newLots, cost: newCost }).where(eq(schema.holdings.id, args.id));
      // rebase_cost: keep the ratchet, just follow the new average cost.
      const key = `${h.code}|${h.account}`;
      const st = await db.select().from(schema.positionStates).where(eq(schema.positionStates.key, key));
      if (st[0]) await db.update(schema.positionStates).set({ cost: newCost }).where(eq(schema.positionStates.key, key));
      ctx.invalidateQueries();
      return { lots: newLots, cost: newCost };
    },
  }),

  sellHolding: defineAction({
    description: "賣出持股：可部分賣出（留著其餘張數並記入交易紀錄），全部賣出時移除持股並移到回補觀察（20 個交易日內再突破會提醒）。",
    request: z.object({
      id: z.number().int().positive(),
      price: z.number().positive("賣出價必須大於 0").max(1000000),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "請填賣出日"),
      lots: z.number().positive().max(100000).optional(),
    }),
    response: z.object({ partial: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.holdings).where(eq(schema.holdings.id, args.id));
      const h = rows[0];
      if (!h) throw new Error("找不到這筆持股");
      const sellLots = args.lots ?? h.lots;
      if (sellLots < h.lots) {
        const remain = Math.round((h.lots - sellLots) * 1000) / 1000;
        await db.update(schema.holdings).set({ lots: remain }).where(eq(schema.holdings.id, args.id));
        const mark = await loadMark(ctx, h.code, h.account);
        const log = [{ d: args.date, t: `部分賣出 ${sellLots} 張 @ ${args.price}` }, ...(mark?.log ?? [])].slice(0, 30);
        const key = `${h.code}@${h.account}`;
        const existing = await db.select().from(schema.marks).where(eq(schema.marks.key, key));
        if (existing[0]) await db.update(schema.marks).set({ logJson: JSON.stringify(log) }).where(eq(schema.marks.key, key));
        else await db.insert(schema.marks).values({ key, logJson: JSON.stringify(log) });
        ctx.invalidateQueries();
        return { partial: true };
      }
      await db.delete(schema.holdings).where(eq(schema.holdings.id, args.id));
      await deletePositionState(ctx, h.code, h.account);
      const watch = await db.select().from(schema.watchExits).where(eq(schema.watchExits.code, h.code));
      const values = { code: h.code, name: h.name, exitPrice: args.price, exitDate: args.date };
      if (watch[0]) await db.update(schema.watchExits).set(values).where(eq(schema.watchExits.code, h.code));
      else await db.insert(schema.watchExits).values(values);
      ctx.invalidateQueries();
      return { partial: false };
    },
  }),

  deleteHolding: defineAction({
    description: "刪除一筆持股（不進回補觀察），並清掉它記住的防守價。",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.holdings).where(eq(schema.holdings.id, args.id));
      const h = rows[0];
      if (!h) throw new Error("找不到這筆持股");
      await db.delete(schema.holdings).where(eq(schema.holdings.id, args.id));
      await deletePositionState(ctx, h.code, h.account);
      ctx.invalidateQueries();
      return ok();
    },
  }),

  updateMark: defineAction({
    description: "更新持股的備註、提醒價或交易紀錄（有傳的欄位才改；備註傳空字串、提醒價傳 null 表示清除）。",
    request: z.object({
      code: z.string().trim().regex(/^\d{4}$/),
      account: z.string().min(1).max(20),
      note: z.string().max(600).optional(),
      alert_price: z.number().positive().max(1000000).nullable().optional(),
      log_text: z.string().trim().min(1).max(200).optional(),
    }),
    response: z.object({ mark: markSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const key = `${args.code}@${args.account}`;
      const cur = await loadMark(ctx, args.code, args.account);
      let note = cur?.note ?? null;
      let alertPrice = cur?.alert_price ?? null;
      let alertDir = cur?.alert_dir ?? null;
      let log = cur?.log ?? [];
      if (args.note !== undefined) note = args.note.trim() ? args.note.trim() : null;
      if (args.alert_price !== undefined) {
        if (args.alert_price === null) {
          alertPrice = null;
          alertDir = null;
        } else {
          const maps = await fetchMarketMaps().catch(() => [] as StockInfo[]);
          const curPrice = maps.find((m) => m.code === args.code)?.close;
          alertPrice = args.alert_price;
          alertDir = curPrice === undefined || args.alert_price >= curPrice ? "up" : "down";
        }
      }
      if (args.log_text) log = [{ d: taipeiTodayIso(), t: args.log_text }, ...log].slice(0, 30);
      const existing = await db.select().from(schema.marks).where(eq(schema.marks.key, key));
      if (!note && alertPrice === null && !log.length) {
        if (existing[0]) await db.delete(schema.marks).where(eq(schema.marks.key, key));
        ctx.invalidateQueries();
        return { mark: null };
      }
      const values = { key, note, alertPrice, alertDir, logJson: JSON.stringify(log) };
      if (existing[0]) await db.update(schema.marks).set(values).where(eq(schema.marks.key, key));
      else await db.insert(schema.marks).values(values);
      ctx.invalidateQueries();
      return { mark: { note, alert_price: alertPrice, alert_dir: alertDir, log } };
    },
  }),

  getFavorites: defineAction({
    description: "自選清單：每檔的最新收盤、強勢股掃描判定（若在清單內）與 40 日走勢。",
    request: z.object({}),
    response: z.object({
      items: z.array(
        z.object({
          code: z.string(),
          name: z.string(),
          market: z.string(),
          added: z.string(),
          price: z.number().nullable(),
          verdict: z.string().nullable(),
          buy_min: z.number().nullable(),
          buy_max: z.number().nullable(),
          level: z.number().nullable(),
          spark: z.array(z.number()),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const favs = await db.select().from(schema.favorites).orderBy(schema.favorites.code);
      if (!favs.length) return { items: [] };
      const maps = await fetchMarketMaps().catch(() => [] as StockInfo[]);
      const scans = await db.select().from(schema.scans).orderBy(desc(schema.scans.id)).limit(1);
      const scan = scans[0];
      const verdictRows = scan
        ? await db.select().from(schema.verdicts).where(eq(schema.verdicts.scanId, scan.id))
        : [];
      const byCode = new Map(verdictRows.map((v) => [v.code, v]));
      const items = await poolMap(favs, 4, async (fav) => {
        const info = maps.find((m) => m.code === fav.code);
        const v = byCode.get(fav.code);
        let spark: number[] = v ? (JSON.parse(v.spark) as number[]) : [];
        if (!spark.length && info) {
          try {
            const rows = await fetchHistory(fav.code, info.market, 3);
            spark = rows.slice(-40).map((r) => r2(r.rawC));
          } catch {
            spark = [];
          }
        }
        return {
          code: fav.code,
          name: info?.name ?? fav.code,
          market: info ? (info.market === "TWSE" ? "上市" : "上櫃") : "",
          added: fav.added,
          price: info?.close ?? null,
          verdict: v?.verdict ?? null,
          buy_min: v?.buyMin ?? null,
          buy_max: v?.buyMax ?? null,
          level: v?.level ?? null,
          spark,
        };
      });
      return { items };
    },
  }),

  addFavorite: defineAction({
    description: "把一檔股票加入自選清單（最多 60 檔）。",
    request: z.object({ code: z.string().trim().regex(/^\d{4}$/, "請輸入 4 位數股票代號") }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const maps = await fetchMarketMaps();
      stockOrThrow(maps, args.code);
      const db = ctx.db<typeof schema>();
      const favs = await db.select().from(schema.favorites);
      if (favs.some((f) => f.code === args.code)) throw new Error("這檔已經在自選股裡了");
      if (favs.length >= 60) throw new Error("自選股最多 60 檔");
      await db.insert(schema.favorites).values({ code: args.code, added: taipeiTodayIso() });
      ctx.invalidateQueries();
      return ok();
    },
  }),

  removeFavorite: defineAction({
    description: "把一檔股票移出自選清單。",
    request: z.object({ code: z.string().trim().regex(/^\d{4}$/) }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.favorites).where(eq(schema.favorites.code, args.code));
      ctx.invalidateQueries();
      return ok();
    },
  }),

  moveFavoriteToHolding: defineAction({
    description: "把自選股移到持股（填張數、成本、買進日、帳戶），並從自選清單移除。",
    request: z.object({
      code: z.string().trim().regex(/^\d{4}$/),
      lots: z.number().positive("張數必須大於 0").max(100000),
      cost: z.number().positive("成本必須大於 0").max(1000000),
      buy: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      account: z.string().min(1).max(20),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const settings = await loadSettings(ctx);
      if (!settings.accounts.some((a) => a.id === args.account)) throw new Error("帳戶不存在");
      const maps = await fetchMarketMaps();
      const info = stockOrThrow(maps, args.code);
      const db = ctx.db<typeof schema>();
      const dup = await db.select().from(schema.holdings).where(eq(schema.holdings.code, args.code));
      if (dup.some((h) => h.account === args.account)) {
        throw new Error("這個帳戶已經有這檔持股了（不同帳戶可以各放一筆；同一帳戶請用編輯合併）");
      }
      await db.insert(schema.holdings).values({
        code: args.code,
        name: info.name,
        lots: args.lots,
        cost: args.cost,
        buy: args.buy ?? null,
        account: args.account,
      });
      await db.delete(schema.favorites).where(eq(schema.favorites.code, args.code));
      ctx.invalidateQueries();
      return ok();
    },
  }),

  getWatchList: defineAction({
    description: "回補觀察：賣出過的股票在 20 個交易日內的狀態（等訊號／已出現／已過期），訊號與強勢股買點同一個 E2 突破定義。",
    request: z.object({}),
    response: z.object({
      market_weak: z.boolean(),
      items: z.array(
        z.object({
          code: z.string(),
          name: z.string(),
          exit_price: z.number(),
          exit_date: z.string(),
          error: z.string().nullable(),
          state: z.string().nullable(),
          close: z.number().nullable(),
          date: z.string().nullable(),
          need: z.number().nullable(),
          vol_need_lots: z.number().nullable(),
          low_price: z.boolean().nullable(),
          days: z.number().nullable(),
          signal_date: z.string().nullable(),
          signal_close: z.number().nullable(),
          since: z.number().nullable(),
        }),
      ),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const exits = await db.select().from(schema.watchExits).orderBy(schema.watchExits.exitDate);
      const scans = await db.select().from(schema.scans).orderBy(desc(schema.scans.id)).limit(1);
      let weak = scans[0] ? scans[0].marketWeak === 1 : false;
      if (!scans[0]) {
        const twii = await fetchTwii().catch(() => null);
        weak = twii?.weak ?? false;
      }
      if (!exits.length) return { market_weak: weak, items: [] };
      const maps = await fetchMarketMaps().catch(() => [] as StockInfo[]);
      const items = await poolMap(exits, 4, async (it) => {
        const base = { code: it.code, name: it.name, exit_price: it.exitPrice, exit_date: it.exitDate };
        try {
          const info = maps.find((m) => m.code === it.code);
          if (!info) throw new Error("找不到這檔股票的行情");
          const rows = await fetchHistory(it.code, info.market, 24, kvOf(ctx));
          const events = await adjustEvents(it.code, info.market, kvOf(ctx)).catch(() => []);
          const factor = factorAfter(events, it.exitDate);
          const st = reentryStatus({ exitPrice: it.exitPrice, exitDate: it.exitDate }, rows, factor);
          return {
            ...base,
            error: null,
            state: st.state as string,
            close: st.close,
            date: st.date,
            need: st.need,
            vol_need_lots: st.volNeedLots,
            low_price: st.lowPrice,
            days: st.days,
            signal_date: st.signalDate,
            signal_close: st.signalClose,
            since: st.since,
          };
        } catch (e) {
          return {
            ...base,
            error: e instanceof Error ? e.message : "資料讀取失敗",
            state: "error",
            close: null,
            date: null,
            need: null,
            vol_need_lots: null,
            low_price: null,
            days: null,
            signal_date: null,
            signal_close: null,
            since: null,
          };
        }
      });
      const rank: Record<string, number> = { signal: 0, watching: 1, expired: 2, error: 3 };
      items.sort((a, b) => (rank[a.state ?? "error"] ?? 9) - (rank[b.state ?? "error"] ?? 9));
      return { market_weak: weak, items };
    },
  }),

  removeWatch: defineAction({
    description: "把一檔股票移出回補觀察。",
    request: z.object({ code: z.string().trim().regex(/^\d{4}$/) }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.watchExits).where(eq(schema.watchExits.code, args.code));
      ctx.invalidateQueries();
      return ok();
    },
  }),

  getSettings: defineAction({
    description: "讀取帳戶設定（1–4 個帳戶與資金）與單筆風險設定。",
    request: z.object({}),
    response: z.object({
      accounts: z.array(accountSchema),
      risk_per_trade: z.number(),
      total_capital: z.number(),
    }),
    async handler(ctx) {
      const s = await loadSettings(ctx);
      return { accounts: s.accounts, risk_per_trade: s.risk, total_capital: totalCapital(s) };
    },
  }),

  saveAccounts: defineAction({
    description: "儲存帳戶設定（1–4 個帳戶：名稱與資金）。被移除帳戶的持股會移到第一個帳戶，防守價跟著搬。",
    request: z.object({
      accounts: z
        .array(
          z.object({
            id: z.string().max(20).optional(),
            name: z.string().trim().min(1, "帳戶名稱不能空白").max(12),
            capital: z.number().min(0, "資金不能是負數").max(1e12),
          }),
        )
        .min(1, "至少要有一個帳戶")
        .max(4, "帳戶最多 4 個"),
    }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const cur = await loadSettings(ctx);
      const out: Account[] = [];
      const ids = new Set<string>();
      args.accounts.forEach((a, i) => {
        const cleaned = (a.id ?? "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
        let aid = cleaned || `a${i + 1}`;
        if (ids.has(aid)) aid = `a${i + 1}`;
        ids.add(aid);
        out.push({ id: aid, name: a.name, capital: a.capital });
      });
      const keep = new Set(out.map((a) => a.id));
      const db = ctx.db<typeof schema>();
      const held = await db.select().from(schema.holdings);
      for (const h of held) {
        if (!keep.has(h.account)) {
          await renamePositionState(ctx, h.code, h.account, out[0]!.id);
          await db.update(schema.holdings).set({ account: out[0]!.id }).where(eq(schema.holdings.id, h.id));
        }
      }
      await saveSettings(ctx, { accounts: out, risk: cur.risk });
      ctx.invalidateQueries();
      return ok();
    },
  }),

  saveRisk: defineAction({
    description: "儲存單筆風險設定（0.1% 到 5%）。",
    request: z.object({ risk: z.number().min(0.001, "單筆風險請填 0.1% 到 5% 之間").max(0.05, "單筆風險請填 0.1% 到 5% 之間") }),
    response: okResponse,
    async handler(ctx, args): Promise<OkResponse> {
      const cur = await loadSettings(ctx);
      await saveSettings(ctx, { accounts: cur.accounts, risk: args.risk });
      ctx.invalidateQueries();
      return ok();
    },
  }),

  exportBackup: defineAction({
    description: "匯出備份 JSON（持股＋自選＋回補觀察＋防守價＋備註提醒＋帳戶與風險設定），格式與 App 的備份檔相容。",
    request: z.object({}),
    response: z.object({ json: z.string() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const s = await loadSettings(ctx);
      const held = await db.select().from(schema.holdings).orderBy(schema.holdings.id);
      const favs = await db.select().from(schema.favorites);
      const exits = await db.select().from(schema.watchExits);
      const markRows = await db.select().from(schema.marks);
      const stateRows = await db.select().from(schema.positionStates);
      const positions: Record<string, unknown> = {};
      for (const st of stateRows) {
        positions[st.key] = {
          cost: st.cost,
          buy: st.buy,
          peak: st.peak,
          stop: st.stop,
          asof: st.asof,
          adj: st.adj,
          prev_stop: st.prevStop ?? undefined,
          stop_changed_on: st.stopChangedOn ?? undefined,
        };
      }
      const marksBundle: Record<string, unknown> = {};
      for (const m of markRows) {
        let log: unknown = [];
        try {
          log = JSON.parse(m.logJson);
        } catch {
          log = [];
        }
        marksBundle[m.key] = {
          note: m.note ?? undefined,
          alert: m.alertPrice !== null ? { price: m.alertPrice, dir: m.alertDir ?? "up" } : undefined,
          log,
        };
      }
      const watchExits: Record<string, unknown> = {};
      for (const w of exits) watchExits[w.code] = { name: w.name, exit_price: w.exitPrice, exit_date: w.exitDate };
      const bundle = {
        app: "tw-stock-diagnosis",
        version: 1,
        exported: new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei" }),
        accounts: s.accounts,
        risk: s.risk,
        holdings: held.map((h) => ({ code: h.code, lots: h.lots, cost: h.cost, buy: h.buy, account: h.account })),
        favorites: favs.map((f) => ({ code: f.code, added: f.added })),
        positions,
        watch_exits: watchExits,
        marks: marksBundle,
      };
      return { json: JSON.stringify(bundle, null, 1) };
    },
  }),

  importBackup: defineAction({
    description: "匯入備份 JSON：先完整驗證再整批取代目前的持股、自選、回補觀察、防守價、備註與帳戶設定；格式不對時什麼都不改。",
    request: z.object({ json: z.string().min(2).max(5_000_000) }),
    response: z.object({ holdings: z.number(), accounts: z.number(), favorites: z.number() }),
    async handler(ctx, args) {
      let bundle: Record<string, unknown>;
      try {
        bundle = JSON.parse(args.json) as Record<string, unknown>;
      } catch {
        throw new Error("這不是有效的 JSON 備份檔");
      }
      if (bundle["app"] !== "tw-stock-diagnosis") throw new Error("這不是「騙自己投資」的備份檔");
      if (Number(bundle["version"] ?? 0) > 1) throw new Error("這份備份來自較新的版本，請先更新再還原");
      const holdingsIn = bundle["holdings"];
      const accountsIn = bundle["accounts"];
      if (!Array.isArray(holdingsIn) || !Array.isArray(accountsIn) || !accountsIn.length) {
        throw new Error("備份檔內容不完整");
      }
      const accounts: Account[] = [];
      const ids = new Set<string>();
      (accountsIn as Record<string, unknown>[]).slice(0, 4).forEach((a, i) => {
        const name = String(a["name"] ?? "").trim().slice(0, 12);
        const capital = Number(a["capital"] ?? 0);
        if (!name || !(capital >= 0)) throw new Error("帳戶名稱不能空白、資金不能是負數");
        let aid = String(a["id"] ?? `a${i + 1}`).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || `a${i + 1}`;
        if (ids.has(aid)) aid = `a${i + 1}`;
        ids.add(aid);
        accounts.push({ id: aid, name, capital });
      });
      const first = accounts[0]!.id;
      const heldRows: { code: string; lots: number; cost: number; buy: string | null; account: string }[] = [];
      const seenPairs = new Set<string>();
      for (const h of holdingsIn as Record<string, unknown>[]) {
        const code = String(h["code"] ?? "").trim();
        if (!/^\d{4,6}[A-Z]?$/.test(code)) throw new Error(`股票代號格式不正確：${code}`);
        const lots = Number(h["lots"]);
        const cost = Number(h["cost"]);
        if (!(lots > 0) || !(cost > 0)) throw new Error(`${code}：張數與成本必須大於 0`);
        const buyRaw = h["buy"] ? String(h["buy"]) : null;
        if (buyRaw && !/^\d{4}-\d{2}-\d{2}$/.test(buyRaw)) throw new Error(`${code}：買進日格式應為 YYYY-MM-DD`);
        let account = String(h["account"] ?? first);
        if (account === "default" || !ids.has(account)) account = first;
        const pair = `${code}|${account}`;
        if (seenPairs.has(pair)) throw new Error(`${code} 在同一個帳戶重複了`);
        seenPairs.add(pair);
        heldRows.push({ code, lots, cost, buy: buyRaw, account });
      }
      const maps = await fetchMarketMaps().catch(() => [] as StockInfo[]);
      const nameOf = (code: string) => maps.find((m) => m.code === code)?.name ?? code;
      const db = ctx.db<typeof schema>();
      await saveSettings(ctx, {
        accounts,
        risk: typeof bundle["risk"] === "number" && bundle["risk"] >= 0.001 && bundle["risk"] <= 0.05 ? (bundle["risk"] as number) : 0.01,
      });
      await db.delete(schema.holdings);
      for (const h of heldRows) {
        await db.insert(schema.holdings).values({ code: h.code, name: nameOf(h.code), lots: h.lots, cost: h.cost, buy: h.buy, account: h.account });
      }
      await db.delete(schema.favorites);
      const favsIn = Array.isArray(bundle["favorites"]) ? (bundle["favorites"] as Record<string, unknown>[]) : [];
      for (const f of favsIn.slice(0, 60)) {
        const code = String(f["code"] ?? "").trim();
        if (!/^\d{4}$/.test(code)) continue;
        await db.insert(schema.favorites).values({ code, added: String(f["added"] ?? taipeiTodayIso()) });
      }
      await db.delete(schema.watchExits);
      const watchIn = (bundle["watch_exits"] ?? {}) as Record<string, Record<string, unknown>>;
      if (watchIn && typeof watchIn === "object" && !Array.isArray(watchIn)) {
        for (const [code, w] of Object.entries(watchIn)) {
          const price = Number(w["exit_price"]);
          const date = String(w["exit_date"] ?? "");
          if (!/^\d{4}$/.test(code) || !(price > 0) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
          await db.insert(schema.watchExits).values({ code, name: String(w["name"] ?? nameOf(code)), exitPrice: price, exitDate: date });
        }
      }
      await db.delete(schema.positionStates);
      const posIn = (bundle["positions"] ?? {}) as Record<string, Record<string, unknown>>;
      if (posIn && typeof posIn === "object") {
        for (const [key, p] of Object.entries(posIn)) {
          if (!/^\d{4,6}[A-Z]?\|/.test(key)) continue;
          const stop = Number(p["stop"]);
          const peak = Number(p["peak"]);
          if (!(stop > 0) || !(peak > 0)) continue;
          const prevStopIn = Number(p["prev_stop"]);
          await db.insert(schema.positionStates).values({
            key,
            cost: Number(p["cost"] ?? 0),
            buy: p["buy"] ? String(p["buy"]) : null,
            peak,
            stop,
            asof: String(p["asof"] ?? ""),
            adj: Number(p["adj"] ?? 1) || 1,
            prevStop: prevStopIn > 0 ? prevStopIn : null,
            stopChangedOn:
              typeof p["stop_changed_on"] === "string" && /^\d{4}-\d{2}-\d{2}$/.test(p["stop_changed_on"]) ? p["stop_changed_on"] : null,
          });
        }
      }
      await db.delete(schema.marks);
      const marksIn = (bundle["marks"] ?? {}) as Record<string, Record<string, unknown>>;
      if (marksIn && typeof marksIn === "object") {
        for (const [key, m] of Object.entries(marksIn)) {
          if (!/^\d{4,6}[A-Z]?@/.test(key)) continue;
          const alert = m["alert"] as { price?: number; dir?: string } | undefined;
          await db.insert(schema.marks).values({
            key,
            note: m["note"] ? String(m["note"]).slice(0, 600) : null,
            alertPrice: alert && typeof alert.price === "number" && alert.price > 0 ? alert.price : null,
            alertDir: alert ? (alert.dir === "down" ? "down" : "up") : null,
            logJson: JSON.stringify(Array.isArray(m["log"]) ? m["log"] : []),
          });
        }
      }
      ctx.invalidateQueries();
      return { holdings: heldRows.length, accounts: accounts.length, favorites: favsIn.length };
    },
  }),
} satisfies ActionsModule;
