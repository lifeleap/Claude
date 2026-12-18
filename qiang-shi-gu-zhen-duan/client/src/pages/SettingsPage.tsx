import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../../server/src/actions";
import { api, type ApiResponse } from "../api";
import { cardCls, fmtMoney, ModalSheet, Skeleton, StatusBadge, todayIso, Unavailable } from "../lib";

const FIELDS = actionFields<typeof Actions>();

type Account = ApiResponse<typeof api, "getSettings">["accounts"][number];

interface BackupPreview {
  rawJson: string;
  holdingsCount: number;
  accountsCount: number;
  favoritesCount: number;
  watchCount: number;
  exported: string | null;
}

function parseBackupPreview(rawJson: string): { preview?: BackupPreview; error?: string } {
  let bundle: Record<string, unknown>;
  try {
    bundle = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    return { error: "這不是有效的 JSON 格式，請確認檔案或貼上的文字完整。" };
  }
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
    return { error: "備份檔格式不正確。" };
  }
  if (bundle["app"] !== "tw-stock-diagnosis") {
    return { error: "這不是本應用的備份檔（缺少 app: tw-stock-diagnosis 標記）。" };
  }
  if (Number(bundle["version"] ?? 0) > 1) {
    return { error: "這份備份來自較新的版本，目前無法還原。" };
  }
  const holdings = bundle["holdings"];
  const accounts = bundle["accounts"];
  if (!Array.isArray(holdings) || !Array.isArray(accounts) || accounts.length === 0) {
    return { error: "備份檔內容不完整（缺少持股或帳戶陣列）。" };
  }
  const favs = Array.isArray(bundle["favorites"]) ? bundle["favorites"].length : 0;
  const watchObj = bundle["watch_exits"];
  const watchCount =
    watchObj && typeof watchObj === "object" && !Array.isArray(watchObj)
      ? Object.keys(watchObj as Record<string, unknown>).length
      : 0;
  const exported = typeof bundle["exported"] === "string" ? bundle["exported"] : null;
  return {
    preview: {
      rawJson,
      holdingsCount: holdings.length,
      accountsCount: Math.min(4, accounts.length),
      favoritesCount: favs,
      watchCount,
      exported,
    },
  };
}

