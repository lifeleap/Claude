// 591 租屋詳情頁解析器（純函式，不做網路請求，方便以固定樣本測試）
import { AppError } from '../errors.js';

const CITIES = ['臺北市', '新北市', '桃園市', '臺中市', '臺南市', '高雄市', '基隆市', '新竹市', '新竹縣', '苗栗縣', '彰化縣',
  '南投縣', '雲林縣', '嘉義市', '嘉義縣', '屏東縣', '宜蘭縣', '花蓮縣', '臺東縣', '澎湖縣', '金門縣', '連江縣'];
const CITY_RE = new RegExp(`(${CITIES.map((c) => c.replace('臺', '[台臺]')).join('|')})`);

const CN_NUM = { 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

const DETAIL_LABELS = ['租期', '水費', '電費', '管理費', '法定用途', '性別', '開伙', '產權登記', '入住', '服務費', '身份', '寵物',
  '隔間材料', '屋齡', '建物面積', '房屋朝向', '裝潢信息', '權狀', '車位', '垃圾處理'];
const TOP_LABELS = ['類型', '格局', '使用坪數', '樓層', '型態'];

const ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ', '&#x2F;': '/', '&apos;': "'" };

function decodeEntities(s) {
  return s
    .replace(/&(?:amp|lt|gt|quot|apos|nbsp|#39|#x2F);/g, (m) => ENTITIES[m])
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)));
}

/** HTML → 去除空白的文字行陣列（會先移除 script、style） */
export function htmlToLines(html) {
  const noScript = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, '');
  const text = noScript.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '\n');
  return decodeEntities(text).split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

function meta(html, prop) {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)="${prop}"[^>]+content="([^"]*)"`, 'i'))
    || html.match(new RegExp(`<meta[^>]+content="([^"]*)"[^>]+(?:property|name)="${prop}"`, 'i'));
  return m ? decodeEntities(m[1]) : '';
}

const normCity = (s) => s.replace(/台/g, '臺');
const toNumber = (s) => { const n = Number(String(s).replace(/,/g, '')); return Number.isFinite(n) ? n : null; };

/** 「二個月」「兩個月」「2個月」「一個半月」→ 月數 */
export function parseMonths(text) {
  if (!text) return null;
  const t = text.replace(/\s/g, '');
  if (/面議|無押金|免押/.test(t)) return /無押金|免押/.test(t) ? 0 : null;
  let m = t.match(/(\d+(?:\.\d+)?)個?月/);
  if (m) return Number(m[1]);
  m = t.match(/([一二兩三四五六七八九十])個半月/);
  if (m) return CN_NUM[m[1]] + 0.5;
  m = t.match(/([一二兩三四五六七八九十])個?月/);
  if (m) return CN_NUM[m[1]];
  return null;
}

/** 設備清單：591 把「沒有」的項目也列出來，只是 class 加上 del，所以要從標記判斷 */
export function parseEquipment(html) {
  const start = html.indexOf('提供設備');
  if (start < 0) return { have: [], missing: [] };
  const endRel = html.slice(start).search(/屋況介紹|屋主說|此房屋在/);
  const seg = html.slice(start, endRel > 0 ? start + endRel : start + 9000);
  const have = [], missing = [];
  for (const m of seg.matchAll(/<dl class="([^"]*)"[^>]*>[\s\S]*?<dd[^>]*>([^<]+)<\/dd>/g)) {
    (/\bdel\b/.test(m[1]) ? missing : have).push(decodeEntities(m[2]).trim());
  }
  return { have, missing };
}

/** 值在前、標籤在後的區塊（類型、格局、樓層…）；回傳 label → value */
function pairsValueBeforeLabel(lines, labels) {
  const out = {};
  lines.forEach((l, i) => { if (labels.includes(l) && i > 0 && !(l in out)) out[l] = lines[i - 1]; });
  return out;
}

/** 標籤在前、值在後的區塊（租期、電費、寵物…） */
function pairsLabelBeforeValue(lines, labels) {
  const out = {};
  for (let i = 0; i < lines.length - 1; i++) {
    if (labels.includes(lines[i]) && !(lines[i] in out)) out[lines[i]] = lines[i + 1];
  }
  return out;
}

/**
 * @param {string} html 詳情頁 HTML
 * @param {string} [sourceUrl]
 * @returns 結構化房源；非物件頁或已下架會丟出 AppError
 */
