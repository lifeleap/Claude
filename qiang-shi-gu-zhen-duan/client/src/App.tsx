import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import { api } from "./api";
import { DiagnosePanel } from "./Diagnose";
import { cardCls, ToastBanner, type ToastNotice } from "./lib";
import { QuickSearchModal, StockPicker, useStockIndex } from "./components/StockPicker";
import { HoldingsPage, type HoldingsStatusFilter } from "./pages/HoldingsPage";
import { SignalsPage } from "./pages/SignalsPage";
import { WatchHubPage } from "./pages/WatchHubPage";
import { SettingsPage } from "./pages/SettingsPage";

type MainTab = "holdings" | "signals" | "watchHub" | "diag";
type Page = MainTab | "settings";

const TAB_RETURN_LABEL: Record<MainTab, string> = {
  holdings: "持股",
  signals: "訊號",
  watchHub: "追蹤",
  diag: "診斷",
};

function NavIcon({ tab }: { tab: MainTab }) {
  const cls = "h-5 w-5 shrink-0";
  if (tab === "holdings") {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={cls} aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" d="M3 7h18M5 7v11a2 2 0 002 2h10a2 2 0 002-2V7M9 7V5a2 2 0 012-2h2a2 2 0 012 2v2" />
      </svg>
    );
  }
  if (tab === "signals") {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={cls} aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" d="M3 17l6-6 4 4 8-8M15 7h6v6" />
      </svg>
    );
  }
  if (tab === "watchHub") {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={cls} aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5l2.3 4.66 5.14.75-3.72 3.63.88 5.12L12 16.24l-4.6 2.42.88-5.12L4.56 9.91l5.14-.75L12 4.5z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className={cls} aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M20 20l-3.5-3.5" />
    </svg>
  );
}

