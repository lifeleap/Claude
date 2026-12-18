import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, type ApiResponse } from "./api";
import {
  cardCls,
  fmtInt,
  fmtMoney,
  fmtPct,
  fmtPrice,
  fmtRevYi,
  fmtSigned,
  HoldingStatusBadge,
  pnlTone,
  SegmentedControl,
  Skeleton,
  Stat,
  StatusBadge,
  todayIso,
  Unavailable,
  UnderlineTabs,
  type ToastNotice,
} from "./lib";
import { CandleChart } from "./components/CandleChart";
import { ValuationSection } from "./components/ValuationCharts";
import { ChipsTab, type ChipsSubTab } from "./components/ChipsSection";
import { HoldingFormModal, type HoldingModalState } from "./components/HoldingFormModal";
import { recordRecentStock } from "./components/StockPicker";

export { Skeleton, Unavailable };

const FIELDS = actionFields<typeof Actions>();

export type Diag = ApiResponse<typeof api, "diagnose">;

// ---------------------------------------------------------------- MarkEditor (collapsible when empty)

function MarkEditor({ d }: { d: Diag }) {
  const queryClient = useQueryClient();
  const hasContent = Boolean(
    d.mark?.note || d.mark?.alert_price != null || (d.mark && d.mark.log.length > 0),
  );
  const [expanded, setExpanded] = useState(hasContent);
  const [mode, setMode] = useState<"none" | "note" | "alert" | "log">("none");
  const [note, setNote] = useState(d.mark?.note ?? "");
  const [alertPrice, setAlertPrice] = useState(d.mark?.alert_price != null ? String(d.mark.alert_price) : "");
  const [logText, setLogText] = useState("");
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (hasContent) setExpanded(true);
  }, [hasContent]);

  useEffect(() => {
    if (mode === "none") {
      setNote(d.mark?.note ?? "");
      setAlertPrice(d.mark?.alert_price != null ? String(d.mark.alert_price) : "");
    }
  }, [mode, d.mark?.note, d.mark?.alert_price]);

  const holding = d.holding;
  const mut = useMutation({
    mutationFn: async (args: Parameters<typeof api.updateMark>[0]) => await api.updateMark(args),
    onSuccess: () => {
      setMode("none");
      setErr(null);
      void queryClient.invalidateQueries({ queryKey: ["diagnose"] });
      void queryClient.invalidateQueries({ queryKey: ["portfolio"] });
    },
    onError: (e) => setErr(e instanceof Error ? e.message : "儲存失敗"),
  });

  if (!holding) return null;
  const base = { code: d.code, account: holding.account };

  if (!expanded && !hasContent && mode === "none") {
    return (
      <button
        type="button"
        onClick={() => setExpanded(true)}
        className="flex min-h-11 w-full items-center justify-between rounded-[var(--radius)] border border-dashed border-[var(--border)] bg-[var(--surface)] px-4 py-2.5 text-left text-sm font-medium text-[var(--dim)] hover:border-[var(--brand)] hover:text-[var(--brand)]"
      >
        <span>＋ 新增備註、提醒價或交易紀錄</span>
        <span className="text-xs">展開 ▾</span>
      </button>
    );
  }

  return (
    <section className={cardCls}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-bold text-[var(--text)]">備註／提醒價／交易紀錄</h3>
        <div className="flex gap-1.5">
          {(
            [
              ["note", "備註"],
              ["alert", "提醒價"],
              ["log", "記一筆"],
            ] as const
          ).map(([m, label]) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(mode === m ? "none" : m)}
              aria-pressed={mode === m}
              className={`min-h-8 rounded-lg px-2.5 py-1 text-xs font-bold ${
                mode === m
                  ? "bg-[var(--brand-bg)] text-[var(--brand)] ring-1 ring-[var(--brand-border)]"
                  : "bg-[var(--surface-2)] text-[var(--text)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {d.mark?.note && <p className="mt-2 text-sm whitespace-pre-wrap text-[var(--text)]">{d.mark.note}</p>}
      {d.mark?.alert_price != null && (
        <p className="font-num mt-1.5 text-sm text-[var(--text)]">
          提醒價 <b>{fmtPrice(d.mark.alert_price)}</b>
          <span className="text-xs text-[var(--dim)]">（{d.mark.alert_dir === "down" ? "跌到" : "漲到"}時提醒）</span>
        </p>
      )}
      {d.mark && d.mark.log.length > 0 && (
        <ul className="mt-2 space-y-1">
          {d.mark.log.slice(0, 8).map((l, i) => (
            <li key={i} className="text-sm text-[var(--text)]">
              <span className="font-num mr-1.5 text-xs text-[var(--dim)]">{l.d}</span>
              {l.t}
            </li>
          ))}
        </ul>
      )}

      {mode === "note" && (
        <div className="mt-2.5">
          <textarea
            {...FIELDS.updateMark.note}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            aria-label="持股備註"
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)] focus:border-[var(--brand)] focus:outline-none"
          />
          <button
            type="button"
            disabled={mut.isPending}
            onClick={() => mut.mutate({ ...base, note })}
            className="mt-1.5 min-h-10 rounded-lg bg-[var(--brand)] px-4 py-1.5 text-sm font-bold text-white hover:bg-[var(--brand-hover)] disabled:opacity-50"
          >
            儲存備註
          </button>
        </div>
      )}
      {mode === "alert" && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <input
            {...FIELDS.updateMark.alert_price}
            type="number"
            inputMode="decimal"
            value={alertPrice}
            onChange={(e) => setAlertPrice(e.target.value)}
            aria-label="提醒價"
            className="font-num w-32 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)] focus:border-[var(--brand)] focus:outline-none"
          />
          <button
            type="button"
            disabled={mut.isPending || !alertPrice}
            onClick={() => mut.mutate({ ...base, alert_price: Number(alertPrice) })}
            className="min-h-10 rounded-lg bg-[var(--brand)] px-4 py-1.5 text-sm font-bold text-white hover:bg-[var(--brand-hover)] disabled:opacity-50"
          >
            設定
          </button>
          {d.mark?.alert_price != null && (
            <button
              type="button"
              disabled={mut.isPending}
              onClick={() => mut.mutate({ ...base, alert_price: null })}
              className="min-h-10 rounded-lg bg-[var(--surface-2)] px-3 py-1.5 text-sm font-bold text-[var(--text)]"
            >
              清除
            </button>
          )}
        </div>
      )}
      {mode === "log" && (
        <div className="mt-2.5 flex items-center gap-2">
          <input
            {...FIELDS.updateMark.log_text}
            value={logText}
            onChange={(e) => setLogText(e.target.value)}
            aria-label="交易紀錄內容"
            placeholder="例：加碼 1 張 @ 150"
            className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)] focus:border-[var(--brand)] focus:outline-none"
          />
          <button
            type="button"
            disabled={mut.isPending || !logText.trim()}
            onClick={() => {
              mut.mutate({ ...base, log_text: logText.trim() });
              setLogText("");
            }}
            className="min-h-10 shrink-0 rounded-lg bg-[var(--brand)] px-4 py-1.5 text-sm font-bold text-white hover:bg-[var(--brand-hover)] disabled:opacity-50"
          >
            新增
          </button>
        </div>
      )}
      {err && <p className="mt-1.5 text-xs font-medium text-[var(--danger)]">{err}</p>}
    </section>
  );
}

// ---------------------------------------------------------------- Overview Tab

function OverviewTab({
  d,
  extrasPending,
  refetch,
  onJumpHolders,
}: {
  d: Diag;
  extrasPending: boolean;
  refetch: () => void;
  onJumpHolders: () => void;
}) {
  const isExit = d.status === "出場";
  const failedChecks = d.strong.checks.filter((c) => c.pass === false);
  const bufferPct = Math.max(4, Math.min(100, ((d.stop_gap + 0.15) / 0.4) * 100));
  const bufferColor = isExit
    ? "bg-[var(--danger)]"
    : d.stop_gap < 0.05
      ? "bg-[var(--warn)]"
      : "bg-[var(--safe)]";

  return (
    <div className="space-y-4">
      {/* Core Verdict Card */}
      <section
        className={`${cardCls} ${
          isExit ? "border-l-4 border-[var(--danger-border)] border-l-[var(--danger)]" : ""
        }`}
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <HoldingStatusBadge status={d.status} size="md" />
          <span className="text-sm text-[var(--text)]">
            防守價 <span className="font-num text-lg font-black">{fmtPrice(d.stop)}</span>
            <span className={`font-num ml-1 text-sm ${isExit ? "font-bold text-[var(--danger)]" : "text-[var(--dim)]"}`}>
              （距現價 {fmtPct(d.stop_gap)}）
            </span>
          </span>
        </div>

        {/* Defense buffer visual bar */}
        <div className="mt-2.5 flex items-center gap-2">
          <div className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--surface-2)]">
            <div className={`h-full rounded-full ${bufferColor}`} style={{ width: `${bufferPct}%` }} />
          </div>
          <span className="font-num shrink-0 text-[11px] text-[var(--dim)]">
            {isExit ? "已跌破防守" : d.stop_gap < 0.05 ? "接近防守價" : "緩衝安全"}
          </span>
        </div>

        <p className="mt-2.5 text-sm font-medium text-[var(--text)]">{d.why}</p>
        <p className="mt-1 text-xs text-[var(--dim)]">{d.tier}</p>

        {/* Holding Overview (4 even cells when held; hides 佔資金 if no capital set and shows 持倉張數 instead) */}
        {d.holding && (
          <div className="mt-3.5">
            <p className="mb-1.5 text-[11px] font-bold tracking-wide text-[var(--dim)]">持股概況</p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Stat label="成本">{fmtPrice(d.holding.cost)}</Stat>
              <Stat label="損益（已扣費稅）" tone={d.pnl != null ? pnlTone(d.pnl) : undefined}>
                <span className="whitespace-nowrap">{d.pnl != null ? fmtSigned(d.pnl) : "—"}</span>
                {d.pnl_pct != null && (
                  <span className="ml-1 inline-block text-xs whitespace-nowrap">{fmtPct(d.pnl_pct)}</span>
                )}
              </Stat>
              <Stat label="市值">{d.value != null ? fmtMoney(d.value) : "—"}</Stat>
              {d.pct_of_capital != null ? (
                <Stat label="佔資金">{(d.pct_of_capital * 100).toFixed(1)}%</Stat>
              ) : (
                <Stat label="持倉張數">{d.holding.lots} 張</Stat>
              )}
            </div>
          </div>
        )}

        {/* Technical Quickview (always 4 even cells: 2x2 mobile, 4x1 desktop) */}
        <div className="mt-3.5">
          <p className="mb-1.5 text-[11px] font-bold tracking-wide text-[var(--dim)]">技術快覽</p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Stat label="隔天跌停價">{fmtPrice(d.limit_down)}</Stat>
            <Stat label="RSI">{d.rsi.toFixed(0)}</Stat>
            <Stat label="距月線" tone={pnlTone(d.bias20)}>
              {fmtPct(d.bias20)}
            </Stat>
            <Stat label="新聞語氣">{d.news_sentiment ?? "—"}</Stat>
          </div>
        </div>

        {[...d.heat_tags, ...d.chip_note, ...d.risk_note].length > 0 && (
          <ul className="mt-3 space-y-1 border-t border-[var(--border)] pt-2.5">
            {[...d.heat_tags, ...d.chip_note, ...d.risk_note].map((t, i) => (
              <li key={i} className="text-xs text-[var(--dim)]">
                • {t}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Short-term Temperature Card with 0-45-65-100 scale */}
      <section className={cardCls}>
        <div className="flex items-baseline justify-between">
          <h3 className="text-sm font-bold text-[var(--text)]">短線溫度</h3>
          {!extrasPending && (
            <p className="font-num text-2xl font-black text-[var(--text)]">
              {d.temp}{" "}
              <span
                className={`text-sm font-bold ${
                  d.temp >= 65 ? "text-[var(--danger)]" : d.temp >= 45 ? "text-[var(--warn)]" : "text-[var(--safe)]"
                }`}
              >
                {d.temp_label}
              </span>
            </p>
          )}
        </div>
        {extrasPending ? (
          <div className="mt-2">
            <Skeleton lines={3} />
            <p className="mt-1 text-xs text-[var(--dim)]">法人、融資與新聞載入中…</p>
          </div>
        ) : (
          <>
            <div className="relative mt-2.5 h-3 overflow-hidden rounded-full bg-[var(--surface-2)]">
              <div
                className={`h-full rounded-full transition-all ${
                  d.temp >= 65 ? "bg-[var(--danger)]" : d.temp >= 45 ? "bg-[var(--warn)]" : "bg-[var(--safe)]"
                }`}
                style={{ width: `${Math.max(2, Math.min(100, d.temp))}%` }}
              />
              {/* 45 & 65 threshold markers */}
              <span className="absolute inset-y-0 left-[45%] w-px bg-[var(--surface)]/80" aria-hidden="true" />
              <span className="absolute inset-y-0 left-[65%] w-px bg-[var(--surface)]/80" aria-hidden="true" />
            </div>
            <div className="font-num relative mt-1 flex justify-between text-[10px] text-[var(--dim)]">
              <span>0 冷</span>
              <span className="absolute left-[45%] -translate-x-1/2">45 溫</span>
              <span className="absolute left-[65%] -translate-x-1/2">65 熱</span>
              <span>100</span>
            </div>
            <div className="mt-2.5 flex flex-wrap gap-x-4 gap-y-1">
              {d.temp_parts.map((p) => (
                <span key={p.name} className="font-num text-xs text-[var(--dim)]">
                  {p.text}
                </span>
              ))}
            </div>
            {d.warn_tags.length > 0 && (
              <ul className="mt-2 space-y-0.5">
                {d.warn_tags.map((t, i) => (
                  <li key={i} className="text-xs font-medium text-[var(--warn)]">
                    ⚠ {t}
                  </li>
                ))}
              </ul>
            )}
            {d.good_tags.length > 0 && (
              <ul className="mt-1 space-y-0.5">
                {d.good_tags.map((t, i) => (
                  <li key={i} className="text-xs font-medium text-[var(--safe)]">
                    ✓ {t}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      {/* 3-card Chip Quickview (with clickable shortcut to Holders tab instead of misleading "尚未取得") */}
      <div className="grid grid-cols-3 gap-2">
        <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3">
          <p className="text-xs text-[var(--dim)]">千張大戶</p>
          {d.holders_card ? (
            <>
              <p className="font-num mt-0.5 text-base font-bold text-[var(--text)]">
                {fmtInt(d.holders_card.k_people)} 人
              </p>
              <p className="font-num text-xs text-[var(--dim)]">持股比 {d.holders_card.k_pct.toFixed(1)}%</p>
            </>
          ) : extrasPending ? (
            <p className="mt-1 text-xs text-[var(--dim)]">載入中…</p>
          ) : (
            <button
              type="button"
              onClick={onJumpHolders}
              className="mt-1 text-left text-xs font-bold text-[var(--brand)] hover:underline"
            >
              查看大戶分布 →
            </button>
          )}
        </div>
        <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3">
          <p className="text-xs text-[var(--dim)]">融資使用率</p>
          {d.margin?.fin_use != null ? (
            <p
              className={`font-num mt-0.5 text-base font-bold ${
                d.margin.fin_use >= 0.3 ? "text-[var(--warn)]" : "text-[var(--text)]"
              }`}
            >
              {(d.margin.fin_use * 100).toFixed(1)}%
            </p>
          ) : (
            <p className="mt-1 text-xs text-[var(--dim)]">{extrasPending ? "載入中…" : "—"}</p>
          )}
        </div>
        <div className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3">
          <p className="text-xs text-[var(--dim)]">當沖比</p>
          {d.daytrade ? (
            <p
              className={`font-num mt-0.5 text-base font-bold ${
                d.daytrade.ratio >= 0.4 ? "text-[var(--warn)]" : "text-[var(--text)]"
              }`}
            >
              {(d.daytrade.ratio * 100).toFixed(1)}%
            </p>
          ) : (
            <p className="mt-1 text-xs text-[var(--dim)]">{extrasPending ? "載入中…" : "—"}</p>
          )}
        </div>
      </div>

      <MarkEditor d={d} />

      {/* Strong stock / E2 8 checks */}
      <section className={cardCls}>
        <h3 className="text-sm font-bold text-[var(--text)]">強勢股／E2 檢核</h3>
        {d.strong.verdict === "buy" && (
          <p className="mt-1.5 rounded-lg bg-[var(--up-bg)] px-3 py-2 text-sm font-bold text-[var(--up)]">
            今日觸發買點：明日開盤買進區間{" "}
            <span className="font-num">
              {d.strong.buy_min != null ? fmtPrice(d.strong.buy_min) : "—"} –{" "}
              {d.strong.buy_max != null ? fmtPrice(d.strong.buy_max) : "—"}
            </span>
            {d.strong.entry_stop != null && (
              <>
                {" · "}停損 <span className="font-num">{fmtPrice(d.strong.entry_stop)}</span>
              </>
            )}
          </p>
        )}
        {d.strong.verdict === "wait" && (
          <p className="font-num mt-1.5 text-sm text-[var(--text)]">
            突破價 <b>{fmtPrice(d.strong.level)}</b> · 量需 {fmtInt(d.strong.vol_need_lots)} 張 · 剩{" "}
            {d.strong.days_left ?? "—"} 天
          </p>
        )}
        {(d.strong.verdict === "late" || d.strong.verdict === "market" || d.strong.verdict === "skip") && (
          <p className="mt-1.5 text-sm text-[var(--text)]">{d.strong.reason}</p>
        )}
        {d.strong.verdict === "none" && (
          <p className="mt-1.5 text-sm text-[var(--dim)]">
            近 10 個交易日未入選{failedChecks.length > 0 && `（今日未通過 ${failedChecks.length} 項）`}
          </p>
        )}
        {d.market_weak && (
          <p className="mt-1.5 text-xs font-bold text-[var(--warn)]">大盤在季線之下：有買點也先不買</p>
        )}
        <ul className="mt-2.5 grid grid-cols-1 gap-x-4 sm:grid-cols-2">
          {d.strong.checks.map((c) => (
            <li key={c.key} className="flex items-center gap-2 border-t border-[var(--border)]/60 py-1.5 text-sm">
              {c.pass === null ? (
                <span className="font-num w-4 text-center text-[var(--dim)]">–</span>
              ) : c.pass ? (
                <span className="w-4 text-center font-bold text-[var(--safe)]">✓</span>
              ) : (
                <span className="w-4 text-center font-bold text-[var(--dim)]">✗</span>
              )}
              <span className={c.pass === false ? "text-[var(--dim)]" : "text-[var(--text)]"}>{c.label}</span>
              <span className="font-num ml-auto text-xs text-[var(--dim)]">{c.value}</span>
            </li>
          ))}
        </ul>
        {!d.strong.has_rs_baseline && (
          <p className="mt-2 text-xs text-[var(--warn)]">相對強度尚無掃描基準：先到訊號頁跑一次掃描</p>
        )}
      </section>

      {!extrasPending && (d.section_errors.holders || d.section_errors.news) && (
        <div className="space-y-2">
          {d.section_errors.holders && <Unavailable msg={d.section_errors.holders} onRetry={refetch} />}
          {d.section_errors.news && <Unavailable msg="新聞語氣尚未取得" onRetry={refetch} />}
        </div>
      )}

      <p className="font-num text-xs text-[var(--dim)]">
        資料日期 {d.date} · 開 {fmtPrice(d.open)} · 高 {fmtPrice(d.high)} · 低 {fmtPrice(d.low)} · 量{" "}
        {fmtInt(d.vol_lots)} 張 · <span className={pnlTone(d.change_pct)}>{fmtPct(d.change_pct)}</span>
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- Chart Tab

function ChartTab({ d }: { d: Diag }) {
  const [range, setRange] = useState<"60" | "120" | "260">("120");
  const bars = useMemo(() => d.kline.slice(-Number(range)), [d.kline, range]);

  return (
    <div className="space-y-4">
      <section className={cardCls}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="w-48">
            <SegmentedControl
              ariaLabel="走勢範圍"
              size="sm"
              value={range}
              onChange={setRange}
              items={[
                { key: "60", label: "60 日" },
                { key: "120", label: "120 日" },
                { key: "260", label: "1 年" },
              ]}
            />
          </div>
          <span className="font-num text-xs text-[var(--dim)]">資料日期 {d.date}</span>
        </div>
        <div className="mt-3">
          <CandleChart bars={bars} cost={d.holding?.cost ?? null} stop={d.stop} />
        </div>
      </section>
      <section className={cardCls}>
        <p className="text-sm font-bold text-[var(--text)]">{d.trend}</p>
        <p className="mt-1 text-sm text-[var(--text)]">{d.why}</p>
        <p className="font-num mt-1.5 text-xs text-[var(--dim)]">
          防守價 {fmtPrice(d.stop)}（距現價 {fmtPct(d.stop_gap)}）· {d.tier}
        </p>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- Fundamentals Tab

type IndustryData = ApiResponse<typeof api, "diagnoseIndustry">;
const IND_POLLS = 30;

function IndustrySection({
  q,
  polls,
}: {
  q: { data?: IndustryData; isPending: boolean; error: unknown; refetch: () => unknown };
  polls: number;
}) {
  const d = q.data;
  const stillPending = d?.pending ?? false;
  const gaveUp = stillPending && polls >= IND_POLLS;
  const loading = q.isPending || (stillPending && !gaveUp);
  const srcLabel =
    d?.source === "mops"
      ? "公開資訊觀測站公司基本資料"
      : d?.source === "finmind"
        ? "FinMind 產業分類（公開資訊觀測站暫時讀不到）"
        : null;

  return (
    <section className={cardCls}>
      <h3 className="text-sm font-bold text-[var(--text)]">產業分析</h3>
      {q.error ? (
        <div className="mt-2">
          <Unavailable
            msg={q.error instanceof Error ? q.error.message : "產業資料讀取失敗"}
            onRetry={() => void q.refetch()}
          />
        </div>
      ) : loading ? (
        <p className="mt-1 text-sm text-[var(--dim)]">產業資料載入中…</p>
      ) : gaveUp ? (
        <div className="mt-2">
          <Unavailable msg="公開資訊觀測站回應太慢，產業資料暫時讀不到" onRetry={() => void q.refetch()} />
        </div>
      ) : (
        <>
          <dl className="mt-2 space-y-1.5 text-sm">
            <div className="flex gap-3">
              <dt className="w-16 shrink-0 text-xs leading-5 text-[var(--dim)]">產業別</dt>
              <dd className="font-bold text-[var(--text)]">{d?.category ?? "—"}</dd>
            </div>
            <div className="flex gap-3">
              <dt className="w-16 shrink-0 text-xs leading-5 text-[var(--dim)]">主要業務</dt>
              <dd className="break-words text-[var(--text)]">{d?.business ?? "未說明"}</dd>
            </div>
          </dl>
          {d?.error && <p className="mt-1 text-xs text-[var(--dim)]">{d.error}</p>}
          {srcLabel && <p className="mt-1.5 text-xs text-[var(--dim)]">來源：{srcLabel}</p>}
        </>
      )}
    </section>
  );
}

function FundTab({ code }: { code: string }) {
  const ind = useQuery({
    queryKey: ["industry", code],
    queryFn: () => api.diagnoseIndustry({ code }),
    retry: false,
    staleTime: 30 * 60 * 1000,
    refetchInterval: (query) => (query.state.data?.pending && query.state.dataUpdateCount < IND_POLLS ? 1500 : false),
  });
  const indPolls = useQueryClient().getQueryState(["industry", code])?.dataUpdateCount ?? 0;
  const q = useQuery({
    queryKey: ["fundamentals", code],
    queryFn: () => api.diagnoseFundamentals({ code }),
    retry: false,
    refetchInterval: (query) =>
      (query.state.data?.pending?.length ?? 0) > 0 && query.state.dataUpdateCount < 40 ? 1000 : false,
  });

  if (q.isPending) {
    return (
      <div className={cardCls}>
        <Skeleton lines={6} />
      </div>
    );
  }
  if (q.error) {
    return (
      <Unavailable
        msg={q.error instanceof Error ? q.error.message : "基本面資料讀取失敗"}
        onRetry={() => void q.refetch()}
      />
    );
  }

  const f = q.data;
  const pend = new Set(f.pending ?? []);
  const loadingCard = { tone: "none", label: "載入中", text: "資料讀取中，會自動補上" };

  // Use neutral semantic status badges (avoiding green=good vs red=positive YoY conflict)
  const verdictBadge = (tone: string, label: string) => {
    if (tone === "good") return <StatusBadge tone="safe">✓ {label}</StatusBadge>;
    if (tone === "ok") return <StatusBadge tone="warn">• {label}</StatusBadge>;
    if (tone === "bad") return <StatusBadge tone="danger">! {label}</StatusBadge>;
    return <StatusBadge tone="neutral">{label}</StatusBadge>;
  };

  const cards = [
    ["營收動能", pend.has("month") && !f.month ? loadingCard : f.verdicts.revenue],
    ["獲利品質", pend.has("quarters") ? loadingCard : f.verdicts.profit],
    ["財務體質", pend.has("quarters") ? loadingCard : f.verdicts.health],
  ] as const;
  const quarters = [...f.quarters].reverse();

  return (
    <div className="space-y-4">
      {f.stale_note && <p className="text-xs text-[var(--warn)]">{f.stale_note}</p>}
      <IndustrySection q={ind} polls={indPolls} />

      {/* Three health verdict cards (compact on mobile, 3-col on desktop) */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {cards.map(([title, v]) => (
          <div key={title} className="rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-3">
            <div className="flex items-center justify-between gap-2 sm:block">
              <p className="text-xs font-bold text-[var(--dim)]">{title}</p>
              <div className="sm:mt-1">{verdictBadge(v.tone, v.label)}</div>
            </div>
            <p className="mt-1.5 text-xs leading-relaxed break-words text-[var(--text)]">{v.text}</p>
          </div>
        ))}
      </div>

      {/* Monthly Revenue (2-col on mobile, 3-col on desktop, formatted with commas & nowrap) */}
      <section className={cardCls}>
        <h3 className="text-sm font-bold text-[var(--text)]">月營收{f.month ? `（${f.month.ym}）` : ""}</h3>
        {f.month ? (
          <>
            <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-3">
              <Stat label="當月營收" nowrap>
                {f.month.rev != null ? fmtRevYi(f.month.rev) : "—"}
              </Stat>
              <Stat label="年增" tone={f.month.yoy != null ? pnlTone(f.month.yoy) : undefined} nowrap>
                {f.month.yoy != null ? `${f.month.yoy >= 0 ? "+" : ""}${f.month.yoy.toFixed(1)}%` : "—"}
              </Stat>
              <Stat label="月增" tone={f.month.mom != null ? pnlTone(f.month.mom) : undefined} nowrap>
                {f.month.mom != null ? `${f.month.mom >= 0 ? "+" : ""}${f.month.mom.toFixed(1)}%` : "—"}
              </Stat>
              <Stat label="今年累計年增" tone={f.month.ytd_yoy != null ? pnlTone(f.month.ytd_yoy) : undefined} nowrap>
                {f.month.ytd_yoy != null ? `${f.month.ytd_yoy >= 0 ? "+" : ""}${f.month.ytd_yoy.toFixed(1)}%` : "—"}
              </Stat>
              <Stat label="今年累計營收" nowrap>
                {f.month.ytd != null ? fmtRevYi(f.month.ytd) : "—"}
              </Stat>
            </div>
            {f.month.note && f.month.note !== "無" && (
              <p className="mt-2 text-xs text-[var(--dim)]">公司備註：{f.month.note}</p>
            )}
          </>
        ) : (
          <p className="mt-1 text-sm text-[var(--dim)]">
            {pend.has("month") ? "月營收載入中…" : "交易所月營收報表沒有這檔"}
          </p>
        )}
      </section>

      {/* Last 8 Quarters Financial Table (sticky first column + highlighted latest quarter) */}
      <section className={cardCls}>
        <h3 className="text-sm font-bold text-[var(--text)]">近 8 季財報</h3>
        <p className="mt-0.5 text-xs text-[var(--dim)]">
          EPS：公司公告（公開資訊觀測站）
          {f.announced && (
            <span className="font-num"> · {f.announced.q} 累計 EPS {f.announced.eps_ytd.toFixed(2)} 元</span>
          )}
        </p>
        {f.quarters_error && quarters.length === 0 ? (
          <div className="mt-2">
            <Unavailable msg={f.quarters_error} onRetry={() => void q.refetch()} />
          </div>
        ) : (
          <div className="mt-2.5 overflow-x-auto">
            <table className="w-full min-w-[440px] border-collapse text-right text-sm">
              <thead>
                <tr className="text-xs text-[var(--dim)]">
                  <th className="sticky left-0 z-10 bg-[var(--surface)] py-1.5 pr-2 text-left font-medium">季度</th>
                  <th className="px-2 font-medium whitespace-nowrap">營收（億）</th>
                  <th className="px-2 font-medium whitespace-nowrap">年增</th>
                  <th className="px-2 font-medium whitespace-nowrap">毛利率</th>
                  <th className="px-2 font-medium whitespace-nowrap">營益率</th>
                  <th className="pl-2 font-medium whitespace-nowrap">EPS</th>
                </tr>
              </thead>
              <tbody className="font-num">
                {quarters.map((qq, idx) => {
                  const latest = idx === 0;
                  return (
                    <tr
                      key={qq.date}
                      className={`border-t border-[var(--border)] ${latest ? "bg-[var(--brand-bg)]/50 font-bold" : ""}`}
                    >
                      <td
                        className={`sticky left-0 z-10 py-1.5 pr-2 text-left whitespace-nowrap ${
                          latest ? "bg-[var(--brand-bg)] text-[var(--brand)]" : "bg-[var(--surface)]"
                        }`}
                      >
                        {qq.q}
                      </td>
                      <td className="px-2 whitespace-nowrap">{qq.rev != null ? (qq.rev / 1e8).toFixed(1) : "—"}</td>
                      <td className={`px-2 whitespace-nowrap ${qq.rev_yoy != null ? pnlTone(qq.rev_yoy) : ""}`}>
                        {qq.rev_yoy != null ? fmtPct(qq.rev_yoy) : "—"}
                      </td>
                      <td className="px-2 whitespace-nowrap">{qq.gm != null ? `${(qq.gm * 100).toFixed(1)}%` : "—"}</td>
                      <td className="px-2 whitespace-nowrap">{qq.om != null ? `${(qq.om * 100).toFixed(1)}%` : "—"}</td>
                      <td className="pl-2 whitespace-nowrap">{qq.eps != null ? qq.eps.toFixed(2) : "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Valuation Section */}
      <section className={cardCls}>
        <div className="flex items-baseline justify-between">
          <h3 className="text-sm font-bold text-[var(--text)]">估值</h3>
          <span className="text-xs text-[var(--dim)]">背景參考，不改變續抱／出場</span>
        </div>
        <div className="mt-2.5">
          <ValuationSection code={code} />
        </div>
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- News Tab

function NewsTab({ code }: { code: string }) {
  const q = useQuery({ queryKey: ["news", code], queryFn: () => api.diagnoseNews({ code }), retry: false });
  if (q.isPending) {
    return (
      <div className={cardCls}>
        <Skeleton lines={5} />
      </div>
    );
  }
  if (q.error) {
    return (
      <Unavailable
        msg={q.error instanceof Error ? q.error.message : "新聞資料讀取失敗"}
        onRetry={() => void q.refetch()}
      />
    );
  }
  const n = q.data;
  const data = n.dates.map((d, i) => ({ d: d.slice(5), count: n.counts[i] ?? 0 }));
  const sentimentTone = n.sentiment.includes("多")
    ? "safe"
    : n.sentiment.includes("空")
      ? "danger"
      : "neutral";

  return (
    <div className="space-y-4">
      <section className={cardCls}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className="text-sm font-bold text-[var(--text)]">新聞語氣</span>
          <StatusBadge tone={sentimentTone}>{n.sentiment}</StatusBadge>
          <span className="font-num text-xs text-[var(--dim)]">近 20 日 {n.total} 篇</span>
          {n.ratio != null && <span className="font-num text-xs text-[var(--dim)]">近 3 日量 {n.ratio.toFixed(1)} 倍</span>}
          <span className="font-num ml-auto text-xs text-[var(--dim)]">{n.date}</span>
        </div>
        {n.risk.length > 0 && (
          <div className="mt-2.5 rounded-lg border border-[var(--warn-border)] bg-[var(--warn-bg)] px-3 py-2 text-xs font-bold text-[var(--warn)]">
            ⚠ 近期新聞提到風險關鍵字：{n.risk.join("、")}
          </div>
        )}
        <div className="mt-3 h-36">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
              <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="d" tick={{ fontSize: 10, fill: "var(--dim)" }} minTickGap={40} />
              <YAxis tick={{ fontSize: 10, fill: "var(--dim)" }} width={32} allowDecimals={false} />
              <Tooltip
                contentStyle={{ background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
                labelStyle={{ color: "var(--dim)" }}
              />
              <Bar dataKey="count" name="新聞篇數" fill="var(--brand)" radius={[3, 3, 0, 0]} />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </section>

      <section className={cardCls}>
        <h3 className="text-sm font-bold text-[var(--text)]">最新新聞</h3>
        {n.items.length === 0 ? (
          <p className="mt-2 text-sm text-[var(--dim)]">近 20 日沒有相關新聞</p>
        ) : (
          <ul className="mt-1.5 divide-y divide-[var(--border)]">
            {n.items.slice(0, 10).map((it, i) => (
              <li key={i}>
                <a
                  href={it.link}
                  target="_blank"
                  rel="noreferrer"
                  className="-mx-2 block rounded-lg px-2 py-3 transition-colors hover:bg-[var(--surface-2)]/60"
                >
                  <p className="text-sm leading-relaxed font-medium text-[var(--text)]">{it.title}</p>
                  <p className="font-num mt-1 text-xs text-[var(--dim)]">
                    {it.date}
                    {it.source && ` · ${it.source}`}
                  </p>
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- Manage Holding Popover

function ManageHoldingButton({
  lots,
  onSelect,
}: {
  lots: number;
  onSelect: (action: "edit" | "addLots" | "sell" | "delete") => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent | TouchEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("touchstart", onDocDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("touchstart", onDocDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        className="min-h-9 rounded-lg border border-[var(--brand-border)] bg-[var(--brand-bg)] px-2.5 py-1.5 text-xs font-bold text-[var(--brand)]"
      >
        已持有 {lots} 張 · 管理 ▾
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-40 mt-1.5 min-w-[136px] overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] py-1 shadow-xl"
        >
          {(
            [
              ["edit", "編輯持股", false],
              ["addLots", "加碼買進", false],
              ["sell", "賣出持股", false],
              ["delete", "刪除持股", true],
            ] as const
          ).map(([key, label, danger]) => (
            <button
              key={key}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onSelect(key);
              }}
              className={`flex min-h-10 w-full items-center px-3.5 py-2 text-left text-sm font-bold hover:bg-[var(--surface-2)] ${
                danger ? "border-t border-[var(--border)] text-[var(--danger)]" : "text-[var(--text)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Panel Shell

export function DiagnosePanel({
  code,
  account,
  returnLabel,
  onBack,
  onNotify,
  onGoWatch,
}: {
  code: string;
  account?: string;
  returnLabel?: string;
  onBack?: () => void;
  onNotify?: (toast: ToastNotice) => void;
  onGoWatch?: () => void;
}) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<"overview" | "chart" | "fund" | "chips" | "news">("overview");
  const [chipsSub, setChipsSub] = useState<ChipsSubTab>("inst");
  const [modal, setModal] = useState<HoldingModalState | null>(null);

  const q = useQuery({
    queryKey: ["diagnose", code, account ?? ""],
    queryFn: () => api.diagnose(account ? { code, account } : { code }),
    retry: false,
  });

  // Stage 2 (法人／融資／新聞) loads in background once overview conclusion is on screen.
  const ex = useQuery({
    queryKey: ["diagnoseExtras", code, account ?? ""],
    queryFn: () => api.diagnoseExtras(account ? { code, account } : { code }),
    retry: false,
    enabled: !!q.data,
  });

  const favs = useQuery({
    queryKey: ["favorites"],
    queryFn: () => api.getFavorites({}),
    staleTime: 60_000,
  });

  const settings = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings({}),
    staleTime: 5 * 60_000,
  });

  const isFav = useMemo(() => (favs.data?.items ?? []).some((f) => f.code === code), [favs.data?.items, code]);

  const toggleFavMut = useMutation({
    mutationFn: async () => (isFav ? await api.removeFavorite({ code }) : await api.addFavorite({ code })),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["favorites"] });
      const stockLabel = q.data?.name ?? code;
      onNotify?.({ message: isFav ? `已將 ${stockLabel} 移出自選` : `已將 ${stockLabel} 加入自選` });
    },
    onError: (e) => onNotify?.({ message: e instanceof Error ? e.message : "自選操作失敗" }),
  });

  useEffect(() => {
    if (q.data) {
      recordRecentStock(q.data.code, q.data.name);
    }
  }, [q.data]);

  const accounts = settings.data?.accounts ?? [{ id: "a1", name: "帳戶 1", capital: 0 }];

  if (q.isPending) {
    return (
      <div className="space-y-3">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-[var(--surface-2)] px-3 py-1.5 text-xs font-bold text-[var(--text)]"
          >
            ← 返回{returnLabel ?? ""}
          </button>
        )}
        <div className={cardCls}>
          <Skeleton lines={6} />
          <p className="mt-2 text-sm text-[var(--dim)]">診斷中，正在抓這檔股票近兩年的 K 線…</p>
        </div>
      </div>
    );
  }

  if (q.error) {
    return (
      <div className="space-y-3">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-[var(--surface-2)] px-3 py-1.5 text-xs font-bold text-[var(--text)]"
          >
            ← 返回{returnLabel ?? ""}
          </button>
        )}
        <div className={cardCls}>
          <Unavailable msg={q.error instanceof Error ? q.error.message : "診斷失敗"} onRetry={() => void q.refetch()} />
        </div>
      </div>
    );
  }

  const d = q.data;
  const merged: Diag = ex.data
    ? {
        ...d,
        temp: ex.data.temp,
        temp_label: ex.data.temp_label,
        temp_parts: ex.data.temp_parts,
        news_sentiment: ex.data.news_sentiment,
        margin: ex.data.margin,
        daytrade: ex.data.daytrade,
        holders_card: ex.data.holders_card,
        chip_note: ex.data.chip_note,
        risk_note: ex.data.risk_note,
        warn_tags: ex.data.warn_tags,
        good_tags: ex.data.good_tags,
        section_errors: ex.data.section_errors,
        extras_pending: false,
      }
    : { ...d, extras_pending: ex.isError ? false : d.extras_pending && ex.isPending };

  const holdingTarget = d.holding
    ? {
        id: d.holding.id,
        code: d.code,
        name: d.name,
        account: d.holding.account,
        account_name: d.holding.account_name,
        lots: d.holding.lots,
        cost: d.holding.cost,
        buy: d.holding.buy,
        close: d.close,
        stop: d.stop,
      }
    : null;

  return (
    <div className="space-y-4">
      {/* Sticky Context Bar: Return button + Favorite & Holding quick actions */}
      <div className="sticky top-[52px] z-20 -mx-4 border-b border-[var(--border)] bg-[var(--bg)]/95 px-4 py-2 backdrop-blur sm:top-[56px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            {onBack ? (
              <button
                type="button"
                onClick={onBack}
                className="inline-flex min-h-9 shrink-0 items-center gap-1 rounded-lg bg-[var(--surface)] px-3 py-1.5 text-xs font-bold text-[var(--text)] ring-1 ring-[var(--border)] hover:text-[var(--brand)]"
              >
                ← 返回{returnLabel ?? ""}
              </button>
            ) : (
              <span className="truncate text-sm font-black text-[var(--text)]">
                {d.name} <span className="font-num font-normal text-[var(--dim)]">{d.code}</span>
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={toggleFavMut.isPending}
              onClick={() => toggleFavMut.mutate()}
              className={`min-h-9 rounded-lg border px-2.5 py-1.5 text-xs font-bold transition-colors disabled:opacity-50 ${
                isFav
                  ? "border-[var(--brand-border)] bg-[var(--brand-bg)] text-[var(--brand)]"
                  : "border-[var(--border)] bg-[var(--surface)] text-[var(--text)] hover:border-[var(--brand)]"
              }`}
            >
              {isFav ? "★ 已自選" : "☆ 自選"}
            </button>

            {holdingTarget ? (
              <ManageHoldingButton
                lots={holdingTarget.lots}
                onSelect={(action) => setModal({ mode: action, holding: holdingTarget })}
              />
            ) : (
              <button
                type="button"
                onClick={() =>
                  setModal({
                    mode: "add",
                    title: "記為持股",
                    initialCode: d.code,
                    initialName: d.name,
                    initialPrice: d.close,
                    initialBuy: todayIso(),
                    lockCode: true,
                  })
                }
                className="min-h-9 rounded-lg bg-[var(--brand)] px-3 py-1.5 text-xs font-bold text-white hover:bg-[var(--brand-hover)]"
              >
                ＋ 記為持股
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Stock Price Header Card */}
      <section className={cardCls}>
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <h2 className="text-xl font-black text-[var(--text)]">{d.name}</h2>
          <span className="font-num text-sm text-[var(--dim)]">{d.code}</span>
          <span className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-xs text-[var(--dim)]">{d.market}</span>
          {d.holding && (
            <span className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 text-xs text-[var(--dim)]">
              {d.holding.account_name} · {d.holding.lots} 張 @ {fmtPrice(d.holding.cost)}
            </span>
          )}
          <span className="font-num ml-auto text-xs text-[var(--dim)]">{d.date} 收盤</span>
        </div>
        <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3">
          <span className="font-num text-3xl font-black text-[var(--text)]">{fmtPrice(d.close)}</span>
          <span className={`font-num text-base font-bold ${pnlTone(d.change_pct)}`}>{fmtPct(d.change_pct)}</span>
        </div>
      </section>

      {/* Level-2 Navigation: Underline Tabs */}
      <UnderlineTabs
        ariaLabel="診斷分頁"
        value={tab}
        onChange={setTab}
        items={[
          { key: "overview", label: "總覽" },
          { key: "chart", label: "走勢" },
          { key: "fund", label: "基本面" },
          { key: "chips", label: "籌碼" },
          { key: "news", label: "新聞" },
        ]}
      />

      {tab === "overview" && (
        <OverviewTab
          d={merged}
          extrasPending={!ex.data && !ex.error}
          refetch={() => void ex.refetch()}
          onJumpHolders={() => {
            setChipsSub("holders");
            setTab("chips");
          }}
        />
      )}
      {tab === "chart" && <ChartTab d={merged} />}
      {tab === "fund" && <FundTab code={code} />}
      {tab === "chips" && <ChipsTab code={code} diag={merged} initialSub={chipsSub} />}
      {tab === "news" && <NewsTab code={code} />}

      <HoldingFormModal
        state={modal}
        accounts={accounts}
        onClose={() => setModal(null)}
        onSaved={(message) => onNotify?.({ message })}
        onSoldAll={({ name }) =>
          onNotify?.({
            message: `${name} 已全部賣出，已自動加入「追蹤 → 回補觀察」`,
            actionLabel: "前往查看",
            onAction: onGoWatch,
          })
        }
      />
    </div>
  );
}
