// 決策報告組裝（企劃書 v3 第 5 節）：價格診斷＋學區診斷＋災害風險＋交通診斷，並由「實際算出的診斷結果」組出一句話結論。
// 一句話結論的每個數字都取自診斷結果，不寫死；查不到或樣本不足的面向，結論句明講「未說明／樣本不足」與原因。
import { diagnoseHazard } from "./hazard";
import { lvrIndex } from "./lvr";
import { diagnoseSchool, schoolZoneInfo } from "./school";
import { walkLeg } from "./walk";
import type { HazardDiagnosis, PlaceInfo, Places, PriceDiagnosis, ReportV3, SchoolDiagnosis, TransitDiagnosis, TransitStop } from "./types";

const wan = (n: number): string => `${(n / 10000).toFixed(1)} 萬`;

async function buildTransit(places: Places | null, from: { lat: number; lng: number }): Promise<TransitDiagnosis> {
  const note = "站點與距離來自 OpenStreetMap，步行時間以 OSM 步行路網的路線距離、每分鐘 80 公尺估算；公車路線數、班次密度與到市中心／高鐵站的通勤時間屬 M2（TDX 即時資料），目前未說明。台中捷運藍線等規劃中路線不計入現況。";
  if (!places) return { stops: [], note: `週邊資料暫時無法取得，交通診斷未說明。${note}` };
  const defs: { cat: TransitStop["cat"]; label: string }[] = [{ cat: "metro", label: "捷運站" }, { cat: "train", label: "火車站" }, { cat: "bus", label: "公車站" }];
  const stops = await Promise.all(defs.map(async ({ cat, label }): Promise<TransitStop> => {
    const b = places.summary[cat];
    const first = b?.sample[0];
    if (!b || !first) return { cat, label, name: null, straightM: null, walk: null, countWithin500: null };
    const walk = first.lat != null && first.lng != null ? await walkLeg(from, { lat: first.lat, lng: first.lng }) : null;
    return { cat, label, name: first.name, straightM: first.distance, walk, countWithin500: b.sample.filter((x) => x.distance <= 500).length };
  }));
  return { stops, note };
}

function headline(price: PriceDiagnosis, school: SchoolDiagnosis, hazard: HazardDiagnosis): string[] {
  const out: string[] = [];
  const t = price.types.find((x) => x.type === price.defaultType && x.status === "ok");
  if (price.status === "ok" && t && t.medianPerPing != null && t.p25PerPing != null && t.p75PerPing != null) {
    out.push(`價格：${t.scopeLabel}近一年「${t.type}」成交單價中位數每坪 ${wan(t.medianPerPing)}（P25–P75 ${wan(t.p25PerPing)}–${wan(t.p75PerPing)}，樣本 ${t.n} 筆）。`);
  } else if (price.status === "unavailable") {
    out.push(`價格：未說明（${price.reason ?? "查不到行情資料"}）。`);
  } else {
    out.push(`價格：樣本不足，不下判斷（${price.reason ?? "近一年成交少於 5 筆"}）。`);
  }
  if (school.status === "ok" && (school.primary.length || school.junior.length)) {
    const names = (l: typeof school.primary) => l.map((x) => x.school).join("／") || "未說明";
    const full = [...school.primary, ...school.junior].some((x) => x.full === "yes") ? "，含額滿學校" : [...school.primary, ...school.junior].every((x) => x.full === "unknown") ? "，額滿與否未說明" : "";
    out.push(`學區：國小 ${names(school.primary)}、國中 ${names(school.junior)}${full}。`);
  } else if (school.status === "ambiguous") {
    out.push("學區：這個里的不同鄰讀不同學校，須依門牌的鄰確認。");
  } else {
    out.push(`學區：未說明（${school.reason ?? "沒有學區資料"}）。`);
  }
  const liq = hazard.liquefaction.status === "ok" ? `土壤液化${hazard.liquefaction.label}` : "土壤液化未說明";
  const flood = hazard.flood.status === "ok" ? `淹水潛勢${hazard.flood.label}` : "淹水潛勢未說明";
  out.push(`風險：${liq}；${flood}。`);
  return out;
}

export async function buildReportV3(place: PlaceInfo, places: Places | null, opts: { village?: string | null } = {}): Promise<ReportV3> {
  const from = { lat: place.lat, lng: place.lng };
  const price = lvrIndex().diagnose(place);
  const [school, hazard, transit] = await Promise.all([
    diagnoseSchool({ district: place.district, village: opts.village ?? place.village ?? null, summary: places?.summary, walk: (to) => walkLeg(from, to) }),
    diagnoseHazard(place.lat, place.lng),
    buildTransit(places, from),
  ]);
  const zone = schoolZoneInfo();
  return {
    generatedAt: new Date().toISOString(), price, school, hazard, transit, headline: headline(price, school, hazard),
    versions: {
      lvr: `${lvrIndex().version}（登記期間迄 ${lvrIndex().registeredUntil ? `${String(lvrIndex().registeredUntil).slice(0, 3)}/${String(lvrIndex().registeredUntil).slice(3)}` : "—"}，資料檔建置於 ${lvrIndex().builtAt}）`,
      schoolZones: `${zone.version}（${zone.status === "ok" ? `覆蓋 ${zone.coverage.join("、")}` : "無資料"}）`,
      liquefaction: hazard.liquefaction.dataYear ? `${hazard.liquefaction.dataYear} 年圖資` : "未說明",
    },
  };
}
