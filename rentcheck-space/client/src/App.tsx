// 地點健檢前端（企劃書 v2）：搜尋 → 報告（各面向佔比＋子項細條＋明細）→ 比較。
// 路由用 URL hash：報告 #/p?lat=&lng=&n=、比較 #/compare?p=，連結可分享且不含金鑰。
// Google 金鑰只存瀏覽器 localStorage，由瀏覽器直接呼叫 Google Places，不經過伺服器。
// 所有外部內容都透過 React 文字節點渲染（等同 textContent 政策，無 XSS 面）。
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiRequest } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import type { Facet, GeoSuggestion, LocationCard, Market } from "../../server/src/lib/types";
import type { SelectionInput } from "../../server/src/lib/card";

const FIELDS = actionFields<typeof Actions>();
type CreateReq = ApiRequest<typeof api, "createCard">;

/* ---------- 小工具 ---------- */
const money = (n: number | null | undefined): string => (n == null ? "—" : `NT$${Math.round(n).toLocaleString("en-US")}`);
const dist = (m: number | null | undefined): string => (m == null ? "未說明" : m < 1000 ? `${m} 公尺` : `${(m / 1000).toFixed(1)} 公里`);
const ym = (n: number): string => `${String(n).slice(0, 4)}/${String(n).slice(4)}`;
const VERDICT: Record<string, string> = { very_low: "異常偏低", low: "偏低", fair: "合理", high: "偏高", very_high: "明顯偏高" };
const facetOf = (c: LocationCard, key: Facet["key"]): Facet | undefined => c.facets.find((f) => f.key === key);
const placeSub = (c: LocationCard): string => [c.place.city, c.place.district, c.place.road].filter(Boolean).join("");
const precisionLabel = (c: LocationCard): string | null => {
  const p = c.place.precision ?? (c.place.approx ? "road" : "exact");
  return p === "road" ? "約略位置（路段）" : p === "district" ? "約略位置（行政區）" : null;
};
const placesIncomplete = (c: LocationCard): boolean => {
  if (!c.places) return true;
  const g = c.places.groups;
  return g != null && (!g.near || !g.mid || !g.far);
};

const store = {
  get<T>(key: string, fallback: T): T {
    try { const v = localStorage.getItem(key); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; }
  },
  set(key: string, val: unknown) { try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* 隱私模式等情況，忽略 */ } },
  remove(key: string) { try { localStorage.removeItem(key); } catch { /* 忽略 */ } },
};

/* ---------- 比較清單（存瀏覽器，座標為主鍵） ---------- */
export interface CompareEntry { name: string; label?: string; lat: number; lng: number; approx: boolean }
const cmpKey = (e: { lat: number; lng: number }): string => `${e.lat.toFixed(4)},${e.lng.toFixed(4)}`;
const entryToSelection = (e: CompareEntry): SelectionInput => ({
  name: e.name, lat: e.lat, lng: e.lng, approx: e.approx, precision: e.approx ? "road" : "exact",
});
function encodeEntries(entries: CompareEntry[]): string {
  return entries.map((e) => [e.lat.toFixed(5), e.lng.toFixed(5), e.approx ? "1" : "0", encodeURIComponent(e.label ?? e.name)].join(",")).join(";");
}
function parseEntries(p: string): CompareEntry[] {
  const out: CompareEntry[] = [];
  for (const seg of p.split(";")) {
    const parts = seg.split(",");
    if (parts.length < 4) continue;
    const lat = Number(parts[0]), lng = Number(parts[1]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    let name = "地點";
    try { name = decodeURIComponent(parts.slice(3).join(",")) || "地點"; } catch { /* 保留預設 */ }
    out.push({ name, lat, lng, approx: parts[2] === "1" });
  }
  return out.slice(0, 4);
}
const placeHash = (name: string, lat: number, lng: number, precision?: string): string =>
  `#/p?lat=${lat}&lng=${lng}&n=${encodeURIComponent(name)}${precision && precision !== "exact" ? `&a=${precision}` : ""}`;

/* ---------- Google Places（瀏覽器直呼，金鑰不經過伺服器） ---------- */
const normCity = (s: string): string => s.replace(/台/g, "臺");
function parseSecondary(text: string | undefined): { city: string | null; district: string | null } {
  if (!text) return { city: null, district: null };
  const t = normCity(text);
  const city = t.match(/(臺北市|新北市|桃園市|臺中市|臺南市|高雄市|基隆市|新竹市|嘉義市|新竹縣|苗栗縣|彰化縣|南投縣|雲林縣|嘉義縣|屏東縣|宜蘭縣|花蓮縣|臺東縣|澎湖縣|金門縣|連江縣)/)?.[1] ?? null;
  const rest = (city ? t.replace(city, "") : t).replace(/^臺灣/, "").replace(/^台灣/, "");
  const district = rest.match(/([一-鿿]{1,3}?[區鄉鎮])/)?.[1] ?? null;
  return { city, district };
}

interface GoogleAutocompleteResponse {
  suggestions?: { placePrediction?: { placeId?: string; text?: { text?: string }; structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } } } }[];
}
async function googleAutocomplete(apiKey: string, q: string, sessionToken: string): Promise<GeoSuggestion[]> {
  const res = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": apiKey,
      "x-goog-field-mask": "suggestions.placePrediction.placeId,suggestions.placePrediction.text,suggestions.placePrediction.structuredFormat",
    },
    body: JSON.stringify({
      input: q, languageCode: "zh-TW", regionCode: "TW",
      locationBias: { circle: { center: { latitude: 24.1477, longitude: 120.6736 }, radius: 50000 } },
      sessionToken,
    }),
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) {
    if (res.status === 400 || res.status === 403) throw new Error("Google API 金鑰無法使用（可能尚未啟用 Places API (New) 或金鑰有限制）");
    throw new Error(`Google 搜尋暫時失敗（HTTP ${res.status}）`);
  }
  const json = (await res.json()) as GoogleAutocompleteResponse;
  const out: GeoSuggestion[] = [];
  for (const s of json.suggestions ?? []) {
    const p = s.placePrediction;
    if (!p?.placeId) continue;
    const main = p.structuredFormat?.mainText?.text?.trim();
    const full = p.text?.text?.trim() ?? main ?? "";
    if (!full) continue;
    const { city, district } = parseSecondary(p.structuredFormat?.secondaryText?.text ?? full);
    out.push({ label: main || full, displayName: full, typeLabel: "Google 地點", lat: 0, lng: 0, city, district, road: null, approx: false, placeId: p.placeId });
  }
  return out.slice(0, 6);
}

