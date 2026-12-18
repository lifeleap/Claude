import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { api, ApiResponse } from "../api";
import { fmtInt, fmtPct, fmtPrice, pnlTone } from "../lib";

export type KBar = ApiResponse<typeof api, "diagnose">["kline"][number];

const MA5_COLOR = "#e08a00"; // 橘
const MA20_COLOR = "var(--up)"; // 紅
const MA60_COLOR = "#9a5b13"; // 棕

export function CandleChart({
  bars,
  cost,
  stop,
}: {
  bars: KBar[];
  cost: number | null;
  stop: number;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setHoverIdx(null);
  }, [bars]);

  useEffect(() => {
    if (hoverIdx == null) return;
    const onDocDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setHoverIdx(null);
      }
    };
    document.addEventListener("pointerdown", onDocDown);
    return () => document.removeEventListener("pointerdown", onDocDown);
  }, [hoverIdx]);

  if (bars.length === 0) return null;

  const W = 420;
  const H = 248;
  const PAD_L = 4;
  const PAD_R = 66;
  const PAD_T = 10;
  const PAD_B = 18;
  const VH = 38;
  const GAP = 8;
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B - VH - GAP;

  let lo = Math.min(...bars.map((b) => b.l), stop);
  let hi = Math.max(...bars.map((b) => b.h), stop);
  if (cost !== null) {
    lo = Math.min(lo, cost);
    hi = Math.max(hi, cost);
  }
  const padY = (hi - lo) * 0.07 || 1;
  lo -= padY;
  hi += padY;

  const y = (v: number) => PAD_T + ((hi - v) / (hi - lo)) * plotH;
  const step = plotW / bars.length;
  const bw = Math.max(1.2, Math.min(8, step * 0.64));
  const cxOf = (i: number) => PAD_L + i * step + step / 2;
  const maxV = Math.max(...bars.map((b) => b.v), 1);

  const maPath = (key: "ma5" | "ma20" | "ma60") => {
    const segs: string[] = [];
    let cur: string[] = [];
    bars.forEach((b, i) => {
      const v = b[key];
      if (v === null) {
        if (cur.length) segs.push(cur.join(" "));
        cur = [];
      } else {
        cur.push(`${cxOf(i).toFixed(1)},${y(v).toFixed(1)}`);
      }
    });
    if (cur.length) segs.push(cur.join(" "));
    return segs;
  };

  // Anti-overlap y positions for right-axis Stop & Cost pill labels
  const rawStopY = Math.max(PAD_T + 7, Math.min(PAD_T + plotH - 7, y(stop)));
  const rawCostY = cost !== null ? Math.max(PAD_T + 7, Math.min(PAD_T + plotH - 7, y(cost))) : null;
  let stopLabelY = rawStopY;
  let costLabelY = rawCostY;
  if (costLabelY !== null && Math.abs(stopLabelY - costLabelY) < 15) {
    const mid = (stopLabelY + costLabelY) / 2;
    if (stopLabelY <= costLabelY) {
      stopLabelY = Math.max(PAD_T + 7, mid - 8);
      costLabelY = Math.min(PAD_T + plotH - 7, stopLabelY + 16);
    } else {
      costLabelY = Math.max(PAD_T + 7, mid - 8);
      stopLabelY = Math.min(PAD_T + plotH - 7, costLabelY + 16);
    }
  }

  const activeIdx = hoverIdx != null && hoverIdx < bars.length ? hoverIdx : bars.length - 1;
  const activeBar = bars[activeIdx]!;
  const prevBar = activeIdx > 0 ? bars[activeIdx - 1]! : null;
  const chgPct =
    prevBar && prevBar.c > 0
      ? (activeBar.c - prevBar.c) / prevBar.c
      : activeBar.o > 0
        ? (activeBar.c - activeBar.o) / activeBar.o
        : 0;

  const updatePointer = (e: ReactPointerEvent<SVGRectElement>) => {
    const svg = e.currentTarget.ownerSVGElement;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const k = W / rect.width;
    const relX = (e.clientX - rect.left) * k - PAD_L;
    const idx = Math.min(bars.length - 1, Math.max(0, Math.floor(relX / step)));
    setHoverIdx(idx);
  };

  const midPrice = (hi + lo) / 2;
  const dateTicks = [0, Math.floor((bars.length - 1) / 2), bars.length - 1].filter(
    (idx, pos, arr) => idx >= 0 && arr.indexOf(idx) === pos,
  );

  return (
    <div ref={wrapRef} className="space-y-2">
      {/* Live single-day OHLCV & MA readout */}
      <div className="rounded-lg bg-[var(--surface-2)] px-3 py-2 text-xs">
        <div className="font-num flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
          <span className="font-bold text-[var(--text)]">{activeBar.d}</span>
          <span className={`font-bold ${pnlTone(chgPct)}`}>{fmtPct(chgPct)}</span>
          <span className="text-[var(--dim)]">
            開 <b className="text-[var(--text)]">{fmtPrice(activeBar.o)}</b>
          </span>
          <span className="text-[var(--dim)]">
            高 <b className="text-[var(--text)]">{fmtPrice(activeBar.h)}</b>
          </span>
          <span className="text-[var(--dim)]">
            低 <b className="text-[var(--text)]">{fmtPrice(activeBar.l)}</b>
          </span>
          <span className="text-[var(--dim)]">
            收 <b className="text-[var(--text)]">{fmtPrice(activeBar.c)}</b>
          </span>
          <span className="text-[var(--dim)]">
            量 <b className="text-[var(--text)]">{fmtInt(Math.round(activeBar.v / 1000))}</b> 張
          </span>
        </div>
        <div className="font-num mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--dim)]">
          <span className="inline-flex items-center gap-1">
            <i className="inline-block h-2 w-2 rounded-full" style={{ background: MA5_COLOR }} />
            MA5 {activeBar.ma5 != null ? fmtPrice(activeBar.ma5) : "—"}
          </span>
          <span className="inline-flex items-center gap-1">
            <i className="inline-block h-2 w-2 rounded-full" style={{ background: MA20_COLOR }} />
            MA20 {activeBar.ma20 != null ? fmtPrice(activeBar.ma20) : "—"}
          </span>
          <span className="inline-flex items-center gap-1">
            <i className="inline-block h-2 w-2 rounded-full" style={{ background: MA60_COLOR }} />
            MA60 {activeBar.ma60 != null ? fmtPrice(activeBar.ma60) : "—"}
          </span>
          {hoverIdx == null && <span className="ml-auto text-[10px] opacity-75">點擊或滑動查價</span>}
        </div>
      </div>

      {/* SVG K-line + Volume + Right-axis labels */}
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full select-none"
        role="img"
        aria-label="互動 K 線圖"
      >
        {/* Subtle horizontal reference grid */}
        {[hi - padY, midPrice, lo + padY].map((val, idx) => (
          <g key={idx}>
            <line
              x1={PAD_L}
              x2={PAD_L + plotW}
              y1={y(val)}
              y2={y(val)}
              stroke="var(--border)"
              strokeWidth={0.75}
              strokeDasharray="2 3"
            />
            <text
              x={PAD_L + plotW + 4}
              y={y(val) + 3}
              fontSize={9}
              fill="var(--dim)"
              className="font-num"
            >
              {fmtPrice(val)}
            </text>
          </g>
        ))}

        {/* Candles + Volume */}
        {bars.map((b, i) => {
          const cx = cxOf(i);
          const up = b.c >= b.o;
          const color = up ? "var(--up)" : "var(--down)";
          const isHovered = hoverIdx === i;
          return (
            <g key={b.d} opacity={hoverIdx != null && !isHovered ? 0.72 : 1}>
              <line x1={cx} x2={cx} y1={y(b.h)} y2={y(b.l)} stroke={color} strokeWidth={1} />
              <rect
                x={cx - bw / 2}
                y={y(Math.max(b.o, b.c))}
                width={bw}
                height={Math.max(1.2, Math.abs(y(b.o) - y(b.c)))}
                fill={color}
              />
              <rect
                x={cx - bw / 2}
                y={PAD_T + plotH + GAP + (VH - (b.v / maxV) * VH)}
                width={bw}
                height={Math.max(0.8, (b.v / maxV) * VH)}
                fill={color}
                opacity={isHovered ? 0.9 : 0.45}
              />
            </g>
          );
        })}

        {/* Moving averages */}
        {maPath("ma5").map((pts, i) => (
          <polyline key={`a${i}`} points={pts} fill="none" stroke={MA5_COLOR} strokeWidth={1.1} />
        ))}
        {maPath("ma20").map((pts, i) => (
          <polyline key={`b${i}`} points={pts} fill="none" stroke={MA20_COLOR} strokeWidth={1.2} />
        ))}
        {maPath("ma60").map((pts, i) => (
          <polyline key={`c${i}`} points={pts} fill="none" stroke={MA60_COLOR} strokeWidth={1.1} />
        ))}

        {/* Cost line + docked right-axis pill */}
        {cost !== null && costLabelY !== null && (
          <g>
            <line
              x1={PAD_L}
              x2={PAD_L + plotW}
              y1={y(cost)}
              y2={y(cost)}
              stroke="var(--dim)"
              strokeWidth={1}
              strokeDasharray="4 3"
            />
            <rect
              x={PAD_L + plotW + 2}
              y={costLabelY - 6.5}
              width={PAD_R - 4}
              height={13}
              rx={3}
              fill="var(--surface-2)"
              stroke="var(--border)"
              strokeWidth={0.75}
            />
            <text
              x={PAD_L + plotW + 5}
              y={costLabelY + 3}
              fontSize={8.5}
              fontWeight={700}
              fill="var(--text)"
              className="font-num"
            >
              成本 {fmtPrice(cost)}
            </text>
          </g>
        )}

        {/* Defense stop line + docked right-axis pill */}
        <g>
          <line
            x1={PAD_L}
            x2={PAD_L + plotW}
            y1={y(stop)}
            y2={y(stop)}
            stroke="var(--safe)"
            strokeWidth={1.2}
            strokeDasharray="4 3"
          />
          <rect
            x={PAD_L + plotW + 2}
            y={stopLabelY - 6.5}
            width={PAD_R - 4}
            height={13}
            rx={3}
            fill="var(--safe)"
          />
          <text
            x={PAD_L + plotW + 5}
            y={stopLabelY + 3}
            fontSize={8.5}
            fontWeight={700}
            fill="#ffffff"
            className="font-num"
          >
            防 {fmtPrice(stop)}
          </text>
        </g>

        {/* Crosshair */}
        {hoverIdx != null && (
          <g pointerEvents="none">
            <line
              x1={cxOf(hoverIdx)}
              x2={cxOf(hoverIdx)}
              y1={PAD_T}
              y2={PAD_T + plotH + GAP + VH}
              stroke="var(--brand)"
              strokeWidth={1}
              strokeDasharray="3 2"
            />
            <line
              x1={PAD_L}
              x2={PAD_L + plotW}
              y1={y(activeBar.c)}
              y2={y(activeBar.c)}
              stroke="var(--brand)"
              strokeWidth={0.8}
              strokeDasharray="3 2"
              opacity={0.7}
            />
            <circle cx={cxOf(hoverIdx)} cy={y(activeBar.c)} r={3} fill="var(--brand)" />
          </g>
        )}

        {/* X-axis date ticks */}
        {dateTicks.map((idx) => (
          <text
            key={idx}
            x={cxOf(idx)}
            y={H - 4}
            fontSize={9}
            textAnchor={idx === 0 ? "start" : idx === bars.length - 1 ? "end" : "middle"}
            fill="var(--dim)"
            className="font-num"
          >
            {bars[idx]!.d.slice(2)}
          </text>
        ))}

        {/* Interactive hit overlay with pan-y so vertical page scrolling never jams */}
        <rect
          x={PAD_L}
          y={PAD_T}
          width={plotW}
          height={plotH + GAP + VH}
          fill="transparent"
          style={{ touchAction: "pan-y", cursor: "crosshair" }}
          onPointerMove={updatePointer}
          onPointerDown={updatePointer}
          onPointerLeave={() => setHoverIdx(null)}
        />
      </svg>
    </div>
  );
}
