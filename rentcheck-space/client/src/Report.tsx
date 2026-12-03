// 決策報告元件（企劃書 v3 第 5 節）：一句話結論、價格診斷、學區診斷、災害風險、交通診斷、頁尾來源。
// 所有外部內容都以 React 文字節點渲染（無 XSS 面）。色票沿用 v2（暖灰底、深藍字、橘紅強調，不用紫色）。
import { useState, type FormEvent, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import type { HomeType, LocationCard, PriceCheckResult, PriceTypeStat, ReportV3, SchoolPick, WalkLeg } from "../../server/src/lib/types";

const FIELDS = actionFields<typeof Actions>();

const wan = (n: number | null | undefined): string => (n == null ? "—" : `${(n / 10000).toFixed(1)} 萬`);
const ymLabel = (n: number): string => `${String(n).slice(0, 3)}/${String(n).slice(3)}`;
const distText = (m: number): string => (m < 1000 ? `${m} 公尺` : `${(m / 1000).toFixed(1)} 公里`);
const AGE_LABEL: Record<string, string> = { all: "不分屋況", new: "新成屋（屋齡 5 年內或預售屋）", old: "中古（屋齡超過 5 年）" };
const TREND_LABEL: Record<string, string> = { up: "上漲", down: "下跌", flat: "持平", insufficient: "樣本不足" };

/** 展開／收合的小箭頭（取代文字三角形） */
export function Chevron({ open }: { open: boolean }) {
  return (
    <svg className={`lc-chev${open ? " open" : ""}`} width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 5.5 7 9.5 11 5.5" />
    </svg>
  );
}

/** 報告分段：左欄標題與重點、右欄內容（與面向區塊同版型，桌機左 1/3、右 2/3） */
export function DiagSection(props: { title: string; id?: string; lead?: ReactNode; children: ReactNode }) {
  return (
    <section className="lc-facet" aria-label={props.title} id={props.id}>
      <div className="grid gap-3 md:grid-cols-[1fr_2fr] md:gap-10">
        <div>
          <h2 className="lc-facet-name">{props.title}</h2>
          {props.lead}
        </div>
        <div className="min-w-0">{props.children}</div>
      </div>
    </section>
  );
}

/** 資料來源連結（外部、新分頁） */
function ExtLink(props: { href: string; children: ReactNode }) {
  return <a className="font-semibold text-[var(--accent-text)] underline" href={props.href} target="_blank" rel="noreferrer">{props.children}</a>;
}

/* ---------- 一句話結論 ---------- */
export function priceCheckLine(r: PriceCheckResult | null): string | null {
  if (!r) return null;
  if (r.status !== "ok" || r.diffPct == null || r.offerPerPing == null || r.percentile == null) return null;
  const dir = r.diffPct > 0 ? "貴" : r.diffPct < 0 ? "便宜" : "相同";
  return `開價：每坪 ${wan(r.offerPerPing)}，比${r.scopeLabel}近一年「${r.type}」成交單價中位數${dir} ${Math.abs(r.diffPct)}%，落在第 ${r.percentile} 百分位（樣本 ${r.n} 筆）。`;
}

export function HeadlineBox(props: { v3: ReportV3; priceResult: PriceCheckResult | null }) {
  const offer = priceCheckLine(props.priceResult);
  return (
    <section className="lc-headline" aria-label="一句話結論">
      <h2 className="lc-headline-title">一句話結論</h2>
      <ul>
        {offer ? <li className="font-semibold">{offer}</li> : null}
        {props.v3.headline.map((l, i) => <li key={i}>{l}</li>)}
      </ul>
      <p className="lc-hint mt-2">以上數字都是這一頁實際算出的診斷結果；只呈現事實與行情對照，不給買賣建議，決定由你自己做。</p>
    </section>
  );
}

/* ---------- 價格診斷 ---------- */
function PriceBar({ t, offer }: { t: PriceTypeStat; offer: number | null }) {
  const p25 = t.p25PerPing ?? 0, p75 = t.p75PerPing ?? 0, med = t.medianPerPing ?? 0;
  const lo = Math.min(p25 * 0.85, (offer ?? Infinity) * 0.95), hi = Math.max(p75 * 1.15, (offer ?? 0) * 1.05);
  const pos = (x: number) => Math.min(97, Math.max(3, ((x - lo) / (hi - lo)) * 100));
  return (
    <>
      <div className="lc-market-bar" role="img" aria-label={`中位數每坪 ${wan(med)}，P25 到 P75 為 ${wan(p25)} 到 ${wan(p75)}${offer != null ? `，開價每坪 ${wan(offer)}` : ""}`}>
        <div className="track" />
        <div className="band" style={{ left: `${pos(p25)}%`, width: `${pos(p75) - pos(p25)}%` }} />
        <div className="tick" style={{ left: `${pos(med)}%` }} />
        {offer != null ? <div className="me" style={{ left: `${pos(offer)}%` }}>開價 {wan(offer)}</div> : null}
      </div>
      <div className="lc-scale"><span>P25 {wan(p25)}</span><span>中位數 {wan(med)}</span><span>P75 {wan(p75)}</span></div>
    </>
  );
}

function TrendBars({ t }: { t: PriceTypeStat }) {
  const meds = t.trend.quarters.map((q) => q.median).filter((x): x is number => x != null);
  const lo = Math.min(...meds), hi = Math.max(...meds);
  return (
    <div className="mt-5">
      <h3 className="text-base font-semibold text-[var(--navy)]">近四季單價走勢：{TREND_LABEL[t.trend.direction]}{t.trend.pct != null && t.trend.direction !== "insufficient" ? `（最早到最新有效季 ${t.trend.pct > 0 ? "+" : ""}${t.trend.pct}%）` : ""}</h3>
      <div className="lc-trend" role="list">
        {t.trend.quarters.map((q) => (
          <div key={q.label} role="listitem" className="lc-trend-col">
            <div className="lc-trend-bar">
              {q.median != null ? <i style={{ height: `${hi === lo ? 60 : 25 + ((q.median - lo) / (hi - lo)) * 75}%` }} /> : null}
            </div>
            <b>{q.median != null ? wan(q.median) : "樣本不足"}</b>
            <small>{q.label}</small>
            <small>{q.n} 筆</small>
          </div>
        ))}
      </div>
      <p className="lc-note">每季 3 個月；少於 5 筆的季別不計算中位數。最新一季只到資料完整月份。</p>
    </div>
  );
}

export function PriceSummaryTable({ v3 }: { v3: ReportV3 }) {
  const p = v3.price;
  if (p.status === "unavailable") return <p className="lc-facet-detail">未說明：{p.reason}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="lc-rent-table">
        <thead><tr><th scope="col">建物型態</th><th scope="col">單價中位數</th><th scope="col">P25–P75</th><th scope="col">樣本</th></tr></thead>
        <tbody>
          {p.types.map((t) => (
            <tr key={t.type}>
              <td>{t.type}</td>
              <td><b>{t.status === "ok" ? `${wan(t.medianPerPing)}／坪` : "樣本不足"}</b></td>
              <td>{t.status === "ok" ? `${wan(t.p25PerPing)}–${wan(t.p75PerPing)}` : "—"}</td>
              <td>{t.n} 筆{t.status === "ok" ? `・${t.scope === "road" ? "同路段" : "同行政區"}` : ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function PriceSection(props: { card: LocationCard; v3: ReportV3; onResult: (r: PriceCheckResult | null) => void; priceResult: PriceCheckResult | null; rentSlot: ReactNode }) {
  const p = props.v3.price;
  const [picked, setPicked] = useState<HomeType | null>(null);
  const type = picked ?? p.defaultType ?? p.types[0]?.type ?? "大樓";
  const t = p.types.find((x) => x.type === type);
  const [total, setTotal] = useState("");
  const [ping, setPing] = useState("");
  const [parking, setParking] = useState("");
  const [age, setAge] = useState("all");
  const [err, setErr] = useState<string | null>(null);
  const mut = useMutation({
    mutationFn: async () => (await api.priceCheck({
      id: props.card.id, type, totalWan: Number(total), ping: Number(ping),
      parkingWan: parking ? Number(parking) : undefined, age: age as "all" | "new" | "old",
    })) as { result: PriceCheckResult },
    onSuccess: (res) => props.onResult(res.result),
    onError: (e) => setErr(e instanceof Error ? e.message : "對照失敗，請再試一次"),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!total || !ping) { setErr("總價與坪數要兩項都填，才能換算每坪單價；只填一項不下判斷。"); return; }
    setErr(null); props.onResult(null); mut.mutate();
  };
  const res = props.priceResult && props.priceResult.type === type ? props.priceResult : null;
  const lead = t?.status === "ok"
    ? (
      <div className="mt-2">
        <span className="text-[2rem] font-semibold tabular-nums leading-none">{wan(t.medianPerPing)}</span><span className="text-[var(--dim)]">／坪（中位數）</span>
        <p className="lc-facet-meta">{t.type}・{t.scopeLabel}・樣本 {t.n} 筆</p>
      </div>
    )
    : <div className="lc-facet-pct na">{p.status === "unavailable" ? "未說明" : "樣本不足"}</div>;

  return (
    <DiagSection title="價格診斷" id="price" lead={lead}>
      {p.status === "unavailable" ? (
        <p className="lc-facet-detail" style={{ marginTop: 0 }}>未說明：{p.reason}</p>
      ) : (
        <>
          <p className="lc-facet-detail" style={{ marginTop: 0 }}>
            買賣實價登錄，近一年（{ymLabel(p.window.from)}–{ymLabel(p.window.to)}）成交的單價分布。選擇建物型態：
          </p>
          <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="建物型態">
            {p.types.map((x) => (
              <button key={x.type} type="button" className={`lc-chip${x.type === type ? " on" : ""}`} aria-pressed={x.type === type} onClick={() => { setPicked(x.type); props.onResult(null); }}>
                {x.type}{x.status === "ok" ? `（${x.n}）` : "（樣本不足）"}
              </button>
            ))}
          </div>

          {t?.status === "ok" ? (
            <>
              <PriceBar t={t} offer={res?.offerPerPing ?? null} />
              <div className="lc-kv">
                <div><small>單價中位數</small><b>{wan(t.medianPerPing)}／坪</b></div>
                <div><small>P25–P75 區間</small><b>{wan(t.p25PerPing)}–{wan(t.p75PerPing)}</b></div>
                <div><small>樣本數</small><b>{t.n} 筆</b></div>
                <div><small>總價中位數・坪數中位數</small><b>{wan(t.medianTotal)}・{t.medianPing ?? "—"} 坪</b></div>
              </div>
              <p className="lc-note">
                比對範圍：{t.scopeLabel}。已排除備註欄標示的特殊交易 {t.excludedSpecial} 筆（親友、員工、債權債務、急買急賣、政府標讓售等）；
                樣本中有 {t.presaleN} 筆備註為預售屋（新成屋首次登記買賣）。
              </p>
              <TrendBars t={t} />
            </>
          ) : (
            <div className="mt-4">
              <span className="lc-badge na">樣本不足</span>
              <p className="mt-2">{t?.reason ?? "沒有這個型態的資料"}</p>
            </div>
          )}

          <h3 className="mt-6 text-base font-semibold text-[var(--navy)]">開價對照</h3>
          <p className="lc-facet-detail">手邊有一間在看，填總價與坪數（權狀坪數，不含車位；車位另計請填車位價格），對照上面選的型態行情。</p>
          <form onSubmit={submit} className="mt-2 grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1.5">
              <span className="text-sm font-semibold">開價總價（萬元）</span>
              <input {...FIELDS.priceCheck.totalWan} className="lc-input" type="number" inputMode="decimal" step="any" placeholder="例如：1680" value={total} onChange={(e) => setTotal(e.target.value)} aria-label="開價總價（萬元）" />
            </label>
            <label className="grid gap-1.5">
              <span className="text-sm font-semibold">建物坪數（不含車位）</span>
              <input {...FIELDS.priceCheck.ping} className="lc-input" type="number" inputMode="decimal" step="any" placeholder="例如：38.5" value={ping} onChange={(e) => setPing(e.target.value)} aria-label="建物坪數" />
            </label>
            <label className="grid gap-1.5">
              <span className="text-sm font-semibold">車位價格（萬元，選填）</span>
              <input {...FIELDS.priceCheck.parkingWan} className="lc-input" type="number" inputMode="decimal" step="any" placeholder="沒有就留空" value={parking} onChange={(e) => setParking(e.target.value)} aria-label="車位價格（萬元）" />
            </label>
            <label className="grid gap-1.5">
              <span className="text-sm font-semibold">屋況</span>
              <select className="lc-input" value={age} onChange={(e) => { setAge(e.target.value); props.onResult(null); }} aria-label="屋況">
                {Object.entries(AGE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            {err ? <div className="lc-error sm:col-span-2" role="alert">{err}</div> : null}
            <div className="sm:col-span-2">
              <button className="lc-btn primary small" type="submit" disabled={mut.isPending}>{mut.isPending ? "對照中…" : `對照「${type}」行情`}</button>
            </div>
          </form>
          {res ? <PriceCheckView r={res} /> : null}
          <ul className="mt-5 list-disc pl-5 text-[0.85rem] text-[var(--dim)]">
            {p.notes.map((n, i) => <li key={i}>{n}</li>)}
          </ul>
        </>
      )}
      <div className="mt-8 border-t border-dashed border-[var(--border)] pt-4">
        <h3 className="text-base font-semibold text-[var(--navy)]">租金行情（參考）</h3>
        {props.rentSlot}
      </div>
    </DiagSection>
  );
}

function PriceCheckView({ r }: { r: PriceCheckResult }) {
  if (r.status !== "ok" || r.diffPct == null || r.percentile == null) {
    return <div className="mt-4"><span className="lc-badge na">樣本不足／無法對照</span><p className="mt-2">{r.reason}</p></div>;
  }
  const pos = r.position === "below_p25" ? "低於 P25（偏低）" : r.position === "above_p75" ? "高於 P75（偏高）" : "落在 P25–P75 區間內";
  return (
    <div className="mt-5">
      <p>
        <span className={`lc-badge ${r.position === "within" ? "fair" : "high"}`}>{pos}</span>
        {"　"}這間每坪 <b className="tabular-nums">{wan(r.offerPerPing)}</b>，比{r.scopeLabel}中位數 <b className="tabular-nums">{wan(r.medianPerPing)}</b>
        {r.diffPct > 0 ? "貴" : "便宜"} <b className="tabular-nums">{Math.abs(r.diffPct)}%</b>，落在第 <b className="tabular-nums">{r.percentile}</b> 百分位（樣本 {r.n} 筆）。
      </p>
      <p className="lc-note">這是與近一年同型態成交單價的對照，不是估價；屋齡、樓層、棟距、裝潢與車位條件都會造成差異，不構成買賣建議。</p>
    </div>
  );
}

/* ---------- 學區診斷 ---------- */
function Walk({ w }: { w: WalkLeg | null }) {
  if (!w) return <span className="text-[var(--na)]">步行時間未說明</span>;
  return (
    <span>
      {w.method === "route" ? `步行約 ${w.minutes} 分鐘（路線 ${distText(w.distanceM)}）` : `直線 ${distText(w.distanceM)}（約 ${w.minutes} 分鐘以上）`}
      {w.method === "straight" ? <small className="block text-[var(--dim)]">{w.note}</small> : null}
    </span>
  );
}

function SchoolPicks({ title, picks }: { title: string; picks: SchoolPick[] }) {
  return (
    <div className="mt-3">
      <h4 className="lc-detail-title">{title}</h4>
      {picks.length ? (
        <ul className="lc-detail-list">
          {picks.map((s, i) => (
            <li key={i} style={{ display: "block" }}>
              <b>{s.school}</b>
              <span className="ml-2">
                {s.full === "yes" ? <span className="lc-badge high">額滿學校</span> : s.full === "no" ? <span className="lc-badge fair">非額滿</span> : <span className="lc-badge na">額滿：未說明</span>}
                {s.isShared ? <span className="lc-badge approx ml-1">共同學區（可選：{s.shared.join("、")}）</span> : null}
              </span>
              <div className="text-[0.9rem] text-[var(--dim)]"><Walk w={s.walk} />{s.note ? `；${s.note}` : ""}</div>
            </li>
          ))}
        </ul>
      ) : <p className="lc-hint">未說明</p>}
    </div>
  );
}

export function SchoolSummary({ v3 }: { v3: ReportV3 }) {
  const s = v3.school;
  return (
    <>
      <p className="lc-facet-detail" style={{ marginTop: 0 }}>
        {s.status === "ok" || s.status === "ambiguous"
          ? `${s.year}・${s.village ?? "—"}`
          : <>未說明：{s.reason}</>}
      </p>
      {s.status === "ok" || s.status === "ambiguous" ? (
        <>
          {s.status === "ambiguous" ? <div className="lc-warnbox">{s.reason}</div> : null}
          <SchoolPicks title="國小學區" picks={s.primary} />
          <SchoolPicks title="國中學區" picks={s.junior} />
        </>
      ) : null}
    </>
  );
}

export function SchoolSection({ v3, nearby }: { v3: ReportV3; nearby: ReactNode }) {
  const s = v3.school;
  const [open, setOpen] = useState(false);
  const first = s.status === "ok" ? [...s.primary, ...s.junior].map((x) => x.school).join("／") : null;
  return (
    <DiagSection title="學區診斷" id="school"
      lead={first ? <div className="mt-2 text-[1.3rem] font-semibold leading-snug">{first}</div> : <div className="lc-facet-pct na">未說明</div>}>
      <SchoolSummary v3={v3} />
      <ul className="mt-3 list-disc pl-5 text-[0.9rem] text-[var(--dim)]">
        <li>里：{s.village ?? "未取得"}（學區以「里」「鄰」劃分，同一個里可能因鄰不同而讀不同學校；共同學區可自由選擇其中一所）。</li>
        <li>額滿學校名單：{s.fullListStatus === "ok" ? "已對照教育局公告名單" : "未說明（尚未取得教育局公告名單，不猜測）"}。</li>
        <li>學區對照表覆蓋範圍：{s.coverage.length ? s.coverage.join("、") : "目前沒有（覆蓋 0 個行政區）"}；未覆蓋的行政區一律標「未說明」。</li>
      </ul>
      <p className="mt-3 text-[0.95rem] font-semibold">{s.disclaimer}。<ExtLink href={s.officialUrl}>臺中市政府教育局</ExtLink></p>
      <button type="button" className="lc-facet-more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? "收合附近學校明細" : "附近學校明細（名稱、直線距離；這是距離，不是學區）"}<Chevron open={open} />
      </button>
      {open ? <div className="lc-facet-body">{nearby}</div> : null}
    </DiagSection>
  );
}

/* ---------- 災害風險 ---------- */
export function HazardSummary({ v3 }: { v3: ReportV3 }) {
  const h = v3.hazard;
  const liqCls = h.liquefaction.status !== "ok" ? "na" : h.liquefaction.level === "high" ? "very_high" : h.liquefaction.level === "medium" ? "high" : "fair";
  return (
    <div className="grid gap-5">
      <div>
        <h3 className="text-base font-semibold text-[var(--navy)]">土壤液化潛勢</h3>
        <p className="mt-1"><span className={`lc-badge ${liqCls}`}>{h.liquefaction.label}</span></p>
        {h.liquefaction.reason ? <p className="lc-hint mt-1">原因：{h.liquefaction.reason}</p> : null}
        <p className="lc-facet-detail">{h.liquefaction.detail}{h.liquefaction.dataYear ? `（本區圖資 ${h.liquefaction.dataYear} 年版）` : ""}</p>
        {h.liquefaction.status !== "ok" ? <p className="mt-1"><ExtLink href={h.liquefaction.officialUrl}>到官方土壤液化潛勢查詢系統查詢</ExtLink>（輸入地址，看所在 100 公尺網格的分級）</p> : null}
      </div>
      <div>
        <h3 className="text-base font-semibold text-[var(--navy)]">淹水潛勢（第三代淹水潛勢圖，24 小時降雨 350／450／600 mm 情境）</h3>
        <p className="mt-1"><span className={`lc-badge ${h.flood.status === "ok" ? "fair" : "na"}`}>{h.flood.label}</span></p>
        {h.flood.reason ? <p className="lc-hint mt-1">原因：{h.flood.reason}</p> : null}
        <p className="lc-facet-detail">{h.flood.detail}</p>
        <p className="mt-1"><ExtLink href={h.flood.officialUrl}>到官方災害潛勢地圖查詢</ExtLink></p>
      </div>
      {h.fault ? (
        <div>
          <h3 className="text-base font-semibold text-[var(--navy)]">活動斷層</h3>
          <p className="mt-1"><span className="lc-badge na">{h.fault.label}</span></p>
          <p className="lc-facet-detail">{h.fault.detail}</p>
        </div>
      ) : null}
      <p className="lc-warnbox" style={{ marginTop: 0 }}>{h.floodDisclaimer}。</p>
    </div>
  );
}

export function HazardSection({ v3 }: { v3: ReportV3 }) {
  const h = v3.hazard;
  return (
    <DiagSection title="災害風險" id="hazard"
      lead={<div className="mt-2 text-[1.3rem] font-semibold leading-snug">液化：{h.liquefaction.status === "ok" ? h.liquefaction.label.split("・")[0] : "未說明"}<br />淹水：{h.flood.status === "ok" ? h.flood.label : "未說明"}</div>}>
      <HazardSummary v3={v3} />
    </DiagSection>
  );
}

/* ---------- 交通診斷 ---------- */
export function TransitSummary({ v3 }: { v3: ReportV3 }) {
  const t = v3.transit;
  if (!t.stops.length) return <p className="lc-facet-detail" style={{ marginTop: 0 }}>未說明：{t.note}</p>;
  return (
    <>
      <ul className="lc-detail-list">
        {t.stops.map((s) => (
          <li key={s.cat} style={{ display: "block" }}>
            <b>{s.label}</b>：{s.name ?? (s.straightM != null ? "（未命名）" : "查詢範圍內查無（OSM）")}
            {s.straightM != null ? <span className="ml-2 text-[0.92rem]"><Walk w={s.walk} />{s.walk?.method === "route" ? <small className="text-[var(--dim)]">（直線 {distText(s.straightM)}）</small> : null}</span> : null}
            {s.countWithin500 != null && s.cat === "bus" ? <small className="block text-[var(--dim)]">500 公尺內公車站 {s.countWithin500} 處（路線數與班次：未說明，M2 才接即時資料）</small> : null}
          </li>
        ))}
      </ul>
      <p className="lc-note">{t.note}</p>
    </>
  );
}

export function TransitSection({ v3 }: { v3: ReportV3 }) {
  const metro = v3.transit.stops.find((s) => s.cat === "metro");
  return (
    <DiagSection title="交通診斷" id="transit"
      lead={<div className="mt-2 text-[1.3rem] font-semibold leading-snug">{!v3.transit.stops.length ? "未說明" : metro?.walk ? `到捷運站步行約 ${metro.walk.minutes} 分鐘` : "1.5 公里內沒有捷運站（OSM）"}</div>}>
      <TransitSummary v3={v3} />
    </DiagSection>
  );
}

/* ---------- 頁尾：每一項資料來源、版本、更新日期、限制 ---------- */
export function ReportSources({ card, v3 }: { card: LocationCard; v3: ReportV3 }) {
  const d = new Date(v3.generatedAt).toLocaleDateString("zh-TW");
  const rows: [string, string, string][] = [
    ["價格診斷", `內政部地政司「不動產成交案件實際資訊」Open Data 季批次（政府資料開放平臺資料集 18703；政府資料開放授權條款第 1 版）。版本 ${v3.versions.lvr}。`, "申報制，最近 1–2 個月查不到屬正常；單價為內政部公布值換算（元/平方公尺 × 3.30579＝元/坪）；M1 以同路段代替同社區；特殊交易已排除；不是估價。"],
    ["學區診斷", `臺中市政府教育局學區查詢系統與學區一覽表。版本 ${v3.versions.schoolZones}；里取自 OpenStreetMap／Nominatim。`, "學區以教育局當學年度公告為準，入學資格請向學校確認；每年開學前更新；未覆蓋的行政區標未說明。"],
    ["土壤液化", `經濟部地質調查及礦業管理中心「土壤液化潛勢查詢系統」介接服務。${v3.versions.liquefaction}。`, "100 公尺網格區域性評估，不能判斷單棟房子。"],
    ["淹水潛勢", "經濟部水利署第三代淹水潛勢圖（國家災害防救科技中心災害潛勢地圖開放資料；政府資料開放平臺資料集 25766）。", `${v3.hazard.floodDisclaimer}。目前無法在本服務內介接，標未說明。`],
    ["交通・生活診斷", `OpenStreetMap（ODbL，查詢日 ${card.places?.fetchedAt ? new Date(card.places.fetchedAt).toLocaleDateString("zh-TW") : "—"}）；步行路線為 OSM 步行路網（routing.openstreetmap.de）。`, "店家資料可能不完整、數量是下限；生活機能、安寧、醫療、停車、嫌惡設施的距離門檻是本服務的參考值，非法規標準。"],
    ["租金行情", `內政部實價登錄租賃資料，版本 ${card.rentRef?.dataVersion ?? "115S3"}（已排除社會住宅）。`, "只含登記案件；不含買賣成交價。"],
  ];
  return (
    <div className="mt-6 border-t border-[var(--border)] pt-4 text-[0.82rem] leading-relaxed text-[var(--dim)]">
      <h2 className="text-[0.95rem] font-semibold text-[var(--navy)]">資料來源、版本與限制</h2>
      <ul className="mt-2 grid list-none gap-2 p-0">
        {rows.map(([k, src, lim]) => (
          <li key={k}><b className="text-[var(--text)]">{k}</b>：{src}<br />限制：{lim}</li>
        ))}
      </ul>
      <p className="mt-3">報告產生日期：{d}。資料僅供參考，不構成法律、投資或估價意見；本報告不評估屋況、格局、裝潢與管委會，那些要自己看屋判斷。</p>
    </div>
  );
}