interface GoogleDetailsResponse {
  displayName?: { text?: string };
  formattedAddress?: string;
  location?: { latitude?: number; longitude?: number };
  addressComponents?: { longText?: string; types?: string[] }[];
}
async function googleDetails(apiKey: string, placeId: string, sessionToken: string): Promise<SelectionInput> {
  const res = await fetch(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=zh-TW&sessionToken=${encodeURIComponent(sessionToken)}`, {
    headers: { "x-goog-api-key": apiKey, "x-goog-field-mask": "displayName,formattedAddress,location,addressComponents" },
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) throw new Error(res.status === 400 || res.status === 403 ? "Google API 金鑰無法使用，請到設定確認金鑰" : `Google 地點解析暫時失敗（HTTP ${res.status}）`);
  const json = (await res.json()) as GoogleDetailsResponse;
  const lat = json.location?.latitude, lng = json.location?.longitude;
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error("這個地點沒有座標資料，換一個建議試試");
  const comps = json.addressComponents ?? [];
  const byType = (t: string): string | null => comps.find((c) => c.types?.includes(t))?.longText?.trim() || null;
  const cityRaw = byType("administrative_area_level_1");
  const city = cityRaw ? normCity(cityRaw) : null;
  const district = [byType("administrative_area_level_3"), byType("administrative_area_level_2"), byType("locality")]
    .find((v) => v && /[區鄉鎮市]$/.test(v) && v !== city) ?? null;
  return {
    name: json.displayName?.text?.trim() || json.formattedAddress?.trim() || "未命名地點",
    displayName: json.formattedAddress ?? null,
    lat, lng, city, district, road: byType("route"), approx: false, precision: "exact",
  };
}

const GOOGLE_KEY_LS = "lc.gkey";
const googleKeySaved = (): string => { try { return localStorage.getItem(GOOGLE_KEY_LS) ?? ""; } catch { return ""; } };

/* ---------- 路由（URL hash） ---------- */
type View =
  | { name: "home" }
  | { name: "settings" }
  | { name: "card"; sel: SelectionInput }
  | { name: "compare"; entries: CompareEntry[] | null };

function parseHash(): View {
  const h = location.hash.replace(/^#/, "");
  if (h.startsWith("/p")) {
    const q = new URLSearchParams(h.slice(h.indexOf("?") + 1));
    const lat = Number(q.get("lat")), lng = Number(q.get("lng"));
    const a = q.get("a");
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat !== 0) {
      const precision = a === "road" || a === "district" ? a : "exact";
      return { name: "card", sel: { name: q.get("n") ?? "地點", lat, lng, approx: precision !== "exact", precision } };
    }
  }
  if (h.startsWith("/compare")) {
    const q = new URLSearchParams(h.slice(h.indexOf("?") + 1));
    const p = q.get("p");
    return { name: "compare", entries: p ? parseEntries(p) : null };
  }
  if (h.startsWith("/settings")) return { name: "settings" };
  return { name: "home" };
}

export function App() {
  const queryClient = useQueryClient();
  const [view, setView] = useState<View>(() => parseHash());
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toast = (msg: string) => {
    setToastMsg(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(null), 2600);
  };
  const [homeError, setHomeError] = useState<string | null>(null);
  const [cmp, setCmp] = useState<CompareEntry[]>(() => store.get<CompareEntry[]>("lc.cmp", []));
  const cmpJson = useRef("");

  useEffect(() => {
    const on = () => setView(parseHash());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  useEffect(() => { window.scrollTo(0, 0); }, [view.name, view.name === "card" ? cmpKey(view.sel) : ""]);
  // 分享連結帶入的比較清單 → 同步進本機清單
  useEffect(() => {
    if (view.name === "compare" && view.entries) {
      const j = JSON.stringify(view.entries);
      if (j !== cmpJson.current) { cmpJson.current = j; setCmp(view.entries); store.set("lc.cmp", view.entries); }
    }
  }, [view]);

  const toggleCompare = (entry: CompareEntry) => {
    setCmp((prev) => {
      let next: CompareEntry[];
      if (prev.some((e) => cmpKey(e) === cmpKey(entry))) {
        next = prev.filter((e) => cmpKey(e) !== cmpKey(entry));
      } else if (prev.length >= 4) {
        toast("最多比較 4 個，請先移除一個");
        return prev;
      } else {
        next = [...prev, entry];
        toast(`已加入比較（${next.length}/4）`);
      }
      store.set("lc.cmp", next);
      cmpJson.current = JSON.stringify(next);
      return next;
    });
  };
  const updateCmp = (next: CompareEntry[]) => { setCmp(next); store.set("lc.cmp", next); cmpJson.current = JSON.stringify(next); };

  const createMut = useMutation({
    mutationFn: async (body: CreateReq) => (await api.createCard(body)) as { card: LocationCard; reused: boolean },
    onSuccess: (res) => {
      const card = res.card;
      queryClient.setQueryData(["placecard", card.place.lat.toFixed(4), card.place.lng.toFixed(4)], { card });
      setHomeError(null);
      location.hash = placeHash(card.place.name, card.place.lat, card.place.lng, card.place.precision ?? (card.place.approx ? "road" : "exact"));
    },
    onError: (e) => setHomeError(e instanceof Error ? e.message : "發生錯誤，請再試一次"),
  });

  const goCompare = () => { location.hash = cmp.length ? `#/compare?p=${encodeEntries(cmp)}` : "#/compare"; };

  return (
    <div className="mx-auto w-full max-w-[1080px] px-5 pb-28 sm:px-8">
      {createMut.isPending ? (
        <LoadingView />
      ) : view.name === "card" ? (
        <CardView
          sel={view.sel}
          cmp={cmp}
          onToggleCompare={toggleCompare}
          toast={toast}
          onHome={() => { location.hash = "#/"; }}
        />
      ) : view.name === "compare" ? (
        <CompareView
          entries={cmp}
          onUpdate={updateCmp}
          onHome={() => { location.hash = "#/"; }}
          onOpenPlace={(e) => { location.hash = placeHash(e.label ?? e.name, e.lat, e.lng, e.approx ? "road" : "exact"); }}
        />
      ) : view.name === "settings" ? (
        <SettingsView onBack={() => { location.hash = "#/"; }} />
      ) : (
        <HomeView
          error={homeError}
          cmp={cmp}
          onToggleCompare={toggleCompare}
          onCompare={goCompare}
          onOpenSettings={() => { location.hash = "#/settings"; }}
          onOpenPlace={(e) => { location.hash = placeHash(e.label ?? e.name, e.lat, e.lng, e.approx ? "road" : "exact"); }}
          onSubmit={(body) => { setHomeError(null); createMut.mutate(body); }}
        />
      )}
      <div className="lc-bottom-bar">
        <div className="mx-auto flex w-full max-w-[1080px] items-center justify-between gap-3">
          <span className="text-sm text-[var(--dim)]">{cmp.length ? `已選 ${cmp.length} 個地點` : "看完報告可以加入比較，最多 4 個"}</span>
          <button className="lc-btn primary small" type="button" onClick={goCompare}>比較（{cmp.length}）</button>
        </div>
      </div>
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

/* ---------- 搜尋框（建議清單；Google 瀏覽器直呼／Nominatim 伺服器代理） ---------- */
type SuggestResult = { suggestions: GeoSuggestion[]; engine: "google" | "nominatim"; googleError: string | null };

function SearchBox(props: { onSubmit: (body: CreateReq) => void; onOpenSettings: () => void; autoFocus?: boolean }) {
  const [text, setText] = useState("");
  const [debounced, setDebounced] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [error, setError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [gkey] = useState<string>(() => googleKeySaved());
  const tokenRef = useRef<string>(crypto.randomUUID());

  // 停止輸入後才查：Google 模式 0.4 秒、Nominatim 模式 0.8 秒（企劃書 4／6.3）
  useEffect(() => {
    const t = setTimeout(() => setDebounced(text), gkey ? 400 : 800);
    return () => clearTimeout(t);
  }, [text, gkey]);

  const ready = open && debounced.trim().length >= 2;
  const suggest = useQuery({
    queryKey: ["suggest", debounced, gkey ? "g" : "n"],
    queryFn: async (): Promise<SuggestResult> => {
      if (gkey) {
        try {
          const hits = await googleAutocomplete(gkey, debounced.trim(), tokenRef.current);
          if (hits.length) return { suggestions: hits, engine: "google", googleError: null };
        } catch (e) {
          const msg = e instanceof Error ? e.message : "Google 搜尋失敗";
          const res = await api.searchPlaces({ q: debounced });
          return { suggestions: (res.suggestions ?? []) as GeoSuggestion[], engine: "nominatim", googleError: msg };
        }
        const res = await api.searchPlaces({ q: debounced });
        return { suggestions: (res.suggestions ?? []) as GeoSuggestion[], engine: "nominatim", googleError: null };
      }
      const res = await api.searchPlaces({ q: debounced });
      return { suggestions: (res.suggestions ?? []) as GeoSuggestion[], engine: "nominatim", googleError: null };
    },
    enabled: ready,
    staleTime: 60_000,
  });
  const suggestions = suggest.data?.suggestions ?? [];
  const engine = suggest.data?.engine ?? (gkey ? "google" : "nominatim");
  const googleError = suggest.data?.googleError ?? null;
  const showList = ready;
  const noHits = showList && !suggest.isFetching && suggest.data != null && suggestions.length === 0;

  const choose = async (s: GeoSuggestion) => {
    setOpen(false);
    setError(null);
    if (s.placeId) {
      setResolving(true);
      try {
        const sel = await googleDetails(gkey, s.placeId, tokenRef.current);
        tokenRef.current = crypto.randomUUID(); // 一次搜尋工作階段結束，換新 token
        props.onSubmit({ selection: sel });
      } catch (e) {
        setError(e instanceof Error ? e.message : "解析這個地點失敗，請再試一次");
      } finally {
        setResolving(false);
      }
      return;
    }
    props.onSubmit({
      selection: {
        name: s.label, displayName: s.displayName, lat: s.lat, lng: s.lng,
        city: s.city, district: s.district, road: s.road, approx: s.approx,
        precision: s.approx ? "road" : "exact",
      },
    });
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (showList && active >= 0 && suggestions[active]) { void choose(suggestions[active]); return; }
    if (!text.trim()) { setError("先輸入想查的社區、地址、路名或地標"); return; }
    setError(null);
    props.onSubmit({ query: text.trim() });
  };

  return (
    <div>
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
              role="combobox"
              aria-expanded={showList}
              aria-controls="place-suggest"
              aria-activedescendant={active >= 0 ? `place-opt-${active}` : undefined}
              onFocus={() => setOpen(true)}
              onChange={(e) => { setText(e.target.value); setOpen(true); setActive(-1); }}
              onKeyDown={(e) => {
                if (e.key === "Escape") { setOpen(false); return; }
                if (!showList || !suggestions.length) return;
                if (e.key === "ArrowDown") { e.preventDefault(); setActive((v) => Math.min(suggestions.length - 1, v + 1)); }
                if (e.key === "ArrowUp") { e.preventDefault(); setActive((v) => Math.max(-1, v - 1)); }
              }}
            />
            {showList ? (
              <ul className="lc-suggest" role="listbox" id="place-suggest" aria-label="地點建議">
                {suggestions.map((s, i) => (
                  <li key={`${s.placeId ?? `${s.lat},${s.lng}`},${i}`}>
                    <button type="button" id={`place-opt-${i}`} className={`lc-suggest-item${i === active ? " active" : ""}`} role="option" aria-selected={i === active}
                      onMouseDown={(e) => { e.preventDefault(); void choose(s); }}>
                      <span className="nm">{s.label}</span>
                      <span className="tp">{s.typeLabel}{s.approx ? "・約略" : ""}</span>
                      <span className="ad">{s.displayName}</span>
                    </button>
                  </li>
                ))}
                {suggest.isFetching ? <li className="px-3 py-2.5 text-[0.9rem] text-[var(--dim)]">搜尋中…</li> : null}
                {noHits ? (
                  <li className="px-3 py-2.5">
                    <p className="text-[0.9rem] text-[var(--dim)]">沒有找到建議。可以改打附近的路名或行政區，或用附近路段先估算，之後再補地址修正。</p>
                    <button type="button" className="lc-btn small primary mt-2" onClick={() => { setError(null); props.onSubmit({ query: text.trim() }); }}>
                      用附近路段先估算
                    </button>
                  </li>
                ) : null}
              </ul>
            ) : null}
          </div>
          <button className="lc-btn primary" type="submit" disabled={resolving}>{resolving ? "定位中…" : "開始健檢"}</button>
        </div>
        {error ? <div className="lc-error mt-2" role="alert">{error}</div> : null}
      </form>

      <p className="mt-3 text-[0.88rem] text-[var(--dim)]" role="status">
        {gkey ? (
          googleError
            ? <>搜尋來源：<b className="text-[var(--text)]">OpenStreetMap</b>（Google 金鑰目前無法使用：{googleError}）</>
            : engine === "google"
              ? <>搜尋來源：<b className="text-[var(--text)]">Google 地點</b></>
              : <>搜尋來源：<b className="text-[var(--text)]">OpenStreetMap</b>（這一筆 Google 沒有結果，改用 OpenStreetMap 補找）</>
        ) : (
          <>搜尋來源：<b className="text-[var(--text)]">OpenStreetMap</b>（較少社區名稱）</>
        )}
        {"　"}
        <button type="button" className="font-semibold text-[var(--accent-text)] underline" onClick={props.onOpenSettings}>
          {gkey ? "Google 金鑰設定" : "設定 Google 金鑰"}
        </button>
      </p>
    </div>
  );
}

/* ---------- 設定頁（單一欄位：Google 金鑰，只存瀏覽器） ---------- */
function SettingsView(props: { onBack: () => void }) {
  const [draft, setDraft] = useState<string>(() => googleKeySaved());
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const hasKey = googleKeySaved() !== "";

  const testAndSave = async () => {
    const k = draft.trim();
    if (!k) { setErr("先貼上金鑰，或按「清除」回到 OpenStreetMap 搜尋"); return; }
    setTesting(true);
    setErr(null);
    setMsg(null);
    try {
      await googleAutocomplete(k, "逢甲夜市", crypto.randomUUID());
      try { localStorage.setItem(GOOGLE_KEY_LS, k); } catch { /* 忽略 */ }
      setMsg("測試成功，金鑰已儲存。之後搜尋會改用 Google 地點。");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "測試失敗，金鑰沒有儲存");
    } finally {
      setTesting(false);
    }
  };
  const clear = () => {
    store.remove(GOOGLE_KEY_LS);
    setDraft("");
    setErr(null);
    setMsg("已清除金鑰，搜尋改回 OpenStreetMap。");
  };

  return (
    <section className="pt-10">
      <h1 className="text-[1.6rem] font-bold text-[var(--navy)]">設定 Google 金鑰</h1>
      <p className="mt-2 max-w-[38em] text-[var(--dim)]">
        貼上你自己的 Google Maps Platform 金鑰，搜尋會改用 Google 地點（打簡稱、少打幾個字也能找到社區與地標）。
        沒有金鑰時用 OpenStreetMap 搜尋，社區名稱較常查不到。
      </p>
      <div className="mt-6 max-w-[720px]">
        <label className="grid gap-1.5">
          <span className="text-sm font-semibold">Google Maps Platform 金鑰</span>
          <input {...FIELDS.searchPlaces.googleKey} className="lc-input" type="text" autoComplete="off" spellCheck={false}
            placeholder="貼上 API 金鑰（AIza 開頭）" value={draft} onChange={(e) => { setDraft(e.target.value); setMsg(null); setErr(null); }}
            aria-label="Google Maps Platform 金鑰" />
        </label>
        <div className="mt-3 flex flex-wrap gap-2">
          <button className="lc-btn small primary" type="button" disabled={testing} onClick={() => void testAndSave()}>{testing ? "測試中…" : "測試並儲存"}</button>
          {hasKey ? <button className="lc-btn small" type="button" onClick={clear}>清除</button> : null}
          <button className="lc-btn small" type="button" onClick={props.onBack}>回搜尋</button>
        </div>
        {msg ? <p className="lc-hint mt-3" role="status">{msg}</p> : null}
        {err ? <div className="lc-error mt-3" role="alert">{err}</div> : null}
        <p className="lc-note max-w-[42em]">
          金鑰只存在這台裝置的瀏覽器（localStorage），由瀏覽器直接向 Google 查詢，不送到本服務的伺服器、不寫入網址、不放進分享連結。
          金鑰由你自行申請與負責，用量與費用由金鑰擁有者承擔；建議在 Google 後台把金鑰限制為「HTTP 參照網址」只允許本站網域，
          並限制只能呼叫 Places API，以免金鑰外洩被盜用。申請方式見 <a href="https://cloud.google.com/docs/authentication/api-keys?hl=zh-TW" target="_blank" rel="noreferrer">Google Cloud 官方說明</a>，
          並在專案裡啟用「Places API (New)」。
        </p>
      </div>
    </section>
  );
}

/* ---------- 首頁 ---------- */
function HomeView(props: {
  error: string | null;
  cmp: CompareEntry[];
  onToggleCompare: (e: CompareEntry) => void;
  onCompare: () => void;
  onOpenSettings: () => void;
  onOpenPlace: (e: CompareEntry) => void;
  onSubmit: (body: CreateReq) => void;
}) {
  return (
    <>
      <section className="pt-10 sm:pt-16">
        <h1 className="max-w-[720px] text-[30px] font-bold leading-[1.2] text-[var(--navy)] sm:text-[44px]">
          看房前，先看這個地點周圍有什麼
        </h1>
        <div className="mt-8 max-w-[720px]">
          <SearchBox onSubmit={props.onSubmit} onOpenSettings={props.onOpenSettings} autoFocus />
        </div>
        {props.error ? <div className="lc-error mt-4 max-w-[720px]" role="alert">{props.error}</div> : null}
      </section>

      {props.cmp.length ? (
        <section className="mt-14 max-w-[720px]">
          <h2 className="text-[1.15rem] font-bold text-[var(--navy)]">比較清單（{props.cmp.length}/4）</h2>
          <ul className="mt-3 grid list-none gap-2 p-0">
            {props.cmp.map((e) => (
              <li key={cmpKey(e)} className="lc-recent-item lc-lift" style={{ gridTemplateColumns: "1fr auto" }}>
                <div className="min-w-0">
                  <button type="button" className="block w-full truncate text-left font-bold" onClick={() => props.onOpenPlace(e)}>{e.label ?? e.name}</button>
                  <small className="block text-[var(--dim)]">{e.approx ? "約略位置" : "精確位置"}</small>
                </div>
                <button type="button" className="lc-btn small" onClick={() => props.onToggleCompare(e)}>移除</button>
              </li>
            ))}
          </ul>
          <p className="mt-4">
            <button className="lc-btn small primary" type="button" disabled={props.cmp.length < 2} onClick={props.onCompare}>
              開始比較（{props.cmp.length} 個地點）
            </button>
          </p>
        </section>
      ) : null}

      <p className="mt-16 pb-4 text-[0.82rem] leading-relaxed text-[var(--dim)]">
        資料來源：週邊資料為 OpenStreetMap；地點搜尋為 OpenStreetMap／Nominatim，設定自己的金鑰後可改用 Google 地點；租金行情為內政部實價登錄租賃資料 115S3（已排除社會住宅）。資料僅供參考，不構成法律、投資或估價意見。
      </p>
    </>
  );
}

/* ---------- 報告頁 ---------- */
function CardView(props: {
  sel: SelectionInput;
  cmp: CompareEntry[];
  onToggleCompare: (e: CompareEntry) => void;
  toast: (msg: string) => void;
  onHome: () => void;
}) {
  const queryClient = useQueryClient();
  const qkey = ["placecard", props.sel.lat.toFixed(4), props.sel.lng.toFixed(4)];
  const query = useQuery({
    queryKey: qkey,
    queryFn: async () => (await api.createCard({ selection: props.sel })) as { card: LocationCard },
    staleTime: 5 * 60_000,
  });

  const card = query.data?.card;
  const refreshMut = useMutation({
    mutationFn: async () => (await api.refreshPlaces({ id: card?.id ?? "" })) as { card: LocationCard },
    onSuccess: (res) => queryClient.setQueryData(qkey, { card: res.card }),
    onError: (e) => props.toast(e instanceof Error ? e.message : "重新分析失敗"),
  });

  if (query.isPending) return <LoadingView />;
  if (query.isError || !card) {
    return (
      <section className="pt-10">
        <h1 className="text-2xl font-bold">找不到這個地點</h1>
        <p className="mt-3 text-[var(--dim)]">{query.error instanceof Error ? query.error.message : "發生錯誤，請再試一次"}</p>
        <p className="mt-4"><button className="lc-btn primary" type="button" onClick={props.onHome}>回首頁查一個地點</button></p>
      </section>
    );
  }

  const p = card.place;
  const prec = precisionLabel(card);
  const entry: CompareEntry = { name: p.name, lat: p.lat, lng: p.lng, approx: p.approx };
  const inCmp = props.cmp.some((e) => cmpKey(e) === cmpKey(entry));
  const incomplete = placesIncomplete(card);

  // 舊卡片可能沒有租金面向，補上後再依固定順序呈現
  const facets = [...card.facets];
  if (!facets.some((f) => f.key === "rent")) {
    const rentFacet: Facet = { key: "rent", label: "租金行情", pct: null, nearest: null, count: null, detail: card.rentRef ? "本區租金行情見下方" : "未說明：樣本不足" };
    const fi = facets.findIndex((f) => f.key === "flood");
    if (fi >= 0) facets.splice(fi, 0, rentFacet); else facets.push(rentFacet);
  }

  return (
    <div className="pt-6">
      <header>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="break-words text-[clamp(1.6rem,5vw,2.3rem)] font-bold leading-tight text-[var(--navy)]">{p.name}</h1>
          {prec ? <span className="lc-badge approx">{prec}</span> : null}
        </div>
        <p className="mt-2 text-[var(--dim)]">{p.displayName ?? placeSub(card)}</p>
        {card.notes.map((n, i) => <p key={i} className="lc-hint mt-1">{n}</p>)}
        <div className="mt-4 flex flex-wrap gap-2">
          <button className="lc-btn small primary" type="button" onClick={() => props.onToggleCompare(entry)}>
            {inCmp ? "已加入比較（按此移除）" : "加入比較"}
          </button>
        </div>
      </header>

      <RefineBox card={card} toast={props.toast} onUpdated={(c) => queryClient.setQueryData(qkey, { card: c })} />

      {card.places?.lowCoverage ? <div className="lc-warnbox">這一帶在 OpenStreetMap 上的店家資料偏少，數字可能低估，請以實際走訪為準。</div> : null}
      {card.places?.truncated ? <div className="lc-warnbox">這一帶的週邊資料量過大，可能不完整。</div> : null}

      <main>
        {facets.map((f) => f.key === "rent"
          ? <RentSection key={f.key} card={card} />
          : <FacetSection key={f.key} card={card} facet={f} />)}
      </main>

      {incomplete ? (
        <div className="mt-2">
          <p className="text-[0.95rem]">{card.places ? "週邊資料有一部分查詢失敗，相關面向先標示未說明。" : (card.placesError ?? "週邊資料暫時無法取得")}</p>
          <button className="lc-btn small mt-3" type="button" disabled={refreshMut.isPending} onClick={() => refreshMut.mutate()}>
            {refreshMut.isPending ? "分析中，約需 10–30 秒…" : "重新分析周邊"}
          </button>
        </div>
      ) : null}

      <footer className="mb-2 mt-8 text-[0.82rem] leading-relaxed text-[var(--dim)]">
        <p>資料僅供參考，不構成法律、投資或估價意見。</p>
        <p className="mt-1">
          資料來源：週邊與地點資料來自 OpenStreetMap（依 ODbL 標示出處），店家資訊可能不完整，數量是下限，距離為直線距離；
          租金行情來自內政部實價登錄租賃資料（只含登記案件，已排除社會住宅），版本 {card.rentRef?.dataVersion ?? "115S3"}，本版只有租金行情，不含買賣成交價。
          嫌惡設施與停車的距離門檻是本服務的參考值，非法規標準。卡片建立：{new Date(card.createdAt).toLocaleDateString("zh-TW")}。
        </p>
        <p className="mt-3"><button type="button" className="font-semibold text-[var(--navy)]" onClick={props.onHome}>← 再查一個地點</button></p>
      </footer>
    </div>
  );
}

/** 補地址修正：只補一項（約略位置時直接展開；精確位置時按「補地址」展開） */
function RefineBox(props: { card: LocationCard; toast: (m: string) => void; onUpdated: (c: LocationCard) => void }) {
  const [address, setAddress] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const mut = useMutation({
    mutationFn: async () => (await api.refineCard({ id: props.card.id, address: address.trim() })) as { card: LocationCard },
    onSuccess: (res) => { props.onUpdated(res.card); props.toast("位置已更新，數字重新計算完成"); setAddress(""); setOpen(false); },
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
      <label className="sr-only" htmlFor={`refine-${props.card.id}`}>補上地址修正位置</label>
      <input {...FIELDS.refineCard.address} className="lc-input" id={`refine-${props.card.id}`} type="text" autoComplete="off"
        placeholder="輸入正確地址或路段，例如：西屯區市政北七路" value={address} onChange={(e) => setAddress(e.target.value)} />
      <button className="lc-btn primary" type="submit" disabled={mut.isPending}>{mut.isPending ? "重新計算中…" : "修正位置"}</button>
      {error ? <div className="lc-error sm:col-span-2" role="alert">{error}</div> : null}
    </form>
  );
  if (props.card.place.approx) {
    return (
      <section className="mt-5 rounded-[12px] p-4" style={{ background: "var(--warn-soft)" }}>
        <h2 className="text-[1.02rem] font-bold">這是約略位置，先看結果，要更準可以補地址</h2>
        <p className="mt-1 text-[0.92rem]">上面的數字是用附近路段的位置算的。知道正確地址的話，補上這一項就好，其他都不用重填。</p>
        {form}
      </section>
    );
  }
  return (
    <div className="mt-4">
      <button type="button" className="lc-btn small" aria-expanded={open} onClick={() => setOpen((v) => !v)}>補地址</button>
      {open ? <div className="lc-panel mt-2">{form}</div> : null}
    </div>
  );
}

/* ---------- 面向區塊（左：名稱＋大數字；右：子項細條＋明細） ---------- */
function SubRow({ sub }: { sub: NonNullable<Facet["subs"]>[number] }) {
  return (
    <div className="lc-subrow">
      <span className="nm">{sub.label}</span>
      {sub.pct != null
        ? <span className="lc-bar" role="img" aria-label={`${sub.label} ${sub.pct}%`}><i style={{ width: `${sub.pct}%` }} /></span>
        : <span className="text-[0.9rem] italic text-[var(--na)]">未說明</span>}
      <span className="rt">
        {sub.pct != null ? <b>{sub.pct}%</b> : null}
        {sub.nearest != null ? `・最近 ${dist(sub.nearest)}` : ""}
        {sub.count != null ? `・共 ${sub.count}` : ""}
      </span>
      {sub.note ? <span className="nt">{sub.note}</span> : null}
    </div>
  );
}

function FacetSection({ card, facet }: { card: LocationCard; facet: Facet }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="lc-facet" aria-label={facet.label}>
      <div className="grid gap-3 md:grid-cols-[1fr_2fr] md:gap-10">
        <div>
          <h2 className="lc-facet-name">{facet.label}</h2>
          {facet.pct != null
            ? <div className="lc-facet-pct">{facet.pct}<small>%</small></div>
            : <div className="lc-facet-pct na">未說明</div>}
          <p className="lc-facet-meta">
            {facet.nearest != null ? `最近 ${dist(facet.nearest)}` : ""}
            {facet.count != null ? `${facet.nearest != null ? "・" : ""}共 ${facet.count}` : ""}
          </p>
        </div>
        <div className="min-w-0">
          <p className="lc-facet-detail" style={{ marginTop: 0 }}>{facet.detail}</p>
          {facet.subs?.length ? <div className="mt-2">{facet.subs.map((s) => <SubRow key={s.label} sub={s} />)}</div> : null}
          <button type="button" className="lc-facet-more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? "收合明細 ▲" : "看明細 ▼"}
          </button>
          {open ? <div className="lc-facet-body"><FacetDetail card={card} facetKey={facet.key} /></div> : null}
        </div>
      </div>
    </section>
  );
}

/* ---------- 面向明細（點開看完整清單） ---------- */
function GroupList({ card, cat, label, showAll }: { card: LocationCard; cat: string; label: string; showAll?: boolean }) {
  const [all, setAll] = useState(false);
  const bucket = card.places?.summary[cat];
  if (!bucket) {
    return showAll ? (
      <div className="lc-detail-group">
        <h4 className="lc-detail-title">{label}</h4>
        <p className="lc-hint">範圍內查無（OSM）</p>
      </div>
    ) : null;
  }
  const items = all ? bucket.sample : bucket.sample.slice(0, 8);
  return (
    <div className="lc-detail-group">
      <h4 className="lc-detail-title">{label}<span>共 {bucket.count} 處</span></h4>
      <ul className="lc-detail-list">
        {items.map((it, i) => (
          <li key={i}>
            <span className="min-w-0 break-words">{it.name ?? "未命名"}{it.note ? <span className="text-[var(--dim)]">（{it.note}）</span> : null}</span>
            <span className="dist">{dist(it.distance)}</span>
          </li>
        ))}
      </ul>
      {!all && bucket.sample.length > 8 ? (
        <button type="button" className="lc-cmp-more" onClick={() => setAll(true)}>看全部（最近 {bucket.sample.length} 筆）</button>
      ) : null}
      {bucket.count > bucket.sample.length ? <p className="lc-hint mt-1">共 {bucket.count} 筆，依距離列出最近 {bucket.sample.length} 筆。</p> : null}
    </div>
  );
}

function BucketGroups({ card, groups, emptyText, showAll }: {
  card: LocationCard;
  groups: { cat: string; label: string }[];
  emptyText: string;
  showAll?: boolean;
}) {
  const s = card.places?.summary;
  if (!s) return <p className="lc-facet-detail">未說明：週邊資料暫時無法取得。</p>;
  if (!showAll && !groups.some((g) => s[g.cat])) return <p className="lc-facet-detail">{emptyText}</p>;
  return (
    <div className="grid gap-x-8 md:grid-cols-2">
      {groups.map((g) => <GroupList key={g.cat} card={card} cat={g.cat} label={g.label} showAll={showAll} />)}
    </div>
  );
}

/** 每個面向點開後的完整內容（報告頁與比較頁共用） */
function FacetDetail({ card, facetKey }: { card: LocationCard; facetKey: Facet["key"] }) {
  const p = card.places;
  if (facetKey === "flood") {
    return <p className="lc-facet-detail">未說明：目前沒有接入公開的淹水資料，本項不代表沒有淹水風險。</p>;
  }
  if (facetKey === "rent") return <RentKindsDetail card={card} />;
  if (!p) return <p className="lc-facet-detail">未說明：週邊資料暫時無法取得，回到報告上方可以重新分析周邊。</p>;
  switch (facetKey) {
    case "amenity":
      return (
        <>
          <BucketGroups card={card} emptyText="查詢範圍內沒有找到生活機能設施。"
            groups={[
              { cat: "convenience", label: "便利商店" }, { cat: "fresh", label: "市場／超市" },
              { cat: "food", label: "餐飲" }, { cat: "metro", label: "捷運站" },
              { cat: "train", label: "火車站" }, { cat: "bus", label: "公車站" },
              { cat: "park", label: "公園／遊戲場" }, { cat: "laundry", label: "洗衣店" },
              { cat: "health", label: "藥局／診所" },
            ]} />
          <p className="lc-note">資料來自 OpenStreetMap，距離為直線距離{p.approxLocation ? "，以約略位置計算" : ""}；沒有列出的類別代表查詢範圍內沒有找到。</p>
        </>
      );
    case "quiet":
      return p.quiet.sources.length ? (
        <>
          <ul className="lc-quiet-list">
            {p.quiet.sources.map((x, i) => <li key={i}><b>{x.label}，約 {x.distance} 公尺，扣 {x.penalty} 分</b><br />{x.why}</li>)}
          </ul>
          <p className="lc-note">建議白天和晚上各去一次，噪音與人流差很多。</p>
        </>
      ) : (
        <p className="lc-quiet-ok">附近沒有找到明顯的噪音來源（鐵道、主幹道、酒吧／夜店、宮廟、加油站、工業區）。建議白天和晚上各去一次確認。</p>
      );
    case "school":
      return (
        <>
          <BucketGroups card={card} emptyText="查詢範圍內沒有找到學校或幼兒園。"
            groups={[
              { cat: "school_elem", label: "國小" }, { cat: "school_junior", label: "國中" },
              { cat: "school_senior", label: "高中職" }, { cat: "kindergarten", label: "幼兒園" },
              { cat: "university", label: "大專院校" }, { cat: "school", label: "其他學校" },
            ]} />
          <p className="lc-note">這是距離，不是學區範圍；就讀學校請以教育局公告為準。</p>
        </>
      );
    case "medical":
      return <BucketGroups card={card} emptyText="查詢範圍內沒有找到醫院、診所或藥局。"
        groups={[{ cat: "hospital", label: "醫院" }, { cat: "clinic", label: "診所" }, { cat: "pharmacy", label: "藥局" }]} />;
    case "parking":
      return (
        <>
          <BucketGroups card={card} emptyText="查詢範圍內沒有找到公共停車場。"
            groups={[{ cat: "parking", label: "停車場" }]} />
          <p className="lc-note">停車場的容量、收費、月租：未說明（OpenStreetMap 多半沒有這些資料）。社區自有車位、車位配比無法由本服務得知。</p>
        </>
      );
    case "disamenity":
      return (
        <>
          <BucketGroups card={card} emptyText="查詢範圍內沒有找到嫌惡設施。" showAll
            groups={[
              { cat: "funeral", label: "殯葬設施" }, { cat: "cemetery", label: "墓園" },
              { cat: "substation", label: "變電所" }, { cat: "fuel", label: "加油站" },
            ]} />
          <p className="lc-note">距離門檻是本服務的參考值，非法規標準。</p>
        </>
      );
    default:
      return null;
  }
}

/* ---------- 租金行情（面向區塊＋租金試算） ---------- */
function RentKindsDetail({ card }: { card: LocationCard }) {
  const ref = card.rentRef;
  if (!ref) return <p className="lc-facet-detail">未說明：這個地點的行政區或實價登錄樣本不足。</p>;
  return (
    <ul className="lc-detail-list">
      {ref.kinds.map((k) => (
        <li key={k.kind}>
          <span>{k.kind}（樣本 {k.n} 筆）</span>
          <span className="dist">{money(k.medianPerPing)}／坪</span>
        </li>
      ))}
    </ul>
  );
}

function RentSection({ card }: { card: LocationCard }) {
  const ref = card.rentRef;
  const whole = ref?.kinds.find((k) => k.kind === "整層住家") ?? ref?.kinds[0];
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
    if (!rent || !ping) { setFormError("租金與坪數要兩項都填，才能對照同區同類型的分布；只填一項不下判斷。"); return; }
    setFormError(null);
    setMarket(null);
    mut.mutate();
  };

  return (
    <section className="lc-facet" aria-label="租金行情">
      <div className="grid gap-3 md:grid-cols-[1fr_2fr] md:gap-10">
        <div>
          <h2 className="lc-facet-name">租金行情</h2>
          {whole
            ? <div className="mt-2"><span className="text-[2rem] font-bold tabular-nums leading-none">{money(whole.medianPerPing)}</span><span className="text-[var(--dim)]">／坪・月</span></div>
            : <div className="lc-facet-pct na">未說明</div>}
          <p className="lc-facet-meta">{whole ? `${whole.kind}每坪中位數` : "行政區或樣本不足"}</p>
        </div>
        <div className="min-w-0">
          {ref ? (
            <>
              <p className="lc-facet-detail" style={{ marginTop: 0 }}>{ref.city}{ref.district}的租賃行情（實價登錄，比對範圍：行政區）。</p>
              <div className="overflow-x-auto">
                <table className="lc-rent-table">
                  <thead><tr><th scope="col">類型</th><th scope="col">每坪中位數</th><th scope="col">P25–P75</th><th scope="col">樣本</th></tr></thead>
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
              <p className="lc-note">資料版本 {ref.dataVersion}，成交期間 {ref.period ? `${ym(ref.period.from)}–${ym(ref.period.to)}` : "—"}。樣本少於 5 筆的類型不列出、不下判斷；同一區不同路段仍有差異。</p>
            </>
          ) : (
            <p className="lc-facet-detail" style={{ marginTop: 0 }}>未說明：這個地點的行政區或實價登錄樣本不足，無法提供行情參考。</p>
          )}

          <h3 className="mt-6 text-base font-bold text-[var(--navy)]">租金試算</h3>
          <p className="lc-facet-detail">手邊有一間在看，填月租與坪數，對照同區同類型的實價登錄分布。</p>
          <form onSubmit={submit} className="mt-2 grid gap-3 sm:grid-cols-2">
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
            {formError ? <div className="lc-error sm:col-span-2" role="alert">{formError}</div> : null}
            <div className="sm:col-span-2">
              <button className="lc-btn primary small" type="submit" disabled={mut.isPending}>{mut.isPending ? "比對中…" : "比對這間的租金"}</button>
            </div>
          </form>
          {market ? <RentResult market={market} rent={Number(rent)} ping={Number(ping)} /> : null}
        </div>
      </div>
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
  return (
    <div className="mt-5">
      <p>
        <span className={`lc-badge ${m.verdict}`}>{VERDICT[m.verdict]}</span>
        {m.percentile != null ? <>　這間租金比 <b className="tabular-nums">{100 - m.percentile}%</b> 的同類案件便宜（比對範圍：{scope}）</> : null}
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
      <p className="lc-note">樣本 {m.n} 筆，成交期間 {ym(m.period.from)}–{ym(m.period.to)}，可信度{{ high: "高", medium: "中", low: "低" }[m.confidence]}。試算結果不影響其他面向的佔比。</p>
    </div>
  );
}

/* ---------- 比較頁 ---------- */
interface CRow {
  key: string;
  label: string;
  best: "max" | "min" | null;
  tag: string;
  value: (c: LocationCard) => number | null;
  text: (c: LocationCard) => string;
  detailKey?: Facet["key"];
}

function buildRows(cards: (LocationCard | null)[]): CRow[] {
  const rows: CRow[] = [];
  const facetRow = (key: Facet["key"], label: string): CRow => ({
    key, label, best: "max", tag: "最佳",
    value: (c) => facetOf(c, key)?.pct ?? null,
    text: (c) => { const v = facetOf(c, key)?.pct; return v == null ? "未說明" : `${v}%`; },
    detailKey: key,
  });
  const subRows = (key: Facet["key"]): CRow[] => {
    const labels: string[] = [];
    for (const c of cards) {
      if (!c) continue;
      for (const s of facetOf(c, key)?.subs ?? []) if (!labels.includes(s.label)) labels.push(s.label);
    }
    return labels.map((label) => ({
      key: `${key}:${label}`, label: `　${label}`, best: "max" as const, tag: "最佳",
      value: (c) => facetOf(c, key)?.subs?.find((s) => s.label === label)?.pct ?? null,
      text: (c) => {
        const s = facetOf(c, key)?.subs?.find((x) => x.label === label);
        if (!s || s.pct == null) return "未說明";
        return `${s.pct}%${s.nearest != null ? `・最近 ${dist(s.nearest)}` : ""}${s.count != null ? `・共 ${s.count}` : ""}`;
      },
      detailKey: key,
    }));
  };
  rows.push(facetRow("amenity", "生活機能"), ...subRows("amenity"));
  rows.push({
    key: "nearest-convenience", label: "最近超商", best: "min", tag: "最近",
    value: (c) => c.places?.summary["convenience"]?.nearest.distance ?? null,
    text: (c) => dist(c.places?.summary["convenience"]?.nearest.distance),
    detailKey: "amenity",
  });
  rows.push({
    key: "food-count", label: "500 公尺內餐飲", best: "max", tag: "最多",
    value: (c) => c.places?.summary["food"]?.count ?? null,
    text: (c) => (c.places?.summary["food"] ? `${c.places.summary["food"].count} 間` : "未說明"),
    detailKey: "amenity",
  });
  rows.push(facetRow("quiet", "安寧度"), ...subRows("quiet"));
  rows.push(facetRow("school", "學校"), ...subRows("school"));
  rows.push(facetRow("medical", "醫療"), ...subRows("medical"));
  rows.push(facetRow("parking", "停車"), ...subRows("parking"));
  rows.push(facetRow("disamenity", "嫌惡設施"), ...subRows("disamenity"));
  rows.push({
    key: "rent", label: "整層住家每坪租金中位數", best: "min", tag: "最低",
    value: (c) => c.rentRef?.kinds.find((k) => k.kind === "整層住家")?.medianPerPing ?? null,
    text: (c) => { const v = c.rentRef?.kinds.find((k) => k.kind === "整層住家")?.medianPerPing; return v == null ? "未說明" : `${money(v)}／坪`; },
    detailKey: "rent",
  });
  rows.push({
    key: "flood", label: "淹水紀錄", best: null, tag: "",
    value: () => null, text: () => "未說明", detailKey: "flood",
  });
  return rows;
}

function bestTarget(vals: (number | null)[], best: "max" | "min" | null): number | null {
  if (!best) return null;
  const nums = vals.filter((x): x is number => x != null);
  if (nums.length < 2 || nums.every((x) => x === nums[0])) return null;
  return best === "max" ? Math.max(...nums) : Math.min(...nums);
}

function CompareView(props: {
  entries: CompareEntry[];
  onUpdate: (next: CompareEntry[]) => void;
  onHome: () => void;
  onOpenPlace: (e: CompareEntry) => void;
}) {
  const [openRow, setOpenRow] = useState<string | null>(null);
  const entries = props.entries;
  const queries = useQueries({
    queries: entries.map((e) => ({
      queryKey: ["placecard", e.lat.toFixed(4), e.lng.toFixed(4)],
      queryFn: async () => (await api.createCard({ selection: entryToSelection(e) })) as { card: LocationCard },
      staleTime: 5 * 60_000,
    })),
  });
  const cards = queries.map((q) => q.data?.card ?? null);

  if (entries.length < 2) {
    return (
      <section className="pt-10">
        <h1 className="text-2xl font-bold">比較地點</h1>
        <p className="mt-3 text-[var(--dim)]">
          {entries.length === 1 ? "目前只有 1 個地點，再加入一個就能並排比較（最多 4 個）。" : "還沒有加入任何地點。先查一個地點，在報告按「加入比較」。"}
        </p>
        <p className="mt-4"><button className="lc-btn primary" type="button" onClick={props.onHome}>回首頁查地點</button></p>
      </section>
    );
  }

  const rows = buildRows(cards);
  const rename = (i: number, label: string) => props.onUpdate(entries.map((e, j) => (j === i ? { ...e, label } : e)));
  const remove = (i: number) => props.onUpdate(entries.filter((_, j) => j !== i));

  const headCell = (e: CompareEntry, i: number) => (
    <div className="min-w-0">
      <label className="sr-only" htmlFor={`cmp-name-${i}`}>地點 {i + 1} 的自訂名稱</label>
      <input {...FIELDS.createCard.selection.name} id={`cmp-name-${i}`} className="w-full min-h-[44px] rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-2 py-1 font-bold text-[var(--navy)]"
        value={e.label ?? e.name} onChange={(ev) => rename(i, ev.target.value)} />
      <small className="lc-hint block">{e.approx ? "約略位置" : "精確位置"}</small>
      <span className="mt-1 flex gap-3">
        <button type="button" className="text-[0.85rem] font-semibold text-[var(--accent-text)]" onClick={() => props.onOpenPlace(e)}>看報告</button>
        <button type="button" className="text-[0.85rem] font-semibold text-[var(--dim)]" onClick={() => remove(i)}>移除</button>
      </span>
    </div>
  );

  const cellContent = (row: CRow, i: number) => {
    const c = cards[i];
    if (!c) return <span className="text-[var(--dim)]">{queries[i]?.isError ? "查不到" : "分析中…"}</span>;
    const vals = cards.map((cc) => (cc ? row.value(cc) : null));
    const target = bestTarget(vals, row.best);
    const isBest = target != null && vals[i] === target;
    return (
      <span className={isBest ? "font-bold text-[var(--accent-text)]" : undefined}>
        {row.text(c)}
        {isBest ? <span className="lc-best-tag">{row.tag}</span> : null}
      </span>
    );
  };

  const detailBlock = (row: CRow) => (
    <div className="grid gap-5 sm:grid-cols-2">
      {entries.map((e, i) => {
        const c = cards[i];
        return (
          <div key={cmpKey(e)} className="min-w-0">
            <h3 className="mb-1 text-[0.92rem] font-bold text-[var(--navy)]">{e.label ?? e.name}</h3>
            {c && row.detailKey ? <FacetDetail card={c} facetKey={row.detailKey} /> : <p className="lc-facet-detail">分析中…</p>}
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="pt-6">
      <section>
        <h1 className="text-[clamp(1.7rem,5vw,2.4rem)] font-bold leading-tight text-[var(--navy)]">地點比較</h1>
        <p className="mt-2 max-w-[38em] text-[var(--dim)]">
          每一列標出最佳：佔比最高標「最佳」、距離最近標「最近」、數量最多標「最多」；租金每坪中位數最低標「最低」，不稱最佳。
          平手全部標示，「未說明」不參與。每列可點開看逐地點明細。這個頁面的網址可以傳給別人看，不含金鑰。
        </p>
      </section>

      {/* 桌機：並排表格 */}
      <div className="lc-cmp-scroll mt-5 hidden lg:block">
        <table className="lc-cmp">
          <thead>
            <tr>
              <th scope="col" />
              {entries.map((e, i) => <th key={cmpKey(e)} scope="col">{headCell(e, i)}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const isOpen = openRow === row.key;
              return [
                <tr key={row.key}>
                  <th scope="row">
                    {row.label}
                    {row.detailKey ? (
                      <button type="button" className="lc-cmp-more" aria-expanded={isOpen}
                        onClick={() => setOpenRow(isOpen ? null : row.key)}>
                        {isOpen ? "收合 ▲" : "明細 ▼"}
                      </button>
                    ) : null}
                  </th>
                  {entries.map((e, i) => {
                    const vals = cards.map((cc) => (cc ? row.value(cc) : null));
                    const isBest = bestTarget(vals, row.best) != null && vals[i] === bestTarget(vals, row.best);
                    return <td key={cmpKey(e)} className={`num${isBest ? " best" : ""}`}><span className="val">{cellContent(row, i)}</span></td>;
                  })}
                </tr>,
                isOpen ? (
                  <tr key={`${row.key}-detail`} className="lc-cmp-detail-row">
                    <td />
                    <td colSpan={entries.length}>{detailBlock(row)}</td>
                  </tr>
                ) : null,
              ];
            })}
          </tbody>
        </table>
      </div>

      {/* 手機／平板：依項目分組，地點上下堆疊（平板兩欄） */}
      <div className="mt-5 lg:hidden">
        <div className="grid gap-4 sm:grid-cols-2">
          {entries.map((e, i) => <div key={cmpKey(e)} className="lc-panel">{headCell(e, i)}</div>)}
        </div>
        <div className="lc-panel mt-4">
          {rows.map((row) => {
            const isOpen = openRow === row.key;
            const vals = cards.map((cc) => (cc ? row.value(cc) : null));
            const target = bestTarget(vals, row.best);
            return (
              <div className="lc-stack-group" key={row.key}>
                <div className="flex items-baseline justify-between gap-3">
                  <h2 className="mb-1 text-[0.95rem] font-bold text-[var(--navy)]">{row.label}</h2>
                  {row.detailKey ? (
                    <button type="button" className="lc-cmp-more" aria-expanded={isOpen}
                      onClick={() => setOpenRow(isOpen ? null : row.key)}>
                      {isOpen ? "收合 ▲" : "明細 ▼"}
                    </button>
                  ) : null}
                </div>
                {entries.map((e, i) => {
                  const isBest = target != null && vals[i] === target;
                  return (
                    <div className={`lc-stack-row${isBest ? " best" : ""}`} key={cmpKey(e)}>
                      <span className="min-w-0 truncate">{e.label ?? e.name}</span>
                      <span className="val tabular-nums">{cellContent(row, i)}</span>
                    </div>
                  );
                })}
                {isOpen ? <div className="mt-2">{detailBlock(row)}</div> : null}
              </div>
            );
          })}
        </div>
      </div>

      <p className="py-5 text-[0.82rem] text-[var(--dim)]">
        資料僅供參考，不構成法律、投資或估價意見。週邊資料來自 OpenStreetMap，可能不完整。<br />
        <button type="button" className="mt-2 font-semibold text-[var(--navy)]" onClick={props.onHome}>← 回首頁</button>
      </p>
    </div>
  );
}
