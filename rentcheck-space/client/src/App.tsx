// 地點健檢前端（企劃書 v3 M1）：搜尋 → 決策報告（一句話結論、價格、學區、災害、交通、生活）→ 決策比較表。
// 路由用 URL hash：報告 #/p?lat=&lng=&n=、比較 #/compare?p=、設定 #/settings，連結可分享。
// 搜尋：設定頁貼上 Google API 金鑰（只存裝置瀏覽器 localStorage、不經過伺服器）時走 Google Places 瀏覽器直呼
// （Autocomplete 帶 session token，選定後 Place Details 取精確座標，社區名稱也查得到）；
// Google 是主要搜尋路徑：沒有金鑰時搜尋框下方明確提示「設定 Google 金鑰」並附設定頁入口；
// 沒有金鑰或 Google 失敗／無結果時才退回 OpenStreetMap／Nominatim，搜尋框下方永遠明示目前搜尋來源。
// 每個地點另提供「在 Google Maps 開啟」連結（官方 Maps URLs，免金鑰）。
// 所有外部內容都透過 React 文字節點渲染（等同 textContent 政策，無 XSS 面）。
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiRequest } from "./api";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import type { Facet, GeoSuggestion, LocationCard, Market, PriceCheckResult } from "../../server/src/lib/types";
import { Chevron, HazardSection, HazardSummary, HeadlineBox, PriceSection, PriceSummaryTable, ReportSources, SchoolSection, SchoolSummary, TransitSection, TransitSummary } from "./Report";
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

/* ---------- 在 Google Maps 開啟（官方 Maps URLs API，免金鑰；手機會開 App、桌機開網頁版） ---------- */
const gmapsUrl = (lat: number, lng: number): string => `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
function GmapLink(props: { lat: number; lng: number; className?: string }) {
  return (
    <a className={props.className ?? "lc-btn small"} href={gmapsUrl(props.lat, props.lng)} target="_blank" rel="noreferrer">
      在 Google Maps 開啟
    </a>
  );
}

/* ---------- Google Places（瀏覽器直呼）：SearchBox 與設定頁使用；金鑰只存 localStorage，不經過伺服器 ---------- */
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
export async function googleAutocomplete(apiKey: string, q: string, sessionToken: string): Promise<GeoSuggestion[]> {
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
export async function googleDetails(apiKey: string, placeId: string, sessionToken: string): Promise<SelectionInput> {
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

export const GOOGLE_KEY_LS = "lc.gkey";
export const googleKeySaved = (): string => { try { return localStorage.getItem(GOOGLE_KEY_LS) ?? ""; } catch { return ""; } };

/** Places Autocomplete 的 session token：同一輪搜尋共用一個，選定地點（呼叫 Details）後換新，讓整輪只收一次詳情費 */
function newSessionToken(): string {
  try { return crypto.randomUUID(); } catch { return `s-${Date.now()}-${Math.random().toString(36).slice(2)}`; }
}

/* ---------- 路由（URL hash） ---------- */
type View =
  | { name: "home" }
  | { name: "card"; sel: SelectionInput }
  | { name: "compare"; entries: CompareEntry[] | null }
  | { name: "settings" };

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
      ) : view.name === "settings" ? (
        <SettingsView onHome={() => { location.hash = "#/"; }} />
      ) : view.name === "compare" ? (
        <CompareView
          entries={cmp}
          onUpdate={updateCmp}
          onHome={() => { location.hash = "#/"; }}
          onOpenPlace={(e) => { location.hash = placeHash(e.label ?? e.name, e.lat, e.lng, e.approx ? "road" : "exact"); }}
        />
      ) : (
        <HomeView
          error={homeError}
          cmp={cmp}
          onToggleCompare={toggleCompare}
          onCompare={goCompare}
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
  const phases = ["正在找這個地點…", "查詢周邊生活機能與噪音來源…", "對照買賣實價登錄、學區與災害潛勢…", "整理決策報告…"];
  useEffect(() => {
    const timers = [3000, 8000, 16000].map((ms, i) => setTimeout(() => setPhase(i + 1), ms));
    return () => timers.forEach(clearTimeout);
  }, []);
  return (
    <section className="py-16 text-center">
      <div className="lc-spinner" aria-hidden="true" />
      <h2 className="text-xl font-semibold">正在產生這個地點的決策報告</h2>
      <p role="status" aria-live="polite" className="mt-2">{phases[phase]}</p>
      <p className="lc-hint mt-2">通常需要 10 到 30 秒，週邊資料來自公開地圖服務。</p>
    </section>
  );
}

/* ---------- 搜尋框（建議清單；有 Google 金鑰走 Places 直呼，無金鑰走 Nominatim 伺服器代理） ---------- */
type SuggestResult = { suggestions: GeoSuggestion[]; engine: "google" | "nominatim"; googleError: string | null; googleEmpty: boolean };

/** 建議清單每筆的「在 Google Maps 開啟」連結：Google 建議還沒解析座標，改用名稱＋place_id 查 */
const gmapSuggestUrl = (s: GeoSuggestion): string =>
  s.placeId
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(s.displayName)}&query_place_id=${encodeURIComponent(s.placeId)}`
    : gmapsUrl(s.lat, s.lng);

