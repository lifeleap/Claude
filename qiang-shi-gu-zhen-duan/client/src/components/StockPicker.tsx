import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../../server/src/actions";
import { api } from "../api";
import { ModalSheet } from "../lib";

const FIELDS = actionFields<typeof Actions>();

export type SearchMatch = { code: string; name: string; market: string };
export type IndexRow = [string, string, number]; // code, name, 0 上市 / 1 上櫃 — turnover desc
export type RecentStock = { code: string; name: string };

const BOPOMOFO = /[㄀-ㄯㆠ-ㆿˇˊˋ˙]/;
const INDEX_LS_KEY = "stock-index-v1";
const INDEX_STALE_MS = 6 * 3600 * 1000;
const RECENT_LS_KEY = "recent-stocks-v1";
const MAX_RECENT = 6;

function readStoredIndex(): { at: number; rows: IndexRow[] } | undefined {
  try {
    const raw = localStorage.getItem(INDEX_LS_KEY);
    if (!raw) return undefined;
    const j = JSON.parse(raw) as { at: number; rows: IndexRow[] };
    return Array.isArray(j.rows) && j.rows.length > 0 && typeof j.at === "number" ? j : undefined;
  } catch {
    return undefined;
  }
}

export function getRecentStocks(): RecentStock[] {
  try {
    const raw = localStorage.getItem(RECENT_LS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr
      .filter(
        (x): x is RecentStock =>
          typeof x === "object" &&
          x !== null &&
          typeof (x as RecentStock).code === "string" &&
          /^\d{4}$/.test((x as RecentStock).code),
      )
      .slice(0, MAX_RECENT);
  } catch {
    return [];
  }
}

export function recordRecentStock(code: string, name?: string): RecentStock[] {
  const clean = code.trim();
  if (!/^\d{4}$/.test(clean)) return getRecentStocks();
  const prev = getRecentStocks();
  const existing = prev.find((x) => x.code === clean);
  const resolvedName = name?.trim() || existing?.name || clean;
  const next = [{ code: clean, name: resolvedName }, ...prev.filter((x) => x.code !== clean)].slice(0, MAX_RECENT);
  try {
    localStorage.setItem(RECENT_LS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
  return next;
}

/** The name/code index for local search. Seeded from localStorage so a cold
 * page open searches instantly; refreshed in the background when older
 * than 6 h. App calls this at mount so the index is ready before typing. */
export function useStockIndex(): IndexRow[] | null {
  const q = useQuery({
    queryKey: ["stock-index"],
    queryFn: async () => {
      const { rows } = await api.searchIndex({});
      try {
        localStorage.setItem(INDEX_LS_KEY, JSON.stringify({ at: Date.now(), rows }));
      } catch {
        // storage full / unavailable: the in-memory copy still works
      }
      return rows;
    },
    initialData: () => readStoredIndex()?.rows,
    initialDataUpdatedAt: () => readStoredIndex()?.at,
    staleTime: INDEX_STALE_MS,
    gcTime: Infinity,
    retry: 2,
  });
  return q.data && q.data.length > 0 ? q.data : null;
}

/** Same rule as the searchStocks action: code prefix or name substring,
 * first 10 in turnover order (the index is already sorted). */
function localSearch(rows: IndexRow[], q: string): SearchMatch[] {
  const out: SearchMatch[] = [];
  for (const [code, name, mk] of rows) {
    if (code.startsWith(q) || name.includes(q)) {
      out.push({ code, name, market: mk === 0 ? "上市" : "上櫃" });
      if (out.length === 10) break;
    }
  }
  return out;
}

export function StockPicker({
  onPick,
  buttonLabel,
  placeholder = "輸入代號或名稱，如 2330",
  clearOnPick = false,
  showRecent = false,
  autoFocus = false,
}: {
  onPick: (code: string, name?: string) => void;
  buttonLabel?: string;
  placeholder?: string;
  clearOnPick?: boolean;
  showRecent?: boolean;
  autoFocus?: boolean;
}) {
  const [q, setQ] = useState("");
  const [deb, setDeb] = useState("");
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [recent, setRecent] = useState<RecentStock[]>(() => (showRecent ? getRecentStocks() : []));
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  useEffect(() => {
    const t = setTimeout(() => setDeb(q.trim()), 180);
    return () => clearTimeout(t);
  }, [q]);

  // Suggestions come from the locally held index (instant, no request per
  // keystroke — IME intermediate text costs nothing). The server search is
  // only used before the index has loaded, or when the index finds nothing
  // (a listing newer than the index); bopomofo-only input never matches a
  // name, so it does not trigger that fallback.
  const index = useStockIndex();
  const qt = q.trim();
  const local = index && qt.length >= 1 && qt.length <= 20 ? localSearch(index, qt) : null;
  const fallback = local !== null && local.length === 0 && !BOPOMOFO.test(qt) && deb === qt;
  const search = useQuery({
    queryKey: ["stock-search", deb],
    queryFn: () => api.searchStocks({ q: deb }),
    enabled: deb.length >= 1 && (local === null || fallback),
    staleTime: 60_000,
    retry: false,
  });

  const shown: SearchMatch[] | undefined =
    local === null
      ? search.data?.matches
      : local.length > 0
        ? local
        : fallback && search.data?.matches.length
          ? search.data.matches
          : [];
  const showList = open && (local !== null ? qt.length >= 1 : deb.length >= 1);

  const pick = (code: string, name?: string) => {
    const matchedName = name ?? index?.find((r) => r[0] === code)?.[1];
    if (showRecent) {
      setRecent(recordRecentStock(code, matchedName));
    }
    setQ(clearOnPick ? "" : code);
    setOpen(false);
    setErr(null);
    onPick(code, matchedName);
  };

  const submit = () => {
    const v = q.trim();
    if (/^\d{4}$/.test(v)) {
      pick(v);
      return;
    }
    const matches = shown ?? [];
    if (matches.length > 0) {
      pick(matches[0]!.code, matches[0]!.name);
      return;
    }
    setErr("請輸入 4 位數代號，或從建議清單點選一檔。");
  };

  return (
    <div className="relative">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="flex gap-2"
      >
        <input
          ref={inputRef}
          {...FIELDS.searchStocks.q}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
            setErr(null);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => {
            blurTimer.current = setTimeout(() => setOpen(false), 200);
          }}
          placeholder={placeholder}
          aria-label="股票代號或名稱"
          autoComplete="off"
          className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)] focus:border-[var(--brand)] focus:outline-none"
        />
        {buttonLabel && (
          <button
            type="submit"
            className="min-h-11 shrink-0 rounded-lg bg-[var(--brand)] px-5 py-2 text-sm font-bold text-white hover:bg-[var(--brand-hover)]"
          >
            {buttonLabel}
          </button>
        )}
      </form>
      {err && <p className="mt-1 text-xs font-medium text-[var(--danger)]">{err}</p>}
      {showList && (
        <ul className="absolute inset-x-0 top-full z-40 mt-1 max-h-72 divide-y divide-[var(--border)] overflow-y-auto rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] shadow-xl">
          {local === null && search.isFetching && !search.data && (
            <li className="px-3 py-2.5 text-sm text-[var(--dim)]">搜尋中…</li>
          )}
          {local === null && !search.isFetching && search.error && (
            <li className="px-3 py-2.5 text-sm text-[var(--dim)]">
              搜尋暫時失敗，繼續輸入或按 Enter 重試
            </li>
          )}
          {(local !== null || (!search.isFetching && !search.error)) && shown && shown.length === 0 && (
            <li className="px-3 py-2.5 text-sm text-[var(--dim)]">找不到符合的股票</li>
          )}
          {(shown ?? []).map((m) => (
            <li key={m.code}>
              <button
                type="button"
                onPointerDown={(e) => {
                  e.preventDefault();
                  if (blurTimer.current) clearTimeout(blurTimer.current);
                  pick(m.code, m.name);
                }}
                className="flex min-h-11 w-full items-center gap-2.5 px-3 py-2.5 text-left hover:bg-[var(--surface-2)]"
                aria-label={`選擇 ${m.name} ${m.code}`}
              >
                <span className="font-num text-sm font-bold text-[var(--brand)]">{m.code}</span>
                <span className="text-sm font-medium text-[var(--text)]">{m.name}</span>
                <span className="ml-auto rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-xs text-[var(--dim)]">
                  {m.market}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {showRecent && recent.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-[var(--dim)]">最近查過：</span>
          {recent.map((r) => (
            <button
              key={r.code}
              type="button"
              onClick={() => pick(r.code, r.name)}
              className="inline-flex min-h-8 items-center gap-1 rounded-full border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-xs font-medium text-[var(--text)] hover:border-[var(--brand)] hover:text-[var(--brand)]"
            >
              <span className="font-num text-[var(--dim)]">{r.code}</span>
              <span>{r.name !== r.code ? r.name : ""}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function QuickSearchModal({
  open,
  onClose,
  onPick,
}: {
  open: boolean;
  onClose: () => void;
  onPick: (code: string, name?: string) => void;
}) {
  return (
    <ModalSheet
      open={open}
      onClose={onClose}
      title="快速診斷個股"
      subtitle="輸入 4 位數代號或股名，立即查看防守價、走勢、基本面與籌碼"
    >
      <div className="min-h-[220px]">
        <StockPicker
          autoFocus
          showRecent
          buttonLabel="診斷"
          placeholder="輸入代號或名稱，如 2330 或 台積電"
          onPick={(code, name) => {
            onClose();
            onPick(code, name);
          }}
        />
      </div>
    </ModalSheet>
  );
}
