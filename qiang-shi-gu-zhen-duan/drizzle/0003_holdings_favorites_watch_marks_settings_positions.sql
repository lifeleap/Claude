CREATE TABLE holdings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  lots REAL NOT NULL,
  cost REAL NOT NULL,
  buy TEXT,
  account TEXT NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX holdings_code_account_idx ON holdings (code, account);
--> statement-breakpoint
CREATE TABLE favorites (
  code TEXT PRIMARY KEY,
  added TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE watch_exits (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  exit_price REAL NOT NULL,
  exit_date TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE marks (
  key TEXT PRIMARY KEY,
  note TEXT,
  alert_price REAL,
  alert_dir TEXT,
  log_json TEXT NOT NULL DEFAULT '[]'
);
--> statement-breakpoint
CREATE TABLE position_states (
  key TEXT PRIMARY KEY,
  cost REAL NOT NULL,
  buy TEXT,
  peak REAL NOT NULL,
  stop REAL NOT NULL,
  asof TEXT NOT NULL,
  adj REAL NOT NULL DEFAULT 1
);
--> statement-breakpoint
CREATE TABLE settings (
  id INTEGER PRIMARY KEY,
  json TEXT NOT NULL
);
