// 地點健檢前端：搜尋（建議清單）→ 地點健檢報告（各面向百分比）→ 多地點比較。
// 所有外部內容都透過 React 文字節點渲染（等同 textContent 政策，無 XSS 面）。
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiRequest } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import type { Facet, GeoSuggestion, LocationCard, Market } from "../../server/src/lib/types";

const FIELDS = actionFields<typeof Actions>();

type CreateReq = ApiRequest<typeof api, "createCard">;

/* ---------- 小工具 ---------- */
const money = (n: number | null | undefined): string => (n == null ? "—" : `NT$${Math.round(n).toLocaleString("en-US")}`);
const dist = (m: number | null | undefined): string => (m == null ? "—" : m < 1000 ? `${m} 公尺` : `${(m / 1000).toFixed(1)} 公里`);
const ym = (n: number): string => `${String(n).slice(0, 4)}/${String(n).slice(4)}`;
const VERDICT: Record<string, string> = { very_low: "異常偏低", low: "偏低", fair: "合理", high: "偏高", very_high: "明顯偏高" };
const facetOf = (c: LocationCard, key: Facet["key"]): Facet | undefined => c.facets.find((f) => f.key === key);
const placeSub = (c: LocationCard): string => [c.place.city, c.place.district, c.place.road].filter(Boolean).join("");

const store = {
  get<T>(key: string, fallback: T): T {
    try { const v = localStorage.getItem(key); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; }
  },
  set(key: string, val: unknown) { try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* 隱私模式等情況，忽略 */ } },
  remove(key: string) { try { localStorage.removeItem(key); } catch { /* 忽略 */ } },
};

interface RecentEntry { id: string; name: string; sub: string; amenity: number | null; quiet: number | null; at: string }
const savedCards = (): RecentEntry[] => store.get<RecentEntry[]>("lc.cards", []);
const picks = (): string[] => store.get<string[]>("lc.pick", []);
const localCard = (id: string): LocationCard | null => store.get<LocationCard | null>(`lc.full.${id}`, null);

function saveCardLocal(card: LocationCard): RecentEntry[] {
  const entry: RecentEntry = {
    id: card.id,
    name: card.place.name,
    sub: placeSub(card),
    amenity: facetOf(card, "amenity")?.pct ?? null,
    quiet: facetOf(card, "quiet")?.pct ?? null,
    at: card.createdAt,
  };
  const list = [entry, ...savedCards().filter((c) => c.id !== card.id)];
  store.set("lc.cards", list.slice(0, 30));
  store.set(`lc.full.${card.id}`, card);
  for (const old of list.slice(30)) store.remove(`lc.full.${old.id}`);
  return list.slice(0, 30);
}

/** 先向伺服器取卡片；伺服器上已經沒有時，改用裝置保存的版本 */
async function loadCard(id: string): Promise<{ card: LocationCard; local: boolean }> {
  try {
    const res = await api.getCard({ id });
    if (res.card) return { card: res.card as LocationCard, local: false };
    throw new Error("找不到這張卡片");
  } catch (e) {
    const card = localCard(id);
    if (card) return { card, local: true };
    throw e;
  }
}

async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    const ta = document.createElement("textarea");
    ta.style.position = "fixed"; ta.style.opacity = "0";
    ta.value = text;
    document.body.append(ta); ta.select();
    let ok = false; try { ok = document.execCommand("copy"); } catch { /* 不支援 */ }
    ta.remove(); return ok;
  }
}

/* ---------- 路由（畫面狀態） ---------- */
type View = { name: "home" } | { name: "card"; id: string } | { name: "compare"; ids: string[] };

export function App() {
  const queryClient = useQueryClient();
  const [view, setView] = useState<View>({ name: "home" });
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toast = (msg: string) => {
    setToastMsg(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(null), 2200);
  };

  const [homeError, setHomeError] = useState<string | null>(null);
  const [recent, setRecent] = useState<RecentEntry[]>(() => savedCards());
  const [pickList, setPickList] = useState<string[]>(() => picks());

  const createMut = useMutation({
    mutationFn: async (body: CreateReq) => (await api.createCard(body)) as { card: LocationCard; reused: boolean },
    onSuccess: (res) => {
      const card = res.card;
      setRecent(saveCardLocal(card));
      queryClient.setQueryData(["card", card.id], { card, local: false });
      setHomeError(null);
      setView({ name: "card", id: card.id });
    },
    onError: (e) => {
      setHomeError(e instanceof Error ? e.message : "發生錯誤，請再試一次");
      setView({ name: "home" });
    },
  });

  const togglePick = (id: string) => {
    const cur = new Set(pickList);
    if (cur.has(id)) cur.delete(id); else cur.add(id);
    const next = [...cur];
    store.set("lc.pick", next);
    setPickList(next);
  };

  useEffect(() => { window.scrollTo(0, 0); }, [view]);

  return (
    <div className="mx-auto w-full max-w-[1080px] px-4 pb-6 sm:px-6">
      {createMut.isPending ? (
        <LoadingView />
      ) : view.name === "card" ? (
        <CardView
          id={view.id}
          toast={toast}
          pickList={pickList}
          onTogglePick={togglePick}
          onCompare={(ids) => setView({ name: "compare", ids })}
          onHome={() => setView({ name: "home" })}
          onRefreshRecent={() => setRecent(savedCards())}
        />
      ) : view.name === "compare" ? (
        <CompareView ids={view.ids} onHome={() => setView({ name: "home" })} onOpenCard={(id) => setView({ name: "card", id })} />
      ) : (
        <HomeView
          error={homeError}
          recent={recent}
          pickList={pickList}
          onTogglePick={togglePick}
          onCompare={(ids) => setView({ name: "compare", ids })}
          onOpenCard={(id) => setView({ name: "card", id })}
          onSubmit={(body) => { setHomeError(null); createMut.mutate(body); }}
        />
      )}
      {toastMsg ? <div className="lc-toast" role="status">{toastMsg}</div> : null}
    </div>
  );
}

