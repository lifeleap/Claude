// 本地社區索引搜尋（企劃書 v3 第 4 節層 1）：預售屋備查建案＋預售屋實價登錄建案名稱（內政部 Open Data）。
// 名稱模糊比對：全半形與符號正規化、包含關係（支援簡稱）、編輯距離與雙字元相似度（錯字容忍）。
// 索引沒有座標，命中後以「縣市＋行政區＋坐落街道」走 Nominatim 補座標，結果標約略位置（路段）。
import type { GeoSuggestion } from "./types";
import payload from "../data/communities.json";

interface CommunityFile { version: string; source: string; hasCoordinates: boolean; cols: string[]; rows: string[][] }
const C = payload as unknown as CommunityFile;

export const communityInfo = () => ({ version: C.version, count: C.rows.length, hasCoordinates: C.hasCoordinates, source: C.source });

export const normName = (s: string): string =>
  s.normalize("NFKC").toLowerCase().replace(/台/g, "臺").replace(/[\s\-_·・.,，。'’"()（）「」『』\[\]]/g, "").replace(/(社區|大樓|建案|管理委員會)$/g, "");

function lev(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j] ?? 0);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length] ?? max + 1;
}
function dice(a: string, b: string): number {
  if (a.length < 2 || b.length < 2) return 0;
  const bi = (s: string) => { const m = new Map<string, number>(); for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); m.set(k, (m.get(k) ?? 0) + 1); } return m; };
  const A = bi(a), B = bi(b);
  let inter = 0;
  for (const [k, v] of A) inter += Math.min(v, B.get(k) ?? 0);
  return (2 * inter) / (a.length - 1 + b.length - 1);
}

/** 查詢字串與建案名稱的相似度（0–1）；< 0.6 視為沒命中 */
export function nameScore(q: string, name: string): number {
  if (!q || !name) return 0;
  if (q === name) return 1;
  if (q.length >= 2 && name.includes(q)) return 0.85 + 0.1 * (q.length / name.length); // 簡稱：查詢是建案名稱的一部分
  if (name.length >= 3 && q.includes(name)) return 0.8; // 查詢多打了行政區／路名
  const maxEdit = q.length >= 7 ? 2 : q.length >= 3 ? 1 : 0; // 錯字容忍：7 字以上 2 個、3–6 字 1 個
  const d = lev(q, name, maxEdit);
  if (d <= maxEdit && Math.min(q.length, name.length) >= 3) return 0.85 - 0.1 * d;
  // 前綴比對：建案名稱後面常接英文名或期別（惠宇仁平MY PARK），只比對查詢長度的前綴，容忍 1 個錯字
  if (q.length >= 3) {
    const pre = name.slice(0, q.length);
    if (lev(q, pre, 1) <= 1) return 0.78;
  }
  const dc = dice(q, name);
  return dc >= 0.7 ? 0.55 + 0.3 * dc : 0;
}

export interface CommunityHit { name: string; city: string; district: string; street: string; src: string; score: number }

const DISTRICT_RE = /[一-鿿]{1,3}[區鄉鎮市]/g;

export function searchCommunityIndex(q: string, limit = 3): CommunityHit[] {
  const raw = q.normalize("NFKC").replace(/台/g, "臺");
  const districts = (raw.match(DISTRICT_RE) ?? []).filter((d) => C.rows.some((r) => r[2] === d));
  const nq = normName(districts.reduce((s, d) => s.replace(d, ""), raw));
  if (nq.length < 2) return [];
  const out: CommunityHit[] = [];
  for (const [name, city, district, street, src] of C.rows) {
    if (!name || !city || !district) continue;
    if (districts.length && !districts.includes(district)) continue;
    const score = nameScore(nq, normName(name));
    if (score >= 0.6) out.push({ name, city, district, street: street ?? "", src: src ?? "", score });
  }
  out.sort((a, b) => b.score - a.score || a.name.length - b.name.length);
  // 同名建案可能在不同行政區：全部保留，但同（名稱、行政區）只留一筆
  const seen = new Set<string>();
  return out.filter((h) => { const k = `${h.name}|${h.district}`; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, limit);
}

/** 坐落街道可能是「A路與B街口」「A路VS B路」：取第一條路作為地理編碼用路名 */
export function firstRoad(street: string): string | null {
  const t = street.normalize("NFKC").replace(/台/g, "臺");
  const m = t.match(/[一-鿿]+?(?:大道|路|街)(?:[一二三四五六七八九十]+段)?/);
  return m?.[0] ?? null;
}

type GeocodeFn = (q: { city: string | null; district: string | null; road: string | null; address: string | null }) => Promise<{ lat: number; lng: number } | null>;
const coordCache = new Map<string, { lat: number; lng: number } | null>();

/** 本地索引命中 → 搜尋建議（補座標；補不到就省略該筆，不編座標） */
export async function communitySuggestions(q: string, geocode: GeocodeFn, resolveMax = 2, minScore = 0.6): Promise<GeoSuggestion[]> {
  const hits = searchCommunityIndex(q, 4).filter((h) => h.score >= minScore);
  const out: GeoSuggestion[] = [];
  for (const h of hits) {
    if (out.length >= resolveMax) break;
    const road = firstRoad(h.street);
    const key = `${h.city}|${h.district}|${road ?? ""}`;
    let c = coordCache.get(key);
    if (c === undefined) {
      c = await geocode({ city: h.city, district: h.district, road, address: null }).catch(() => null);
      coordCache.set(key, c);
    }
    if (!c) continue;
    out.push({
      label: h.name,
      displayName: `${h.city}${h.district}${h.street}（${h.src === "備查" ? "預售屋備查建案" : "預售屋實價登錄建案"}；位置為坐落街道約略位置）`,
      typeLabel: "建案", lat: c.lat, lng: c.lng, city: h.city, district: h.district, road, approx: true, placeId: null, layer: "local",
    });
  }
  return out;
}
