import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type ApiResponse } from "../api";
import {
  ActionMenu,
  calcTotalReturnPct,
  cardCls,
  fmtMoney,
  fmtPct,
  fmtPrice,
  fmtSigned,
  HoldingStatusBadge,
  pnlTone,
  Skeleton,
  sparkDirection,
  Sparkline,
  Unavailable,
  type ToastNotice,
} from "../lib";
import { HoldingFormModal, type HoldingModalState } from "../components/HoldingFormModal";

type Holding = ApiResponse<typeof api, "getPortfolio">["holdings"][number];
type IntradayQuote = ApiResponse<typeof api, "getIntradayQuotes">["quotes"][number];

export type HoldingsStatusFilter = "all" | "exit" | "hold" | "raised";
type SortKey = "exit_first" | "stop_gap_asc" | "pnl_pct_desc" | "pnl_pct_asc" | "value_desc";

function DefenseGauge({ stopGap, isExit }: { stopGap: number | null; isExit: boolean }) {
  if (stopGap == null) return null;
  // Map stop_gap (-15% to +25%) to 4%..100% bar width so user visually senses buffer room
  const pct = Math.max(4, Math.min(100, ((stopGap + 0.15) / 0.4) * 100));
  const barColor = isExit
    ? "bg-[var(--danger)]"
    : stopGap < 0.05
      ? "bg-[var(--warn)]"
      : "bg-[var(--safe)]";
  return (
    <span
      className="inline-block h-1.5 w-16 shrink-0 overflow-hidden rounded-full bg-[var(--surface-2)]"
      aria-hidden="true"
      title={`距防守價 ${fmtPct(stopGap)}`}
    >
      <span className={`block h-full rounded-full ${barColor}`} style={{ width: `${pct}%` }} />
    </span>
  );
}

function HoldingRowCard({
  h,
  showAccount,
  quote,
  onDiagnose,
  onAction,
}: {
  h: Holding;
  showAccount: boolean;
  quote: IntradayQuote | null;
  onDiagnose: (code: string, account: string) => void;
  onAction: (modal: HoldingModalState) => void;
}) {
  const isExit = h.status === "出場";
  const hasRaised = h.stop_prev != null && h.stop_changed_on != null && h.stop != null;
  const liveQuote = quote && quote.ok && quote.market_open && quote.price != null ? quote : null;

  const target = {
    id: h.id,
    code: h.code,
    name: h.name,
    account: h.account,
    account_name: h.account_name,
    lots: h.lots,
    cost: h.cost,
    buy: h.buy,
    close: h.close,
    stop: h.stop,
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onDiagnose(h.code, h.account)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onDiagnose(h.code, h.account);
        }
      }}
      aria-label={`診斷持股 ${h.name} ${h.code}`}
      className={`cursor-pointer rounded-[var(--radius)] border bg-[var(--surface)] p-3.5 transition-colors hover:border-[var(--brand)] ${
        isExit ? "border-l-4 border-[var(--danger-border)] border-l-[var(--danger)]" : "border-[var(--border)]"
      }`}
    >
      {/* Row 1: Identity + Status + Sparkline */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            <span className="text-base font-bold text-[var(--text)]">{h.name}</span>
            <span className="font-num text-sm text-[var(--dim)]">{h.code}</span>
            {showAccount && (
              <span className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--dim)]">
                {h.account_name}
              </span>
            )}
            {h.status && <HoldingStatusBadge status={h.status} />}
            {h.mark?.alert_price != null && (
              <span className="font-num rounded bg-[var(--warn-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--warn)]">
                提醒 {fmtPrice(h.mark.alert_price)}
              </span>
            )}
            {h.mark?.note && (
              <span className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--dim)]">備註</span>
            )}
          </div>
        </div>
        <Sparkline data={h.spark} direction={sparkDirection(h.spark)} width={76} height={24} />
      </div>

      {h.error ? (
        <p className="mt-1.5 text-sm text-[var(--danger)]">資料尚未取得：{h.error}</p>
      ) : (
        <>
          {/* Row 2: Price (+ compact live pill if market open) & P&L */}
          <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="font-num text-xl font-bold text-[var(--text)]">
                {h.close != null ? fmtPrice(h.close) : "—"}
              </span>
              {h.change_pct != null && (
                <span className={`font-num text-xs font-bold ${pnlTone(h.change_pct)}`}>
                  {fmtPct(h.change_pct)}
                </span>
              )}
              {liveQuote && (
                <span className="font-num inline-flex items-center gap-1 rounded-full bg-[var(--brand-bg)] px-2 py-0.5 text-[11px] font-bold text-[var(--brand)]">
                  盤中 {fmtPrice(liveQuote.price!)}
                  {liveQuote.change_pct != null && (
                    <span className={pnlTone(liveQuote.change_pct)}>{fmtPct(liveQuote.change_pct)}</span>
                  )}
                </span>
              )}
            </div>
            {h.pnl != null && (
              <span className={`font-num text-sm font-bold whitespace-nowrap ${pnlTone(h.pnl)}`}>
                {fmtSigned(h.pnl)}
                {h.pnl_pct != null && <span className="ml-1 text-xs">({fmtPct(h.pnl_pct)})</span>}
              </span>
            )}
          </div>

          {/* Row 3: Defense price & stop raise note */}
          <div className="font-num mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs">
            <span className="text-[var(--text)]">
              防守價 <b>{h.stop != null ? fmtPrice(h.stop) : "—"}</b>
              {h.stop_gap != null && (
                <span className={isExit ? "font-bold text-[var(--danger)]" : "text-[var(--dim)]"}>
                  （{fmtPct(h.stop_gap)}）
                </span>
              )}
            </span>
            {hasRaised && (
              <span className="rounded bg-[var(--safe-bg)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--safe)]">
                ↑ {fmtPrice(h.stop_prev!)}→{fmtPrice(h.stop!)} ({h.stop_changed_on!.slice(5)})
              </span>
            )}
          </div>
        </>
      )}

      {/* Row 4: Footer gauge + lots/cost/why + Quick Sell (if exit) + ActionMenu */}
      <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--border)]/70 pt-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <DefenseGauge stopGap={h.stop_gap} isExit={isExit} />
          <p className="min-w-0 truncate text-xs text-[var(--dim)]">
            <span className="font-num">
              {h.lots}張 @{fmtPrice(h.cost)}
            </span>
            {h.why ? ` · ${h.why}` : ""}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
          {isExit && (
            <button
              type="button"
              onClick={() => onAction({ mode: "sell", holding: target })}
              className="rounded-lg bg-[var(--danger)] px-3 py-1.5 text-xs font-bold text-white hover:opacity-90"
            >
              賣出
            </button>
          )}
          <ActionMenu
            ariaLabel={`${h.name} 更多操作`}
            items={[
              { key: "edit", label: "編輯持股", onSelect: () => onAction({ mode: "edit", holding: target }) },
              { key: "addLots", label: "加碼買進", onSelect: () => onAction({ mode: "addLots", holding: target }) },
              { key: "sell", label: "賣出持股", onSelect: () => onAction({ mode: "sell", holding: target }) },
              {
                key: "delete",
                label: "刪除持股",
                danger: true,
                onSelect: () => onAction({ mode: "delete", holding: target }),
              },
            ]}
          />
        </div>
      </div>
    </div>
  );
}