function LoadingView() {
  const [phase, setPhase] = useState(0);
  const phases = ["正在找這個地點…", "查詢周邊生活機能與噪音來源…", "對照實價登錄租金行情…", "整理健檢結果…"];
  useEffect(() => {
    const timers = [3000, 8000, 16000].map((ms, i) => setTimeout(() => setPhase(i + 1), ms));
    return () => timers.forEach(clearTimeout);
  }, []);
  return (
    <section className="py-16 text-center">
      <div className="lc-spinner" aria-hidden="true" />
      <h2 className="text-xl font-bold">正在健檢這個地點</h2>
      <p role="status" aria-live="polite" className="mt-2">{phases[phase]}</p>
      <p className="lc-hint mt-2">通常需要 10 到 30 秒，週邊資料來自公開地圖服務。</p>
    </section>
  );
}

/* ---------- 搜尋框（建議清單） ---------- */
function SearchBox(props: { onSubmit: (body: CreateReq) => void; autoFocus?: boolean }) {
  const [text, setText] = useState("");
  const [debounced, setDebounced] = useState("");
  const [selection, setSelection] = useState<GeoSuggestion | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(text), 350);
    return () => clearTimeout(t);
  }, [text]);

  const suggest = useQuery({
    queryKey: ["suggest", debounced],
    queryFn: async () => (await api.searchPlaces({ q: debounced })).suggestions as GeoSuggestion[],
    enabled: open && !selection && debounced.trim().length >= 1,
    staleTime: 60_000,
  });
  const suggestions = suggest.data ?? [];
  const showList = open && !selection && debounced.trim().length >= 1;

  const choose = (s: GeoSuggestion) => {
    setSelection(s);
    setText(s.label);
    setOpen(false);
    setError(null);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (selection) {
      props.onSubmit({
        selection: {
          name: selection.label, displayName: selection.displayName, lat: selection.lat, lng: selection.lng,
          city: selection.city, district: selection.district, road: selection.road, approx: selection.approx,
        },
      });
      return;
    }
    if (!text.trim()) { setError("先輸入想查的社區、地址、路名或地標"); return; }
    setError(null);
    props.onSubmit({ query: text.trim() });
  };

  return (
    <form onSubmit={submit} className="relative">
      <div className="grid gap-2.5 sm:grid-cols-[1fr_auto]">
        <div className="relative">
          <label className="sr-only" htmlFor="place-q">想查的地點</label>
          <input
            {...FIELDS.createCard.query}
            className="lc-input"
            id="place-q"
            type="text"
            autoComplete="off"
            autoFocus={props.autoFocus}
            placeholder="打社區、地址、路名、地標或捷運站名"
            value={text}
            aria-expanded={showList}
            onFocus={() => setOpen(true)}
            onChange={(e) => { setText(e.target.value); setSelection(null); setOpen(true); }}
            onKeyDown={(e) => { if (e.key === "Escape") setOpen(false); }}
          />
          {showList ? (
            <ul className="lc-suggest" role="listbox" aria-label="地點建議">
              {suggestions.map((s, i) => (
                <li key={`${s.lat},${s.lng},${i}`}>
                  <button type="button" className="lc-suggest-item" role="option" aria-selected="false"
                    onMouseDown={(e) => { e.preventDefault(); choose(s); }}>
                    <span className="nm">{s.label}</span>
                    <span className="tp">{s.typeLabel}{s.approx ? "・約略" : ""}</span>
                    <span className="ad">{s.displayName}</span>
                  </button>
                </li>
              ))}
              {!suggest.isFetching && suggestions.length === 0 ? (
                <li className="px-3 py-2.5 text-[0.9rem] text-[var(--dim)]">沒有找到建議。直接按「開始健檢」，會先用附近路段的位置估算，再讓你補地址修正。</li>
              ) : null}
              {suggest.isFetching ? (
                <li className="px-3 py-2.5 text-[0.9rem] text-[var(--dim)]">搜尋中…</li>
              ) : null}
            </ul>
          ) : null}
        </div>
        <button className="lc-btn primary" type="submit">開始健檢</button>
      </div>
      {selection ? (
        <p className="lc-hint mt-2" role="status">
          已選：{selection.label}（{selection.typeLabel}）{selection.approx ? "，位置是約略值，產出後可以再補地址修正" : ""}
        </p>
      ) : (
        <p className="lc-hint mt-2">從看房網站看到的社區名稱也可以直接打進來查，不綁任何網站。</p>
      )}
      {error ? <div className="lc-error mt-2" role="alert">{error}</div> : null}
    </form>
  );
}

