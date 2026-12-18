import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Bar,
  CartesianGrid,
  Cell,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { api, type ApiResponse } from "../api";
import { cardCls, fmtInt, fmtSigned, pnlTone, SegmentedControl, Skeleton, Stat, Unavailable } from "../lib";

type Diag = ApiResponse<typeof api, "diagnose">;
type FlowRow = NonNullable<ApiResponse<typeof api, "diagnoseChips">["flows"]>["rows"][number];
export type ChipsSubTab = "inst" | "holders" | "margin" | "short";

function FlowChart({ dates, price, row }: { dates: string[]; price: (number | null)[]; row: FlowRow }) {
  const data = dates.map((d, i) => ({ d: d.slice(5), v: row.values[i] ?? null, price: price[i] ?? null }));
  return (
    <div className="mt-2 h-48">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 6, right: 4, bottom: 0, left: 0 }}>
          <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
          <XAxis dataKey="d" tick={{ fontSize: 10, fill: "var(--dim)" }} minTickGap={40} />
          <YAxis yAxisId="v" tick={{ fontSize: 10, fill: "var(--dim)" }} width={44} />
          <YAxis yAxisId="p" orientation="right" domain={["auto", "auto"]} hide />
          <ReferenceLine yAxisId="v" y={0} stroke="var(--dim)" strokeDasharray="3 3" strokeOpacity={0.75} />
          <Tooltip
            contentStyle={{ background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
            labelStyle={{ color: "var(--dim)" }}
          />
          <Bar yAxisId="v" dataKey="v" name={`${row.label}（${row.unit}）`} radius={[2, 2, 0, 0]}>
            {data.map((entry, idx) => (
              <Cell key={idx} fill={(entry.v ?? 0) >= 0 ? "var(--up)" : "var(--down)"} />
            ))}
          </Bar>
          <Line yAxisId="p" type="monotone" dataKey="price" name="收盤" stroke="var(--text)" strokeWidth={1.3} dot={false} connectNulls />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

function lastVal(row: FlowRow | undefined): number | null {
  if (!row) return null;
  for (let i = row.values.length - 1; i >= 0; i--) {
    if (row.values[i] != null) return row.values[i]!;
  }
  return null;
}

export function ChipsTab({
  code,
  diag,
  initialSub = "inst",
}: {
  code: string;
  diag: Diag;
  initialSub?: ChipsSubTab;
}) {
  const q = useQuery({
    queryKey: ["chips", code],
    queryFn: () => api.diagnoseChips({ code }),
    retry: false,
    refetchInterval: (query) =>
      (query.state.data?.holders_partial || query.state.data?.flows_partial) && query.state.dataUpdateCount < 40
        ? 1500
        : false,
  });

  const [sub, setSub] = useState<ChipsSubTab>(initialSub);
  const [series, setSeries] = useState<string>("total");
  const [cmp, setCmp] = useState<1 | 4>(1);
  const [mobileCol, setMobileCol] = useState<"lots" | "people">("lots");

  useEffect(() => {
    setSub(initialSub);
  }, [initialSub]);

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
        msg={q.error instanceof Error ? q.error.message : "籌碼資料讀取失敗"}
        onRetry={() => void q.refetch()}
      />
    );
  }

  const c = q.data;
  const flows = c.flows;
  const byKey = new Map((flows?.rows ?? []).map((r) => [r.key, r]));
  const finBal = lastVal(byKey.get("fin_bal"));
  const shortBal = lastVal(byKey.get("short_bal"));
  const shortRatio = finBal && shortBal != null ? shortBal / finBal : null;
  const weeks = c.holders ?? [];
  const latestWeek = weeks.length ? weeks[weeks.length - 1]! : null;
  const baseWeek = weeks.length > cmp ? weeks[weeks.length - 1 - cmp]! : null;
  const bigChart = weeks.map((w, i) => ({
    d: w.date.slice(5),
    chg: i > 0 ? Math.round((w.big_shares - weeks[i - 1]!.big_shares) / 1000) : null,
    close: w.close,
  }));
  const seriesRow = byKey.get(series);

  return (
    <div className="space-y-4">
      <section className={cardCls}>
        <div className="flex items-baseline justify-between">
          <h3 className="text-sm font-bold text-[var(--text)]">短線溫度細項</h3>
          <span className="text-xs text-[var(--dim)]">資料日期 {c.date}</span>
        </div>
        <ul className="mt-2.5 space-y-2">
          {diag.temp_parts.map((p) => (
            <li key={p.name} className="flex items-center gap-2 text-sm">
              <span className="w-20 shrink-0 whitespace-nowrap text-[var(--text)]">{p.name}</span>
              <span className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--surface-2)]">
                <span
                  className={`block h-2 rounded-full ${
                    p.score >= 0.65 ? "bg-[var(--danger)]" : p.score >= 0.45 ? "bg-[var(--warn)]" : "bg-[var(--safe)]"
                  }`}
                  style={{ width: `${Math.round(p.score * 100)}%` }}
                />
              </span>
              <span className="font-num w-28 shrink-0 text-right text-xs text-[var(--dim)]">{p.text}</span>
            </li>
          ))}
        </ul>
      </section>

      <SegmentedControl
        ariaLabel="籌碼子分頁"
        value={sub}
        onChange={setSub}
        items={[
          { key: "inst", label: "法人" },
          { key: "holders", label: "大戶" },
          { key: "margin", label: "融資" },
          { key: "short", label: "融券" },
        ]}
      />

      {sub === "inst" && (
        <section className={cardCls}>
          {c.flows_error ? (
            <Unavailable msg={c.flows_error} onRetry={() => void q.refetch()} />
          ) : (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Stat label="外資" tone={pnlTone(lastVal(byKey.get("foreign")) ?? 0)}>
                  {fmtSigned(lastVal(byKey.get("foreign")) ?? 0)}
                </Stat>
                <Stat label="投信" tone={pnlTone(lastVal(byKey.get("trust")) ?? 0)}>
                  {fmtSigned(lastVal(byKey.get("trust")) ?? 0)}
                </Stat>
                <Stat label="自營商" tone={pnlTone(lastVal(byKey.get("dealer")) ?? 0)}>
                  {fmtSigned(lastVal(byKey.get("dealer")) ?? 0)}
                </Stat>
                <Stat label="合計" tone={pnlTone(lastVal(byKey.get("total")) ?? 0)}>
                  {fmtSigned(lastVal(byKey.get("total")) ?? 0)}
                </Stat>
              </div>
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="法人序列篩選">
                  {(flows?.rows ?? [])
                    .filter((r) => ["total", "foreign", "trust", "dealer"].includes(r.key))
                    .map((r) => {
                      const active = series === r.key;
                      return (
                        <button
                          key={r.key}
                          type="button"
                          onClick={() => setSeries(r.key)}
                          aria-pressed={active}
                          className={`min-h-8 rounded-full px-3 py-1 text-xs font-bold transition-colors ${
                            active
                              ? "bg-[var(--brand-bg)] text-[var(--brand)] ring-1 ring-[var(--brand-border)]"
                              : "bg-[var(--surface-2)] text-[var(--dim)] hover:text-[var(--text)]"
                          }`}
                        >
                          {r.label}
                        </button>
                      );
                    })}
                </div>
                <span className="text-[11px] text-[var(--dim)]">買超紅 / 賣超綠（張）</span>
              </div>
              {flows && seriesRow && <FlowChart dates={flows.dates} price={flows.price} row={seriesRow} />}
            </>
          )}
        </section>
      )}

      {sub === "margin" && (
        <section className={cardCls}>
          {c.flows_error ? (
            <Unavailable msg={c.flows_error} onRetry={() => void q.refetch()} />
          ) : (
            <>
              <div className="grid grid-cols-3 gap-2">
                <Stat label="今日增減" tone={pnlTone(lastVal(byKey.get("fin")) ?? 0)}>
                  {fmtSigned(lastVal(byKey.get("fin")) ?? 0)}
                </Stat>
                <Stat label="融資餘額">{finBal != null ? fmtInt(finBal) : "—"}</Stat>
                <Stat
                  label="融資使用率"
                  tone={diag.margin?.fin_use != null && diag.margin.fin_use >= 0.3 ? "text-[var(--warn)]" : undefined}
                >
                  {diag.margin?.fin_use != null ? `${(diag.margin.fin_use * 100).toFixed(1)}%` : "—"}
                </Stat>
              </div>
              <p className="mt-1.5 text-[11px] text-[var(--dim)]">單位：張（增加紅 / 減少綠）</p>
              {flows && byKey.get("fin") && <FlowChart dates={flows.dates} price={flows.price} row={byKey.get("fin")!} />}
            </>
          )}
        </section>
      )}

      {sub === "short" && (
        <section className={cardCls}>
          {c.flows_error ? (
            <Unavailable msg={c.flows_error} onRetry={() => void q.refetch()} />
          ) : (
            <>
              <div className="grid grid-cols-3 gap-2">
                <Stat label="今日增減" tone={pnlTone(lastVal(byKey.get("short")) ?? 0)}>
                  {fmtSigned(lastVal(byKey.get("short")) ?? 0)}
                </Stat>
                <Stat label="融券餘額">{shortBal != null ? fmtInt(shortBal) : "—"}</Stat>
                <Stat label="券資比">{shortRatio != null ? `${(shortRatio * 100).toFixed(1)}%` : "—"}</Stat>
              </div>
              <p className="mt-1.5 text-[11px] text-[var(--dim)]">單位：張（增加紅 / 減少綠）</p>
              {flows && byKey.get("short") && <FlowChart dates={flows.dates} price={flows.price} row={byKey.get("short")!} />}
            </>
          )}
        </section>
      )}

      {sub === "holders" && (
        <section className={cardCls}>
          {!c.holders ? (
            <Unavailable msg={c.holders_error ?? "大戶資料尚未取得"} onRetry={() => void q.refetch()} />
          ) : latestWeek ? (
            <>
              <div className="grid grid-cols-3 gap-2">
                <Stat label="千張大戶">{fmtInt(latestWeek.k_people)} 人</Stat>
                <Stat label="400 張以上">
                  {fmtInt(latestWeek.big_people)} 人
                  <span className="text-xs font-normal text-[var(--dim)]"> · {latestWeek.big_pct.toFixed(1)}%</span>
                </Stat>
                <Stat label="總股東人數">{fmtInt(latestWeek.total_people)} 人</Stat>
              </div>

              {/* Comparison baseline & mobile column switch */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-[var(--dim)]">比較基準</span>
                  {(
                    [
                      [1, "上週"],
                      [4, "4 週前"],
                    ] as const
                  ).map(([v, label]) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setCmp(v)}
                      aria-pressed={cmp === v}
                      className={`min-h-8 rounded-full px-2.5 py-1 text-xs font-bold ${
                        cmp === v
                          ? "bg-[var(--brand-bg)] text-[var(--brand)] ring-1 ring-[var(--brand-border)]"
                          : "bg-[var(--surface-2)] text-[var(--dim)]"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {/* Narrow-screen toggle between lots change and people change */}
                <div className="flex items-center gap-1 sm:hidden">
                  <button
                    type="button"
                    onClick={() => setMobileCol("lots")}
                    aria-pressed={mobileCol === "lots"}
                    className={`min-h-8 rounded-full px-2.5 py-1 text-[11px] font-bold ${
                      mobileCol === "lots" ? "bg-[var(--text)] text-[var(--bg)]" : "bg-[var(--surface-2)] text-[var(--dim)]"
                    }`}
                  >
                    看張數變化
                  </button>
                  <button
                    type="button"
                    onClick={() => setMobileCol("people")}
                    aria-pressed={mobileCol === "people"}
                    className={`min-h-8 rounded-full px-2.5 py-1 text-[11px] font-bold ${
                      mobileCol === "people" ? "bg-[var(--text)] text-[var(--bg)]" : "bg-[var(--surface-2)] text-[var(--dim)]"
                    }`}
                  >
                    看人數變化
                  </button>
                </div>

                <span className="font-num hidden text-xs text-[var(--dim)] sm:inline">{latestWeek.date}</span>
              </div>

              {/* Pyramid header */}
              <div className="mt-2.5 flex items-center gap-2 border-b border-[var(--border)] pb-1 text-[11px] font-bold text-[var(--dim)]">
                <span className="w-20 shrink-0 sm:w-24">持股級距</span>
                <span className="flex-1">分布比例</span>
                <span className="w-11 shrink-0 text-right">佔比</span>
                <span className="hidden w-14 shrink-0 text-right sm:inline">人數</span>
                <span className="hidden w-18 shrink-0 text-right sm:inline">人數增減</span>
                <span className="hidden w-20 shrink-0 text-right sm:inline">張數增減</span>
                <span className="w-18 shrink-0 text-right sm:hidden">
                  {mobileCol === "lots" ? "張數增減" : "人數增減"}
                </span>
              </div>

              <ul className="mt-1.5 space-y-1.5">
                {latestWeek.levels.map((lv) => {
                  const base = baseWeek?.levels.find((b) => b.level === lv.level);
                  const dPeople = base ? lv.people - base.people : null;
                  const dLots = base ? Math.round((lv.shares - base.shares) / 1000) : null;
                  return (
                    <li key={lv.level} className="flex items-center gap-2 text-xs">
                      <span className="w-20 shrink-0 truncate text-[var(--text)] sm:w-24">{lv.label}</span>
                      <span className="h-2.5 min-w-[32px] flex-1 overflow-hidden rounded bg-[var(--surface-2)]">
                        <span
                          className="block h-2.5 rounded bg-[var(--brand)]"
                          style={{ width: `${Math.min(100, lv.pct)}%` }}
                        />
                      </span>
                      <span className="font-num w-11 shrink-0 text-right text-[var(--text)]">{lv.pct.toFixed(1)}%</span>

                      {/* Desktop columns */}
                      <span className="font-num hidden w-14 shrink-0 text-right text-[var(--dim)] sm:inline">
                        {fmtInt(lv.people)}
                      </span>
                      <span
                        className={`font-num hidden w-18 shrink-0 text-right sm:inline ${
                          dPeople != null ? pnlTone(dPeople) : "text-[var(--dim)]"
                        }`}
                      >
                        {dPeople != null ? `${fmtSigned(dPeople)}人` : "—"}
                      </span>
                      <span
                        className={`font-num hidden w-20 shrink-0 text-right sm:inline ${
                          dLots != null ? pnlTone(dLots) : "text-[var(--dim)]"
                        }`}
                      >
                        {dLots != null ? `${fmtSigned(dLots)}張` : "—"}
                      </span>

                      {/* Mobile compact single-delta column */}
                      <span
                        className={`font-num w-18 shrink-0 text-right sm:hidden ${
                          mobileCol === "lots"
                            ? dLots != null
                              ? pnlTone(dLots)
                              : "text-[var(--dim)]"
                            : dPeople != null
                              ? pnlTone(dPeople)
                              : "text-[var(--dim)]"
                        }`}
                      >
                        {mobileCol === "lots"
                          ? dLots != null
                            ? `${fmtSigned(dLots)}張`
                            : "—"
                          : dPeople != null
                            ? `${fmtSigned(dPeople)}人`
                            : "—"}
                      </span>
                    </li>
                  );
                })}
              </ul>
              <p className="font-num mt-1.5 text-right text-[11px] text-[var(--dim)] sm:hidden">
                資料週期：{latestWeek.date}
              </p>

              <div className="mt-4 flex items-baseline justify-between">
                <h4 className="text-sm font-bold text-[var(--text)]">大戶持股週增減（張）與股價</h4>
                <span className="text-[11px] text-[var(--dim)]">增持紅 / 減持綠</span>
              </div>
              <div className="mt-1.5 h-48">
                <ResponsiveContainer width="100%" height="100%">
                  <ComposedChart data={bigChart} margin={{ top: 6, right: 4, bottom: 0, left: 0 }}>
                    <CartesianGrid stroke="var(--border)" strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="d" tick={{ fontSize: 10, fill: "var(--dim)" }} minTickGap={40} />
                    <YAxis yAxisId="v" tick={{ fontSize: 10, fill: "var(--dim)" }} width={44} />
                    <YAxis yAxisId="p" orientation="right" domain={["auto", "auto"]} hide />
                    <ReferenceLine yAxisId="v" y={0} stroke="var(--dim)" strokeDasharray="3 3" strokeOpacity={0.75} />
                    <Tooltip
                      contentStyle={{ background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12 }}
                      labelStyle={{ color: "var(--dim)" }}
                    />
                    <Bar yAxisId="v" dataKey="chg" name="大戶增減（張）" radius={[2, 2, 0, 0]}>
                      {bigChart.map((entry, idx) => (
                        <Cell key={idx} fill={(entry.chg ?? 0) >= 0 ? "var(--up)" : "var(--down)"} />
                      ))}
                    </Bar>
                    <Line yAxisId="p" type="monotone" dataKey="close" name="收盤" stroke="var(--text)" strokeWidth={1.3} dot={false} connectNulls />
                  </ComposedChart>
                </ResponsiveContainer>
              </div>
            </>
          ) : (
            <Unavailable msg="集保股權分散表沒有這檔的資料" onRetry={() => void q.refetch()} />
          )}
        </section>
      )}
    </div>
  );
}
