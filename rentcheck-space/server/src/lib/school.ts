// 真學區診斷（企劃書 v3 M1-B）：地址 → 里（Nominatim neighbourhood）→ 對照教育局學區一覽表（server/src/data/school-zones.json）。
// 學區以「里」「鄰」劃分，同一個里可能因鄰不同讀不同學校；共同學區可自由選擇其中一所。
// 目前學區表沒有取得官方機器可讀檔（見 school-zones.json 的 source.note），覆蓋範圍為 0 時一律標「未說明」；
// 額滿學校名單同樣沒有取得就標「未說明」，不猜測。取得官方檔後用 data/build/build-school-zones.mjs 轉入即可，程式不用改。
import type { PlaceBucket, PlaceSummary, SchoolDiagnosis, SchoolPick, WalkLeg } from "./types";
import zonesPayload from "../data/school-zones.json";

interface Zone { district: string; village: string; neighbors: string | null; level: string; school: string; shared: string[]; note: string | null }
interface ZonesFile {
  version: string; city: string; status: string; updatedAt: string | null; coverage: string[];
  source: { name: string; url: string; note: string };
  zones: Zone[];
  fullSchools: { status: string; year: string; schools: { level: string; school: string }[]; note: string };
}
const Z = zonesPayload as unknown as ZonesFile;

export const SCHOOL_DISCLAIMER = "學區以教育局當學年度公告為準，入學資格請向學校確認";
export const SCHOOL_OFFICIAL = "https://www.tc.edu.tw";

const norm = (s: string): string => s.normalize("NFKC").replace(/台/g, "臺");
export const normSchool = (s: string): string =>
  norm(s).replace(/臺中市|市立|[一-鿿]{1,3}區/g, "").replace(/國民小學/g, "國小").replace(/國民中學/g, "國中").replace(/\s+/g, "");

export const schoolZoneInfo = () => ({ version: Z.version, updatedAt: Z.updatedAt, coverage: Z.coverage, status: Z.status, sourceName: Z.source.name, zones: Z.zones.length });

type WalkFn = (to: { lat: number; lng: number }) => Promise<WalkLeg>;

function findOsmSchool(summary: PlaceSummary | undefined, cat: string, name: string): { lat: number; lng: number } | null {
  const bucket: PlaceBucket | undefined = summary?.[cat];
  const target = normSchool(name);
  for (const it of bucket?.sample ?? []) {
    if (it.name && it.lat != null && it.lng != null) {
      const n = normSchool(it.name);
      if (n === target || n.includes(target) || target.includes(n)) return { lat: it.lat, lng: it.lng };
    }
  }
  return null;
}

export async function diagnoseSchool(args: {
  district: string | null; village: string | null; summary: PlaceSummary | undefined; walk: WalkFn;
}): Promise<SchoolDiagnosis> {
  const base = {
    year: Z.version, village: args.village, coverage: Z.coverage, primary: [] as SchoolPick[], junior: [] as SchoolPick[],
    fullListStatus: (Z.fullSchools.status === "ok" ? "ok" : "unknown") as "ok" | "unknown",
    officialUrl: SCHOOL_OFFICIAL, disclaimer: SCHOOL_DISCLAIMER,
  };
  const district = args.district ? norm(args.district) : null;
  if (!Z.zones.length || !district || !Z.coverage.map(norm).includes(district)) {
    return {
      ...base, status: "no-data",
      reason: !Z.zones.length
        ? `${Z.version}學區一覽表尚未取得機器可讀的官方檔案（覆蓋範圍 0 個行政區），無法判斷學區；請用教育局學區查詢系統確認`
        : `學區對照表目前只覆蓋 ${Z.coverage.join("、")}，${district ?? "此地點"}未覆蓋`,
    };
  }
  if (!args.village) {
    return { ...base, status: "village-unknown", reason: "沒有查到這個地址所在的里，無法對照學區；請補上完整地址" };
  }
  const village = norm(args.village);
  const rows = Z.zones.filter((z) => norm(z.district) === district && norm(z.village) === village);
  if (!rows.length) return { ...base, status: "no-data", reason: `學區對照表沒有「${district}${village}」的資料` };

  const fullOf = (level: string, school: string): "yes" | "no" | "unknown" =>
    Z.fullSchools.status !== "ok" ? "unknown" : Z.fullSchools.schools.some((f) => f.level === level && normSchool(f.school) === normSchool(school)) ? "yes" : "no";
  const pick = async (level: "國小" | "國中", cat: string): Promise<{ picks: SchoolPick[]; ambiguous: boolean }> => {
    const lv = rows.filter((r) => r.level === level);
    const byNeighbor = new Set(lv.map((r) => r.neighbors ?? "整里"));
    const ambiguous = byNeighbor.size > 1; // 同一里因鄰不同讀不同學校：本服務只查到里，不猜鄰
    const picks: SchoolPick[] = [];
    for (const r of lv) {
      const pos = findOsmSchool(args.summary, cat, r.school);
      const walk = pos ? await args.walk(pos) : null;
      picks.push({
        school: r.school, shared: r.shared, isShared: r.shared.length > 0, full: fullOf(level, r.school), walk,
        note: [ambiguous ? `僅限${r.neighbors ? `第 ${r.neighbors} 鄰` : "整里"}` : null, r.note, walk ? null : "此校不在周邊查詢範圍或 OSM 沒有登記，未計算步行時間"].filter(Boolean).join("；") || null,
      });
    }
    return { picks, ambiguous };
  };
  const [p, j] = [await pick("國小", "school_elem"), await pick("國中", "school_junior")];
  return { ...base, status: p.ambiguous || j.ambiguous ? "ambiguous" : "ok", primary: p.picks, junior: j.picks,
    reason: p.ambiguous || j.ambiguous ? "這個里的不同鄰讀不同學校，本服務只查到里、無法判斷鄰，下列是各鄰的對照，請依門牌的鄰確認" : undefined };
}
