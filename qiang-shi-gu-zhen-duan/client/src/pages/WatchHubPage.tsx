import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import {
  cardCls,
  fmtInt,
  fmtPct,
  fmtPrice,
  pnlTone,
  SegmentedControl,
  Skeleton,
  sparkDirection,
  sparkLastDayChange,
  Sparkline,
  StatusBadge,
  todayIso,
  Unavailable,
  type ToastNotice,
} from "../lib";
import { StockPicker } from "../components/StockPicker";
import { HoldingFormModal, type HoldingModalState } from "../components/HoldingFormModal";

const VERDICT_LABEL: Record<string, string> = {
  buy: "今日買點",
  wait: "等待突破",
  late: "訊號已出現",
  market: "大盤壓制",
  skip: "取消／放棄",
};

export function WatchHubPage({
  subTab,
  onSubTabChange,
  onDiagnose,
  onNotify,
}: {
  subTab: "favs" | "watch";
  onSubTabChange: (t: "favs" | "watch") => void;
  onDiagnose: (code: string) => void;
  onNotify: (toast: ToastNotice) => void;
}) {
  const queryClient = useQueryClient();
  const [favErr, setFavErr] = useState<string | null>(null);
  const [modal, setModal] = useState<HoldingModalState | null>(null);

  const favs = useQuery({ queryKey: ["favorites"], queryFn: () => api.getFavorites({}) });
  const watch = useQuery({ queryKey: ["watch"], queryFn: () => api.getWatchList({}) });
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api.getSettings({}), staleTime: 5 * 60_000 });

  const addFavMut = useMutation({
    mutationFn: async (code: string) => await api.addFavorite({ code }),
    onSuccess: (_res, code) => {
      setFavErr(null);
      void queryClient.invalidateQueries({ queryKey: ["favorites"] });
      onNotify({ message: `已加入自選股 ${code}` });
    },
    onError: (e) => setFavErr(e instanceof Error ? e.message : "加入失敗"),
  });

  const removeFavMut = useMutation({
    mutationFn: async (code: string) => await api.removeFavorite({ code }),
    onSuccess: () => {
      setFavErr(null);
      void queryClient.invalidateQueries({ queryKey: ["favorites"] });
    },
    onError: (e) => setFavErr(e instanceof Error ? e.message : "移除失敗"),
  });

  const removeWatchMut = useMutation({
    mutationFn: async (code: string) => await api.removeWatch({ code }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["watch"] }),
    onError: (e) => onNotify({ message: e instanceof Error ? e.message : "移除失敗" }),
  });

  const watchItems = useMemo(() => {
    const items = watch.data?.items ?? [];
    const rank: Record<string, number> = { signal: 0, watching: 1, expired: 2, error: 3 };
    return [...items].sort((a, b) => (rank[a.state ?? "error"] ?? 9) - (rank[b.state ?? "error"] ?? 9));
  }, [watch.data?.items]);

  const hasWatchSignal = watchItems.some((w) => w.state === "signal");
  const accounts = settings.data?.accounts ?? [{ id: "a1", name: "帳戶 1", capital: 0 }];

  return (
    <div className="space-y-4">
      <SegmentedControl
        ariaLabel="追蹤清單切換"
        value={subTab}
        onChange={onSubTabChange}
        items={[
          { key: "favs", label: "自選股", count: favs.data?.items.length },
          { key: "watch", label: "回補觀察", count: watchItems.length, dot: hasWatchSignal },
        ]}
      />

      {subTab === "favs" && (
        <div className="space-y-4">
          <div>
            <StockPicker
              clearOnPick
              placeholder="輸入代號或名稱，點選直接加入自選"
              onPick={(code) => {
                if (favs.data?.items.some((x) => x.code === code)) {
                  setFavErr(`${code} 已經在自選清單裡了。`);
                  return;
                }
                addFavMut.mutate(code);
              }}
            />
            {favErr && <p className="mt-1.5 text-xs font-medium text-[var(--warn)]">{favErr}</p>}
          </div>

          {favs.isPending && (
            <div className={cardCls}>
              <Skeleton lines={4} />
            </div>
          )}
          {favs.error && <Unavailable msg="自選清單載入失敗" onRetry={() => void favs.refetch()} />}

          {favs.data && favs.data.items.length === 0 && (
            <div className={`${cardCls} py-8 text-center text-sm text-[var(--dim)]`}>
              自選清單是空的。用上方搜尋把想追蹤的股票加進來，或從「訊號／診斷」頁一鍵收藏。
            </div>
          )}

          <div className="space-y-2.5">
            {(favs.data?.items ?? []).map((it) => {
              const dir = sparkDirection(it.spark);
              const dayChg = sparkLastDayChange(it.spark);
              const vLabel = it.verdict ? VERDICT_LABEL[it.verdict] ?? null : null;

              return (
                <div
                  key={it.code}
                  role="button"
                  tabIndex={0}
                  onClick={() => onDiagnose(it.code)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onDiagnose(it.code);
                    }
                  }}
                  aria-label={`診斷自選股 ${it.name} ${it.code}`}
                  className="cursor-pointer rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3.5 transition-colors hover:border-[var(--brand)]"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                        <span className="text-base font-bold text-[var(--text)]">{it.name}</span>
                        <span className="font-num text-sm text-[var(--dim)]">{it.code}</span>
                        {it.market && (
                          <span className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--dim)]">
                            {it.market}
                          </span>
                        )}
                        {vLabel && (
                          <StatusBadge tone={it.verdict === "buy" ? "up" : it.verdict === "wait" ? "brand" : "neutral"}>
                            {vLabel}
                          </StatusBadge>
                        )}
                      </div>
                      <div className="font-num mt-1.5 flex flex-wrap items-baseline gap-x-2">
                        <span className="text-xl font-bold text-[var(--text)]">
                          {it.price != null ? fmtPrice(it.price) : "—"}
                        </span>
                        {dayChg != null ? (
                          <span className={`text-xs font-bold ${pnlTone(dayChg)}`}>{fmtPct(dayChg)}</span>
                        ) : (
                          <span className="text-xs text-[var(--dim)]">—</span>
                        )}
                      </div>
                      {it.verdict === "buy" && it.buy_min != null && it.buy_max != null && (
                        <p className="font-num mt-1 text-xs font-bold text-[var(--up)]">
                          買進區間 {fmtPrice(it.buy_min)} – {fmtPrice(it.buy_max)}
                        </p>
                      )}
                      {it.verdict === "wait" && it.level != null && (
                        <p className="font-num mt-1 text-xs text-[var(--dim)]">突破價 {fmtPrice(it.level)}</p>
                      )}
                    </div>
                    <Sparkline data={it.spark} direction={dir} width={80} height={26} />
                  </div>

                  <div
                    className="mt-2.5 flex items-center justify-end gap-2 border-t border-[var(--border)]/70 pt-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setModal({
                          mode: "moveFav",
                          code: it.code,
                          name: it.name,
                          initialPrice: it.price,
                        })
                      }
                      className="rounded-lg bg-[var(--brand-bg)] px-3 py-1.5 text-xs font-bold text-[var(--brand)] hover:opacity-90"
                    >
                      買進轉持股
                    </button>
                    <button
                      type="button"
                      onClick={() => removeFavMut.mutate(it.code)}
                      disabled={removeFavMut.isPending}
                      className="rounded-lg bg-[var(--surface-2)] px-3 py-1.5 text-xs font-bold text-[var(--dim)] hover:text-[var(--danger)] disabled:opacity-50"
                    >
                      移除
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {subTab === "watch" && (
        <div className="space-y-3">
          {watch.isPending && (
            <div className={cardCls}>
              <Skeleton lines={4} />
            </div>
          )}
          {watch.error && <Unavailable msg="回補觀察載入失敗" onRetry={() => void watch.refetch()} />}

          {watch.data && watchItems.length === 0 && (
            <div className={`${cardCls} py-8 text-center text-sm text-[var(--dim)]`}>
              目前沒有回補觀察的股票。在持股頁賣出全部張數後，會自動加入這裡觀察 20 個交易日。
            </div>
          )}

          {watchItems.map((it) => {
            const isSignal = it.state === "signal";
            const isWatching = it.state === "watching";
            const isExpired = it.state === "expired";
            const daysPct = it.days != null ? Math.min(100, Math.max(5, (it.days / 20) * 100)) : 0;
            const needGap =
              isWatching && it.need != null && it.close != null && it.close > 0
                ? (it.need - it.close) / it.close
                : null;

            return (
              <div
                key={it.code}
                role="button"
                tabIndex={0}
                onClick={() => onDiagnose(it.code)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onDiagnose(it.code);
                  }
                }}
                aria-label={`診斷回補觀察 ${it.name} ${it.code}`}
                className={`cursor-pointer rounded-[var(--radius)] border p-3.5 transition-colors hover:border-[var(--brand)] ${
                  isSignal
                    ? "border-l-4 border-[var(--up)]/40 border-l-[var(--up)] bg-[var(--surface)]"
                    : isExpired
                      ? "border-[var(--border)] bg-[var(--surface)]/70 opacity-75"
                      : "border-[var(--border)] bg-[var(--surface)]"
                }`}
              >
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="text-base font-bold text-[var(--text)]">{it.name}</span>
                  <span className="font-num text-sm text-[var(--dim)]">{it.code}</span>
                  {isSignal ? (
                    <StatusBadge tone="up">已出現回補訊號</StatusBadge>
                  ) : isWatching ? (
                    <StatusBadge tone="brand">等訊號</StatusBadge>
                  ) : isExpired ? (
                    <StatusBadge tone="neutral">已過期</StatusBadge>
                  ) : (
                    <StatusBadge tone="danger">讀取失敗</StatusBadge>
                  )}
                  <span className="font-num ml-auto text-xs text-[var(--dim)]">
                    原賣出 {fmtPrice(it.exit_price)} · {it.exit_date}
                  </span>
                </div>

                {it.error ? (
                  <p className="mt-1.5 text-sm text-[var(--danger)]">資料尚未取得：{it.error}</p>
                ) : isSignal ? (
                  <div className="mt-2 rounded-lg bg-[var(--up-bg)] px-3 py-2 text-xs text-[var(--text)]">
                    <p className="font-num font-bold text-[var(--up)]">
                      {it.signal_date} 突破訊號（收 {it.signal_close != null ? fmtPrice(it.signal_close) : "—"}）· 現價{" "}
                      {it.close != null ? fmtPrice(it.close) : "—"}
                      {it.since != null && `（${fmtPct(it.since)}）`}
                    </p>
                    {(watch.data?.market_weak || it.low_price) && (
                      <p className="mt-1 font-medium text-[var(--warn)]">
                        {watch.data?.market_weak && "大盤在季線之下，先不買"}
                        {watch.data?.market_weak && it.low_price && " · "}
                        {it.low_price && "低價股（≤25 元）"}
                      </p>
                    )}
                  </div>
                ) : isWatching ? (
                  <div className="mt-2 space-y-1.5">
                    <div className="font-num flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-[var(--text)]">
                      <span>現價 {it.close != null ? fmtPrice(it.close) : "—"}</span>
                      <span>
                        突破價 <b>{it.need != null ? fmtPrice(it.need) : "—"}</b>
                        {needGap != null && (
                          <span className="ml-1 text-[var(--dim)]">（{fmtPct(needGap)}）</span>
                        )}
                      </span>
                      <span>量需 {it.vol_need_lots != null ? fmtInt(it.vol_need_lots) : "—"} 張</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <div className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--surface-2)]">
                        <div
                          className="h-full rounded-full bg-[var(--brand)]"
                          style={{ width: `${daysPct}%` }}
                        />
                      </div>
                      <span className="font-num shrink-0 text-[11px] font-bold text-[var(--dim)]">
                        第 {it.days ?? 0}/20 天
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="font-num mt-1.5 text-xs text-[var(--dim)]">
                    20 個交易日內沒有再突破 · 現價 {it.close != null ? fmtPrice(it.close) : "—"}
                  </p>
                )}

                <div
                  className="mt-2.5 flex items-center justify-end gap-2 border-t border-[var(--border)]/70 pt-2"
                  onClick={(e) => e.stopPropagation()}
                >
                  {isSignal && (
                    <button
                      type="button"
                      onClick={() =>
                        setModal({
                          mode: "add",
                          title: "記為回補買進",
                          initialCode: it.code,
                          initialName: it.name,
                          initialPrice: it.close,
                          initialBuy: todayIso(),
                          lockCode: true,
                        })
                      }
                      className="rounded-lg bg-[var(--brand)] px-3 py-1.5 text-xs font-bold text-white hover:bg-[var(--brand-hover)]"
                    >
                      記為回補買進
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => removeWatchMut.mutate(it.code)}
                    disabled={removeWatchMut.isPending}
                    className="rounded-lg bg-[var(--surface-2)] px-3 py-1.5 text-xs font-bold text-[var(--dim)] hover:text-[var(--danger)] disabled:opacity-50"
                  >
                    移除
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <HoldingFormModal
        state={modal}
        accounts={accounts}
        onClose={() => setModal(null)}
        onSaved={(message) => onNotify({ message })}
      />
    </div>
  );
}
