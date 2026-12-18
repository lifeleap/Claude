// Shared formatting helpers, prewarm runner, and reusable UI primitives.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { api } from "./api";

// ---------------------------------------------------------------- formatting helpers

export const fmtPrice = (x: number) =>
  x.toLocaleString("zh-TW", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
export const fmtPct = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;
export const fmtPct0 = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(0)}%`;
export const fmtLots = (shares: number) => Math.round(shares / 1000).toLocaleString("zh-TW");
export const fmtInt = (x: number) => Math.round(x).toLocaleString("zh-TW");
export const fmtMoney = (x: number) => Math.round(x).toLocaleString("zh-TW");
export const fmtSigned = (x: number) => `${x > 0 ? "+" : ""}${Math.round(x).toLocaleString("zh-TW")}`;
export const fmtTime = (iso: string) =>
  new Date(iso).toLocaleString("zh-TW", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

/** Format MOPS monthly revenue (stored in 千元) as 億 with thousand separators so large figures stay on one line. */
export function fmtRevYi(revInThousands: number): string {
  const yi = revInThousands / 100_000;
  const maxFrac = Math.abs(yi) >= 1000 ? 0 : Math.abs(yi) >= 100 ? 1 : 2;
  const minFrac = Math.abs(yi) >= 1000 ? 0 : Math.abs(yi) >= 100 ? 1 : 2;
  return `${yi.toLocaleString("zh-TW", { minimumFractionDigits: minFrac, maximumFractionDigits: maxFrac })} 億`;
}

export const todayIso = () => {
  const t = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" }));
  const p = (x: number) => String(x).padStart(2, "0");
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
};

export function calcTotalReturnPct(totalPnl: number, totalCost: number): number | null {
  if (!(totalCost > 0)) return null;
  return totalPnl / totalCost;
}

/** Pure-frontend position sizing hint based on account capital, risk %, entry price, and stop price. */
export function calcRiskLots(
  capital: number,
  riskRate: number,
  entryPrice: number,
  stopPrice: number,
): number | null {
  if (!(capital > 0) || !(riskRate > 0) || !(entryPrice > 0) || !(stopPrice > 0)) return null;
  const perShareRisk = entryPrice - stopPrice;
  if (!(perShareRisk > 0)) return null;
  const riskBudget = capital * riskRate;
  const lots = riskBudget / (perShareRisk * 1000);
  if (!Number.isFinite(lots) || lots <= 0) return null;
  return lots >= 10 ? Math.floor(lots) : Math.floor(lots * 10) / 10;
}

export function sparkDirection(data: number[]): "up" | "down" | "flat" {
  if (data.length < 2) return "flat";
  const first = data[0]!;
  const last = data[data.length - 1]!;
  if (last > first) return "up";
  if (last < first) return "down";
  return "flat";
}

/** Estimate 1-day percentage change from the last two points of a sparkline array. */
export function sparkLastDayChange(data: number[]): number | null {
  if (data.length < 2) return null;
  const prev = data[data.length - 2]!;
  const last = data[data.length - 1]!;
  if (!(prev > 0)) return null;
  return (last - prev) / prev;
}

export const pnlTone = (x: number) => (x > 0 ? "text-[var(--up)]" : x < 0 ? "text-[var(--down)]" : "text-[var(--dim)]");

// ---------------------------------------------------------------- resumable prewarm singleton

let prewarmLoop: Promise<void> | null = null;

/** Keep calling the resumable prewarm (≈50 s per call) until it reports
 * complete, so the diagnosis cache fills in without one giant request. */
export function runPrewarm(): Promise<void> {
  if (prewarmLoop) return prewarmLoop;
  prewarmLoop = (async () => {
    try {
      let best = Number.POSITIVE_INFINITY;
      let stalls = 0;
      for (let i = 0; i < 20; i++) {
        const r = await api.prewarmCache({});
        if (r.complete) break;
        if (r.busy) {
          await new Promise((res) => setTimeout(res, 5000));
          continue;
        }
        if (r.remaining >= best) stalls++;
        else stalls = 0;
        best = Math.min(best, r.remaining);
        if (stalls >= 2) break;
      }
    } catch {
      // best effort — the next open of the app resumes it
    } finally {
      prewarmLoop = null;
    }
  })();
  return prewarmLoop;
}

// ---------------------------------------------------------------- shared styles & small blocks

export const cardCls = "rounded-[var(--radius)] border border-[var(--border)] bg-[var(--surface)] p-4";
export const statBoxCls = "min-w-0 overflow-hidden rounded-lg bg-[var(--surface-2)] px-2.5 py-2";
export const inputCls =
  "font-num w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)] focus:border-[var(--brand)] focus:outline-none";
export const labelCls = "block text-xs font-bold text-[var(--dim)] mb-1";

export function Sparkline({
  data,
  up,
  direction,
  width = 88,
  height = 28,
}: {
  data: number[];
  up?: boolean;
  direction?: "up" | "down" | "flat";
  width?: number;
  height?: number;
}) {
  if (data.length < 2) return null;
  const pad = 2;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const range = max - min || 1;
  const pts = data
    .map(
      (v, i) =>
        `${((i / (data.length - 1)) * (width - pad * 2) + pad).toFixed(1)},${(
          height - pad - ((v - min) / range) * (height - pad * 2)
        ).toFixed(1)}`,
    )
    .join(" ");
  const dir = direction ?? (up === undefined ? sparkDirection(data) : up ? "up" : "down");
  const stroke = dir === "up" ? "var(--up)" : dir === "down" ? "var(--down)" : "var(--dim)";
  return (
    <svg width={width} height={height} aria-hidden="true" className="shrink-0">
      <polyline points={pts} fill="none" stroke={stroke} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="space-y-2.5" aria-label="載入中">
      {Array.from({ length: lines }).map((_, i) => (
        <div
          key={i}
          className="h-4 animate-pulse rounded bg-[var(--surface-2)]"
          style={{ width: `${Math.max(42, 94 - i * 10)}%` }}
        />
      ))}
    </div>
  );
}

export function Unavailable({ msg, onRetry }: { msg?: string | null; onRetry: () => void }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2.5">
      <span className="text-sm text-[var(--dim)]">資料尚未取得{msg ? `：${msg}` : ""}</span>
      <button
        type="button"
        onClick={onRetry}
        className="shrink-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-xs font-bold text-[var(--text)] hover:border-[var(--brand)]"
      >
        重試
      </button>
    </div>
  );
}

export function Stat({
  label,
  children,
  tone,
  nowrap = false,
}: {
  label: string;
  children: ReactNode;
  tone?: string;
  nowrap?: boolean;
}) {
  return (
    <div className={statBoxCls}>
      <p className="truncate text-[11px] leading-4 text-[var(--dim)]">{label}</p>
      <p
        className={`font-num mt-0.5 text-[15px] leading-6 font-bold tracking-tight ${nowrap ? "whitespace-nowrap" : ""} ${
          tone ?? "text-[var(--text)]"
        }`}
      >
        {children}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- StatusBadge

export type BadgeTone = "safe" | "danger" | "warn" | "brand" | "neutral" | "up";

export function StatusBadge({
  tone,
  children,
  size = "sm",
}: {
  tone: BadgeTone;
  children: ReactNode;
  size?: "sm" | "md";
}) {
  const toneStyles: Record<BadgeTone, string> = {
    safe: "bg-[var(--safe-bg)] text-[var(--safe)] border border-[var(--safe-border)]",
    danger: "bg-[var(--danger)] text-white border border-transparent",
    warn: "bg-[var(--warn-bg)] text-[var(--warn)] border border-[var(--warn-border)]",
    brand: "bg-[var(--brand-bg)] text-[var(--brand)] border border-[var(--brand-border)]",
    neutral: "bg-[var(--surface-2)] text-[var(--dim)] border border-transparent",
    up: "bg-[var(--up)] text-white border border-transparent",
  };
  const sizeStyles = size === "md" ? "px-2.5 py-1 text-sm font-black" : "px-2 py-0.5 text-xs font-bold";
  return (
    <span className={`inline-flex items-center gap-1 rounded-md whitespace-nowrap ${sizeStyles} ${toneStyles[tone]}`}>
      {children}
    </span>
  );
}

export function HoldingStatusBadge({ status, size = "sm" }: { status: string; size?: "sm" | "md" }) {
  if (status === "出場") {
    return (
      <StatusBadge tone="danger" size={size}>
        <span aria-hidden="true">⚠</span>
        出場
      </StatusBadge>
    );
  }
  if (status === "續抱") {
    return (
      <StatusBadge tone="safe" size={size}>
        <span aria-hidden="true">✓</span>
        續抱
      </StatusBadge>
    );
  }
  return (
    <StatusBadge tone="neutral" size={size}>
      {status}
    </StatusBadge>
  );
}

// ---------------------------------------------------------------- SegmentedControl

export function SegmentedControl<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  size = "md",
}: {
  items: readonly { key: T; label: string; count?: number; dot?: boolean }[];
  value: T;
  onChange: (key: T) => void;
  ariaLabel: string;
  size?: "sm" | "md";
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="flex items-center gap-1 rounded-xl bg-[var(--surface-2)] p-1"
    >
      {items.map((item) => {
        const active = value === item.key;
        return (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(item.key)}
            className={`relative flex min-w-0 flex-1 items-center justify-center gap-1 rounded-lg font-bold whitespace-nowrap transition-colors ${
              size === "sm" ? "min-h-8 px-2 py-1 text-xs" : "min-h-10 px-3 py-1.5 text-sm"
            } ${
              active
                ? "bg-[var(--surface)] text-[var(--text)] shadow-sm"
                : "text-[var(--dim)] hover:text-[var(--text)]"
            }`}
          >
            <span className="truncate">{item.label}</span>
            {item.count != null && (
              <span
                className={`font-num text-[11px] ${active ? "text-[var(--brand)]" : "text-[var(--dim)]"}`}
              >
                {item.count}
              </span>
            )}
            {item.dot && (
              <span
                className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--danger)]"
                aria-label="有新訊號"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- UnderlineTabs

export function UnderlineTabs<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
}: {
  items: readonly { key: T; label: string }[];
  value: T;
  onChange: (key: T) => void;
  ariaLabel: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className="no-scrollbar flex overflow-x-auto border-b border-[var(--border)]"
    >
      {items.map((item) => {
        const active = value === item.key;
        return (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(item.key)}
            className={`relative flex min-h-11 min-w-0 flex-1 items-center justify-center border-b-2 px-2 py-2.5 text-sm font-bold whitespace-nowrap transition-colors ${
              active
                ? "border-[var(--brand)] text-[var(--brand)]"
                : "border-transparent text-[var(--dim)] hover:text-[var(--text)]"
            }`}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- ModalSheet (Modal on desktop / Bottom Sheet on mobile)

export function ModalSheet({
  open,
  title,
  subtitle,
  onClose,
  footer,
  children,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 backdrop-blur-[1px] sm:items-center sm:p-4"
      onClick={onClose}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[85dvh] w-full flex-col rounded-t-2xl border border-[var(--border)] bg-[var(--surface)] shadow-xl sm:max-w-md sm:rounded-2xl"
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--border)] px-4 py-3.5">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-black text-[var(--text)]">
              {title}
            </h2>
            {subtitle && <p className="mt-0.5 text-xs text-[var(--dim)]">{subtitle}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="關閉"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] text-base font-bold text-[var(--dim)] hover:text-[var(--text)]"
          >
            ✕
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">{children}</div>

        {footer && (
          <div
            className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] px-4 pt-3"
            style={{ paddingBottom: "max(0.875rem, env(safe-area-inset-bottom, 0px))" }}
          >
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- ActionMenu (⋯ popover)

export interface ActionMenuItem {
  key: string;
  label: string;
  danger?: boolean;
  onSelect: () => void;
}

export function ActionMenu({
  items,
  ariaLabel = "更多操作",
}: {
  items: ActionMenuItem[];
  ariaLabel?: string;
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
    <div ref={ref} className="relative" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className="flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--surface-2)] text-base font-bold text-[var(--text)] hover:border-[var(--brand)]"
      >
        ⋯
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 bottom-full z-30 mb-1.5 min-w-[132px] overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--surface)] py-1 shadow-lg"
        >
          {items.map((item, idx) => (
            <button
              key={item.key}
              type="button"
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation();
                setOpen(false);
                item.onSelect();
              }}
              className={`flex min-h-10 w-full items-center px-3.5 py-2 text-left text-sm font-bold transition-colors hover:bg-[var(--surface-2)] ${
                item.danger
                  ? "border-t border-[var(--border)] text-[var(--danger)]"
                  : idx > 0 && items[idx - 1]?.danger
                    ? "border-t border-[var(--border)] text-[var(--text)]"
                    : "text-[var(--text)]"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- ToastBanner

export interface ToastNotice {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

export function ToastBanner({
  toast,
  onDismiss,
}: {
  toast: ToastNotice | null;
  onDismiss: () => void;
}) {
  if (!toast) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-4 z-40 mx-auto max-w-md sm:bottom-6"
      style={{ bottom: "calc(4.75rem + env(safe-area-inset-bottom, 0px))" }}
    >
      <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border)] bg-[var(--text)] px-4 py-3 text-sm text-[var(--bg)] shadow-xl">
        <span className="min-w-0 font-medium">{toast.message}</span>
        <div className="flex shrink-0 items-center gap-2">
          {toast.actionLabel && toast.onAction && (
            <button
              type="button"
              onClick={() => {
                toast.onAction?.();
                onDismiss();
              }}
              className="rounded-lg bg-[var(--brand)] px-2.5 py-1 text-xs font-bold text-white"
            >
              {toast.actionLabel}
            </button>
          )}
          <button
            type="button"
            onClick={onDismiss}
            aria-label="關閉提示"
            className="flex h-7 w-7 items-center justify-center rounded text-xs opacity-80 hover:opacity-100"
          >
            ✕
          </button>
        </div>
      </div>
    </div>
  );
}
