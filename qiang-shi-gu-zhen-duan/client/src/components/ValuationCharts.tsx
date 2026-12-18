import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, type ApiResponse } from "../api";
import { fmtPrice, Skeleton, Stat, Unavailable } from "../lib";

type River = NonNullable<ApiResponse<typeof api, "diagnoseValuation">["result"]>["pe"];
type FwdData = NonNullable<ApiResponse<typeof api, "diagnoseValuation">["result"]>["fwd"];
type FwdBands = NonNullable<FwdData["bands"]>;

// Original 5-band river palette: cheap (green) -> yellow -> expensive (red).
const BAND_FILL = ["#2e9e6a", "#7bbf8e", "#d9c97a", "#e39a7a", "#d64b4b"];

const fmtMult = (x: number) => x.toLocaleString("zh-TW", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function niceTicks(lo: number, hi: number, count: number): number[] {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => span / s <= count + 1) ?? 10 * mag;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(Math.round(v * 100) / 100);
  return out;
}

export function RiverChart({
  river,
  label,
  unit,
  fwd,
}: {
  river: NonNullable<River>;
  label: string;
  unit: string;
  fwd?: { eps: number; bands: FwdBands } | null;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (hover == null) return;
    const onDocDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setHover(null);
      }
    };
    document.addEventListener("pointerdown", onDocDown);
    return () => document.removeEventListener("pointerdown", onDocDown);
  }, [hover]);

  const n = river.dates.length;
  if (n === 0) return null;
  const ext = fwd ? Math.round(n * 0.16) : 0;
  const N = n + ext;
  const W = 640;
  const H = 250;
  const m = { l: 8, r: 52, t: 10, b: 22 };
  const pw = W - m.l - m.r;
  const ph = H - m.t - m.b;

  const allVals = [
    ...river.price,
    ...(river.bands[0]?.line.filter((v): v is number => v != null) ?? []),
    ...(river.bands[4]?.line.filter((v): v is number => v != null) ?? []),
    ...(fwd ? [fwd.bands[0]!.price, fwd.bands[4]!.price] : []),
  ];
  let lo = Math.min(...allVals);
  let hi = Math.max(...allVals);
  const pad = (hi - lo) * 0.05 || 1;
  lo = Math.max(0, lo - pad);
  hi += pad;

  const X = (i: number) => m.l + (N > 1 ? (i / (N - 1)) * pw : 0);
  const Y = (v: number) => m.t + ((hi - Math.min(hi, Math.max(lo, v))) / (hi - lo)) * ph;
  const ptsOf = (line: (number | null)[]) =>
    line.map((v, i) => (v == null ? null : `${X(i).toFixed(1)},${Y(v).toFixed(1)}`)).filter(Boolean).join(" ");

  const bandPolys: { key: number; points: string; fill: string }[] = [];
  for (let b = 0; b < 4; b++) {
    const up = river.bands[b + 1]!.line;
    const dn = river.bands[b]!.line;
    let seg: number[] = [];
    const flush = () => {
      if (seg.length > 1) {
        bandPolys.push({
          key: b * 10000 + (seg[0] ?? 0),
          points:
            seg.map((i) => `${X(i).toFixed(1)},${Y(up[i]!).toFixed(1)}`).join(" ") +
            " " +
            seg
              .slice()
              .reverse()
              .map((i) => `${X(i).toFixed(1)},${Y(dn[i]!).toFixed(1)}`)
              .join(" "),
          fill: BAND_FILL[b + 1]!,
        });
      }
      seg = [];
    };
    for (let i = 0; i < n; i++) {
      if (up[i] != null && dn[i] != null) seg.push(i);
      else flush();
    }
    flush();
  }

  const lastIdx = n - 1;
  const zone =
    river.rank == null ? null : river.rank <= 20 ? ("偏低" as const) : river.rank >= 80 ? ("偏高" as const) : ("中間" as const);

  // FIXED BUG: Previously `Math.round(((...) / pw)) * (N - 1)` snapped ratio to 0 or 1 before scaling.
  const onMove = (e: ReactPointerEvent<SVGRectElement>) => {
    const svg = e.currentTarget.ownerSVGElement;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const k = W / rect.width;
    const ratio = ((e.clientX - rect.left) * k - m.l) / pw;
    const i = Math.min(N - 1, Math.max(0, Math.round(ratio * (N - 1))));
    setHover(i);
  };

  return (
    <div ref={wrapRef}>
      <div className="flex items-baseline justify-between">
        <h4 className="text-sm font-bold text-[var(--text)]">{label}河流圖</h4>
        <span className="text-xs text-[var(--dim)]">近 5 年 · 滑動可逐日查價</span>
      </div>
      <p className="mt-0.5 text-sm text-[var(--text)]">
        {river.current != null ? (
          <>
            現在 <b className="font-num">{river.current.toFixed(1)} 倍</b>（{unit}{" "}
            {river.per_share != null ? fmtPrice(river.per_share) : "—"}），比近 5 年{" "}
            <b className="font-num">{river.rank ?? "—"}%</b> 的日子都貴，
            {zone && (
              <>
                位在自己歷史的
                <b
                  className={
                    zone === "偏低"
                      ? "text-[var(--safe)]"
                      : zone === "偏高"
                        ? "text-[var(--danger)]"
                        : undefined
                  }
                >
                  {zone}
                </b>
                區
              </>
            )}
            （區間 <span className="font-num">{fmtMult(river.lo)}–{fmtMult(river.hi)}</span> 倍）。
          </>
        ) : (
          "目前沒有數值"
        )}
      </p>
      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--dim)]">
        {river.bands.map((b, j) => (
          <span key={b.pct} className="font-num inline-flex items-center">
            <i className="mr-1 inline-block h-2.5 w-2.5 rounded-[2px]" style={{ background: BAND_FILL[j] }} />
            {fmtMult(b.mult)} 倍（P{b.pct}）
          </span>
        ))}
        <span className="inline-flex items-center">
          <i className="mr-1 inline-block h-[3px] w-2.5 bg-[var(--text)]" />
          股價
        </span>
      </div>
      <div className="relative mt-1.5">
        <svg viewBox={`0 0 ${W} ${H}`} className="w-full select-none" role="img" aria-label={`${label}河流圖`}>
          {niceTicks(lo, hi, 4).map((t) => (
            <g key={t}>
              <line x1={m.l} x2={W - m.r} y1={Y(t)} y2={Y(t)} stroke="var(--border)" />
              <text x={W - m.r + 5} y={Y(t) + 4} fontSize={10.5} fill="var(--dim)" className="font-num">
                {t.toLocaleString("zh-TW", { maximumFractionDigits: t < 100 ? 1 : 0 })}
              </text>
            </g>
          ))}
          {bandPolys.map((p) => (
            <polygon key={p.key} points={p.points} fill={p.fill} opacity={0.3} />
          ))}
          {river.bands.map((bd, k) => (
            <polyline key={bd.pct} points={ptsOf(bd.line)} fill="none" stroke={BAND_FILL[k]} strokeWidth={1} opacity={0.9} />
          ))}
          {fwd ? (
            <g>
              <rect x={X(lastIdx)} y={m.t} width={X(N - 1) - X(lastIdx)} height={ph} fill="var(--brand)" opacity={0.06} />
              <text
                x={(X(lastIdx) + X(N - 1)) / 2}
                y={m.t + 10}
                textAnchor="middle"
                fontSize={9.5}
                fontWeight={700}
                fill="var(--brand)"
              >
                預估 EPS {fwd.eps.toFixed(2)}
              </text>
              {river.bands.slice(0, 4).map((bd, b) => {
                const a0 = bd.line[lastIdx];
                const a1 = river.bands[b + 1]!.line[lastIdx];
                if (a0 == null || a1 == null) return null;
                return (
                  <polygon
                    key={bd.pct}
                    points={`${X(lastIdx)},${Y(a1)} ${X(N - 1)},${Y(fwd.bands[b + 1]!.price)} ${X(N - 1)},${Y(fwd.bands[b]!.price)} ${X(lastIdx)},${Y(a0)}`}
                    fill={BAND_FILL[b + 1]}
                    opacity={0.18}
                  />
                );
              })}
              {river.bands.map((bd, k) => {
                const l0 = bd.line[lastIdx];
                if (l0 == null) return null;
                const fp = fwd.bands[k]!.price;
                return (
                  <g key={bd.pct}>
                    <line
                      x1={X(lastIdx)}
                      y1={Y(l0)}
                      x2={X(N - 1)}
                      y2={Y(fp)}
                      stroke={BAND_FILL[k]}
                      strokeWidth={1.2}
                      strokeDasharray="3 3"
                    />
                    <text x={W - m.r + 5} y={Y(fp) - 3} fontSize={9.5} fontWeight={700} fill={BAND_FILL[k]} className="font-num">
                      {fmtPrice(fp)}
                    </text>
                  </g>
                );
              })}
            </g>
          ) : (
            river.bands.map((bd, k) => {
              const last = bd.line[lastIdx];
              if (last == null) return null;
              return (
                <text key={bd.pct} x={W - m.r + 5} y={Y(last) - 3} fontSize={9.5} fill={BAND_FILL[k]} className="font-num">
                  {bd.mult}x
                </text>
              );
            })
          )}
          <polyline
            points={river.price.map((v, i) => `${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ")}
            fill="none"
            stroke="var(--text)"
            strokeWidth={1.6}
            strokeLinejoin="round"
          />
          {Array.from({ length: 6 }, (_, s) => Math.floor((s * (n - 1)) / 5)).map((i) => (
            <text key={i} x={X(i)} y={H - 5} fontSize={10.5} textAnchor="middle" fill="var(--dim)" className="font-num">
              {river.dates[i]!.slice(0, 7)}
            </text>
          ))}
          {hover != null && (
            <g pointerEvents="none">
              <line x1={X(hover)} x2={X(hover)} y1={m.t} y2={m.t + ph} stroke="var(--brand)" strokeWidth={1.2} />
              {hover < n && river.price[hover] != null && (
                <circle cx={X(hover)} cy={Y(river.price[hover]!)} r={3.5} fill="var(--brand)" />
              )}
            </g>
          )}
          <rect
            x={m.l}
            y={m.t}
            width={pw}
            height={ph}
            fill="transparent"
            style={{ touchAction: "pan-y", cursor: "crosshair" }}
            onPointerMove={onMove}
            onPointerDown={onMove}
            onPointerLeave={() => setHover(null)}
          />
        </svg>
        {hover != null && (
          <div
            className="font-num pointer-events-none absolute top-1 z-10 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-xs leading-relaxed text-[var(--text)] shadow-lg"
            style={{
              left: `${(X(hover) / W) * 100}%`,
              transform: hover > N / 2 ? "translateX(calc(-100% - 8px))" : "translateX(8px)",
            }}
          >
            {hover >= n && fwd ? (
              <>
                <div className="font-bold text-[var(--brand)]">依預估 EPS {fwd.eps.toFixed(2)} 推算</div>
                {fwd.bands.map((b, j) => (
                  <div key={b.pct}>
                    <span style={{ color: BAND_FILL[j] }}>●</span> {fmtMult(b.mult)}x → {fmtPrice(b.price)}
                  </div>
                ))}
              </>
            ) : (
              <>
                <div className="font-bold">{river.dates[hover]}</div>
                <div>
                  股價 <b>{fmtPrice(river.price[hover]!)}</b>
                </div>
                <div>
                  {label} <b>{river.ratio[hover] != null ? `${river.ratio[hover]!.toFixed(1)} 倍` : "—"}</b>
                </div>
                {river.bands.map((b, j) => (
                  <div key={b.pct}>
                    <span style={{ color: BAND_FILL[j] }}>●</span> {fmtMult(b.mult)}x →{" "}
                    {b.line[hover] != null ? fmtPrice(b.line[hover]!) : "—"}
                  </div>
                ))}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** 未來獲利推算 — forward-EPS block + three-zone ruler with label anti-overlap. */
export function ForwardSection({ fwd }: { fwd: FwdData }) {
  if (fwd.eps == null) {
    return (
      <div>
        <h4 className="text-sm font-bold text-[var(--text)]">未來獲利推算</h4>
        <p className="mt-1 text-sm text-[var(--dim)]">這檔沒有分析師預估，也抓不到營收資料，無法推算未來本益比。</p>
      </div>
    );
  }
  const b = fwd.bands;
  const p = fwd.price;
  const ruler = b && p != null ? { lo: Math.min(b[0]!.price, p) * 0.96, hi: Math.max(b[4]!.price, p) * 1.04 } : null;
  const X = (v: number) => (ruler ? ((v - ruler.lo) / (ruler.hi - ruler.lo)) * 100 : 0);
  const clampLb = (x: number) => Math.max(10, Math.min(90, x));

  // Prevent bottom-axis labels (b[1] and b[3]) from overlapping on narrow ranges
  let lb1 = b && ruler ? clampLb(X(b[1]!.price)) : 30;
  let lb3 = b && ruler ? clampLb(X(b[3]!.price)) : 70;
  if (Math.abs(lb3 - lb1) < 20) {
    const mid = (lb1 + lb3) / 2;
    lb1 = Math.max(10, mid - 11);
    lb3 = Math.min(90, lb1 + 22);
  }

  const word =
    fwd.verdict === "low"
      ? { t: "偏低", cls: "text-[var(--safe)]" }
      : fwd.verdict === "high"
        ? { t: "偏高", cls: "text-[var(--danger)]" }
        : { t: "在合理區間內", cls: "text-[var(--brand)]" };

  return (
    <div>
      <div className="flex items-baseline justify-between">
        <h4 className="text-sm font-bold text-[var(--text)]">未來獲利推算</h4>
        <span className="text-xs text-[var(--dim)]">{fwd.source === "consensus" ? "分析師預估" : "營收推估"}</span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="預估 EPS">{fwd.eps.toFixed(2)}</Stat>
        <Stat label="預估本益比">{fwd.pe_fwd != null ? `${fwd.pe_fwd.toFixed(1)} 倍` : "—"}</Stat>
        <Stat label="近四季 EPS">{fwd.eps_ttm != null ? fwd.eps_ttm.toFixed(2) : "—"}</Stat>
        {fwd.eps_next != null && <Stat label="明年預估 EPS">{fwd.eps_next.toFixed(2)}</Stat>}
      </div>
      {b && p != null && ruler && (
        <>
          <p className="mt-2 text-sm text-[var(--text)]">
            現價 <b className="font-num">{fmtPrice(p)}</b>，以未來獲利算的合理區間是{" "}
            <b className="font-num">
              {fmtPrice(b[1]!.price)} – {fmtPrice(b[3]!.price)}
            </b>
            ，<b className={word.cls}>{word.t}</b>。
          </p>
          <div className="relative mx-1 mt-2 h-[56px]">
            <i
              className="absolute top-5 block h-2.5 rounded-l-md"
              style={{
                left: `${X(b[0]!.price)}%`,
                width: `${Math.max(1, X(b[1]!.price) - X(b[0]!.price))}%`,
                background: "color-mix(in srgb, var(--safe) 45%, transparent)",
              }}
            />
            <i
              className="absolute top-5 block h-2.5"
              style={{
                left: `${X(b[1]!.price)}%`,
                width: `${Math.max(1, X(b[3]!.price) - X(b[1]!.price))}%`,
                background: "color-mix(in srgb, var(--brand) 38%, transparent)",
              }}
            />
            <i
              className="absolute top-5 block h-2.5 rounded-r-md"
              style={{
                left: `${X(b[3]!.price)}%`,
                width: `${Math.max(1, X(b[4]!.price) - X(b[3]!.price))}%`,
                background: "color-mix(in srgb, var(--danger) 42%, transparent)",
              }}
            />
            <i
              className="absolute top-4 block h-[18px] w-1 -translate-x-0.5 rounded bg-[var(--text)]"
              style={{ left: `${X(p)}%`, boxShadow: "0 0 0 2px var(--surface)" }}
            />
            <span
              className="font-num absolute top-0 -translate-x-1/2 rounded bg-[var(--surface)] px-1 text-[11px] font-bold whitespace-nowrap text-[var(--text)]"
              style={{ left: `${clampLb(X(p))}%` }}
            >
              現價 {fmtPrice(p)}
            </span>
            <span
              className="font-num absolute top-[35px] -translate-x-1/2 text-[11px] whitespace-nowrap text-[var(--dim)]"
              style={{ left: `${lb1}%` }}
            >
              {fmtPrice(b[1]!.price)}
            </span>
            <span
              className="font-num absolute top-[35px] -translate-x-1/2 text-[11px] whitespace-nowrap text-[var(--dim)]"
              style={{ left: `${lb3}%` }}
            >
              {fmtPrice(b[3]!.price)}
            </span>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--dim)]">
            <span className="inline-flex items-center">
              <i className="mr-1 inline-block h-2.5 w-2.5 rounded-[2px]" style={{ background: "var(--safe)" }} />
              偏低區（P10–P30）
            </span>
            <span className="inline-flex items-center">
              <i className="mr-1 inline-block h-2.5 w-2.5 rounded-[2px]" style={{ background: "var(--brand)" }} />
              合理區（P30–P70）
            </span>
            <span className="inline-flex items-center">
              <i className="mr-1 inline-block h-2.5 w-2.5 rounded-[2px]" style={{ background: "var(--danger)" }} />
              偏高區（P70–P90）
            </span>
          </div>
        </>
      )}
      <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
        {fwd.note}。合理區間 = 這檔自己近 5 年本益比的 30–70 百分位 ×
        預估 EPS（假設市場仍給它過去的本益比，但用未來的獲利計算）。預估是別人的看法，不是事實，營收推估更粗略；
        <b className="text-[var(--text)]">不改變續抱／出場</b>。
      </p>
    </div>
  );
}

export function ValuationSection({ code }: { code: string }) {
  const q = useQuery({
    queryKey: ["valuation", code],
    queryFn: () => api.diagnoseValuation({ code }),
    refetchInterval: (query) => (query.state.data?.status === "loading" ? 1000 : false),
    retry: false,
  });

  if (q.isPending) return <Skeleton lines={3} />;
  if (q.error) {
    return (
      <Unavailable
        msg={q.error instanceof Error ? q.error.message : "估值資料讀取失敗"}
        onRetry={() => void q.refetch()}
      />
    );
  }
  const v = q.data;
  if (v.status === "loading") {
    const pctDone = v.total > 0 ? Math.round((v.done / v.total) * 100) : 0;
    const part = v.partial ?? null;
    const pendingNum = (x: number | null | undefined) => (x != null ? x.toFixed(2) : "計算中");
    return (
      <div className="space-y-4">
        {part && (
          <div className="grid grid-cols-2 gap-2">
            <Stat label="目前本益比">{pendingNum(part.pe_now)}</Stat>
            <Stat label="目前淨值比">{pendingNum(part.pb_now)}</Stat>
          </div>
        )}
        {part?.fwd && <ForwardSection fwd={part.fwd} />}
        <div>
          <p className="text-sm text-[var(--text)]">
            河流圖計算中{v.total > 0 ? `（${v.done}/${v.total}）` : ""}…{part?.fwd ? "完成後會補上合理價區間。" : ""}
          </p>
          <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-[var(--surface-2)]">
            <div
              className="h-2.5 rounded-full bg-[var(--brand)] transition-all"
              style={{ width: `${Math.max(4, pctDone)}%` }}
            />
          </div>
        </div>
      </div>
    );
  }
  if (v.status === "error" || !v.result) {
    return <Unavailable msg={v.error ?? "估值資料讀取失敗"} onRetry={() => void q.refetch()} />;
  }
  const r = v.result;
  const fwd = r.fwd;
  return (
    <div className="space-y-5">
      {r.supported ? (
        <>
          <ForwardSection fwd={fwd} />
          {r.pe ? (
            <RiverChart
              river={r.pe}
              label="本益比"
              unit="EPS"
              fwd={fwd.eps != null && fwd.bands ? { eps: fwd.eps, bands: fwd.bands } : null}
            />
          ) : (
            <Unavailable msg="本益比歷史序列不足" onRetry={() => void q.refetch()} />
          )}
          {r.pb ? (
            <RiverChart river={r.pb} label="股價淨值比" unit="每股淨值" />
          ) : (
            <Unavailable msg="淨值比歷史序列不足" onRetry={() => void q.refetch()} />
          )}
          <p className="text-xs leading-relaxed text-[var(--dim)]">
            河流圖 = 把這檔自己近 5 年的本益比（或淨值比）排序，取 10/30/50/70/90
            百分位當倍數，乘上當時每股盈餘（淨值）畫出帶狀區間。股價在下層 = 相對自己的歷史偏便宜，在上層 = 偏貴。
            <b className="text-[var(--text)]">這只是背景參考，不會改變續抱／出場狀態</b>
            ；景氣循環股在獲利高點時本益比最低，反而是風險；EPS 以最近四季推算，公布財報時會跳階。
          </p>
        </>
      ) : (
        <>
          <div>
            <div className="grid grid-cols-3 gap-2">
              <Stat label="目前本益比">{r.pe_now != null ? r.pe_now.toFixed(2) : "—"}</Stat>
              <Stat label="目前淨值比">{r.pb_now != null ? r.pb_now.toFixed(2) : "—"}</Stat>
              <Stat label="殖利率">{r.yield_now != null ? `${r.yield_now.toFixed(2)}%` : "—"}</Stat>
            </div>
            <p className="mt-2 text-xs text-[var(--dim)]">上櫃股沒有近 5 年逐日本益比序列可還原每股盈餘，只顯示目前值。</p>
          </div>
          <ForwardSection fwd={fwd} />
        </>
      )}
    </div>
  );
}
