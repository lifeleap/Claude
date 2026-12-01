// 白話摘要：預設用規則產生；有 ANTHROPIC_API_KEY 時可改由 LLM 潤飾（只給它事實，不給原始頁面與聯絡資訊）
import { VERDICT_LABEL } from './market.js';

const money = (n) => `NT$${Number(n).toLocaleString('en-US')}`;

export function ruleSummary({ listing, market, places, scores, flags }) {
  const where = [listing.city, listing.district, listing.road].filter(Boolean).join('');
  const parts = [`${where}的${listing.kind ?? '房源'}${listing.ping ? `，${listing.ping} 坪` : ''}，月租 ${money(listing.rent)}。`];

  if (market?.status === 'ok') {
    const rel = market.diffFromMedianPct >= 0 ? `高出` : `低於`;
    parts.push(`和近一年同區同類型的實價登錄相比，這間每坪租金落在第 ${market.percentile} 百分位（${VERDICT_LABEL[market.verdict]}），` +
      `${rel}中位數約 ${Math.abs(market.diffFromMedianPct)}%；合理區間約 ${money(market.fairRange.low)}–${money(market.fairRange.high)}（樣本 ${market.n} 筆）。`);
  } else if (market) {
    parts.push(`租金行情：${market.reason ?? '資料不足，無法比對'}。`);
  }
  if (places?.amenity) {
    parts.push(`生活機能 ${places.amenity.score} 分、安寧度 ${places.quiet.score} 分。` +
      (places.quiet.sources.length ? `需留意：${places.quiet.sources.map((s) => `${s.label}約 ${s.distance} 公尺`).join('、')}。` : ''));
  }
  const high = flags.filter((f) => f.level === 'high');
  const mid = flags.filter((f) => f.level === 'mid');
  if (high.length) parts.push(`有 ${high.length} 項高風險提醒：${high.map((f) => f.title).join('、')}。`);
  else if (mid.length) parts.push(`有 ${mid.length} 項需要確認：${mid.map((f) => f.title).join('、')}。`);
  return { text: parts.join(''), source: 'rule' };
}

/** 選用：以 LLM 把事實整理成更口語的摘要；任何失敗都回傳 null，由規則摘要接手 */
export async function aiSummary(facts, { apiKey, model = 'claude-haiku-5-5', fetchImpl = fetch, timeoutMs = 15_000 } = {}) {
  if (!apiKey) return null;
  try {
    const res = await fetchImpl('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model,
        max_tokens: 500,
        system: '你是租屋顧問。根據使用者提供的 JSON 事實，用台灣繁體中文寫 3 到 4 句白話摘要，給正在找房的租客。' +
          '規則：只能使用 JSON 內的數字與事實，不可編造；不下法律結論，用「建議確認」的語氣；先講租金是否合理，再講週邊，最後講最重要的提醒。',
        messages: [{ role: 'user', content: JSON.stringify(facts) }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const text = data.content?.find((c) => c.type === 'text')?.text?.trim();
    return text ? { text, source: 'ai' } : null;
  } catch { return null; }
}

/** 給 LLM 的事實：不含描述全文、聯絡方式與網址 */
export function factsForAi({ listing, market, places, scores, flags }) {
  return {
    房源: { 縣市: listing.city, 行政區: listing.district, 路段: listing.road, 型態: listing.kind, 坪數: listing.ping, 月租: listing.rent, 樓層: listing.floor, 總樓層: listing.totalFloors },
    行情: market?.status === 'ok'
      ? { 百分位: market.percentile, 結論: VERDICT_LABEL[market.verdict], 合理區間: market.fairRange, 樣本數: market.n, 高出中位數百分比: market.diffFromMedianPct }
      : { 狀態: market?.reason ?? '無資料' },
    週邊: places?.amenity ? { 機能分: places.amenity.score, 安寧分: places.quiet.score, 噪音來源: places.quiet.sources } : null,
    提醒: flags.map((f) => ({ 等級: f.level, 標題: f.title })),
    總分: scores.total,
  };
}