export function parse591(html, sourceUrl = '') {
  const title = (meta(html, 'og:title') || (html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? '')).replace(/\s*-\s*591租屋網\s*$/, '').trim();
  const lines = htmlToLines(html);

  const priceIdx = lines.indexOf('元/月');
  if (/不存在/.test(title + (html.match(/<title>([^<]*)/i)?.[1] ?? '')) || priceIdx < 1) {
    throw new AppError('LISTING_GONE', '這個物件可能已下架，或連結不是租屋物件頁。可以改用「手動輸入」。', 404);
  }

  const rent = toNumber(lines[priceIdx - 1]);

  // 標籤：標題之後、價格之前的短行
  const tags = [];
  for (let i = priceIdx - 2; i >= Math.max(0, priceIdx - 20); i--) {
    const l = lines[i];
    if (l === title || title.startsWith(l) || l.length > 12) break;
    if (!['圖片', '影片', 'AI裝潢', '分享', '收藏', '優選好屋', '影片賞屋'].includes(l)) tags.unshift(l);
  }

  const afterPrice = lines.slice(priceIdx + 1);
  const depositText = afterPrice.find((l, i) => i < 3 && l.startsWith('押金')) ?? '';
  const feeStart = afterPrice.indexOf(depositText) + 1;
  const feeNote = afterPrice.slice(feeStart, feeStart + 2).find((l) => l !== '總支出試算' && /含|另有|不含|額外|費/.test(l)) ?? '';

  const nearIdx = lines.indexOf('看周邊');
  const topBlock = lines.slice(priceIdx + 1, nearIdx > 0 ? nearIdx : priceIdx + 25);
  const top = pairsValueBeforeLabel(topBlock, TOP_LABELS);
  const addressLine = nearIdx > 0 ? lines[nearIdx - 1] : '';

  const detailEnd = lines.findIndex((l, i) => i > nearIdx && (l === '提供設備' || l.startsWith('此房屋在')));
  const detailBlock = lines.slice(nearIdx > 0 ? nearIdx + 1 : 0, detailEnd > 0 ? detailEnd : undefined);
  const detail = pairsLabelBeforeValue(detailBlock, DETAIL_LABELS);

  const equipment = parseEquipment(html);
  const descStartIdx = lines.findIndex((l) => l === '屋況介紹' || l === '屋主說');
  const descEnd = lines.findIndex((l, i) => i > descStartIdx && /^(所屬區域租金行情|所屬$|周邊配套)/.test(l));
  const description = descStartIdx >= 0
    ? lines.slice(descStartIdx + 1, descEnd > 0 ? descEnd : descStartIdx + 80)
      .filter((l) => !/^(打電話|LINE聯絡|\| ?收服務費)$/.test(l)).join('\n').slice(0, 3000)
    : '';
  const seller = descStartIdx >= 0 && lines[descStartIdx] === '屋主說' ? 'owner' : tags.includes('屋主直租') ? 'owner' : 'agent';

  // 座標：地圖連結 q=緯度,經度
  const coord = html.match(/q=(-?\d{1,2}\.\d+),(-?\d{2,3}\.\d+)/);
  const lat = coord ? Number(coord[1]) : null;
  const lng = coord ? Number(coord[2]) : null;

  // 縣市與行政區
  const desc = meta(html, 'og:description') || meta(html, 'description');
  const cityHit = (desc.match(CITY_RE) || lines.join('\n').match(new RegExp(`${CITY_RE.source}·`)))?.[1];
  const city = cityHit ? normCity(cityHit) : null;
  const token = addressLine.split(/\s+/).reverse().find((t) => /^.{1,3}?[區鄉鎮市]./.test(t)) ?? '';
  const addrMatch = token.match(/^(.{1,3}?[區鄉鎮市])(.+)$/);
  const district = addrMatch?.[1] ?? desc.match(new RegExp(`${CITY_RE.source}(.{1,3}?[區鄉鎮市])`))?.[2] ?? null;
  const roadFull = addrMatch?.[2] ?? '';
  const road = roadFull.match(/^(.+?(?:路|街|大道)(?:[一二三四五六七八九十]+段)?)/)?.[1] ?? null;

  const pingMatch = (top['使用坪數'] ?? '').match(/([\d.]+)\s*坪/);
  const layout = top['格局'] ?? '';
  const rooms = layout.match(/(\d+)房/)?.[1];
  const floorMatch = (top['樓層'] ?? '').match(/^(B?\d+)F\/(\d+)F$/i);
  const buildingType = top['型態'] ?? '';
  const kind = ['整層住家', '獨立套房', '分租套房', '雅房'].includes(top['類型']) ? top['類型'] : (layout ? '整層住家' : (top['類型'] ?? null));
  const elevator = buildingType === '電梯大樓' || tags.includes('有電梯') || equipment.have.includes('電梯') ? true
    : (buildingType ? false : null);
  const age = (detail['屋齡'] ?? '').match(/(\d+)\s*年/)?.[1];
  const mgmt = (detail['管理費'] ?? '').match(/([\d,]+)\s*元/) || feeNote.match(/額外費用\s*([\d,]+)\s*元/);

  const rawId = sourceUrl.match(/(\d{6,10})/)?.[1] ?? html.match(/rent\.591\.com\.tw\/(\d{6,10})/)?.[1] ?? null;

  return {
    source: '591',
    sourceUrl: rawId ? `https://rent.591.com.tw/${rawId}` : sourceUrl,
    sourceId: rawId,
    title,
    rent,
    kind,
    ping: pingMatch ? Number(pingMatch[1]) : null,
    rooms: rooms !== undefined ? Number(rooms) : null,
    layout: layout || null,
    floor: floorMatch ? (/^B/i.test(floorMatch[1]) ? -Number(floorMatch[1].slice(1)) : Number(floorMatch[1])) : null,
    totalFloors: floorMatch ? Number(floorMatch[2]) : null,
    city, district, road, roadFull: roadFull || null,
    lat, lng,
    tags,
    deposit: { text: depositText.replace(/^押金\s*/, '') || null, months: parseMonths(depositText) },
    feeNote: feeNote || null,
    fees: {
      management: mgmt ? toNumber(mgmt[1]) : null,
      electricity: detail['電費'] ?? null,
      water: detail['水費'] ?? null,
    },
    serviceFee: detail['服務費'] ? /收取/.test(detail['服務費']) : null,
    seller,
    buildingType: buildingType || null,
    elevator,
    ageYears: age ? Number(age) : null,
    lease: detail['租期'] ?? null,
    equipment,
    description,
  };
}