/* ---------- 首頁 ---------- */
function HomeView(props: {
  error: string | null;
  recent: RecentEntry[];
  pickList: string[];
  onTogglePick: (id: string) => void;
  onCompare: (ids: string[]) => void;
  onOpenCard: (id: string) => void;
  onSubmit: (body: CreateReq) => void;
}) {
  const chosen = new Set(props.pickList);
  return (
    <>
      <section className="pt-10 sm:pt-16">
        <h1 className="max-w-[16em] text-[clamp(1.9rem,6vw,2.9rem)] font-extrabold leading-[1.2] text-[var(--navy)]">
          這個地點，生活方便嗎？
        </h1>
        <p className="mt-4 max-w-[36em] text-[1.02rem] text-[var(--dim)]">
          打一個社區、地址或地標，查生活機能、安寧度、學區、醫療、停車與附近的租金行情。不用填一整張表單。
        </p>
        <div className="mt-8 max-w-[720px]">
          <SearchBox onSubmit={props.onSubmit} autoFocus />
        </div>
        {props.error ? <div className="lc-error mt-4 max-w-[720px]" role="alert">{props.error}</div> : null}
      </section>

      {props.recent.length ? (
        <section className="mt-14">
          <h2 className="text-[1.15rem] font-extrabold text-[var(--navy)]">查過的地點</h2>
          <p className="lc-hint mb-3 mt-1">勾選 2 到 4 個地點可以並排比較。清單只存在這支裝置的瀏覽器。</p>
          <ul className="grid list-none gap-2 p-0 md:grid-cols-2">
            {props.recent.map((c) => (
              <li key={c.id} className="lc-recent-item lc-lift">
                <input type="checkbox" aria-label={`選取 ${c.name} 做比較`} checked={chosen.has(c.id)} onChange={() => props.onTogglePick(c.id)} />
                <div className="min-w-0">
                  <button type="button" className="block w-full truncate text-left font-bold" onClick={() => props.onOpenCard(c.id)}>{c.name}</button>
                  <small className="block truncate text-[var(--dim)]">{c.sub}</small>
                </div>
                <span className="text-right text-[0.85rem] leading-snug text-[var(--dim)]">
                  機能 <b className="text-[var(--text)] tabular-nums">{c.amenity ?? "—"}%</b><br />
                  安寧 <b className="text-[var(--text)] tabular-nums">{c.quiet ?? "—"}%</b>
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-4">
            <button className="lc-btn small" type="button" disabled={props.pickList.length < 2}
              onClick={() => { if (props.pickList.length >= 2) props.onCompare(props.pickList.slice(0, 4)); }}>
              比較地點（已選 {props.pickList.length}）
            </button>
          </p>
        </section>
      ) : null}

      <p className="mt-16 pb-4 text-[0.82rem] leading-relaxed text-[var(--dim)]">
        資料來源：週邊與座標為 OpenStreetMap／Nominatim；租金行情為內政部實價登錄租賃資料（已排除社會住宅）。目前以台中為主，資料僅供參考，不構成法律或投資意見。
      </p>
    </>
  );
}

/* ---------- 報告頁 ---------- */
function CardView(props: {
  id: string;
  toast: (msg: string) => void;
  pickList: string[];
  onTogglePick: (id: string) => void;
  onCompare: (ids: string[]) => void;
  onHome: () => void;
  onRefreshRecent: () => void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["card", props.id], queryFn: () => loadCard(props.id) });

  useEffect(() => {
    if (query.data && !query.data.local) { saveCardLocal(query.data.card); props.onRefreshRecent(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query.data]);

  const refreshMut = useMutation({
    mutationFn: async () => (await api.refreshPlaces({ id: props.id })) as { card: LocationCard },
    onSuccess: (res) => {
      saveCardLocal(res.card);
      props.onRefreshRecent();
      queryClient.setQueryData(["card", props.id], { card: res.card, local: false });
    },
    onError: (e) => props.toast(e instanceof Error ? e.message : "重新分析失敗"),
  });

  if (query.isPending) return <LoadingView />;
  if (query.isError || !query.data) {
    return (
      <section className="pt-10">
        <h1 className="text-2xl font-bold">找不到這張卡片</h1>
        <p className="mt-3 text-[var(--dim)]">{query.error instanceof Error ? query.error.message : "發生錯誤"}</p>
        <p className="mt-4"><button className="lc-btn primary" type="button" onClick={props.onHome}>回首頁查一個地點</button></p>
      </section>
    );
  }

  const { card, local } = query.data;
  const p = card.place;

  const picked = props.pickList.includes(card.id);
  const pickLabel = picked
    ? (props.pickList.length >= 2 ? `前往比較（${props.pickList.length} 個）` : "已加入比較")
    : props.pickList.length ? `加入比較（已選 ${props.pickList.length}）` : "加入比較";
  const onPick = () => {
    if (picked && props.pickList.length >= 2) { props.onCompare(props.pickList.slice(0, 4)); return; }
    props.onTogglePick(card.id);
  };

  return (
    <div className="pb-24 pt-6">
      <header>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="break-words text-[clamp(1.6rem,5vw,2.3rem)] font-extrabold leading-tight text-[var(--navy)]">{p.name}</h1>
          {p.approx ? <span className="lc-badge approx">約略位置</span> : null}
        </div>
        <p className="mt-2 text-[var(--dim)]">{p.displayName ?? placeSub(card)}</p>
        {card.notes.map((n, i) => <p key={i} className="lc-hint mt-1">{n}</p>)}
      </header>

      {local ? <div className="lc-warnbox">伺服器上的這張卡片已過期，這是你裝置保存的版本。</div> : null}

      <RefineBox card={card} toast={props.toast} onUpdated={(c) => {
        saveCardLocal(c);
        props.onRefreshRecent();
        queryClient.setQueryData(["card", props.id], { card: c, local: false });
      }} />

      <section className="lc-panel mt-5" aria-label="各面向佔比">
        <h2 className="lc-section-title">健檢結果</h2>
        <p className="lc-section-sub">每一項以百分比呈現，附最近距離與數量；沒有資料的項目直接標示未說明。</p>
        {card.facets.map((f) => (
          <div className="lc-facet" key={f.key}>
            <div className="lc-facet-head">
              <span className="lc-facet-name">{f.label}</span>
              {f.pct != null
                ? <span className="lc-facet-pct">{f.pct}<small>%</small></span>
                : <span className="lc-facet-pct na">未說明</span>}
            </div>
            {f.pct != null ? <div className="lc-bar" role="img" aria-label={`${f.label} ${f.pct}%`}><i style={{ width: `${f.pct}%` }} /></div> : null}
            <p className="lc-facet-detail">{f.detail}</p>
          </div>
        ))}
        {!card.places ? (
          <div className="mt-3">
            <p className="text-[0.95rem]">{card.placesError ?? "週邊資料暫時無法取得"}</p>
            <button className="lc-btn small mt-3" type="button" disabled={refreshMut.isPending} onClick={() => refreshMut.mutate()}>
              {refreshMut.isPending ? "分析中，約需 10–30 秒…" : "重新分析周邊"}
            </button>
          </div>
        ) : null}
      </section>

      {card.places ? <PlacesDetail card={card} /> : null}
      <RentPanel card={card} />

      <p className="mb-2 mt-6 text-[0.82rem] leading-relaxed text-[var(--dim)]">
        資料僅供參考，不構成法律或投資意見。週邊資料來自 OpenStreetMap，店家資訊可能不完整，距離為直線距離；座標來自 Nominatim 地名搜尋，路段級結果為約略位置。租金行情來自內政部實價登錄租賃資料（只含登記案件，已排除社會住宅），版本 {card.rentRef?.dataVersion ?? "—"}。淹水紀錄目前尚未接入可查詢的公開來源，標示為未說明。卡片建立：{new Date(card.createdAt).toLocaleDateString("zh-TW")}。
      </p>

      <div className="lc-bottom-bar">
        <div className="mx-auto grid w-full max-w-[1080px] grid-cols-3 gap-2.5">
          <button className="lc-btn primary" type="button" onClick={onPick}>{pickLabel}</button>
          <button className="lc-btn" type="button" onClick={async () => props.toast((await copyText(digest(card))) ? "重點已複製，可以直接貼到 LINE" : "複製失敗")}>複製重點</button>
          <button className="lc-btn" type="button" onClick={props.onHome}>再查一個地點</button>
        </div>
      </div>
    </div>
  );
}

/** 補地址修正：只補一項（約略位置時直接展開；精確位置時收在 details 裡） */
function RefineBox(props: { card: LocationCard; toast: (m: string) => void; onUpdated: (c: LocationCard) => void }) {
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const mut = useMutation({
    mutationFn: async () => (await api.refineCard({ id: props.card.id, address: address.trim() })) as { card: LocationCard },
    onSuccess: (res) => { props.onUpdated(res.card); props.toast("位置已更新，數字重新計算完成"); setAddress(""); },
    onError: (e) => setError(e instanceof Error ? e.message : "修正失敗，請再試一次"),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!address.trim()) { setError("先輸入要修正的地址或路段"); return; }
    setError(null);
    mut.mutate();
  };
  const form = (
    <form onSubmit={submit} className="mt-2 grid gap-2.5 sm:grid-cols-[1fr_auto]">
      <label className="sr-only" htmlFor={`refine-${props.card.id}`}>修正用的地址或路段</label>
      <input {...FIELDS.refineCard.address} className="lc-input" id={`refine-${props.card.id}`} type="text" autoComplete="off"
        placeholder="輸入正確地址或路段，例如：西屯區市政北七路" value={address} onChange={(e) => setAddress(e.target.value)} />
      <button className="lc-btn primary" type="submit" disabled={mut.isPending}>{mut.isPending ? "重新計算中…" : "修正位置"}</button>
      {error ? <div className="lc-error sm:col-span-2" role="alert">{error}</div> : null}
    </form>
  );
  if (props.card.place.approx) {
    return (
      <section className="lc-panel mt-5" style={{ background: "var(--warn-soft)", borderColor: "transparent" }}>
        <h2 className="text-[1.02rem] font-extrabold">這是約略位置，先看結果，要更準可以補地址</h2>
        <p className="mt-1 text-[0.92rem]">上面的數字是用附近路段的位置算的。知道正確地址的話，補上這一項就好，其他都不用重填。</p>
        {form}
      </section>
    );
  }
  return (
    <details className="mt-4">
      <summary className="cursor-pointer py-1 font-semibold text-[var(--navy)]">位置不正確？輸入地址修正</summary>
      <div className="lc-panel mt-2">{form}</div>
    </details>
  );
}

const PLACE_ROWS: [string, string, number][] = [
  ["convenience", "便利商店", 600], ["fresh", "市場／超市", 600], ["transit", "捷運／火車站", 1000], ["bus", "公車站", 400],
  ["food", "餐飲", 500], ["health", "藥局／診所", 600], ["park", "公園", 600], ["school", "國中小學", 800],
  ["kindergarten", "幼兒園", 800], ["parking", "停車場", 600], ["laundry", "洗衣店", 600],
];

function PlacesDetail({ card }: { card: LocationCard }) {
  const p = card.places;
  if (!p) return null;
  const s = p.summary;
  const tone = (v: number | null | undefined): string => (v == null ? "none" : v >= 70 ? "" : v >= 35 ? "mid" : "low");
  const partOf = (key: string): number | undefined => (key === "bus" ? p.amenity.parts["transit"] : p.amenity.parts[key]);
  const rows = PLACE_ROWS.map(([key, label, radius]) => {
    let item = s[key];
    let name = label;
    if (key === "transit") {
      const cands = ([["metro", "捷運站"], ["train", "火車站"]] as [string, string][]).filter(([k]) => s[k]).sort((a, b) => (s[a[0]]?.nearest.distance ?? 0) - (s[b[0]]?.nearest.distance ?? 0));
      const first = cands[0];
      item = first ? s[first[0]] : undefined;
      name = first ? first[1] : label;
    }
    const sub = !item
      ? `${radius} 公尺內沒有找到`
      : key === "food"
        ? `500 公尺內約 ${item.count} 間`
        : [item.nearest.name, item.count > 1 && key !== "transit" ? `${radius} 公尺內共 ${item.count} 處` : null].filter(Boolean).join("・");
    return (
      <div className="lc-place" key={key}>
        <span className="name"><span className={`lc-dot ${tone(key === "food" ? p.amenity.parts["food"] : partOf(key))}`} />{name}</span>
        <span className="dist">{key === "food" ? (item ? `${item.count} 間` : "0 間") : dist(item?.nearest?.distance)}</span>
        <small>{sub}</small>
      </div>
    );
  });
  const disRows = ([["fuel", "加油站"], ["funeral", "殯儀館／葬儀社"], ["substation", "變電所"], ["cemetery", "墓園"]] as [string, string][])
    .map(([cat, label]) => ({ label, item: s[cat] }))
    .filter((x) => x.item);
  const q = p.quiet;
  return (
    <section className="lc-panel mt-4">
      <h2 className="lc-section-title">周邊明細</h2>
      <p className="lc-section-sub">資料來自 OpenStreetMap，距離為直線距離{p.approxLocation ? "，以約略位置計算" : ""}。</p>
      {p.lowCoverage ? <div className="lc-warnbox" style={{ marginTop: 0, marginBottom: 12 }}>這一帶在 OpenStreetMap 上的店家資料偏少，數字可能低估，請以實際走訪為準。</div> : null}
      <div className="grid gap-x-8 lg:grid-cols-2">
        <div>{rows.slice(0, 6)}</div>
        <div>{rows.slice(6)}</div>
      </div>
      <h3 className="mt-5 text-base font-extrabold text-[var(--navy)]">噪音與環境來源</h3>
      {q.sources.length ? (
        <ul className="lc-quiet-list">{q.sources.map((x, i) => <li key={i}><b>{x.label}，約 {x.distance} 公尺</b><br />{x.why}</li>)}</ul>
      ) : (
        <p className="lc-quiet-ok">附近沒有找到明顯的噪音來源（鐵道、主幹道、夜店、宮廟、加油站、工業區）。</p>
      )}
      <h3 className="mt-5 text-base font-extrabold text-[var(--navy)]">嫌惡設施</h3>
      {disRows.length ? (
        <div>
          {disRows.map((x) => (
            <div className="lc-place" key={x.label}>
              <span className="name">{x.label}</span>
              <span className="dist">{dist(x.item?.nearest?.distance)}</span>
              <small>{[x.item?.nearest?.name, `查詢範圍內共 ${x.item?.count ?? 0} 處`].filter(Boolean).join("・")}</small>
            </div>
          ))}
        </div>
      ) : (
        <p className="lc-quiet-ok">查詢範圍（1 公里）內沒有找到加油站、殯葬、變電所、墓園。</p>
      )}
      <p className="lc-note">建議白天和晚上各去一次，噪音與人流差很多。</p>
    </section>
  );
}

/* ---------- 租金行情 ---------- */
function RentPanel({ card }: { card: LocationCard }) {
  const ref = card.rentRef;
  const [rent, setRent] = useState("");
  const [ping, setPing] = useState("");
  const [kind, setKind] = useState("整層住家");
  const [rooms, setRooms] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [market, setMarket] = useState<Market | null>(null);
  const mut = useMutation({
    mutationFn: async () => (await api.rentCheck({
      id: card.id, rent: Number(rent), ping: Number(ping),
      kind: kind as "整層住家" | "獨立套房" | "分租套房" | "雅房",
      rooms: rooms ? Number(rooms) : null,
    })) as { market: Market },
    onSuccess: (res) => setMarket(res.market),
    onError: (e) => setFormError(e instanceof Error ? e.message : "比對失敗，請再試一次"),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!rent || !ping) { setFormError("月租和坪數都要填，才能對照行情"); return; }
    setFormError(null);
    setMarket(null);
    mut.mutate();
  };

  return (
    <section className="lc-panel mt-4">
      <h2 className="lc-section-title">租金行情（實價登錄）</h2>
      {ref ? (
        <>
          <p className="lc-section-sub">{ref.city}{ref.district}的租賃行情，每坪月租中位數與四分位範圍。</p>
          <div className="overflow-x-auto">
            <table className="lc-rent-table">
              <thead><tr><th scope="col">類型</th><th scope="col">每坪中位數</th><th scope="col">常見範圍（P25–P75）</th><th scope="col">樣本</th></tr></thead>
              <tbody>
                {ref.kinds.map((k) => (
                  <tr key={k.kind}>
                    <td>{k.kind}</td>
                    <td><b>{money(k.medianPerPing)}</b></td>
                    <td>{money(k.p25PerPing)}–{money(k.p75PerPing)}</td>
                    <td>{k.n} 筆</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="lc-note">資料版本 {ref.dataVersion}，成交期間 {ref.period ? `${ym(ref.period.from)}–${ym(ref.period.to)}` : "—"}。這是整個行政區的分布，同一區不同路段仍有差異。</p>
        </>
      ) : (
        <p className="text-[0.95rem]">未說明：這個地點的行政區或實價登錄樣本不足，無法提供行情參考。</p>
      )}

      <h3 className="mt-6 text-base font-extrabold text-[var(--navy)]">手邊有一間在看？算它貴不貴</h3>
      <p className="lc-section-sub">填月租、坪數、類型，用原始比對規則對照同區同型態的實價登錄案件。</p>
      <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="grid gap-1.5">
          <span className="text-sm font-semibold">月租（元）</span>
          <input {...FIELDS.rentCheck.rent} className="lc-input" type="number" inputMode="decimal" placeholder="例如：18000" value={rent} onChange={(e) => setRent(e.target.value)} aria-label="月租" />
        </label>
        <label className="grid gap-1.5">
          <span className="text-sm font-semibold">坪數</span>
          <input {...FIELDS.rentCheck.ping} className="lc-input" type="number" inputMode="decimal" step="any" placeholder="例如：25" value={ping} onChange={(e) => setPing(e.target.value)} aria-label="坪數" />
        </label>
        <label className="grid gap-1.5">
          <span className="text-sm font-semibold">類型</span>
          <select className="lc-input" value={kind} onChange={(e) => setKind(e.target.value)} aria-label="房屋類型">
            {["整層住家", "獨立套房", "分租套房", "雅房"].map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </label>
        <label className="grid gap-1.5">
          <span className="text-sm font-semibold">房數（整層住家選填）</span>
          <input {...FIELDS.rentCheck.rooms} className="lc-input" type="number" inputMode="numeric" placeholder="例如：3" value={rooms} onChange={(e) => setRooms(e.target.value)} aria-label="房數" />
        </label>
        {formError ? <div className="lc-error sm:col-span-2 lg:col-span-4" role="alert">{formError}</div> : null}
        <div className="sm:col-span-2 lg:col-span-4">
          <button className="lc-btn primary small" type="submit" disabled={mut.isPending}>{mut.isPending ? "比對中…" : "比對這間的租金"}</button>
        </div>
      </form>
      {market ? <RentResult market={market} rent={Number(rent)} ping={Number(ping)} /> : null}
    </section>
  );
}

function RentResult({ market, rent, ping }: { market: Market; rent: number; ping: number }) {
  if (market.status !== "ok") {
    return (
      <div className="mt-4">
        <span className="lc-badge na">樣本不足／無法比對</span>
        <p className="mt-2">{market.reason}</p>
      </div>
    );
  }
  const m = market;
  const v = (k: string) => (m.perPing[k] ?? 0) * ping;
  const lo = Math.min(v("p5"), rent) * 0.92, hi = Math.max(v("p95"), rent) * 1.06;
  const pos = (x: number) => Math.min(97, Math.max(3, ((x - lo) / (hi - lo)) * 100));
  const scope = m.scope === "road" ? "同路段" : m.scope === "district" ? "同行政區" : "同縣市（本區樣本不足）";
  const reasonable = m.percentile != null ? 100 - m.percentile : null;
  return (
    <div className="mt-5">
      <p>
        <span className={`lc-badge ${m.verdict}`}>{VERDICT[m.verdict]}</span>
        　租金合理度 <b className="tabular-nums">{reasonable ?? "—"}%</b>（比同類案件中的 {m.percentile}% 還貴，範圍：{scope}）
      </p>
      <div className="lc-market-bar" role="img" aria-label={`這間租金 ${money(rent)}，合理區間 ${money(m.fairRange.low)} 到 ${money(m.fairRange.high)}`}>
        <div className="track" />
        <div className="band" style={{ left: `${pos(m.fairRange.low)}%`, width: `${pos(m.fairRange.high) - pos(m.fairRange.low)}%` }} />
        <div className="tick" style={{ left: `${pos(m.fairRange.mid)}%` }} />
        <div className="me" style={{ left: `${pos(rent)}%` }}>這間 {money(rent)}</div>
      </div>
      <div className="lc-scale"><span>較便宜 {money(v("p5"))}</span><span>較貴 {money(v("p95"))}</span></div>
      <div className="lc-kv">
        <div><small>合理區間（P25–P75）</small><b>{money(m.fairRange.low)}–{money(m.fairRange.high)}</b></div>
        <div><small>同類中位數</small><b>{money(m.fairRange.mid)}</b></div>
        <div><small>這間每坪租金</small><b>{money(m.unitPerPing)}</b></div>
        <div><small>與中位數差距</small><b>{m.diffFromMedianPct > 0 ? "+" : ""}{m.diffFromMedianPct}%</b></div>
      </div>
      <p className="lc-note">樣本 {m.n} 筆，成交期間 {ym(m.period.from)}–{ym(m.period.to)}，可信度{{ high: "高", medium: "中", low: "低" }[m.confidence]}。租金合理度是百分位的反向呈現：越便宜越高。</p>
    </div>
  );
}

/** 給 LINE 的純文字重點 */
function digest(card: LocationCard): string {
  const p = card.place;
  const f = (key: Facet["key"]) => facetOf(card, key);
  const pct = (key: Facet["key"]) => { const v = f(key)?.pct; return v == null ? "未說明" : `${v}%`; };
  const whole = card.rentRef?.kinds.find((k) => k.kind === "整層住家");
  return [
    `${p.name}｜地點健檢`,
    placeSub(card) + (p.approx ? "（約略位置）" : ""),
    `生活機能 ${pct("amenity")}・安寧度 ${pct("quiet")}・學區 ${pct("school")}・醫療 ${pct("medical")}・停車 ${pct("parking")}`,
    `嫌惡設施：${f("disamenity")?.detail ?? "未說明"}`,
    whole ? `本區整層住家每坪租金中位數 ${money(whole.medianPerPing)}（實價登錄 ${whole.n} 筆）` : null,
    "資料：OpenStreetMap、內政部實價登錄，僅供參考",
  ].filter(Boolean).join("\n");
}

/* ---------- 比較頁 ---------- */
type CmpRow = {
  label: string;
  get: (c: LocationCard) => number | null;
  fmt: (v: number | null, c: LocationCard) => string;
  best: "max" | "min" | null;
};

const CMP_ROWS: CmpRow[] = [
  { label: "生活機能", get: (c) => facetOf(c, "amenity")?.pct ?? null, fmt: (v) => (v == null ? "未說明" : `${v}%`), best: "max" },
  { label: "安寧度", get: (c) => facetOf(c, "quiet")?.pct ?? null, fmt: (v) => (v == null ? "未說明" : `${v}%`), best: "max" },
  { label: "學區", get: (c) => facetOf(c, "school")?.pct ?? null, fmt: (v) => (v == null ? "未說明" : `${v}%`), best: "max" },
  { label: "醫療", get: (c) => facetOf(c, "medical")?.pct ?? null, fmt: (v) => (v == null ? "未說明" : `${v}%`), best: "max" },
  { label: "停車", get: (c) => facetOf(c, "parking")?.pct ?? null, fmt: (v) => (v == null ? "未說明" : `${v}%`), best: "max" },
  { label: "嫌惡設施最近距離", get: (c) => facetOf(c, "disamenity")?.nearest ?? null, fmt: (v, c) => (facetOf(c, "disamenity")?.count === 0 ? "範圍內沒有" : dist(v)), best: "max" },
  { label: "最近超商", get: (c) => c.places?.summary["convenience"]?.nearest.distance ?? null, fmt: (v) => dist(v), best: "min" },
  {
    label: "最近捷運／火車站",
    get: (c) => {
      const ds = [c.places?.summary["metro"]?.nearest.distance, c.places?.summary["train"]?.nearest.distance].filter((d): d is number => d != null);
      return ds.length ? Math.min(...ds) : null;
    },
    fmt: (v) => dist(v), best: "min",
  },
  { label: "最近公車站", get: (c) => c.places?.summary["bus"]?.nearest.distance ?? null, fmt: (v) => dist(v), best: "min" },
  { label: "500 公尺內餐飲", get: (c) => c.places?.summary["food"]?.count ?? null, fmt: (v) => (v == null ? "—" : `${v} 間`), best: "max" },
  { label: "最近公園", get: (c) => c.places?.summary["park"]?.nearest.distance ?? null, fmt: (v) => dist(v), best: "min" },
  {
    label: "整層住家每坪租金中位數",
    get: (c) => c.rentRef?.kinds.find((k) => k.kind === "整層住家")?.medianPerPing ?? null,
    fmt: (v) => (v == null ? "未說明" : `${money(v)}／坪`),
    best: null,
  },
];

function bestTarget(vals: (number | null)[], best: "max" | "min" | null): number | null {
  if (!best) return null;
  const nums = vals.filter((x): x is number => x != null);
  if (nums.length < 2 || nums.every((x) => x === nums[0])) return null;
  return best === "max" ? Math.max(...nums) : Math.min(...nums);
}

function CompareView({ ids, onHome, onOpenCard }: { ids: string[]; onHome: () => void; onOpenCard: (id: string) => void }) {
  const query = useQuery({
    queryKey: ["compare", ids.join(",")],
    queryFn: async () => {
      const results = await Promise.all(ids.map((id) => loadCard(id).then((r) => r.card).catch(() => null)));
      return results.filter((c): c is LocationCard => c != null);
    },
  });

  if (ids.length < 2) {
    return (
      <section className="pt-10">
        <h1 className="text-2xl font-bold">比較地點</h1>
        <p className="mt-3 text-[var(--dim)]">請先在首頁的清單勾選 2 到 4 個地點。</p>
        <p className="mt-4"><button className="lc-btn primary" type="button" onClick={onHome}>回首頁</button></p>
      </section>
    );
  }
  if (query.isPending) return <LoadingView />;
  const cards = query.data ?? [];
  if (cards.length < 2) {
    return (
      <section className="pt-10">
        <h1 className="text-2xl font-bold">有地點找不到</h1>
        <p className="mt-3 text-[var(--dim)]">部分卡片已不存在，請重新選取。</p>
        <p className="mt-4"><button className="lc-btn primary" type="button" onClick={onHome}>回首頁</button></p>
      </section>
    );
  }

  const head = (c: LocationCard) => (
    <>
      <button type="button" className="text-left font-bold text-[var(--navy)]" onClick={() => onOpenCard(c.id)}>{c.place.name}</button>
      <br />
      <small className="lc-hint">{placeSub(c)}{c.place.approx ? "・約略位置" : ""}</small>
    </>
  );

  return (
    <div className="pt-6">
      <section>
        <h1 className="text-[clamp(1.7rem,5vw,2.4rem)] font-extrabold leading-tight text-[var(--navy)]">地點比較</h1>
        <p className="mt-2 max-w-[38em] text-[var(--dim)]">每一項的最佳以橘紅標示；全部相同的項目不標示。租金中位數只列出供參考，不判定最佳。</p>
      </section>

      {/* 平板以上：並排表格 */}
      <div className="lc-cmp-scroll mt-5 hidden md:block">
        <table className="lc-cmp">
          <thead>
            <tr>
              <th scope="col" />
              {cards.map((c) => <th key={c.id} scope="col">{head(c)}</th>)}
            </tr>
          </thead>
          <tbody>
            {CMP_ROWS.map((row) => {
              const vals = cards.map(row.get);
              const target = bestTarget(vals, row.best);
              return (
                <tr key={row.label}>
                  <th scope="row">{row.label}</th>
                  {cards.map((c, i) => {
                    const isBest = target != null && vals[i] === target;
                    return (
                      <td key={c.id} className={`num${isBest ? " best" : ""}`}>
                        <span className="val">{row.fmt(vals[i] ?? null, c)}</span>
                        {isBest ? <span className="lc-best-tag">最佳</span> : null}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* 手機：依項目分組上下堆疊 */}
      <div className="lc-panel mt-5 md:hidden">
        {CMP_ROWS.map((row) => {
          const vals = cards.map(row.get);
          const target = bestTarget(vals, row.best);
          return (
            <div className="lc-stack-group" key={row.label}>
              <h2 className="mb-1 text-[0.95rem] font-extrabold text-[var(--navy)]">{row.label}</h2>
              {cards.map((c, i) => {
                const isBest = target != null && vals[i] === target;
                return (
                  <div className={`lc-stack-row${isBest ? " best" : ""}`} key={c.id}>
                    <span className="min-w-0 truncate">{c.place.name}</span>
                    <span className="val tabular-nums">
                      {row.fmt(vals[i] ?? null, c)}
                      {isBest ? <span className="lc-best-tag">最佳</span> : null}
                    </span>
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>

      <p className="py-5 text-[0.82rem] text-[var(--dim)]">
        資料僅供參考，不構成法律或投資意見。<br />
        <button type="button" className="mt-2 font-semibold text-[var(--navy)]" onClick={onHome}>← 回首頁</button>
      </p>
    </div>
  );
}