function SearchBox(props: { onSubmit: (body: CreateReq) => void; autoFocus?: boolean }) {
  const [text, setText] = useState("");
  const [debounced, setDebounced] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [error, setError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const [gkey] = useState<string>(() => googleKeySaved());
  const sessionRef = useRef<string>("");
  const sessionToken = (): string => {
    if (!sessionRef.current) sessionRef.current = newSessionToken();
    return sessionRef.current;
  };

  // 停止輸入後才查：Google 0.4 秒、Nominatim 0.8 秒（節流，企劃書 6.3）
  useEffect(() => {
    const t = setTimeout(() => setDebounced(text), gkey ? 400 : 800);
    return () => clearTimeout(t);
  }, [text, gkey]);

  const ready = open && debounced.trim().length >= 2;
  const suggest = useQuery({
    queryKey: ["suggest", debounced, gkey ? "google" : "nominatim"],
    queryFn: async (): Promise<SuggestResult> => {
      if (gkey) {
        try {
          const hits = await googleAutocomplete(gkey, debounced, sessionToken());
          if (hits.length) return { suggestions: hits, engine: "google", googleError: null, googleEmpty: false };
          // Google 沒有結果：退回 Nominatim，但畫面要明示，不默默切換
          const res = await api.searchPlaces({ q: debounced });
          return { suggestions: (res.suggestions ?? []) as GeoSuggestion[], engine: "nominatim", googleError: null, googleEmpty: true };
        } catch (e) {
          // Google 失敗 → 退回 Nominatim，並把原因帶回畫面明示
          const res = await api.searchPlaces({ q: debounced });
          return {
            suggestions: (res.suggestions ?? []) as GeoSuggestion[],
            engine: "nominatim",
            googleError: e instanceof Error ? e.message : "Google 搜尋失敗",
            googleEmpty: false,
          };
        }
      }
      const res = await api.searchPlaces({ q: debounced });
      return { suggestions: (res.suggestions ?? []) as GeoSuggestion[], engine: "nominatim", googleError: null, googleEmpty: false };
    },
    enabled: ready,
    staleTime: 60_000,
  });
  const suggestions = suggest.data?.suggestions ?? [];
  const showList = ready;
  const noHits = showList && !suggest.isFetching && suggest.data != null && suggestions.length === 0;

  const choose = async (s: GeoSuggestion) => {
    if (resolving) return;
    setOpen(false);
    setError(null);
    if (s.placeId) {
      // Google 建議：先用 Place Details（同一個 session token）換精確座標再產卡，之後換新 token 開下一輪
      setResolving(true);
      try {
        const sel = await googleDetails(gkey, s.placeId, sessionToken());
        sessionRef.current = "";
        props.onSubmit({ selection: sel });
      } catch (e) {
        setError(e instanceof Error ? e.message : "取得這個地點的位置失敗，請再試一次");
      } finally {
        setResolving(false);
      }
      return;
    }
    props.onSubmit({
      selection: {
        name: s.label, displayName: s.displayName, lat: s.lat, lng: s.lng,
        city: s.city, district: s.district, road: s.road, approx: s.approx,
        precision: s.approx ? "road" : "exact", village: s.village ?? null,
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
                  <li key={`${s.lat},${s.lng},${i}`}>
                    <button type="button" id={`place-opt-${i}`} className={`lc-suggest-item${i === active ? " active" : ""}`} role="option" aria-selected={i === active}
                      onMouseDown={(e) => { e.preventDefault(); void choose(s); }}>
                      <span className="nm">{s.label}</span>
                      <span className="tp">{s.layer === "local" ? "本地社區索引・" : ""}{s.typeLabel}{s.approx ? "・約略" : ""}</span>
                      <span className="ad">{s.displayName}</span>
                    </button>
                    <a className="lc-gmap-suggest" href={gmapSuggestUrl(s)} target="_blank" rel="noreferrer"
                      aria-label={`在 Google Maps 開啟 ${s.label}`}>
                      在 Google Maps 開啟 ↗
                    </a>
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
          <button className="lc-btn primary" type="submit">開始健檢</button>
        </div>
        {error ? <div className="lc-error mt-2" role="alert">{error}</div> : null}
        {resolving ? <p className="lc-hint mt-2" role="status">正在取得這個地點的精確位置…</p> : null}
      </form>

      <p className="lc-source" role="status">
        <span className={`lc-dot ${gkey ? "" : "mid"}`} aria-hidden="true" />
        {gkey ? "Google Maps 搜尋中" : "目前用 OpenStreetMap，社區名稱可能查不到"}
        {gkey ? <a href="#/settings">搜尋設定</a> : null}
      </p>
      {!gkey ? (
        <div className="lc-keynotice">
          <div>
            <b>設定 Google 金鑰，社區名稱才找得到</b>
            <p>OpenStreetMap 查不到多數社區與建案名稱。貼上自己的 Google 金鑰後，搜尋改走 Google Maps；金鑰只存在這台裝置。</p>
          </div>
          <a className="lc-btn small primary" href="#/settings">去設定金鑰</a>
        </div>
      ) : null}
      {suggest.data?.googleError ? (
        <p className="lc-warnbox" role="status">{suggest.data.googleError}，已改用 OpenStreetMap 搜尋；要修正金鑰請到<a className="font-semibold underline" href="#/settings">搜尋設定</a>。</p>
      ) : suggest.data?.googleEmpty ? (
        <p className="lc-warnbox" role="status">Google 沒有找到相符的地點，下面改列 OpenStreetMap 的結果，社區名稱可能查不到；可以改打「社區名＋路名」。</p>
      ) : null}
    </div>
  );
}

/* ---------- 設定頁（Google API 金鑰：貼上、測試、清除；只存這台裝置的瀏覽器） ---------- */
function SettingsView(props: { onHome: () => void }) {
  const [saved, setSaved] = useState<string>(() => googleKeySaved());
  const [input, setInput] = useState("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const key = input.trim();
    if (!key) { setErr("先貼上 API 金鑰"); return; }
    setErr(null);
    setMsg(null);
    setTesting(true);
    try {
      // 先用一次自動完成測試金鑰能不能用，通過才儲存
      await googleAutocomplete(key, "台中", newSessionToken());
      try { localStorage.setItem(GOOGLE_KEY_LS, key); } catch { /* 隱私模式等情況，忽略 */ }
      setSaved(key);
      setInput("");
      setMsg("金鑰測試通過，已儲存在這台裝置，搜尋改用 Google Maps。");
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : "金鑰測試失敗，請確認後再試");
    } finally {
      setTesting(false);
    }
  };

  const clear = () => {
    try { localStorage.removeItem(GOOGLE_KEY_LS); } catch { /* 忽略 */ }
    setSaved("");
    setInput("");
    setErr(null);
    setMsg("已清除金鑰，搜尋改回 OpenStreetMap。");
  };

  const keyPanel = (
      <div className="lc-panel mt-6">
        <h2 className="lc-section-title">{saved ? "Google API 金鑰" : "步驟 5：貼上金鑰，測試並儲存"}</h2>
        <p className="lc-section-sub">
          {saved
            ? <>目前狀態：<b className="text-[var(--text)]">已儲存金鑰（…{saved.slice(-4)}）</b>，搜尋使用 Google Maps。</>
            : <>目前狀態：<b className="text-[var(--text)]">尚未貼金鑰</b>，搜尋使用 OpenStreetMap。</>}
        </p>
        <form onSubmit={save} className="grid gap-2.5 sm:grid-cols-[1fr_auto]">
          <label className="sr-only" htmlFor="gkey-input">Google Maps API 金鑰</label>
          <input
            className="lc-input"
            id="gkey-input"
            type="text"
            autoComplete="off"
            maxLength={200}
            placeholder="貼上 API 金鑰（AIza 開頭）"
            value={input}
            onChange={(e) => setInput(e.target.value)}
          />
          <button className="lc-btn primary" type="submit" disabled={testing}>{testing ? "測試中…" : "測試並儲存"}</button>
        </form>
        {saved ? (
          <p className="mt-3">
            <button type="button" className="lc-btn small" onClick={clear}>清除金鑰（改回 OpenStreetMap 搜尋）</button>
          </p>
        ) : null}
        {msg ? <p className="lc-quiet-ok mt-3" role="status">{msg}</p> : null}
        {err ? <div className="lc-error mt-3" role="alert">{err}</div> : null}
        <p className="lc-note">
          金鑰只存在這台裝置的瀏覽器（localStorage），不會送到本服務的伺服器，也不會出現在網址或分享連結裡；換裝置或清除瀏覽器資料後要重新貼上。
        </p>
      </div>
  );

  const guidePanel = (
    <div className="lc-panel mt-6">
      <h2 className="lc-section-title">金鑰怎麼申請</h2>
      <p className="lc-section-sub">
        Google Maps 在每月免費額度內不收費：自動完成每月 10,000 次、地點詳情（Essentials）每月 10,000 次，超過才計費。
        個人查詢量在額度內是 $0，但要先開 Google Cloud 計費帳戶並綁信用卡。
      </p>
      <ol className="lc-steps">
        <li>
          <b>開一個 Google Cloud 專案</b>
          <span>到 <a href="https://console.cloud.google.com" target="_blank" rel="noreferrer">Google Cloud Console</a> 登入，建立新專案（名稱隨意）。</span>
        </li>
        <li>
          <b>啟用 Places API (New)</b>
          <span>在 Console 搜尋「Places API (New)」，按「啟用」。注意是帶 (New) 的那個。</span>
        </li>
        <li>
          <b>開計費帳戶並綁信用卡</b>
          <span>Google 要求啟用計費才能用 API。個人用量在每月免費額度內 $0；建議順手到「帳單 → 預算與快訊」設一個小額預算提醒，超過會寄信通知。</span>
        </li>
        <li>
          <b>建立 API 金鑰並加上限制</b>
          <span>「API 和服務 → 憑證 → 建立憑證 → API 金鑰」。建立後按「限制金鑰」，API 限制選「限制金鑰」，只勾 Places API (New)，避免被盜用。</span>
        </li>
        <li>
          <b>貼到設定頁測試並儲存</b>
          <span>把金鑰貼進{saved ? "上方" : "下方"}欄位，按「測試並儲存」。測試通過才會儲存，搜尋就改走 Google Maps。</span>
        </li>
      </ol>
      <p className="lc-note">
        官方說明：<a className="font-semibold text-[var(--accent-text)] underline" href="https://cloud.google.com/docs/authentication/api-keys?hl=zh-TW" target="_blank" rel="noreferrer">API 金鑰使用方式</a>
      </p>
    </div>
  );

  return (
    <section className="pt-10 max-w-[720px]">
      <h1 className="text-[26px] font-semibold leading-tight text-[var(--navy)]">搜尋設定</h1>
      <p className="mt-3 text-[var(--dim)]">
        OpenStreetMap 搜尋查不到社區名稱（例如「水漣」「順天大順」）。貼上你自己的 Google Maps API 金鑰，
        搜尋就改用 Google Places，社區、建案名稱都查得到。
      </p>

      {saved ? <>{keyPanel}{guidePanel}</> : <>{guidePanel}{keyPanel}</>}

      <p className="mt-6">
        <button type="button" className="lc-btn small" onClick={props.onHome}>← 回首頁搜尋</button>
      </p>
    </section>
  );
}

/* ---------- 首頁 ---------- */
function HomeView(props: {
  error: string | null;
  cmp: CompareEntry[];
  onToggleCompare: (e: CompareEntry) => void;
  onCompare: () => void;
  onOpenPlace: (e: CompareEntry) => void;
  onSubmit: (body: CreateReq) => void;
}) {
  return (
    <>
      <section className="pt-10 sm:pt-16">
        <h1 className="max-w-[720px] text-[30px] font-semibold leading-[1.2] text-[var(--navy)] sm:text-[44px]">
          買房前，先看這個地點的價格、學區和風險
        </h1>
        <div className="mt-8 max-w-[720px]">
          <SearchBox onSubmit={props.onSubmit} autoFocus />
        </div>
        {props.error ? <div className="lc-error mt-4 max-w-[720px]" role="alert">{props.error}</div> : null}
      </section>

      {props.cmp.length ? (
        <section className="mt-14 max-w-[720px]">
          <h2 className="text-[1.15rem] font-semibold text-[var(--navy)]">比較清單（{props.cmp.length}/4）</h2>
          <ul className="mt-3 grid list-none gap-2 p-0">
            {props.cmp.map((e) => (
              <li key={cmpKey(e)} className="lc-recent-item lc-lift" style={{ gridTemplateColumns: "1fr auto" }}>
                <div className="min-w-0">
                  <button type="button" className="block w-full truncate text-left font-semibold" onClick={() => props.onOpenPlace(e)}>{e.label ?? e.name}</button>
                  <small className="block text-[var(--dim)]">{e.approx ? "約略位置" : "精確位置"}</small>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <GmapLink lat={e.lat} lng={e.lng} className="lc-btn small" />
                  <button type="button" className="lc-btn small" onClick={() => props.onToggleCompare(e)}>移除</button>
                </div>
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
        資料來源：買賣成交價為內政部實價登錄 Open Data（資料集 18703）；土壤液化為經濟部地調中心介接服務；學區為臺中市教育局公告（資料取得狀況見報告頁）；週邊與搜尋為 OpenStreetMap、內政部預售屋備查建案；租金行情為內政部實價登錄租賃資料。報告資料全部免費；搜尋建議改用 Google 時需自備金鑰（個人用量在每月免費額度內 $0）。資料僅供參考，不構成法律、投資或估價意見，也不提供買賣建議。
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

  const [priceResult, setPriceResult] = useState<PriceCheckResult | null>(null);
  const diagMut = useMutation({
    mutationFn: async () => (await api.diagnose({ id: card?.id ?? "" })) as { card: LocationCard },
    onSuccess: (res) => queryClient.setQueryData(qkey, { card: res.card }),
    onError: (e) => props.toast(e instanceof Error ? e.message : "產生決策報告失敗"),
  });

  if (query.isPending) return <LoadingView />;
  if (query.isError || !card) {
    return (
      <section className="pt-10">
        <h1 className="text-2xl font-semibold">找不到這個地點</h1>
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
  const v3 = card.v3;

  // 生活診斷：沿用 v2 面向（學校改由學區診斷取代、淹水由災害風險取代、租金行情放在價格診斷底下）
  const LIFE_KEYS: Facet["key"][] = ["amenity", "quiet", "medical", "parking", "disamenity"];
  const lifeFacets = LIFE_KEYS.map((k) => card.facets.find((f) => f.key === k)).filter((f): f is Facet => f != null);

  return (
    <div className="pt-6">
      <header>
        <p className="lc-hint">買房決策報告</p>
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="break-words text-[clamp(1.6rem,5vw,2.3rem)] font-semibold leading-tight text-[var(--navy)]">{p.name}</h1>
          {prec ? <span className="lc-badge approx">{prec}</span> : <span className="lc-badge fair">精確位置</span>}
        </div>
        <p className="mt-2 text-[var(--dim)]">{p.displayName ?? placeSub(card)}</p>
        {card.notes.map((n, i) => <p key={i} className="lc-hint mt-1">{n}</p>)}
        <div className="mt-4 flex flex-wrap gap-2">
          <button className="lc-btn small primary" type="button" onClick={() => props.onToggleCompare(entry)}>
            {inCmp ? "已加入比較（按此移除）" : "加入比較"}
          </button>
          <GmapLink lat={p.lat} lng={p.lng} />
        </div>
      </header>

      <RefineBox card={card} toast={props.toast} onUpdated={(c) => queryClient.setQueryData(qkey, { card: c })} />

      {card.places?.lowCoverage ? <div className="lc-warnbox">這一帶在 OpenStreetMap 上的店家資料偏少，數字可能低估，請以實際走訪為準。</div> : null}
      {card.places?.truncated ? <div className="lc-warnbox">這一帶的週邊資料量過大，可能不完整。</div> : null}

      {v3 ? (
        <>
          <HeadlineBox v3={v3} priceResult={priceResult} />
          <main>
            <PriceSection card={card} v3={v3} priceResult={priceResult} onResult={setPriceResult} rentSlot={<RentSection card={card} embedded />} />
            <SchoolSection v3={v3} nearby={<FacetDetail card={card} facetKey="school" />} />
            <HazardSection v3={v3} />
            <TransitSection v3={v3} />
            <section aria-label="生活診斷">
              <div className="pt-8"><h2 className="text-[1.5rem] font-semibold text-[var(--navy)]">生活診斷</h2><p className="lc-hint">機能、安寧、醫療、停車、嫌惡設施，沿用 v2 規則與加權；各項獨立呈現、不加總。</p></div>
              {lifeFacets.map((f) => <FacetSection key={f.key} card={card} facet={f} />)}
            </section>
          </main>
        </>
      ) : (
        <section className="lc-facet">
          <h2 className="lc-facet-name">決策報告</h2>
          <p className="lc-facet-detail">這張卡片是舊版產生的，還沒有價格、學區與災害診斷。</p>
          <button className="lc-btn small primary mt-3" type="button" disabled={diagMut.isPending} onClick={() => diagMut.mutate()}>
            {diagMut.isPending ? "產生中，約需數秒…" : "產生決策報告"}
          </button>
          <main className="mt-4">{lifeFacets.map((f) => <FacetSection key={f.key} card={card} facet={f} />)}</main>
        </section>
      )}

      {incomplete ? (
        <div className="mt-2">
          <p className="text-[0.95rem]">{card.places ? "週邊資料有一部分查詢失敗，相關面向先標示未說明。" : (card.placesError ?? "週邊資料暫時無法取得")}</p>
          <button className="lc-btn small mt-3" type="button" disabled={refreshMut.isPending} onClick={() => refreshMut.mutate()}>
            {refreshMut.isPending ? "分析中，約需 10–30 秒…" : "重新分析周邊"}
          </button>
        </div>
      ) : null}

      <footer className="mb-2 mt-8">
        {v3 ? <ReportSources card={card} v3={v3} /> : null}
        <p className="mt-3 text-[0.82rem] text-[var(--dim)]">卡片建立：{new Date(card.createdAt).toLocaleDateString("zh-TW")}。</p>
        <p className="mt-3"><button type="button" className="lc-link-btn navy" onClick={props.onHome}>← 再查一個地點</button></p>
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
        <h2 className="text-[1.02rem] font-semibold">這是約略位置，先看結果，要更準可以補地址</h2>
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
            {open ? "收合明細" : "看明細"}<Chevron open={open} />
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
type DetailKey = Facet["key"] | "price" | "schoolzone" | "hazard" | "transit";

function FacetDetail({ card, facetKey }: { card: LocationCard; facetKey: DetailKey }) {
  const p = card.places;
  const v3 = card.v3;
  if (facetKey === "price" || facetKey === "schoolzone" || facetKey === "hazard" || facetKey === "transit") {
    if (!v3) return <p className="lc-facet-detail">未說明：這張卡片是舊版，請開啟報告頁產生決策報告。</p>;
    return facetKey === "price" ? <PriceSummaryTable v3={v3} /> : facetKey === "schoolzone" ? <SchoolSummary v3={v3} /> : facetKey === "hazard" ? <HazardSummary v3={v3} /> : <TransitSummary v3={v3} />;
  }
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
          <p className="lc-note">這是距離，不是學區範圍；就讀學校請以教育局公告為準，真學區見報告的「學區診斷」。</p>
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

function RentSection({ card, embedded }: { card: LocationCard; embedded?: boolean }) {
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

  const rightCol = (
    <>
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

          <h3 className="mt-6 text-base font-semibold text-[var(--navy)]">租金試算</h3>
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
    </>
  );
  if (embedded) {
    return (
      <div>
        <p className="lc-facet-detail" style={{ marginTop: 0 }}>{whole ? `${whole.kind}每坪月租中位數 ${money(whole.medianPerPing)}（行政區範圍）。` : "行政區或樣本不足，租金行情未說明。"}</p>
        {rightCol}
      </div>
    );
  }
  return (
    <section className="lc-facet" aria-label="租金行情">
      <div className="grid gap-3 md:grid-cols-[1fr_2fr] md:gap-10">
        <div>
          <h2 className="lc-facet-name">租金行情</h2>
          {whole
            ? <div className="mt-2"><span className="text-[2rem] font-semibold tabular-nums leading-none">{money(whole.medianPerPing)}</span><span className="text-[var(--dim)]">／坪・月</span></div>
            : <div className="lc-facet-pct na">未說明</div>}
          <p className="lc-facet-meta">{whole ? `${whole.kind}每坪中位數` : "行政區或樣本不足"}</p>
        </div>
        {rightCol}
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
  detailKey?: DetailKey;
}

const wanTxt = (n: number | null | undefined): string => (n == null ? "未說明" : `${(n / 10000).toFixed(1)} 萬`);
const defaultStat = (c: LocationCard) => c.v3?.price.types.find((t) => t.type === c.v3?.price.defaultType && t.status === "ok") ?? null;
const metroStop = (c: LocationCard) => c.v3?.transit.stops.find((x) => x.cat === "metro") ?? null;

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
  /* 決策欄位（企劃書 v3 第 5 節 8）：單價中位、學區學校、液化分級、淹水、到捷運時間、機能佔比 */
  rows.push({
    key: "price", label: "近一年單價中位數（同路段優先、預設型態）", best: "min", tag: "最低",
    value: (c) => defaultStat(c)?.medianPerPing ?? null,
    text: (c) => {
      const t = defaultStat(c);
      return t ? `${wanTxt(t.medianPerPing)}／坪（${t.type}・${t.scope === "road" ? "同路段" : "同行政區"}・${t.n} 筆）` : c.v3 ? "樣本不足／未說明" : "未說明（舊版卡片）";
    },
    detailKey: "price",
  });
  rows.push({
    key: "school", label: "學區學校（國小／國中）", best: null, tag: "",
    value: () => null,
    text: (c) => {
      const s = c.v3?.school;
      if (!s) return "未說明";
      if (s.status === "ok") return `${s.primary.map((x) => x.school).join("／") || "未說明"}／${s.junior.map((x) => x.school).join("／") || "未說明"}`;
      return s.status === "ambiguous" ? "同里不同鄰讀不同學校，須確認鄰" : "未說明（無學區資料）";
    },
    detailKey: "schoolzone",
  });
  rows.push({
    key: "liq", label: "土壤液化潛勢", best: null, tag: "",
    value: () => null, text: (c) => c.v3?.hazard.liquefaction.label ?? "未說明", detailKey: "hazard",
  });
  rows.push({
    key: "flood-v3", label: "淹水潛勢", best: null, tag: "",
    value: () => null, text: (c) => c.v3?.hazard.flood.label ?? "未說明", detailKey: "hazard",
  });
  rows.push({
    key: "metro-walk", label: "到捷運站步行時間", best: "min", tag: "最近",
    value: (c) => metroStop(c)?.walk?.minutes ?? null,
    text: (c) => {
      const m = metroStop(c);
      if (!c.v3) return "未說明";
      if (!m || m.straightM == null) return "1.5 公里內沒有捷運站（OSM）";
      return m.walk ? `${m.walk.minutes} 分鐘（${m.name ?? "捷運站"}・${m.walk.method === "route" ? "路線" : "直線"} ${dist(m.walk.distanceM)}）` : "未說明";
    },
    detailKey: "transit",
  });
  rows.push(facetRow("amenity", "生活機能佔比"), ...subRows("amenity"));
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
  rows.push(facetRow("medical", "醫療"), ...subRows("medical"));
  rows.push(facetRow("parking", "停車"), ...subRows("parking"));
  rows.push(facetRow("disamenity", "嫌惡設施"), ...subRows("disamenity"));
  rows.push({
    key: "rent", label: "整層住家每坪租金中位數", best: "min", tag: "最低",
    value: (c) => c.rentRef?.kinds.find((k) => k.kind === "整層住家")?.medianPerPing ?? null,
    text: (c) => { const v = c.rentRef?.kinds.find((k) => k.kind === "整層住家")?.medianPerPing; return v == null ? "未說明" : `${money(v)}／坪`; },
    detailKey: "rent",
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
        <h1 className="text-2xl font-semibold">比較地點</h1>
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
      <input {...FIELDS.createCard.selection.name} id={`cmp-name-${i}`} className="w-full min-h-[44px] rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-2 py-1 font-semibold text-[var(--navy)]"
        value={e.label ?? e.name} onChange={(ev) => rename(i, ev.target.value)} />
      <small className="lc-hint block">{e.approx ? "約略位置" : "精確位置"}</small>
      <span className="mt-1 flex flex-wrap gap-x-4">
        <button type="button" className="lc-link-btn" onClick={() => props.onOpenPlace(e)}>看報告</button>
        <a className="lc-link-btn" href={gmapsUrl(e.lat, e.lng)} target="_blank" rel="noreferrer">在 Google Maps 開啟</a>
        <button type="button" className="lc-link-btn dim" onClick={() => remove(i)}>移除</button>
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
      <span className={isBest ? "font-semibold text-[var(--accent-text)]" : undefined}>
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
            <h3 className="mb-1 text-[0.92rem] font-semibold text-[var(--navy)]">{e.label ?? e.name}</h3>
            {c && row.detailKey ? <FacetDetail card={c} facetKey={row.detailKey} /> : <p className="lc-facet-detail">分析中…</p>}
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="pt-6">
      <section>
        <h1 className="text-[clamp(1.7rem,5vw,2.4rem)] font-semibold leading-tight text-[var(--navy)]">地點比較</h1>
        <p className="mt-2 max-w-[38em] text-[var(--dim)]">
          每一列標出最佳：佔比最高標「最佳」、距離最近標「最近」、數量最多標「最多」；單價中位數與租金每坪中位數最低標「最低」，不稱最佳；學區、液化、淹水只列事實，不排名。
          平手全部標示，「未說明」不參與。每列可點開看逐地點明細。這個頁面的網址可以傳給別人看。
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
                        {isOpen ? "收合" : "明細"}<Chevron open={isOpen} />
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
                  <h2 className="mb-1 text-[0.95rem] font-semibold text-[var(--navy)]">{row.label}</h2>
                  {row.detailKey ? (
                    <button type="button" className="lc-cmp-more" aria-expanded={isOpen}
                      onClick={() => setOpenRow(isOpen ? null : row.key)}>
                      {isOpen ? "收合" : "明細"}<Chevron open={isOpen} />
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
        <button type="button" className="lc-link-btn navy mt-2" onClick={props.onHome}>← 回首頁</button>
      </p>
    </div>
  );
}
