// 搜尋流程（企劃書 v3 第 4 節）：本地社區索引（預售屋備查建案＋預售成交建案名稱）→ OpenStreetMap（Nominatim，OSM 社區／地標資料）；
// 兩層都沒有，才由 card.ts 退回路段估算（標約略位置）。Google Places 為選用（使用者自備金鑰時由 actions.searchPlaces 走原邏輯，這裡不動）。
// 排序：OSM 名稱高度吻合的精確點位（例如 OSM 登記的社區範圍）優先，其次本地索引（約略位置），最後其他 OSM 結果。
import { communitySuggestions, nameScore, normName } from "./community";
import { geocodeRoad, searchPlaces } from "./nominatim";
import type { GeoSuggestion } from "./types";

export async function searchAll(q: string): Promise<GeoSuggestion[]> {
  const query = q.trim();
  if (query.length < 2) return [];
  const addressLike = /[路街道號段巷弄區鄉鎮縣]/.test(query);
  const [osmRaw, local] = await Promise.all([
    searchPlaces(query).catch(() => [] as GeoSuggestion[]),
    // 位址型查詢只收高相似度（包含或完全相同）的建案，避免「文心路」配到「文心O'LIVE」
    communitySuggestions(query, (g) => geocodeRoad(g), 2, addressLike ? 0.8 : 0.6).catch(() => [] as GeoSuggestion[]),
  ]);
  const nq = normName(query);
  // 名稱型查詢（社區、地標；不含路、號、段、區等位址字）：Nominatim 會把「水漣」模糊配到「水沙連高速公路」這類不相干地點，
  // 寧可沒有結果（由畫面引導改打「社區名＋路名」做路段估算），也不給使用者錯的位置。位址型查詢不過濾。
  const osm = addressLike ? osmRaw : osmRaw.filter((s) => nameScore(nq, normName(s.label)) >= 0.6 || normName(s.displayName.split(",")[0] ?? "").includes(nq));
  const osmScore = (s: GeoSuggestion) => nameScore(nq, normName(s.label));
  const osmExact = osm.filter((s) => !s.approx && osmScore(s) >= 0.85);
  const osmRest = osm.filter((s) => !osmExact.includes(s));
  const merged = [...osmExact, ...local, ...osmRest];
  // 去重：同名且距離 300 公尺內視為同一地點
  const out: GeoSuggestion[] = [];
  for (const s of merged) {
    const dup = out.some((o) => normName(o.label) === normName(s.label) && Math.abs(o.lat - s.lat) < 0.003 && Math.abs(o.lng - s.lng) < 0.003);
    if (!dup) out.push(s);
  }
  return out.slice(0, 8);
}
