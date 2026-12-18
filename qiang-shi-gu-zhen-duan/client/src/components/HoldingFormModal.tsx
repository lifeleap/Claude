import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../../server/src/actions";
import { api, type ApiResponse } from "../api";
import { fmtPrice, inputCls, labelCls, ModalSheet, todayIso } from "../lib";
import { StockPicker } from "./StockPicker";

const FIELDS = actionFields<typeof Actions>();

export type Account = ApiResponse<typeof api, "getSettings">["accounts"][number];

export interface HoldingTarget {
  id: number;
  code: string;
  name: string;
  account: string;
  account_name?: string;
  lots: number;
  cost: number;
  buy: string | null;
  close?: number | null;
  stop?: number | null;
}

export type HoldingModalState =
  | {
      mode: "add";
      title?: string;
      initialCode?: string;
      initialName?: string;
      initialPrice?: number | null;
      initialBuy?: string | null;
      lockCode?: boolean;
    }
  | {
      mode: "moveFav";
      code: string;
      name: string;
      initialPrice?: number | null;
    }
  | {
      mode: "edit";
      holding: HoldingTarget;
    }
  | {
      mode: "addLots";
      holding: HoldingTarget;
    }
  | {
      mode: "sell";
      holding: HoldingTarget;
      defaultPrice?: number | null;
    }
  | {
      mode: "delete";
      holding: HoldingTarget;
    };

