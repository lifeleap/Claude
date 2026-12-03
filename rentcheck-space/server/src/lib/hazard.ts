// 災害風險診斷（企劃書 v3 M1-C）。
// 土壤液化：經濟部地質調查及礦業管理中心「土壤液化潛勢查詢系統」介接服務（ArcGIS MapServer，圖層 TYPE：HIGH／MED／LOW，
//   100 公尺網格區域性評估）。點查詢 https://gis.liquid.net.tw/arcgis/rest/services/P04032/Soil_cgs_2026/MapServer/0/query
//   （入口 http://liquefaction.gsmma.gov.tw/wmts/ 列出的介接位址；免金鑰）。
// 淹水潛勢：第三代淹水潛勢圖（水利署，NCDR 災害潛勢地圖）。NCDR 公開 WMS/REST 服務
//   dwgis.ncdr.nat.gov.tw/arcgis/.../PotentialFlood3/24H_350mm 等，但 2026-12-02 自本環境連線得到空回應（疑似限制來源），
//   水利署開放資料 API 有機器人防護；無法驗證就不接，標「未說明」並給官方連結（不編造）。
// 活動斷層：沒有可查來源，不顯示（null），不寫 0%。
import type { HazardDiagnosis, HazardItem } from "./types";

type FetchImpl = typeof fetch;

export const LIQ_URL = "https://gis.liquid.net.tw/arcgis/rest/services/P04032/Soil_cgs_2026/MapServer/0/query";
export const LIQ_OFFICIAL = "https://liquefaction.gsmma.gov.tw/gsmma/public/";
export const FLOOD_OFFICIAL = "https://dmap.ncdr.nat.gov.tw/1109/map/";
export const FLOOD_DISCLAIMER = "淹水潛勢僅供防災整備參考，不得作為土地使用管制或開發限制的判定依據";
const LIQ_SOURCE = "經濟部地質調查及礦業管理中心「土壤液化潛勢查詢系統」介接服務（臺中地區圖資 110 年版）";

const LEVELS: Record<string, { level: "high" | "medium" | "low"; label: string; rank: number }> = {
  HIGH: { level: "high", label: "紅色・高潛勢（PL > 15）", rank: 3 },
  MED: { level: "medium", label: "黃色・中潛勢（PL 5–15）", rank: 2 },
  LOW: { level: "low", label: "綠色・低潛勢（PL ≤ 5）", rank: 1 },
};
const LIQ_NOTE = "100 公尺網格的區域性評估，不能判斷單棟房子；高潛勢不代表房子一定不安全，須搭配建築物基礎與耐震設計判斷，可向官方系統查詢自主檢查表。";

const liqCache = new Map<string, HazardItem>();

export async function queryLiquefaction(lat: number, lng: number, { fetchImpl = fetch, timeoutMs = 9000 }: { fetchImpl?: FetchImpl; timeoutMs?: number } = {}): Promise<HazardItem> {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const hit = liqCache.get(key);
  if (hit) return hit;
  const na = (reason: string): HazardItem => ({
    status: "unavailable", label: "未說明（須至官方系統查詢）", detail: LIQ_NOTE, reason, source: LIQ_SOURCE, officialUrl: LIQ_OFFICIAL,
  });
  try {
    const qs = new URLSearchParams({
      geometry: `${lng},${lat}`, geometryType: "esriGeometryPoint", inSR: "4326", spatialRel: "esriSpatialRelIntersects",
      outFields: "TYPE,Yr", returnGeometry: "false", f: "json",
    });
    const res = await fetchImpl(`${LIQ_URL}?${qs}`, { headers: { "user-agent": "LocationCheck/1.0" }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return na(`官方介接服務回應 HTTP ${res.status}`);
    const json = (await res.json()) as { features?: { attributes?: { TYPE?: string; Yr?: string } }[]; error?: { message?: string } };
    if (json.error) return na(`官方介接服務回報錯誤：${json.error.message ?? "未知"}`);
    const feats = (json.features ?? []).map((f) => ({ lv: LEVELS[String(f.attributes?.TYPE ?? "").toUpperCase()], yr: f.attributes?.Yr ?? null })).filter((x) => x.lv);
    if (!feats.length) return na("這個位置不在液化潛勢圖資涵蓋範圍內");
    const worst = feats.sort((a, b) => (b.lv?.rank ?? 0) - (a.lv?.rank ?? 0))[0];
    if (!worst?.lv) return na("圖資沒有分級欄位");
    const item: HazardItem = {
      status: "ok", level: worst.lv.level, label: worst.lv.label, detail: LIQ_NOTE, source: LIQ_SOURCE,
      officialUrl: LIQ_OFFICIAL, dataYear: worst.yr,
    };
    if (liqCache.size >= 500) { const k = liqCache.keys().next().value; if (k) liqCache.delete(k); }
    liqCache.set(key, item);
    return item;
  } catch (e) {
    return na(`官方介接服務暫時連不上（${e instanceof Error ? e.message : "未知原因"}）`);
  }
}

export function floodUnavailable(): HazardItem {
  return {
    status: "unavailable",
    label: "未說明（須至官方圖台查詢）",
    detail: "第三代淹水潛勢圖有 24 小時降雨 350／450／600 mm 等模擬情境，本服務目前無法介接該圖資，請到國家災害防救科技中心災害潛勢地圖，以地址查詢三種降雨情境下的淹水範圍與深度。",
    reason: "官方淹水潛勢圖資服務目前未能在本服務內成功介接，因此不編造分級",
    source: "經濟部水利署第三代淹水潛勢圖（NCDR 災害潛勢地圖開放資料，政府資料開放平臺資料集 25766）",
    officialUrl: FLOOD_OFFICIAL,
  };
}

export async function diagnoseHazard(lat: number, lng: number, opts?: { fetchImpl?: FetchImpl }): Promise<HazardDiagnosis> {
  return {
    liquefaction: await queryLiquefaction(lat, lng, opts),
    flood: floodUnavailable(),
    fault: null,
    floodDisclaimer: FLOOD_DISCLAIMER,
  };
}
