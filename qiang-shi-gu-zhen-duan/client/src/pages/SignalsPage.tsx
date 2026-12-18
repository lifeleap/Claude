import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "../api";
import {
  calcRiskLots,
  cardCls,
  fmtInt,
  fmtPct,
  fmtPrice,
  fmtTime,
  runPrewarm,
  Skeleton,
  sparkDirection,
  Sparkline,
  StatusBadge,
  Unavailable,
  type ToastNotice,
} from "../lib";

type Item = ApiResponse<typeof api, "getOverview">["items"][number];

const VERDICT_LABEL: Record<Item["verdict"], string> = {
  buy: "今日買點",
  late: "訊號已出現",
  market: "大盤壓制",
  wait: "等待突破",
  skip: "取消／放棄",
};

function VerdictChip({ verdict }: { verdict: Item["verdict"] }) {
  if (verdict === "buy") return <StatusBadge tone="up">{VERDICT_LABEL[verdict]}</StatusBadge>;
  if (verdict === "late" || verdict === "market") return <StatusBadge tone="warn">{VERDICT_LABEL[verdict]}</StatusBadge>;
  if (verdict === "wait") return <StatusBadge tone="brand">{VERDICT_LABEL[verdict]}</StatusBadge>;
  return <StatusBadge tone="neutral">{VERDICT_LABEL[verdict]}</StatusBadge>;
}