export function HoldingFormModal({
  state,
  accounts,
  onClose,
  onSoldAll,
  onSaved,
}: {
  state: HoldingModalState | null;
  accounts: Account[];
  onClose: () => void;
  onSoldAll?: (info: { code: string; name: string }) => void;
  onSaved?: (msg: string) => void;
}) {
  const queryClient = useQueryClient();

  const [code, setCode] = useState("");
  const [lots, setLots] = useState("");
  const [cost, setCost] = useState("");
  const [buy, setBuy] = useState("");
  const [account, setAccount] = useState(accounts[0]?.id ?? "a1");
  const [addLotsVal, setAddLotsVal] = useState("");
  const [addPriceVal, setAddPriceVal] = useState("");
  const [sellPriceVal, setSellPriceVal] = useState("");
  const [sellLotsVal, setSellLotsVal] = useState("");
  const [sellDateVal, setSellDateVal] = useState(todayIso());
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!state) return;
    setErr(null);
    const defaultAcc = accounts[0]?.id ?? "a1";
    if (state.mode === "add") {
      setCode(state.initialCode ?? "");
      setLots("");
      setCost(state.initialPrice != null ? String(state.initialPrice) : "");
      setBuy(state.initialBuy ?? "");
      setAccount(defaultAcc);
    } else if (state.mode === "moveFav") {
      setCode(state.code);
      setLots("");
      setCost(state.initialPrice != null ? String(state.initialPrice) : "");
      setBuy(todayIso());
      setAccount(defaultAcc);
    } else if (state.mode === "edit") {
      setCode(state.holding.code);
      setLots(String(state.holding.lots));
      setCost(String(state.holding.cost));
      setBuy(state.holding.buy ?? "");
      setAccount(state.holding.account || defaultAcc);
    } else if (state.mode === "addLots") {
      setAddLotsVal("");
      setAddPriceVal(state.holding.close != null ? String(state.holding.close) : "");
    } else if (state.mode === "sell") {
      const p = state.defaultPrice ?? state.holding.close ?? state.holding.stop;
      setSellPriceVal(p != null ? String(p) : "");
      setSellLotsVal("");
      setSellDateVal(todayIso());
    }
  }, [state, accounts]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["portfolio"] });
    void queryClient.invalidateQueries({ queryKey: ["overview"] });
    void queryClient.invalidateQueries({ queryKey: ["watch"] });
    void queryClient.invalidateQueries({ queryKey: ["favorites"] });
    void queryClient.invalidateQueries({ queryKey: ["diagnose"] });
  };

  const onErr = (e: unknown) => setErr(e instanceof Error ? e.message : "操作失敗，請稍後再試");

  const addMut = useMutation({
    mutationFn: async (v: { code: string; lots: number; cost: number; buy: string | null; account: string }) =>
      await api.addHolding(v),
    onSuccess: () => {
      invalidate();
      onClose();
      onSaved?.("已新增持股");
    },
    onError: onErr,
  });

  const moveFavMut = useMutation({
    mutationFn: async (v: { code: string; lots: number; cost: number; buy: string | null; account: string }) =>
      await api.moveFavoriteToHolding(v),
    onSuccess: () => {
      invalidate();
      onClose();
      onSaved?.("已由自選移入持股");
    },
    onError: onErr,
  });

  const editMut = useMutation({
    mutationFn: async (v: { id: number; lots: number; cost: number; buy: string | null; account: string }) =>
      await api.updateHolding(v),
    onSuccess: () => {
      invalidate();
      onClose();
      onSaved?.("已更新持股");
    },
    onError: onErr,
  });

  const addLotsMut = useMutation({
    mutationFn: async (v: { id: number; lots: number; price: number }) => await api.addLots(v),
    onSuccess: () => {
      invalidate();
      onClose();
      onSaved?.("已完成加碼");
    },
    onError: onErr,
  });

  const sellMut = useMutation({
    mutationFn: async (v: { id: number; price: number; date: string; lots?: number }) => await api.sellHolding(v),
    onSuccess: (res) => {
      const target = state?.mode === "sell" ? state.holding : null;
      invalidate();
      onClose();
      if (!res.partial && target) {
        onSoldAll?.({ code: target.code, name: target.name });
      } else {
        onSaved?.("已完成部分賣出");
      }
    },
    onError: onErr,
  });

  const delMut = useMutation({
    mutationFn: async (id: number) => await api.deleteHolding({ id }),
    onSuccess: () => {
      invalidate();
      onClose();
      onSaved?.("已刪除持股");
    },
    onError: onErr,
  });

  if (!state) return null;

  const isPending =
    addMut.isPending ||
    moveFavMut.isPending ||
    editMut.isPending ||
    addLotsMut.isPending ||
    sellMut.isPending ||
    delMut.isPending;

  const submitAddOrEdit = () => {
    const cleanCode = code.trim();
    if ((state.mode === "add" || state.mode === "moveFav") && !/^\d{4}$/.test(cleanCode)) {
      setErr("請輸入 4 位數股票代號，或從建議清單點選。");
      return;
    }
    const l = Number(lots);
    const c = Number(cost);
    if (!(l > 0) || !(c > 0)) {
      setErr("張數與成本必須大於 0。");
      return;
    }
    if (buy && !/^\d{4}-\d{2}-\d{2}$/.test(buy)) {
      setErr("買進日格式應為 YYYY-MM-DD。");
      return;
    }
    setErr(null);
    if (state.mode === "add") {
      addMut.mutate({ code: cleanCode, lots: l, cost: c, buy: buy || null, account });
    } else if (state.mode === "moveFav") {
      moveFavMut.mutate({ code: state.code, lots: l, cost: c, buy: buy || null, account });
    } else if (state.mode === "edit") {
      editMut.mutate({ id: state.holding.id, lots: l, cost: c, buy: buy || null, account });
    }
  };

  const submitAddLots = () => {
    if (state.mode !== "addLots") return;
    const l = Number(addLotsVal);
    const p = Number(addPriceVal);
    if (!(l > 0) || !(p > 0)) {
      setErr("加碼張數與價位必須大於 0。");
      return;
    }
    setErr(null);
    addLotsMut.mutate({ id: state.holding.id, lots: l, price: p });
  };

  const submitSell = () => {
    if (state.mode !== "sell") return;
    const p = Number(sellPriceVal);
    if (!(p > 0)) {
      setErr("賣出價必須大於 0。");
      return;
    }
    if (!sellDateVal || !/^\d{4}-\d{2}-\d{2}$/.test(sellDateVal)) {
      setErr("請填寫賣出日。");
      return;
    }
    const partialLots = sellLotsVal.trim() ? Number(sellLotsVal) : undefined;
    if (partialLots !== undefined && !(partialLots > 0)) {
      setErr("賣出張數必須大於 0，或留空代表全部賣出。");
      return;
    }
    setErr(null);
    sellMut.mutate({
      id: state.holding.id,
      price: p,
      date: sellDateVal,
      ...(partialLots !== undefined ? { lots: partialLots } : {}),
    });
  };

  let title = "";
  let subtitle: string | undefined;
  let primaryLabel = "";
  let primaryDanger = false;
  let onPrimary: () => void = () => {};

  if (state.mode === "add") {
    title = state.title ?? "新增持股";
    subtitle = state.initialName ? `${state.initialName} ${state.initialCode ?? ""}`.trim() : undefined;
    primaryLabel = isPending ? "儲存中…" : "確認新增";
    onPrimary = submitAddOrEdit;
  } else if (state.mode === "moveFav") {
    title = "買進轉持股";
    subtitle = `${state.name} ${state.code}（送出後將自動從自選移除）`;
    primaryLabel = isPending ? "移入中…" : "確認移入持股";
    onPrimary = submitAddOrEdit;
  } else if (state.mode === "edit") {
    title = "編輯持股";
    subtitle = `${state.holding.name} ${state.holding.code}`;
    primaryLabel = isPending ? "儲存中…" : "儲存變更";
    onPrimary = submitAddOrEdit;
  } else if (state.mode === "addLots") {
    title = "加碼買進";
    subtitle = `${state.holding.name} ${state.holding.code} · 現有 ${state.holding.lots} 張 @ ${fmtPrice(state.holding.cost)}`;
    primaryLabel = isPending ? "處理中…" : "確認加碼";
    onPrimary = submitAddLots;
  } else if (state.mode === "sell") {
    title = "賣出持股";
    subtitle = `${state.holding.name} ${state.holding.code} · 現有 ${state.holding.lots} 張 @ ${fmtPrice(state.holding.cost)}`;
    primaryLabel = isPending ? "處理中…" : "確認賣出";
    onPrimary = submitSell;
  } else if (state.mode === "delete") {
    title = "刪除持股確認";
    subtitle = `${state.holding.name} ${state.holding.code}`;
    primaryLabel = isPending ? "刪除中…" : "確認刪除";
    primaryDanger = true;
    onPrimary = () => delMut.mutate(state.holding.id);
  }

  return (
    <ModalSheet
      open
      title={title}
      subtitle={subtitle}
      onClose={onClose}
      footer={
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 flex-1 rounded-lg bg-[var(--surface-2)] px-4 py-2 text-sm font-bold text-[var(--text)]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={isPending}
            onClick={onPrimary}
            className={`min-h-11 flex-1 rounded-lg px-4 py-2 text-sm font-bold text-white disabled:opacity-50 ${
              primaryDanger
                ? "bg-[var(--danger)]"
                : "bg-[var(--brand)] hover:bg-[var(--brand-hover)]"
            }`}
          >
            {primaryLabel}
          </button>
        </div>
      }
    >
      {(state.mode === "add" || state.mode === "moveFav" || state.mode === "edit") && (
        <div className="space-y-3">
          {state.mode === "add" && !state.lockCode && (
            <div>
              <span className={labelCls}>股票代號</span>
              <StockPicker
                onPick={(c) => {
                  setCode(c);
                  setErr(null);
                }}
                placeholder="輸入代號或名稱，如 2330"
              />
              {code && (
                <p className="font-num mt-1 text-xs font-medium text-[var(--brand)]">已選代號：{code}</p>
              )}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <label>
              <span className={labelCls}>張數</span>
              <input
                {...FIELDS.addHolding.lots}
                type="number"
                inputMode="decimal"
                value={lots}
                onChange={(e) => setLots(e.target.value)}
                placeholder="例：2"
                className={inputCls}
                aria-label="張數"
              />
            </label>
            <label>
              <span className={labelCls}>成本（每股）</span>
              <input
                {...FIELDS.addHolding.cost}
                type="number"
                inputMode="decimal"
                value={cost}
                onChange={(e) => setCost(e.target.value)}
                placeholder="例：150"
                className={inputCls}
                aria-label="成本"
              />
            </label>
            <label>
              <span className={labelCls}>買進日（可空）</span>
              <input
                type="date"
                value={buy}
                onChange={(e) => setBuy(e.target.value)}
                className={inputCls}
                aria-label="買進日"
              />
            </label>
            <label>
              <span className={labelCls}>帳戶</span>
              <select
                value={account}
                onChange={(e) => setAccount(e.target.value)}
                className={inputCls}
                aria-label="帳戶"
              >
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      )}

      {state.mode === "addLots" && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <label>
              <span className={labelCls}>加碼張數</span>
              <input
                {...FIELDS.addLots.lots}
                type="number"
                inputMode="decimal"
                value={addLotsVal}
                onChange={(e) => setAddLotsVal(e.target.value)}
                placeholder="例：1"
                className={inputCls}
                aria-label="加碼張數"
              />
            </label>
            <label>
              <span className={labelCls}>加碼價位</span>
              <input
                {...FIELDS.addLots.price}
                type="number"
                inputMode="decimal"
                value={addPriceVal}
                onChange={(e) => setAddPriceVal(e.target.value)}
                className={inputCls}
                aria-label="加碼價位"
              />
            </label>
          </div>
          {Number(addLotsVal) > 0 && Number(addPriceVal) > 0 && (
            <p className="font-num rounded-lg bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--dim)]">
              加碼後合計{" "}
              <b className="text-[var(--text)]">
                {Math.round((state.holding.lots + Number(addLotsVal)) * 1000) / 1000} 張
              </b>
              ，平均成本約{" "}
              <b className="text-[var(--text)]">
                {fmtPrice(
                  (state.holding.lots * state.holding.cost + Number(addLotsVal) * Number(addPriceVal)) /
                    (state.holding.lots + Number(addLotsVal)),
                )}
              </b>
            </p>
          )}
        </div>
      )}

      {state.mode === "sell" && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <label>
              <span className={labelCls}>賣出價</span>
              <input
                {...FIELDS.sellHolding.price}
                type="number"
                inputMode="decimal"
                value={sellPriceVal}
                onChange={(e) => setSellPriceVal(e.target.value)}
                className={inputCls}
                aria-label="賣出價"
              />
            </label>
            <label>
              <span className={labelCls}>張數（留空＝全部）</span>
              <input
                {...FIELDS.sellHolding.lots}
                type="number"
                inputMode="decimal"
                value={sellLotsVal}
                onChange={(e) => setSellLotsVal(e.target.value)}
                placeholder={`全部 ${state.holding.lots} 張`}
                className={inputCls}
                aria-label="賣出張數"
              />
            </label>
          </div>
          <label className="block">
            <span className={labelCls}>賣出日</span>
            <input
              type="date"
              value={sellDateVal}
              onChange={(e) => setSellDateVal(e.target.value)}
              className={inputCls}
              aria-label="賣出日"
            />
          </label>
          <p className="rounded-lg bg-[var(--surface-2)] px-3 py-2 text-xs text-[var(--dim)]">
            全部賣出後會自動加入「追蹤 → 回補觀察」，追蹤 20 個交易日內是否再次突破。
          </p>
        </div>
      )}

      {state.mode === "delete" && (
        <div className="space-y-2">
          <div className="rounded-lg border border-[var(--danger-border)] bg-[var(--danger-bg)] px-3.5 py-3 text-sm text-[var(--text)]">
            確定要刪除{" "}
            <b>
              {state.holding.name}（{state.holding.code}）
            </b>
            ？
            <p className="font-num mt-1 text-xs text-[var(--dim)]">
              {state.holding.lots} 張 @ {fmtPrice(state.holding.cost)}
              {state.holding.account_name ? ` · ${state.holding.account_name}` : ""}
            </p>
          </div>
          <p className="text-xs text-[var(--dim)]">
            刪除會一併清除這筆持股的防守價追蹤紀錄，且不會移入回補觀察；若是實際賣出請改用「賣出」。
          </p>
        </div>
      )}

      {err && <p className="mt-3 text-xs font-medium text-[var(--danger)]">{err}</p>}
    </ModalSheet>
  );
}
