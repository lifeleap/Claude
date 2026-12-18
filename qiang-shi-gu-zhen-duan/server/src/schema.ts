// Drizzle schema for this space: strong-stock scan snapshots and their
// per-stock verdicts. One `scans` row per completed market scan (daily
// after the close); `verdicts` holds that scan's candidate list in
// display order (buys first, then by 60-day return descending).

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const scans = sqliteTable("scans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  /** Last completed close date covered by this scan, YYYY-MM-DD (Taipei). */
  asof: text("asof").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  /** 1 when the TAIEX closed below its 60-day average on `asof`. */
  marketWeak: integer("market_weak").notNull(),
  twiiClose: real("twii_close"),
  twiiMa60: real("twii_ma60"),
  universeSize: integer("universe_size").notNull(),
  qualifiedToday: integer("qualified_today").notNull(),
  candidateCount: integer("candidate_count").notNull(),
  /** JSON number[10]: the 60-day-return level at the universe's 80th
   * percentile for each of the last 10 bar offsets (0 = asof day). Lets
   * single-stock diagnosis judge past-day qualification without a rescan. */
  rsThresholds: text("rs_thresholds").notNull(),
});

/** One row per holding (a code can be held once per account). */
export const holdings = sqliteTable("holdings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  code: text("code").notNull(),
  name: text("name").notNull(),
  lots: real("lots").notNull(),
  cost: real("cost").notNull(),
  /** Buy date YYYY-MM-DD, or null when the user did not record it. */
  buy: text("buy"),
  account: text("account").notNull(),
});

/** Watch list (自選股): codes followed without owning them. */
export const favorites = sqliteTable("favorites", {
  code: text("code").primaryKey(),
  added: text("added").notNull(),
});

/** Sold stocks watched for a re-entry breakout (reentry.py, 20 trading days). */
export const watchExits = sqliteTable("watch_exits", {
  code: text("code").primaryKey(),
  name: text("name").notNull(),
  exitPrice: real("exit_price").notNull(),
  exitDate: text("exit_date").notNull(),
});

/** Per-holding extras keyed `code@account`: note, alert price, trade log. */
export const marks = sqliteTable("marks", {
  key: text("key").primaryKey(),
  note: text("note"),
  alertPrice: real("alert_price"),
  alertDir: text("alert_dir"),
  /** JSON array of {d: YYYY-MM-DD, t: string}, newest first, max 30. */
  logJson: text("log_json").notNull().default("[]"),
});

/** Remembered defense-price ratchet state per holding, keyed
 * `code|account`. The stop only ever moves up; cost/buy edits reset it. */
export const positionStates = sqliteTable("position_states", {
  key: text("key").primaryKey(),
  cost: real("cost").notNull(),
  buy: text("buy"),
  peak: real("peak").notNull(),
  stop: real("stop").notNull(),
  asof: text("asof").notNull(),
  /** Cumulative ex-dividend adjustment factor of the stored prices. */
  adj: real("adj").notNull().default(1),
  /** Stop value (same adjusted-price basis as `stop`) immediately before
   * the most recent ratchet raise, and the trading date of that raise.
   * Both null until a raise has actually been observed — the holdings
   * card shows the change line only when both are set. */
  prevStop: real("prev_stop"),
  stopChangedOn: text("stop_changed_on"),
});

/** Single-row app settings (id = 1): accounts + risk per trade, as JSON. */
export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey(),
  json: text("json").notNull(),
});

/** Persistent diagnosis cache: one row per computed payload (overview,
 * extras, fundamentals, chips, news, valuation), keyed like
 * `ov:6173:a1` / `chips:6173`. `asof` is the trading date the payload
 * describes (the last bar date it was computed from); a row is served
 * only while its asof is still the latest close, so a stale close is
 * never passed off as today's. Written by the actions themselves and
 * prewarmed by the daily scan. */
export const diagCache = sqliteTable("diag_cache", {
  key: text("key").primaryKey(),
  asof: text("asof").notNull(),
  payload: text("payload").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const verdicts = sqliteTable("verdicts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  scanId: integer("scan_id").notNull(),
  code: text("code").notNull(),
  name: text("name").notNull(),
  /** 上市 (TWSE) or 上櫃 (TPEx). */
  market: text("market").notNull(),
  verdict: text("verdict", {
    enum: ["buy", "late", "market", "wait", "skip"],
  }).notNull(),
  reason: text("reason"),
  close: real("close").notNull(),
  ret60: real("ret60").notNull(),
  rs: real("rs").notNull(),
  bias: real("bias").notNull(),
  fromHigh: real("from_high").notNull(),
  rsi: real("rsi").notNull(),
  vr: real("vr").notNull(),
  /** Entry stop from the user's wide style: close x (1 - clamp(3xATR/close, 5%, 15%)). */
  stop: real("stop"),
  daysLeft: integer("days_left"),
  qualDate: text("qual_date"),
  qualifiedToday: integer("qualified_today").notNull(),
  /** Next close must beat this level (highest high of the last 10 bars). */
  level: real("level"),
  /** Volume (shares) needed on the breakout day: 1.2 x 20-day average. */
  volNeed: real("vol_need"),
  ma20: real("ma20"),
  triggerDate: text("trigger_date"),
  triggerClose: real("trigger_close"),
  buyMin: real("buy_min"),
  buyMax: real("buy_max"),
  ageTrigger: integer("age_trigger"),
  /** JSON number[]: last 40 closes, oldest first (sparkline). */
  spark: text("spark").notNull(),
});
