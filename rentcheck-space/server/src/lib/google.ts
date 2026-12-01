// Google Maps Places API（New）：模糊搜尋自動完成 + 地點解析。
// 使用者自備 API 金鑰（前端設定欄位貼上、只存在裝置瀏覽器，查詢時隨請求帶入，伺服器不保存）。
// 自動完成比對寬鬆（簡稱、少打字、打錯字也能出建議），像看房網站的搜尋體驗；
// 選定建議後再呼叫 Place Details 取得精確座標與地址組成。
import { AppError } from "./errors";
import type { GeoSuggestion } from "./types";
import type { SelectionInput } from "./card";

type FetchImpl = typeof fetch;

// 偏重台中（架構預留全台：拿掉 locationBias 即可），regionCode 限制臺灣
const TAICHUNG_CENTER = { latitude: 24.1477, longitude: 120.6736 };

interface AutocompleteResponse {
  suggestions?: {
    placePrediction?: {
      placeId?: string;
      text?: { text?: string };
      structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } };
    };
  }[];
}

interface PlaceDetailsResponse {
  displayName?: { text?: string };
  formattedAddress?: string;
  location?: { latitude?: number; longitude?: number };
  addressComponents?: { longText?: string; types?: string[] }[];
}

const normCity = (s: string): string => s.replace(/台/g, "臺");

/** 從 Google 次要文字（如「台灣台中市西屯區」）粗拆縣市／行政區，僅供建議清單顯示用 */
function parseSecondary(text: string | undefined): { city: string | null; district: string | null } {
  if (!text) return { city: null, district: null };
  const t = normCity(text);
  const city = t.match(/(臺北市|新北市|桃園市|臺中市|臺南市|高雄市|基隆市|新竹市|嘉義市|新竹縣|苗栗縣|彰化縣|南投縣|雲林縣|嘉義縣|屏東縣|宜蘭縣|花蓮縣|臺東縣|澎湖縣|金門縣|連江縣)/)?.[1] ?? null;
  // 先扣掉「台灣」與縣市名，再用最短比對拆行政區，避免「台中市西屯區」被拆成「市西屯區」
  const rest = (city ? t.replace(city, "") : t).replace(/^臺灣/, "").replace(/^台灣/, "");
  const district = rest.match(/([一-鿿]{1,3}?[區鄉鎮])/)?.[1] ?? null;
  return { city, district };
}

/** Google Places 自動完成：回傳帶 placeId 的建議（座標尚未解析，lat/lng 為 0）。sessionToken 讓同一次搜尋的建議與詳情合併計價 */
export async function searchGooglePlaces(
  apiKey: string,
  q: string,
  { fetchImpl = fetch, sessionToken }: { fetchImpl?: FetchImpl; sessionToken?: string } = {},
): Promise<GeoSuggestion[]> {
  const query = q.trim();
  if (!query) return [];
  const res = await fetchImpl("https://places.googleapis.com/v1/places:autocomplete", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": apiKey,
      "x-goog-field-mask": "suggestions.placePrediction.placeId,suggestions.placePrediction.text,suggestions.placePrediction.structuredFormat",
    },
    body: JSON.stringify({
      input: query,
      languageCode: "zh-TW",
      regionCode: "TW",
      locationBias: { circle: { center: TAICHUNG_CENTER, radius: 50000 } },
      ...(sessionToken ? { sessionToken } : {}),
    }),
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) {
    if (res.status === 400 || res.status === 403) throw new Error("Google API 金鑰無法使用（可能尚未啟用 Places API (New) 或金鑰有限制）");
    throw new Error(`Google 搜尋暫時失敗（HTTP ${res.status}）`);
  }
  const json = (await res.json()) as AutocompleteResponse;
  const out: GeoSuggestion[] = [];
  for (const s of json.suggestions ?? []) {
    const p = s.placePrediction;
    if (!p?.placeId) continue;
    const main = p.structuredFormat?.mainText?.text?.trim();
    const full = p.text?.text?.trim() ?? main ?? "";
    if (!full) continue;
    const { city, district } = parseSecondary(p.structuredFormat?.secondaryText?.text ?? full);
    out.push({
      label: main || full,
      displayName: full,
      typeLabel: "Google 地點",
      lat: 0, lng: 0,
      city, district, road: null,
      approx: false,
      placeId: p.placeId,
    });
  }
  return out;
}

/** 把選定的 Google 建議解析成精確地點（座標、縣市、行政區、路段） */
export async function resolveGooglePlace(
  apiKey: string,
  placeId: string,
  { fetchImpl = fetch, sessionToken }: { fetchImpl?: FetchImpl; sessionToken?: string } = {},
): Promise<SelectionInput> {
  const res = await fetchImpl(`https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=zh-TW${sessionToken ? `&sessionToken=${encodeURIComponent(sessionToken)}` : ""}`, {
    headers: {
      "x-goog-api-key": apiKey,
      "x-goog-field-mask": "displayName,formattedAddress,location,addressComponents",
    },
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) {
    if (res.status === 400 || res.status === 403) throw new AppError("BAD_INPUT", "Google API 金鑰無法使用，請到搜尋設定確認金鑰或改用 OpenStreetMap 搜尋");
    throw new AppError("UPSTREAM", `Google 地點解析暫時失敗（HTTP ${res.status}）`, 502);
  }
  const json = (await res.json()) as PlaceDetailsResponse;
  const lat = json.location?.latitude, lng = json.location?.longitude;
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new AppError("NOT_FOUND", "這個地點沒有座標資料，換一個建議試試");
  }
  const comps = json.addressComponents ?? [];
  const byType = (t: string): string | null => comps.find((c) => c.types?.includes(t))?.longText?.trim() || null;
  const cityRaw = byType("administrative_area_level_1");
  const city = cityRaw ? normCity(cityRaw) : null;
  const districtCand = [byType("administrative_area_level_3"), byType("administrative_area_level_2"), byType("locality")]
    .find((v) => v && /[區鄉鎮市]$/.test(v) && v !== city) ?? null;
  const road = byType("route");
  const name = json.displayName?.text?.trim() || json.formattedAddress?.trim() || "未命名地點";
  return {
    name,
    displayName: json.formattedAddress ?? null,
    lat, lng,
    city, district: districtCand, road,
    approx: false,
  };
}
