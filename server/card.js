// 健檢卡產生流程：房源 → 行情、週邊（並行）→ 風險 → 評分 → 摘要
import { AppError } from './errors.js';
import { buildFlags, buildQuestions, buildChecklist } from './analysis/risk.js';
import { computeScores } from './analysis/score.js';
import { ruleSummary, aiSummary, factsForAi } from './analysis/summary.js';
import { normalizeManual } from './listing/manual.js';

/**
 * @param {{url?:string, manual?:object}} input
 * @param {object} deps 相依服務（測試時可替換）：fetchListing, rentIndex, fetchPlaces, geocode, anthropicKey, store
 */
export async function buildCard(input, deps) {
  const { fetchListing, rentIndex, fetchPlaces, geocode, anthropicKey, store, onProgress = () => {} } = deps;
  let listing, notes = [];

  if (input?.url) {
    onProgress('讀取房源頁面');
    listing = await fetchListing(input.url);
    const cached = listing.sourceId && store?.findRecent?.(listing.source, listing.sourceId);
    if (cached) return { card: cached, reused: true };
  } else if (input?.manual) {
    listing = normalizeManual(input.manual);
  } else {
    throw new AppError('BAD_INPUT', '請貼上租屋連結，或使用手動輸入');
  }

  // 座標：房源頁面優先；沒有就退回路段級地理編碼，並在卡片註明為約略位置
  let coordApprox = false;
  if (listing.lat == null || listing.lng == null) {
    const g = await geocode?.({ city: listing.city, district: listing.district, road: listing.road, address: listing.addressForGeocode });
    if (g) { listing.lat = g.lat; listing.lng = g.lng; coordApprox = true; notes.push('找不到精確座標，週邊分析以路段約略位置計算。'); }
  }
  delete listing.addressForGeocode;

  onProgress('比對實價登錄與查詢週邊');
  const marketP = Promise.resolve().then(() => rentIndex.evaluate(listing));
  const placesP = listing.lat != null
    ? fetchPlaces(listing.lat, listing.lng).catch((e) => ({ unavailable: true, reason: e.message }))
    : Promise.resolve({ unavailable: true, reason: '沒有座標，無法分析週邊' });
  const [market, placesRaw] = await Promise.all([marketP, placesP]);
  const places = placesRaw.unavailable ? null : { ...placesRaw, approxLocation: coordApprox };
  if (placesRaw.unavailable) notes.push(`週邊分析暫時無法使用：${placesRaw.reason}`);

  const analysis = await analyze({ listing, market, places, anthropicKey });
  const card = { listing: toPublicListing(listing), market, places, ...analysis, notes, placesError: placesRaw.unavailable ? placesRaw.reason : null };
  return { card: store ? store.save(card) : card, reused: false };
}

/** 不保存頁面全文與設備明細，只留解析出的事實欄位（描述可能含聯絡方式） */
function toPublicListing(listing) {
  const { description, equipment, ...pub } = listing;
  return pub;
}

/** 風險、評分、提問、摘要：依房源、行情、週邊算出（可獨立重算） */
async function analyze({ listing, market, places, anthropicKey }) {
  const flags = buildFlags(listing, market, places);
  const scores = computeScores({ listing, market, places, flags });
  const ctx = { listing, market, places, scores, flags };
  const summary = (await aiSummary(factsForAi(ctx), { apiKey: anthropicKey })) ?? ruleSummary(ctx);
  return { flags, scores, questions: buildQuestions(listing), checklist: buildChecklist(listing, places), summary };
}

/**
 * 週邊分析當時失敗的卡片，讓使用者重新嘗試。
 * 儲存的房源已刪除描述全文，所以「頂樓加蓋」這類依文字判斷的旗標在重算時會沿用原本的結果。
 */
export async function refreshPlaces(card, deps) {
  const { fetchPlaces, anthropicKey, store } = deps;
  const l = card.listing;
  if (l.lat == null) throw new AppError('NO_COORDS', '這張卡片沒有座標，無法分析週邊', 422);
  let placesRaw;
  try { placesRaw = await fetchPlaces(l.lat, l.lng); } catch (e) { throw new AppError('PLACES_UNAVAILABLE', e.message, 502); }
  const places = { ...placesRaw, approxLocation: card.notes?.some((n) => n.includes('約略')) ?? false };
  const fresh = await analyze({ listing: l, market: card.market, places, anthropicKey });
  // 沿用原本由文字判斷的旗標（描述沒有保存，重算會遺失）
  const textFlags = card.flags.filter((f) => f.id === 'rooftop_addition');
  const flags = [...fresh.flags.filter((f) => !textFlags.some((t) => t.id === f.id)), ...textFlags];
  const order = { high: 0, mid: 1, low: 2 };
  flags.sort((a, b) => order[a.level] - order[b.level]);
  const scores = computeScores({ listing: l, market: card.market, places, flags });
  const updated = { ...card, ...fresh, flags, scores, places, placesError: null, notes: (card.notes ?? []).filter((n) => !n.startsWith('週邊分析暫時無法使用')) };
  return store.update(updated);
}