export function App() {
  const [page, setPage] = useState<Page>("holdings");
  const [prevMainPage, setPrevMainPage] = useState<MainTab>("holdings");
  const [watchSubTab, setWatchSubTab] = useState<"favs" | "watch">("favs");
  const [holdingsInitFilter, setHoldingsInitFilter] = useState<HoldingsStatusFilter>("all");
  const [diagTarget, setDiagTarget] = useState<{ code: string; account?: string } | null>(null);
  const [diagReturn, setDiagReturn] = useState<{ page: MainTab; scrollY: number } | null>(null);
  const [quickSearchOpen, setQuickSearchOpen] = useState(false);
  const [toast, setToast] = useState<ToastNotice | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Load stock search index at app open so instant local search is ready before typing.
  useStockIndex();

  // Lightweight cached queries for global market lamp and navigation badges.
  const overview = useQuery({
    queryKey: ["overview"],
    queryFn: () => api.getOverview({}),
    staleTime: 5 * 60_000,
  });
  const portfolio = useQuery({
    queryKey: ["portfolio"],
    queryFn: () => api.getPortfolio({}),
    staleTime: 5 * 60_000,
  });
  const watch = useQuery({
    queryKey: ["watch"],
    queryFn: () => api.getWatchList({}),
    staleTime: 5 * 60_000,
  });

  const exitsCount = (portfolio.data?.holdings ?? []).filter((h) => h.status === "出場").length;
  const buyCount = (overview.data?.items ?? []).filter((i) => i.verdict === "buy").length;
  const hasWatchSignal = (watch.data?.items ?? []).some((w) => w.state === "signal");
  const scan = overview.data?.scan ?? null;

  const notify = useCallback((notice: ToastNotice) => {
    setToast(notice);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 5500);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const switchMainTab = useCallback((next: MainTab) => {
    setPage(next);
    setPrevMainPage(next);
    if (next === "diag") {
      setDiagReturn(null);
    }
    window.scrollTo({ top: 0 });
  }, []);

  const goDiagnose = useCallback(
    (code: string, account?: string) => {
      if (page !== "diag" && page !== "settings") {
        setDiagReturn({ page, scrollY: window.scrollY });
      }
      setDiagTarget({ code, account });
      setPage("diag");
      setPrevMainPage("diag");
      window.scrollTo({ top: 0 });
    },
    [page],
  );

  const goBackFromDiag = useCallback(() => {
    if (!diagReturn) {
      switchMainTab("holdings");
      return;
    }
    const target = diagReturn;
    setDiagReturn(null);
    setPage(target.page);
    setPrevMainPage(target.page);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        window.scrollTo({ top: target.scrollY });
      });
    });
  }, [diagReturn, switchMainTab]);

  const goWatchReentry = useCallback(() => {
    setWatchSubTab("watch");
    setDiagReturn(null);
    setPage("watchHub");
    setPrevMainPage("watchHub");
    window.scrollTo({ top: 0 });
  }, []);

  const goHoldingsExits = useCallback(() => {
    setHoldingsInitFilter("exit");
    setDiagReturn(null);
    setPage("holdings");
    setPrevMainPage("holdings");
    window.scrollTo({ top: 0 });
  }, []);

  const navItems: {
    key: MainTab;
    label: string;
    badge?: number;
    badgeTone?: "danger" | "up";
    dot?: boolean;
  }[] = [
    { key: "holdings", label: "持股", badge: exitsCount > 0 ? exitsCount : undefined, badgeTone: "danger" },
    { key: "signals", label: "訊號", badge: buyCount > 0 ? buyCount : undefined, badgeTone: "up" },
    { key: "watchHub", label: "追蹤", dot: hasWatchSignal },
    { key: "diag", label: "診斷" },
  ];

  return (
    <div className="min-h-screen bg-[var(--bg)]">
      <SafeAreaTopScrim backgroundColor="var(--surface)" />

      {/* Persistent Global Top Bar */}
      <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur">
        <div className="mx-auto flex h-[52px] w-full max-w-3xl items-center justify-between gap-2 px-4 sm:h-[56px]">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              type="button"
              onClick={() => switchMainTab("holdings")}
              className="min-h-9 shrink-0 text-base font-black tracking-tight text-[var(--text)]"
            >
              強勢股診斷
            </button>

            {scan && (
              <button
                type="button"
                onClick={() => switchMainTab("signals")}
                title="查看大盤與強勢股訊號"
                className={`inline-flex min-h-8 min-w-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-bold transition-colors ${
                  scan.market_weak
                    ? "border-[var(--warn-border)] bg-[var(--warn-bg)] text-[var(--warn)]"
                    : "border-[var(--safe-border)] bg-[var(--safe-bg)] text-[var(--safe)]"
                }`}
              >
                <span
                  className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                    scan.market_weak ? "bg-[var(--warn)]" : "bg-[var(--safe)]"
                  }`}
                  aria-hidden="true"
                />
                <span className="truncate">
                  大盤{scan.market_weak ? "季線下" : "季線上"}
                </span>
                <span className="font-num hidden opacity-80 min-[390px]:inline">{scan.asof.slice(5)}</span>
              </button>
            )}
          </div>

          {/* Desktop 4-tab navigation */}
          <nav
            role="tablist"
            aria-label="主導覽"
            className="hidden items-center gap-1 sm:flex"
          >
            {navItems.map((item) => {
              const active = page === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => switchMainTab(item.key)}
                  className={`relative inline-flex min-h-9 items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-bold whitespace-nowrap transition-colors ${
                    active
                      ? "bg-[var(--brand-bg)] text-[var(--brand)]"
                      : "text-[var(--dim)] hover:bg-[var(--surface-2)] hover:text-[var(--text)]"
                  }`}
                >
                  <span>{item.label}</span>
                  {item.badge != null && (
                    <span
                      className={`font-num rounded-full px-1.5 py-0.5 text-[10px] leading-none font-bold text-white ${
                        item.badgeTone === "danger" ? "bg-[var(--danger)]" : "bg-[var(--up)]"
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                  {item.dot && (
                    <span
                      className="inline-block h-2 w-2 rounded-full bg-[var(--danger)]"
                      aria-label="有回補訊號"
                    />
                  )}
                </button>
              );
            })}
          </nav>

          {/* Global Right Actions: Quick Search & Settings Gear */}
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setQuickSearchOpen(true)}
              aria-label="快速搜尋個股"
              className="inline-flex h-9 items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-2.5 text-xs font-bold text-[var(--text)] hover:border-[var(--brand)]"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" className="h-4 w-4" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path strokeLinecap="round" d="M20 20l-3.5-3.5" />
              </svg>
              <span className="hidden min-[420px]:inline">快搜</span>
            </button>
            <button
              type="button"
              onClick={() => {
                if (page === "settings") {
                  setPage(prevMainPage);
                } else {
                  setPage("settings");
                  window.scrollTo({ top: 0 });
                }
              }}
              aria-label="設定與備份"
              aria-pressed={page === "settings"}
              className={`flex h-9 w-9 items-center justify-center rounded-lg border transition-colors ${
                page === "settings"
                  ? "border-[var(--brand-border)] bg-[var(--brand-bg)] text-[var(--brand)]"
                  : "border-[var(--border)] bg-[var(--surface-2)] text-[var(--text)] hover:border-[var(--brand)]"
              }`}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-4 w-4" aria-hidden="true">
                <circle cx="12" cy="12" r="3" />
                <path strokeLinecap="round" strokeLinejoin="round" d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09a1.65 1.65 0 001.51-1 1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06a1.65 1.65 0 001.82.33h.01a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82v.01a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="pb-safe-nav mx-auto w-full max-w-3xl px-4 pt-4 sm:pb-10">
        {page === "holdings" && (
          <HoldingsPage
            onDiagnose={(code, account) => goDiagnose(code, account)}
            onNotify={notify}
            onGoWatch={goWatchReentry}
            initialStatusFilter={holdingsInitFilter}
            onConsumeInitialFilter={() => setHoldingsInitFilter("all")}
          />
        )}

        {page === "signals" && (
          <SignalsPage
            onDiagnose={(code) => goDiagnose(code)}
            onGoHoldingsExits={goHoldingsExits}
            onNotify={notify}
          />
        )}

        {page === "watchHub" && (
          <WatchHubPage
            subTab={watchSubTab}
            onSubTabChange={setWatchSubTab}
            onDiagnose={(code) => goDiagnose(code)}
            onNotify={notify}
          />
        )}

        {page === "settings" && <SettingsPage onBack={() => setPage(prevMainPage)} />}

        {page === "diag" && (
          <div className="space-y-4">
            {!diagReturn && (
              <StockPicker
                showRecent
                buttonLabel="診斷"
                placeholder="輸入代號或名稱，如 2330 或 台積電"
                onPick={(code) => setDiagTarget({ code })}
              />
            )}
            {diagTarget ? (
              <DiagnosePanel
                key={`${diagTarget.code}|${diagTarget.account ?? ""}`}
                code={diagTarget.code}
                account={diagTarget.account}
                returnLabel={diagReturn ? TAB_RETURN_LABEL[diagReturn.page] : undefined}
                onBack={diagReturn ? goBackFromDiag : undefined}
                onNotify={notify}
                onGoWatch={goWatchReentry}
              />
            ) : (
              <div className={`${cardCls} py-8 text-center text-sm text-[var(--dim)]`}>
                輸入任何一檔上市／上櫃股票，查看它的防守價、短線溫度、互動 K 線、基本面河流圖、籌碼與新聞。
              </div>
            )}
          </div>
        )}
      </main>

      {/* Mobile Fixed Bottom Navigation Bar (4 wide thumb targets) */}
      <nav
        role="tablist"
        aria-label="行動版主導覽"
        className="pb-safe fixed inset-x-0 bottom-0 z-40 border-t border-[var(--border)] bg-[var(--surface)]/95 backdrop-blur sm:hidden"
      >
        <div className="mx-auto grid max-w-3xl grid-cols-4">
          {navItems.map((item) => {
            const active = page === item.key;
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => switchMainTab(item.key)}
                className={`relative flex min-h-[56px] flex-col items-center justify-center gap-0.5 py-1.5 text-[11px] font-bold transition-colors ${
                  active ? "text-[var(--brand)]" : "text-[var(--dim)]"
                }`}
              >
                <span className="relative">
                  <NavIcon tab={item.key} />
                  {item.badge != null && (
                    <span
                      className={`font-num absolute -top-1.5 -right-3 rounded-full px-1.5 py-0.5 text-[10px] leading-none font-bold text-white ${
                        item.badgeTone === "danger" ? "bg-[var(--danger)]" : "bg-[var(--up)]"
                      }`}
                    >
                      {item.badge}
                    </span>
                  )}
                  {item.dot && (
                    <span
                      className="absolute -top-0.5 -right-1.5 h-2 w-2 rounded-full bg-[var(--danger)]"
                      aria-label="有回補訊號"
                    />
                  )}
                </span>
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      <QuickSearchModal
        open={quickSearchOpen}
        onClose={() => setQuickSearchOpen(false)}
        onPick={(code) => goDiagnose(code)}
      />

      <ToastBanner toast={toast} onDismiss={() => setToast(null)} />
    </div>
  );
}