export function SettingsPage({ onBack }: { onBack?: () => void }) {
  const queryClient = useQueryClient();
  const settings = useQuery({ queryKey: ["settings"], queryFn: () => api.getSettings({}) });
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [riskPct, setRiskPct] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [importText, setImportText] = useState("");
  const [preview, setPreview] = useState<BackupPreview | null>(null);

  useEffect(() => {
    if (settings.data) {
      setAccounts(settings.data.accounts.map((a) => ({ ...a })));
      setRiskPct(String(Number((settings.data.risk_per_trade * 100).toFixed(2))));
    }
  }, [settings.data]);

  const isAccountsDirty = useMemo(() => {
    if (!settings.data) return false;
    return JSON.stringify(accounts) !== JSON.stringify(settings.data.accounts);
  }, [accounts, settings.data]);

  const isRiskDirty = useMemo(() => {
    if (!settings.data) return false;
    return Math.abs(Number(riskPct) - settings.data.risk_per_trade * 100) > 0.001;
  }, [riskPct, settings.data]);

  const totalCapital = useMemo(() => accounts.reduce((sum, a) => sum + (a.capital || 0), 0), [accounts]);
  const riskNum = Number(riskPct);
  const riskValid = Number.isFinite(riskNum) && riskNum >= 0.1 && riskNum <= 5;
  const sampleCapital = totalCapital > 0 ? totalCapital : 1_000_000;
  const riskDollarLimit = riskValid ? Math.round(sampleCapital * (riskNum / 100)) : null;

  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["settings"] });
    void queryClient.invalidateQueries({ queryKey: ["portfolio"] });
    void queryClient.invalidateQueries({ queryKey: ["favorites"] });
    void queryClient.invalidateQueries({ queryKey: ["watch"] });
  };

  const saveAccountsMut = useMutation({
    mutationFn: async () =>
      await api.saveAccounts({ accounts: accounts.map((a) => ({ id: a.id, name: a.name, capital: a.capital })) }),
    onSuccess: () => {
      setMsg("帳戶設定已儲存");
      setErr(null);
      invalidateAll();
    },
    onError: (e) => setErr(e instanceof Error ? e.message : "儲存失敗"),
  });

  const saveRiskMut = useMutation({
    mutationFn: async () => await api.saveRisk({ risk: Number(riskPct) / 100 }),
    onSuccess: () => {
      setMsg("單筆風險已儲存");
      setErr(null);
      invalidateAll();
    },
    onError: (e) => setErr(e instanceof Error ? e.message : "儲存失敗"),
  });

  const exportMut = useMutation({
    mutationFn: async () => await api.exportBackup({}),
    onSuccess: (data) => {
      const blob = new Blob([data.json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `twstock-backup-${todayIso()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setMsg("備份檔已匯出");
      setErr(null);
    },
    onError: (e) => setErr(e instanceof Error ? e.message : "匯出失敗"),
  });

  const importMut = useMutation({
    mutationFn: async (json: string) => await api.importBackup({ json }),
    onSuccess: (r) => {
      setMsg(`已還原：${r.holdings} 筆持股、${r.accounts} 個帳戶、${r.favorites} 檔自選`);
      setErr(null);
      setImportText("");
      setPreview(null);
      invalidateAll();
    },
    onError: (e) => {
      setPreview(null);
      setErr(e instanceof Error ? e.message : "匯入失敗");
    },
  });

  const openImportPreview = (raw: string) => {
    setMsg(null);
    const parsed = parseBackupPreview(raw);
    if (parsed.error || !parsed.preview) {
      setErr(parsed.error ?? "備份格式錯誤");
      return;
    }
    setErr(null);
    setPreview(parsed.preview);
  };

  if (settings.isPending) {
    return (
      <div className={cardCls}>
        <Skeleton lines={5} />
      </div>
    );
  }
  if (settings.error) return <Unavailable msg="設定載入失敗" onRetry={() => void settings.refetch()} />;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              className="inline-flex min-h-9 items-center gap-1 rounded-lg bg-[var(--surface-2)] px-3 py-1.5 text-xs font-bold text-[var(--text)] hover:text-[var(--brand)]"
            >
              ← 返回
            </button>
          )}
          <h2 className="text-lg font-black text-[var(--text)]">設定與備份</h2>
        </div>
      </div>

      {msg && (
        <div className="rounded-lg border border-[var(--safe-border)] bg-[var(--safe-bg)] px-3.5 py-2.5 text-sm font-medium text-[var(--safe)]">
          ✓ {msg}
        </div>
      )}
      {err && (
        <div className="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-bg)] px-3.5 py-2.5 text-sm font-medium text-[var(--danger)]">
          {err}
        </div>
      )}

      {/* Accounts Section */}
      <section className={cardCls}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-black text-[var(--text)]">帳戶管理（1–4 個）</h3>
          {isAccountsDirty && <StatusBadge tone="warn">有未儲存變更</StatusBadge>}
        </div>

        <div className="mt-3 grid grid-cols-[1fr_8.5rem_auto] gap-2 px-0.5 text-[11px] font-bold text-[var(--dim)]">
          <span>帳戶名稱</span>
          <span>投入資金（元）</span>
          <span className="w-12 text-center">操作</span>
        </div>

        <div className="mt-1.5 space-y-2">
          {accounts.map((a, i) => (
            <div key={a.id} className="grid grid-cols-[1fr_8.5rem_auto] items-center gap-2">
              <input
                value={a.name}
                maxLength={12}
                onChange={(e) => setAccounts(accounts.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))}
                aria-label={`帳戶 ${i + 1} 名稱`}
                className="min-w-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)] focus:border-[var(--brand)] focus:outline-none"
              />
              <input
                type="number"
                inputMode="numeric"
                value={a.capital || ""}
                onChange={(e) =>
                  setAccounts(
                    accounts.map((x, j) => (j === i ? { ...x, capital: Number(e.target.value) || 0 } : x)),
                  )
                }
                placeholder="可留空"
                aria-label={`帳戶 ${i + 1} 資金`}
                className="font-num min-w-0 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 text-base text-[var(--text)] focus:border-[var(--brand)] focus:outline-none"
              />
              <button
                type="button"
                disabled={accounts.length <= 1}
                onClick={() => setAccounts(accounts.filter((_, j) => j !== i))}
                className="min-h-11 w-12 shrink-0 rounded-lg bg-[var(--surface-2)] text-xs font-bold text-[var(--text)] disabled:opacity-40"
              >
                移除
              </button>
            </div>
          ))}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={accounts.length >= 4}
            onClick={() =>
              setAccounts([
                ...accounts,
                { id: `a${Date.now().toString(36).slice(-4)}`, name: `帳戶 ${accounts.length + 1}`, capital: 0 },
              ])
            }
            className="min-h-10 rounded-lg bg-[var(--surface-2)] px-4 py-2 text-sm font-bold text-[var(--text)] disabled:opacity-40"
          >
            ＋ 新增帳戶
          </button>
          <button
            type="button"
            disabled={saveAccountsMut.isPending}
            onClick={() => saveAccountsMut.mutate()}
            className={`min-h-10 rounded-lg px-4 py-2 text-sm font-bold text-white disabled:opacity-50 ${
              isAccountsDirty
                ? "bg-[var(--brand)] ring-2 ring-[var(--brand)]/30 hover:bg-[var(--brand-hover)]"
                : "bg-[var(--brand)] hover:bg-[var(--brand-hover)]"
            }`}
          >
            {saveAccountsMut.isPending ? "儲存中…" : "儲存帳戶"}
          </button>
        </div>
        <p className="mt-2 text-xs text-[var(--dim)]">
          移除帳戶時，它的持股會自動移到第一個帳戶。資金留空或 0 時不計算佔資金 % 與建議張數。
        </p>
      </section>

      {/* Single-trade Risk Section */}
      <section className={cardCls}>
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-black text-[var(--text)]">單筆風險上限</h3>
          {isRiskDirty && <StatusBadge tone="warn">未儲存</StatusBadge>}
        </div>
        <div className="mt-2.5 flex items-center gap-2">
          <input
            {...FIELDS.saveRisk.risk}
            type="number"
            inputMode="decimal"
            step="0.1"
            value={riskPct}
            onChange={(e) => setRiskPct(e.target.value)}
            aria-label="單筆風險（%）"
            className="font-num w-28 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)] focus:border-[var(--brand)] focus:outline-none"
          />
          <span className="text-sm font-bold text-[var(--text)]">%</span>
          <button
            type="button"
            disabled={saveRiskMut.isPending || !riskValid}
            onClick={() => saveRiskMut.mutate()}
            className={`min-h-10 rounded-lg bg-[var(--brand)] px-4 py-2 text-sm font-bold text-white hover:bg-[var(--brand-hover)] disabled:opacity-50 ${
              isRiskDirty ? "ring-2 ring-[var(--brand)]/30" : ""
            }`}
          >
            {saveRiskMut.isPending ? "儲存中…" : "儲存"}
          </button>
        </div>
        {riskDollarLimit != null ? (
          <p className="font-num mt-2 rounded-lg bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--text)]">
            {totalCapital > 0
              ? `目前總資金 ${fmtMoney(totalCapital)} 元 × ${riskNum}% = 單筆停損上限 ${fmtMoney(riskDollarLimit)} 元`
              : `試算範例：資金 100 萬 × ${riskNum}% = 單筆停損上限 ${fmtMoney(riskDollarLimit)} 元（設定帳戶資金後自動套用）`}
          </p>
        ) : (
          <p className="mt-2 text-xs text-[var(--danger)]">請輸入 0.1% 到 5% 之間的數值。</p>
        )}
      </section>

      {/* Backup & Safe Restore Section */}
      <section className={cardCls}>
        <h3 className="text-sm font-black text-[var(--text)]">備份與還原</h3>
        <div className="mt-2.5 flex flex-wrap gap-2">
          <button
            type="button"
            disabled={exportMut.isPending}
            onClick={() => exportMut.mutate()}
            className="min-h-10 rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-4 py-2 text-sm font-bold text-[var(--text)] hover:border-[var(--brand)] disabled:opacity-50"
          >
            {exportMut.isPending ? "匯出中…" : "匯出 JSON 備份"}
          </button>
          <label className="inline-flex min-h-10 cursor-pointer items-center rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-4 py-2 text-sm font-bold text-[var(--text)] hover:border-[var(--brand)]">
            選檔匯入（含預覽）
            <input
              type="file"
              accept="application/json,.json"
              className="hidden"
              aria-label="選擇備份檔匯入"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void f.text().then((t) => openImportPreview(t));
                e.target.value = "";
              }}
            />
          </label>
        </div>

        <textarea
          {...FIELDS.importBackup.json}
          value={importText}
          onChange={(e) => setImportText(e.target.value)}
          rows={4}
          placeholder="或把備份 JSON 貼在這裡，按下「檢查並還原」會先顯示預覽摘要"
          aria-label="貼上備份 JSON"
          className="font-num mt-3 w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs text-[var(--text)] focus:border-[var(--brand)] focus:outline-none"
        />
        <button
          type="button"
          disabled={importMut.isPending || !importText.trim()}
          onClick={() => openImportPreview(importText)}
          className="mt-2 min-h-10 rounded-lg bg-[var(--brand)] px-4 py-2 text-sm font-bold text-white hover:bg-[var(--brand-hover)] disabled:opacity-50"
        >
          檢查並還原
        </button>
        <p className="mt-2 text-xs text-[var(--dim)]">
          還原前會先驗證結構並顯示筆數預覽；確認後才會整批覆蓋目前的持股、自選與設定。
        </p>
      </section>

      {/* Safe Restore Confirmation Modal */}
      <ModalSheet
        open={preview !== null}
        title="確認覆蓋還原備份？"
        subtitle={preview?.exported ? `備份時間：${preview.exported}` : "請核對以下資料筆數"}
        onClose={() => setPreview(null)}
        footer={
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setPreview(null)}
              className="min-h-11 flex-1 rounded-lg bg-[var(--surface-2)] px-4 py-2 text-sm font-bold text-[var(--text)]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={importMut.isPending || !preview}
              onClick={() => preview && importMut.mutate(preview.rawJson)}
              className="min-h-11 flex-1 rounded-lg bg-[var(--danger)] px-4 py-2 text-sm font-bold text-white disabled:opacity-50"
            >
              {importMut.isPending ? "還原中…" : "確認覆蓋還原"}
            </button>
          </div>
        }
      >
        {preview && (
          <div className="space-y-3">
            <div className="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-bg)] px-3.5 py-3 text-sm text-[var(--text)]">
              <p className="font-bold text-[var(--danger)]">⚠ 此動作將覆蓋目前全部資料</p>
              <p className="mt-1.5 leading-relaxed">
                將以 <b className="font-num">{preview.holdingsCount}</b> 筆持股、
                <b className="font-num">{preview.accountsCount}</b> 個帳戶、
                <b className="font-num">{preview.favoritesCount}</b> 檔自選、
                <b className="font-num">{preview.watchCount}</b> 檔回補觀察
                <b>覆蓋</b>目前資料，原有未備份的異動將無法復原。
              </p>
            </div>
            <p className="text-xs text-[var(--dim)]">建議在覆蓋前先點一次「匯出 JSON 備份」留底。</p>
          </div>
        )}
      </ModalSheet>
    </div>
  );
}