function SignalItemCard({
  item,
  isFav,
  favPending,
  onToggleFav,
  onDiagnose,
  totalCapital,
  riskRate,
}: {
  item: Item;
  isFav: boolean;
  favPending: boolean;
  onToggleFav: (code: string, name: string, currentlyFav: boolean) => void;
  onDiagnose: (code: string) => void;
  totalCapital: number;
  riskRate: number;
}) {
  const urgent = item.verdict === "wait" && item.days_left != null && item.days_left <= 1;
  const isBuy = item.verdict === "buy";

  // Risk % from entry reference (buy_min or close) to stop
  const entryRef = item.buy_min ?? item.close;
  const stopRiskPct =
    isBuy && item.stop != null && entryRef > 0 ? (item.stop - entryRef) / entryRef : null;
  const suggestedLots =
    isBuy && item.stop != null && totalCapital > 0
      ? calcRiskLots(totalCapital, riskRate, entryRef, item.stop)
      : null;

  const breakoutGap =
    item.verdict === "wait" && item.level != null && item.close > 0
      ? (item.level - item.close) / item.close
      : null;

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onDiagnose(item.code)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onDiagnose(item.code);
        }
      }}
      aria-label={`診斷 ${item.name} ${item.code}`}
      className={`cursor-pointer rounded-[var(--radius)] border bg-[var(--surface)] p-3.5 transition-colors hover:border-[var(--brand)] ${
        isBuy ? "border-l-4 border-[var(--up)]/40 border-l-[var(--up)]" : "border-[var(--border)]"
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
            <span className="text-base font-bold text-[var(--text)]">{item.name}</span>
            <span className="font-num text-sm text-[var(--dim)]">{item.code}</span>
            <span className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--dim)]">
              {item.market}
            </span>
            {item.qualified_today && <StatusBadge tone="brand">今日新入選</StatusBadge>}
            <VerdictChip verdict={item.verdict} />
          </div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-2.5">
            <span className="font-num text-xl font-bold text-[var(--text)]">{fmtPrice(item.close)}</span>
            <span className="font-num text-xs text-[var(--dim)]">60 日 {fmtPct(item.ret60)}</span>
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1.5">
          <button
            type="button"
            disabled={favPending}
            onClick={(e) => {
              e.stopPropagation();
              onToggleFav(item.code, item.name, isFav);
            }}
            aria-label={isFav ? `移出自選 ${item.name}` : `加入自選 ${item.name}`}
            className={`min-h-8 rounded-lg border px-2.5 py-1 text-xs font-bold transition-colors disabled:opacity-50 ${
              isFav
                ? "border-[var(--brand-border)] bg-[var(--brand-bg)] text-[var(--brand)]"
                : "border-[var(--border)] bg-[var(--surface-2)] text-[var(--text)] hover:border-[var(--brand)]"
            }`}
          >
            {isFav ? "★ 已自選" : "☆ 加自選"}
          </button>
          <Sparkline data={item.spark} direction={sparkDirection(item.spark)} width={76} height={24} />
        </div>
      </div>

      {isBuy && (
        <div className="mt-2.5 rounded-lg bg-[var(--up-bg)] px-3 py-2.5">
          <p className="text-sm font-black text-[var(--up)]">
            買進區間{" "}
            <span className="font-num text-base">
              {item.buy_min != null ? fmtPrice(item.buy_min) : "—"} –{" "}
              {item.buy_max != null ? fmtPrice(item.buy_max) : "—"}
            </span>
          </p>
          <p className="font-num mt-1 text-xs text-[var(--text)]">
            訊號日 {item.trigger_date ?? "—"}
            {item.stop != null && (
              <>
                {" · "}初始停損 <b>{fmtPrice(item.stop)}</b>
                {stopRiskPct != null && (
                  <span className="text-[var(--dim)]">（風險 {fmtPct(stopRiskPct)}）</span>
                )}
              </>
            )}
          </p>
          {suggestedLots != null && (
            <p className="font-num mt-1 text-xs font-medium text-[var(--brand)]">
              依單筆風險 {(riskRate * 100).toFixed(1).replace(/\.0$/, "")}% 試算：約 {suggestedLots} 張
            </p>
          )}
        </div>
      )}

      {(item.verdict === "late" || item.verdict === "market") && (
        <p className="mt-2 rounded-lg bg-[var(--warn-bg)] px-3 py-2 text-xs leading-relaxed text-[var(--warn)]">
          {item.reason}
          {item.verdict === "late" && item.buy_min != null && item.buy_max != null && (
            <span className="font-num">
              {" "}
              （原買進區間 {fmtPrice(item.buy_min)} – {fmtPrice(item.buy_max)}）
            </span>
          )}
        </p>
      )}

      {item.verdict === "wait" && (
        <div className="font-num mt-2 flex flex-wrap items-center gap-x-3.5 gap-y-1 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--text)]">
          <span>
            突破價 <b className="text-sm">{item.level != null ? fmtPrice(item.level) : "—"}</b>
            {breakoutGap != null && (
              <span className="ml-1 text-[var(--dim)]">（距收盤 {fmtPct(breakoutGap)}）</span>
            )}
          </span>
          <span>需量 {item.vol_need != null ? fmtInt(Math.round(item.vol_need / 1000)) : "—"} 張</span>
          <span className={urgent ? "font-bold text-[var(--danger)]" : "text-[var(--dim)]"}>
            {item.days_left != null ? `剩 ${item.days_left} 天` : ""}
          </span>
          {urgent && <StatusBadge tone="danger">最後機會</StatusBadge>}
        </div>
      )}

      {item.verdict === "skip" && <p className="mt-2 text-xs text-[var(--dim)]">{item.reason}</p>}
    </div>
  );
}

export function SignalsPage({
  onDiagnose,
  onGoHoldingsExits,
  onNotify,
}: {
  onDiagnose: (code: string) => void;
  onGoHoldingsExits: () => void;
  onNotify: (toast: ToastNotice) => void;
}) {
  const queryClient = useQueryClient();
  const [scanError, setScanError] = useState<string | null>(null);
  const [showSkipped, setShowSkipped] = useState(false);
  const [showLaterWaits, setShowLaterWaits] = useState(false);

  // Resume any unfinished cache prewarm once when the signals page opens.
  useEffect(() => {
    void runPrewarm();
  }, []);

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
  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings({}),
    staleTime: 5 * 60_000,
  });
  const favs = useQuery({
    queryKey: ["favorites"],
    queryFn: () => api.getFavorites({}),
    staleTime: 60_000,
  });

  const favSet = useMemo(() => new Set((favs.data?.items ?? []).map((f) => f.code)), [favs.data?.items]);
  const totalCapital = useMemo(
    () => (settings.data?.accounts ?? []).reduce((acc, a) => acc + (a.capital || 0), 0),
    [settings.data?.accounts],
  );
  const riskRate = settings.data?.risk_per_trade ?? 0.01;

  const runScan = useMutation({
    mutationFn: () => api.runScan({}),
    onSuccess: (res) => {
      setScanError(null);
      void queryClient.invalidateQueries({ queryKey: ["overview"] });
      void runPrewarm();
      onNotify({ message: `掃描完成：${res.candidate_count} 檔候補、${res.buy_count} 檔買點` });
    },
    onError: (e) => setScanError(e instanceof Error ? e.message : "掃描失敗，請稍後再試"),
  });

  const toggleFavMut = useMutation({
    mutationFn: async ({ code, currentlyFav }: { code: string; name: string; currentlyFav: boolean }) => {
      if (currentlyFav) return await api.removeFavorite({ code });
      return await api.addFavorite({ code });
    },
    onSuccess: (_res, vars) => {
      void queryClient.invalidateQueries({ queryKey: ["favorites"] });
      onNotify({ message: vars.currentlyFav ? `已將 ${vars.name} 移出自選` : `已將 ${vars.name} 加入自選` });
    },
    onError: (e) => onNotify({ message: e instanceof Error ? e.message : "自選操作失敗" }),
  });

  const scan = overview.data?.scan ?? null;
  const items = overview.data?.items ?? [];
  const buys = items.filter((i) => i.verdict === "buy");
  const urgentWaits = items.filter((i) => i.verdict === "wait" && i.days_left != null && i.days_left <= 3);
  const laterWaits = items.filter((i) => i.verdict === "wait" && !(i.days_left != null && i.days_left <= 3));
  const excluded = items.filter((i) => i.verdict === "late" || i.verdict === "market" || i.verdict === "skip");
  const exitsCount = (portfolio.data?.holdings ?? []).filter((h) => h.status === "出場").length;

  const twiiGap =
    scan && scan.twii_close != null && scan.twii_ma60 != null && scan.twii_ma60 > 0
      ? (scan.twii_close - scan.twii_ma60) / scan.twii_ma60
      : null;

  return (
    <div className="space-y-4">
      {/* Integrated Market Status & Scan Control Card */}
      <section className={cardCls}>
        {overview.isPending ? (
          <Skeleton lines={3} />
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                {scan ? (
                  <>
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${
                          scan.market_weak ? "bg-[var(--warn)]" : "bg-[var(--safe)]"
                        }`}
                        aria-hidden="true"
                      />
                      <h2 className="text-base font-black text-[var(--text)]">
                        大盤{scan.market_weak ? "在季線之下" : "在季線之上"}
                      </h2>
                      {twiiGap != null && (
                        <span
                          className={`font-num rounded-md px-1.5 py-0.5 text-xs font-bold ${
                            scan.market_weak
                              ? "bg-[var(--warn-bg)] text-[var(--warn)]"
                              : "bg-[var(--safe-bg)] text-[var(--safe)]"
                          }`}
                        >
                          {fmtPct(twiiGap)}
                        </span>
                      )}
                    </div>
                    {scan.twii_close != null && (
                      <p className="font-num mt-1 text-xs text-[var(--dim)]">
                        加權 {scan.twii_close.toLocaleString("zh-TW", { maximumFractionDigits: 2 })}
                        {scan.twii_ma60 != null &&
                          ` · 季線 ${scan.twii_ma60.toLocaleString("zh-TW", { maximumFractionDigits: 0 })}`}
                      </p>
                    )}
                    <p className="font-num mt-1 text-xs text-[var(--dim)]">
                      資料 {scan.asof} · {fmtTime(scan.scanned_at)} 掃描 · {scan.universe_size} 檔範圍 · 今日新入選{" "}
                      {scan.qualified_today} · 候補 {scan.candidate_count}
                    </p>
                  </>
                ) : (
                  <p className="text-sm text-[var(--text)]">
                    還沒有掃描資料。按右側「重新掃描」就會用最新收盤資料算出今天的強勢股清單。
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => runScan.mutate()}
                disabled={runScan.isPending}
                className="min-h-10 shrink-0 rounded-lg bg-[var(--brand)] px-4 py-2 text-sm font-bold text-white hover:bg-[var(--brand-hover)] disabled:opacity-50"
              >
                {runScan.isPending ? "掃描中…" : "重新掃描"}
              </button>
            </div>

            {scan?.market_weak && (
              <div className="rounded-lg border border-[var(--warn-border)] bg-[var(--warn-bg)] px-3 py-2 text-xs font-bold text-[var(--warn)]">
                大盤在季線之下：有買點也先不買，以保護資金為優先。
              </div>
            )}

            {runScan.isPending && (
              <p className="text-xs text-[var(--dim)]">正在掃描全市場強勢股，約需 1–2 分鐘，請稍候…</p>
            )}
            {scanError && <p className="text-xs font-medium text-[var(--danger)]">{scanError}</p>}
            <p className="text-[11px] text-[var(--dim)]">
              依 E2 強勢股回測規則每日盤後篩選（動能、均線排列、量能與 10 日突破窗口）。
            </p>
          </div>
        )}
      </section>

      {/* Single-line link banner to Holdings exits (replaces duplicate exit card list) */}
      {exitsCount > 0 && (
        <button
          type="button"
          onClick={onGoHoldingsExits}
          className="flex min-h-11 w-full items-center justify-between gap-2 rounded-[var(--radius)] border border-[var(--danger-border)] bg-[var(--danger-bg)] px-4 py-2.5 text-left transition-colors hover:opacity-90"
        >
          <span className="text-sm font-bold text-[var(--danger)]">
            ⚠ 目前有 {exitsCount} 檔持股跌破防守價
          </span>
          <span className="shrink-0 text-xs font-bold text-[var(--danger)]">前往持股頁處理 →</span>
        </button>
      )}

      {overview.isPending && (
        <div className={cardCls}>
          <Skeleton lines={5} />
        </div>
      )}
      {overview.error && <Unavailable msg="清單載入失敗" onRetry={() => void overview.refetch()} />}

      {overview.isSuccess && items.length === 0 && (
        <div className={`${cardCls} py-8 text-center text-sm text-[var(--dim)]`}>
          {scan ? "這次掃描沒有符合條件的強勢股候補。" : "尚無資料，按上方「重新掃描」開始第一次掃描。"}
        </div>
      )}

      {/* Section 1: Tomorrow open buy */}
      {buys.length > 0 && (
        <section>
          <h3 className="mb-2 flex items-center gap-2 text-base font-black text-[var(--up)]">
            <span>明日開盤可買</span>
            <span className="font-num rounded-full bg-[var(--up-bg)] px-2 py-0.5 text-xs">{buys.length}</span>
          </h3>
          <div className="space-y-2.5">
            {buys.map((i) => (
              <SignalItemCard
                key={i.code}
                item={i}
                isFav={favSet.has(i.code)}
                favPending={toggleFavMut.isPending}
                onToggleFav={(code, name, currentlyFav) => toggleFavMut.mutate({ code, name, currentlyFav })}
                onDiagnose={onDiagnose}
                totalCapital={totalCapital}
                riskRate={riskRate}
              />
            ))}
          </div>
        </section>
      )}

      {/* Section 2: Countdown watch (1-3 days left) */}
      {urgentWaits.length > 0 && (
        <section>
          <h3 className="mb-2 flex items-center gap-2 text-base font-black text-[var(--text)]">
            <span>倒數觀察 · 剩 1–3 天</span>
            <span className="font-num rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs text-[var(--dim)]">
              {urgentWaits.length}
            </span>
          </h3>
          <div className="space-y-2.5">
            {urgentWaits.map((i) => (
              <SignalItemCard
                key={i.code}
                item={i}
                isFav={favSet.has(i.code)}
                favPending={toggleFavMut.isPending}
                onToggleFav={(code, name, currentlyFav) => toggleFavMut.mutate({ code, name, currentlyFav })}
                onDiagnose={onDiagnose}
                totalCapital={totalCapital}
                riskRate={riskRate}
              />
            ))}
          </div>
        </section>
      )}

      {/* Section 3a: Collapsible card row - Later waits (4+ days) */}
      {laterWaits.length > 0 && (
        <section>
          <button
            type="button"
            onClick={() => setShowLaterWaits((s) => !s)}
            aria-expanded={showLaterWaits}
            className="flex min-h-12 w-full items-center justify-between gap-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-left transition-colors hover:border-[var(--brand)]"
          >
            <span className="text-sm font-black text-[var(--text)]">
              再等 · 剩 4 天以上
              <span className="font-num ml-2 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs text-[var(--dim)]">
                {laterWaits.length}
              </span>
            </span>
            <span className="text-xs font-bold text-[var(--dim)]">{showLaterWaits ? "收合 ▴" : "展開 ▾"}</span>
          </button>
          {showLaterWaits && (
            <div className="mt-2.5 space-y-2.5">
              {laterWaits.map((i) => (
                <SignalItemCard
                  key={i.code}
                  item={i}
                  isFav={favSet.has(i.code)}
                  favPending={toggleFavMut.isPending}
                  onToggleFav={(code, name, currentlyFav) => toggleFavMut.mutate({ code, name, currentlyFav })}
                  onDiagnose={onDiagnose}
                  totalCapital={totalCapital}
                  riskRate={riskRate}
                />
              ))}
            </div>
          )}
        </section>
      )}

      {/* Section 3b: Collapsible card row - Excluded */}
      {excluded.length > 0 && (
        <section>
          <button
            type="button"
            onClick={() => setShowSkipped((s) => !s)}
            aria-expanded={showSkipped}
            className="flex min-h-12 w-full items-center justify-between gap-2 rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] px-4 py-3 text-left transition-colors hover:border-[var(--brand)]"
          >
            <span className="text-sm font-black text-[var(--text)]">
              已排除
              <span className="font-num ml-2 rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-xs text-[var(--dim)]">
                {excluded.length}
              </span>
            </span>
            <span className="text-xs font-bold text-[var(--dim)]">{showSkipped ? "收合 ▴" : "展開 ▾"}</span>
          </button>
          {showSkipped && (
            <div className="mt-2.5 space-y-2.5">
              {excluded.map((i) => (
                <SignalItemCard
                  key={i.code}
                  item={i}
                  isFav={favSet.has(i.code)}
                  favPending={toggleFavMut.isPending}
                  onToggleFav={(code, name, currentlyFav) => toggleFavMut.mutate({ code, name, currentlyFav })}
                  onDiagnose={onDiagnose}
                  totalCapital={totalCapital}
                  riskRate={riskRate}
                />
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