export function HoldingsPage({
  onDiagnose,
  onNotify,
  onGoWatch,
  initialStatusFilter = "all",
  onConsumeInitialFilter,
}: {
  onDiagnose: (code: string, account: string) => void;
  onNotify: (toast: ToastNotice) => void;
  onGoWatch: () => void;
  initialStatusFilter?: HoldingsStatusFilter;
  onConsumeInitialFilter?: () => void;
}) {
  const [accountFilter, setAccountFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<HoldingsStatusFilter>(initialStatusFilter);
  const [sortBy, setSortBy] = useState<SortKey>("exit_first");
  const [showExits, setShowExits] = useState(false);
  const [modal, setModal] = useState<HoldingModalState | null>(null);

  useEffect(() => {
    if (initialStatusFilter !== "all") {
      setStatusFilter(initialStatusFilter);
      onConsumeInitialFilter?.();
    }
  }, [initialStatusFilter, onConsumeInitialFilter]);

  const portfolio = useQuery({
    queryKey: ["portfolio"],
    queryFn: () => api.getPortfolio({}),
    staleTime: 5 * 60_000,
  });
  const data = portfolio.data;

  // 盤中現價：獨立查詢，只影響顯示，不進持股／判定計算。
  const quoteItems = useMemo(
    () =>
      (data?.holdings ?? [])
        .filter((h) => h.market === "上市" || h.market === "上櫃")
        .map((h) => ({ code: h.code, market: h.market === "上市" ? ("TWSE" as const) : ("TPEX" as const) })),
    [data?.holdings],
  );
  const quotes = useQuery({
    queryKey: ["intradayQuotes", quoteItems.map((i) => `${i.code}.${i.market}`).join(",")],
    queryFn: () => api.getIntradayQuotes({ items: quoteItems }),
    enabled: quoteItems.length > 0,
    staleTime: 60_000,
    refetchInterval: 3 * 60_000,
  });
  const quoteByCode = useMemo(
    () => new Map((quotes.data?.quotes ?? []).map((q) => [q.code, q])),
    [quotes.data?.quotes],
  );

  const marketOpenQuote = useMemo(
    () => (quotes.data?.quotes ?? []).find((q) => q.market_open && q.ok && q.price != null) ?? null,
    [quotes.data?.quotes],
  );
  const anyMarketOpen = useMemo(
    () => (quotes.data?.quotes ?? []).some((q) => q.market_open),
    [quotes.data?.quotes],
  );

  const closeDate = data?.holdings.find((h) => h.date)?.date ?? "";

  // Filter by account first so totals and counts reflect the active account scope
  const accountScoped = useMemo(() => {
    const all = data?.holdings ?? [];
    if (accountFilter === "all") return all;
    return all.filter((h) => h.account === accountFilter);
  }, [data?.holdings, accountFilter]);

  const summary = useMemo(() => {
    if (!data) return null;
    const isAll = accountFilter === "all";
    const ok = accountScoped.filter((h) => h.value != null);
    const totalValue = isAll ? data.total_value : Math.round(ok.reduce((a, c) => a + (c.value ?? 0), 0));
    const totalPnl = isAll ? data.total_pnl : Math.round(ok.reduce((a, c) => a + (c.pnl ?? 0), 0));
    const totalCost = isAll
      ? data.total_cost
      : Math.round(accountScoped.reduce((a, c) => a + c.cost * c.lots * 1000, 0));
    const returnPct = calcTotalReturnPct(totalPnl, totalCost);
    const exits = accountScoped.filter((h) => h.status === "出場");
    const holds = accountScoped.filter((h) => h.status === "續抱");
    const raised = accountScoped.filter((h) => h.stop_prev != null && h.stop_changed_on != null && h.stop != null);
    return { totalValue, totalPnl, totalCost, returnPct, exits, holds, raised };
  }, [data, accountFilter, accountScoped]);

  const visibleHoldings = useMemo(() => {
    let list = accountScoped;
    if (statusFilter === "exit") list = list.filter((h) => h.status === "出場");
    else if (statusFilter === "hold") list = list.filter((h) => h.status === "續抱");
    else if (statusFilter === "raised") {
      list = list.filter((h) => h.stop_prev != null && h.stop_changed_on != null && h.stop != null);
    }

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortBy === "exit_first") {
        const ra = a.status === "出場" ? 0 : 1;
        const rb = b.status === "出場" ? 0 : 1;
        if (ra !== rb) return ra - rb;
        return (a.stop_gap ?? 999) - (b.stop_gap ?? 999);
      }
      if (sortBy === "stop_gap_asc") {
        return (a.stop_gap ?? 999) - (b.stop_gap ?? 999);
      }
      if (sortBy === "pnl_pct_desc") {
        return (b.pnl_pct ?? -999) - (a.pnl_pct ?? -999);
      }
      if (sortBy === "pnl_pct_asc") {
        return (a.pnl_pct ?? 999) - (b.pnl_pct ?? 999);
      }
      if (sortBy === "value_desc") {
        return (b.value ?? -1) - (a.value ?? -1);
      }
      return 0;
    });
    return sorted;
  }, [accountScoped, statusFilter, sortBy]);

  const showAccountBadge = (data?.accounts.length ?? 0) > 1 && accountFilter === "all";

  return (
    <div className="space-y-4">
      {portfolio.isPending && (
        <div className={cardCls}>
          <Skeleton lines={6} />
        </div>
      )}
      {portfolio.error && <Unavailable msg="持股載入失敗" onRetry={() => void portfolio.refetch()} />}

      {data && summary && (
        <>
          {/* Portfolio Overview Card */}
          <section className={cardCls}>
            <div className="grid grid-cols-1 gap-2 min-[480px]:grid-cols-3 min-[480px]:gap-3">
              <div className="flex items-baseline justify-between gap-2 min-[480px]:block">
                <p className="text-xs text-[var(--dim)]">總市值</p>
                <p className="font-num mt-0.5 text-xl font-black text-[var(--text)]">
                  {fmtMoney(summary.totalValue)}
                </p>
              </div>
              <div className="flex items-baseline justify-between gap-2 min-[480px]:block">
                <p className="text-xs text-[var(--dim)]">總損益（已扣費稅）</p>
                <p className={`font-num mt-0.5 text-xl font-black whitespace-nowrap ${pnlTone(summary.totalPnl)}`}>
                  {fmtSigned(summary.totalPnl)}
                  {summary.returnPct != null && (
                    <span className="ml-1.5 text-sm font-bold">({fmtPct(summary.returnPct)})</span>
                  )}
                </p>
              </div>
              <div className="flex items-baseline justify-between gap-2 min-[480px]:block min-[480px]:text-right">
                <p className="text-xs text-[var(--dim)]">總成本</p>
                <p className="font-num mt-0.5 text-lg font-bold text-[var(--text)]">
                  {fmtMoney(summary.totalCost)}
                </p>
              </div>
            </div>

            {/* Health summary */}
            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[var(--border)] pt-2.5 text-xs">
              <span className="font-medium text-[var(--safe)]">✓ 續抱 {summary.holds.length} 檔</span>
              {summary.exits.length > 0 && (
                <span className="font-bold text-[var(--danger)]">⚠ 跌破防守 {summary.exits.length} 檔</span>
              )}
              {summary.raised.length > 0 && (
                <span className="text-[var(--dim)]">↑ 停利上移 {summary.raised.length} 檔</span>
              )}
            </div>

            {/* Single global market / after-hours status line */}
            <p className="mt-1.5 text-xs text-[var(--dim)]">
              {anyMarketOpen ? (
                <>
                  <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-[var(--brand)] align-middle" />
                  盤中報價{marketOpenQuote?.quote_time ? ` ${marketOpenQuote.quote_time}` : "更新中"} ·
                  延遲約 20 分鐘（判定與防守價仍以{closeDate ? ` ${closeDate.slice(5)} ` : " "}收盤基準）
                </>
              ) : (
                <>
                  {closeDate ? `${closeDate.slice(5)} 收盤基準 · ` : ""}
                  非交易時段（盤中報價延遲約 20 分鐘，不重複列於各卡片）
                </>
              )}
            </p>
          </section>

          {/* Actionable Exit Alert Drawer */}
          {summary.exits.length > 0 && (
            <section className="overflow-hidden rounded-[var(--radius)] border border-[var(--danger-border)] bg-[var(--danger-bg)]">
              <button
                type="button"
                onClick={() => setShowExits((s) => !s)}
                aria-expanded={showExits}
                className="flex min-h-11 w-full items-center justify-between gap-2 px-4 py-3 text-left"
              >
                <span className="text-sm font-black text-[var(--danger)] sm:text-base">
                  ⚠ {summary.exits.length} 檔已跌破防守價（建議處理）
                </span>
                <span className="shrink-0 text-xs font-bold text-[var(--danger)]">
                  {showExits ? "收合 ▴" : "展開 ▾"}
                </span>
              </button>
              {showExits && (
                <ul className="divide-y divide-[var(--danger-border)]/60 border-t border-[var(--danger-border)]/60 bg-[var(--surface)]/80 px-3">
                  {summary.exits.map((h) => (
                    <li key={h.id} className="flex items-center justify-between gap-2 py-2.5">
                      <button
                        type="button"
                        onClick={() => onDiagnose(h.code, h.account)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex flex-wrap items-baseline gap-x-1.5">
                          <span className="text-sm font-bold text-[var(--text)] hover:text-[var(--brand)]">
                            {h.name}
                          </span>
                          <span className="font-num text-xs text-[var(--dim)]">{h.code}</span>
                          {showAccountBadge && (
                            <span className="text-[11px] text-[var(--dim)]">{h.account_name}</span>
                          )}
                        </div>
                        <p className="font-num mt-0.5 text-xs text-[var(--dim)]">
                          收 {h.close != null ? fmtPrice(h.close) : "—"} / 防守 {h.stop != null ? fmtPrice(h.stop) : "—"}
                          {h.pnl != null && (
                            <span className={`ml-1.5 font-bold ${pnlTone(h.pnl)}`}>
                              {fmtSigned(h.pnl)}
                              {h.pnl_pct != null ? ` (${fmtPct(h.pnl_pct)})` : ""}
                            </span>
                          )}
                        </p>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setModal({
                            mode: "sell",
                            holding: {
                              id: h.id,
                              code: h.code,
                              name: h.name,
                              account: h.account,
                              account_name: h.account_name,
                              lots: h.lots,
                              cost: h.cost,
                              buy: h.buy,
                              close: h.close,
                              stop: h.stop,
                            },
                          })
                        }
                        className="shrink-0 rounded-lg bg-[var(--danger)] px-3 py-1.5 text-xs font-bold text-white"
                      >
                        賣出
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {/* Account Filter (only when multiple accounts exist) */}
          {data.accounts.length > 1 && (
            <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5" role="group" aria-label="帳戶篩選">
              <button
                type="button"
                onClick={() => setAccountFilter("all")}
                aria-pressed={accountFilter === "all"}
                className={`shrink-0 rounded-full px-3 py-1.5 text-xs font-bold transition-colors ${
                  accountFilter === "all"
                    ? "bg-[var(--brand)] text-white"
                    : "border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)] hover:text-[var(--text)]"
                }`}
              >
                全部帳戶 ({data.holdings.length})
              </button>
              {data.accounts.map((acc) => {
                const count = data.holdings.filter((h) => h.account === acc.id).length;
                const active = accountFilter === acc.id;
                return (
                  <button
                    key={acc.id}
                    type="button"
                    onClick={() => setAccountFilter(acc.id)}
                    aria-pressed={active}
                    className={`shrink-0 rounded-full px-3 py-1.5 text-xs font-bold transition-colors ${
                      active
                        ? "bg-[var(--brand)] text-white"
                        : "border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)] hover:text-[var(--text)]"
                    }`}
                  >
                    {acc.name} ({count})
                  </button>
                );
              })}
            </div>
          )}

          {/* Status Filter Chips + Sort & Add CTA */}
          <div className="space-y-2.5">
            <div className="no-scrollbar flex gap-1.5 overflow-x-auto" role="group" aria-label="狀態篩選">
              {(
                [
                  ["all", "全部", accountScoped.length],
                  ["exit", "需出場", summary.exits.length],
                  ["hold", "續抱", summary.holds.length],
                  ["raised", "停利上移", summary.raised.length],
                ] as const
              ).map(([key, label, count]) => {
                const active = statusFilter === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setStatusFilter(key)}
                    aria-pressed={active}
                    className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-bold transition-colors ${
                      active
                        ? key === "exit"
                          ? "bg-[var(--danger)] text-white"
                          : "bg-[var(--text)] text-[var(--bg)]"
                        : "border border-[var(--border)] bg-[var(--surface)] text-[var(--dim)] hover:text-[var(--text)]"
                    }`}
                  >
                    <span>{label}</span>
                    <span className="font-num opacity-80">{count}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-1.5 text-xs text-[var(--dim)]">
                <span className="shrink-0">排序</span>
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortKey)}
                  aria-label="持股排序方式"
                  className="min-h-9 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1 text-xs font-bold text-[var(--text)] focus:border-[var(--brand)] focus:outline-none"
                >
                  <option value="exit_first">出場優先</option>
                  <option value="stop_gap_asc">距防守價由近到遠</option>
                  <option value="pnl_pct_desc">報酬率由高到低</option>
                  <option value="pnl_pct_asc">報酬率由低到高</option>
                  <option value="value_desc">市值由大到小</option>
                </select>
              </label>
              <button
                type="button"
                onClick={() => setModal({ mode: "add" })}
                className="min-h-10 shrink-0 rounded-lg bg-[var(--brand)] px-4 py-2 text-sm font-bold text-white hover:bg-[var(--brand-hover)]"
              >
                ＋ 新增持股
              </button>
            </div>
          </div>

          {/* Holdings List */}
          {data.holdings.length === 0 ? (
            <div className={`${cardCls} py-8 text-center`}>
              <p className="text-sm text-[var(--dim)]">
                還沒有持股。按「新增持股」把你的持股加進來，系統會每天用最新收盤計算防守價與損益。
              </p>
            </div>
          ) : visibleHoldings.length === 0 ? (
            <div className={`${cardCls} py-6 text-center`}>
              <p className="text-sm text-[var(--dim)]">目前篩選條件下沒有符合的持股。</p>
              <button
                type="button"
                onClick={() => {
                  setAccountFilter("all");
                  setStatusFilter("all");
                }}
                className="mt-2 rounded-lg bg-[var(--surface-2)] px-3 py-1.5 text-xs font-bold text-[var(--text)]"
              >
                顯示全部持股
              </button>
            </div>
          ) : (
            <div className="space-y-2.5">
              {visibleHoldings.map((h) => (
                <HoldingRowCard
                  key={h.id}
                  h={h}
                  showAccount={showAccountBadge}
                  quote={quoteByCode.get(h.code) ?? null}
                  onDiagnose={onDiagnose}
                  onAction={setModal}
                />
              ))}
            </div>
          )}

          <HoldingFormModal
            state={modal}
            accounts={data.accounts}
            onClose={() => setModal(null)}
            onSaved={(message) => onNotify({ message })}
            onSoldAll={({ name }) =>
              onNotify({
                message: `${name} 已全部賣出，已自動加入「追蹤 → 回補觀察」`,
                actionLabel: "前往查看",
                onAction: onGoWatch,
              })
            }
          />
        </>
      )}
    </div>
  );
}
