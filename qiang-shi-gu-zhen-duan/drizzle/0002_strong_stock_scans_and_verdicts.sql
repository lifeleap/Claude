DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asof TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  market_weak INTEGER NOT NULL,
  twii_close REAL,
  twii_ma60 REAL,
  universe_size INTEGER NOT NULL,
  qualified_today INTEGER NOT NULL,
  candidate_count INTEGER NOT NULL,
  rs_thresholds TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE verdicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scan_id INTEGER NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  market TEXT NOT NULL,
  verdict TEXT NOT NULL,
  reason TEXT,
  close REAL NOT NULL,
  ret60 REAL NOT NULL,
  rs REAL NOT NULL,
  bias REAL NOT NULL,
  from_high REAL NOT NULL,
  rsi REAL NOT NULL,
  vr REAL NOT NULL,
  stop REAL,
  days_left INTEGER,
  qual_date TEXT,
  qualified_today INTEGER NOT NULL,
  level REAL,
  vol_need REAL,
  ma20 REAL,
  trigger_date TEXT,
  trigger_close REAL,
  buy_min REAL,
  buy_max REAL,
  age_trigger INTEGER,
  spark TEXT NOT NULL
);
--> statement-breakpoint
CREATE INDEX verdicts_scan_id_idx ON verdicts (scan_id);
