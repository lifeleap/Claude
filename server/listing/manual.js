import { AppError } from '../errors.js';

export const CITIES = ['臺北市', '新北市', '桃園市', '臺中市', '臺南市', '高雄市', '基隆市', '新竹市', '新竹縣', '苗栗縣', '彰化縣',
  '南投縣', '雲林縣', '嘉義市', '嘉義縣', '屏東縣', '宜蘭縣', '花蓮縣', '臺東縣', '澎湖縣', '金門縣'];
export const KINDS = ['整層住家', '獨立套房', '分租套房', '雅房'];

const num = (v) => (v === '' || v == null ? null : Number(v));
const bool = (v) => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : null);

/**
 * 把使用者手動輸入驗證並轉成與解析結果相同的房源結構。
 * 任何欄位都嚴格檢查型別與範圍；address 只用於地理編碼，不會被保存。
 */
export function normalizeManual(input) {
  if (!input || typeof input !== 'object') throw new AppError('BAD_INPUT', '請填寫房源資料');
  const city = String(input.city ?? '').replace(/台/g, '臺');
  if (!CITIES.includes(city)) throw new AppError('BAD_INPUT', '請選擇縣市');
  const district = String(input.district ?? '').trim();
  if (!/^[一-鿿]{1,4}[區鄉鎮市]$/.test(district)) throw new AppError('BAD_INPUT', '請填寫行政區，例如「中山區」');
  if (!KINDS.includes(input.kind)) throw new AppError('BAD_INPUT', '請選擇房屋類型');
  const rent = num(input.rent);
  if (!Number.isFinite(rent) || rent < 1000 || rent > 1_000_000) throw new AppError('BAD_INPUT', '月租請填 1,000 到 1,000,000 之間的數字');
  const ping = num(input.ping);
  if (!Number.isFinite(ping) || ping < 1 || ping > 300) throw new AppError('BAD_INPUT', '坪數請填 1 到 300 之間的數字');
  const floor = num(input.floor), totalFloors = num(input.totalFloors);
  if (floor != null && !(Number.isInteger(floor) && floor >= -3 && floor <= 80)) throw new AppError('BAD_INPUT', '樓層請填整數');
  if (totalFloors != null && !(Number.isInteger(totalFloors) && totalFloors >= 1 && totalFloors <= 100)) throw new AppError('BAD_INPUT', '總樓層請填整數');
  const depositMonths = num(input.depositMonths);
  if (depositMonths != null && !(depositMonths >= 0 && depositMonths <= 12)) throw new AppError('BAD_INPUT', '押金月數請填 0 到 12');
  let lat = num(input.lat), lng = num(input.lng);
  if ((lat != null || lng != null) && !(lat >= 21.5 && lat <= 26.5 && lng >= 118 && lng <= 123)) throw new AppError('BAD_INPUT', '座標不在臺灣範圍內');
  const road = input.road ? String(input.road).trim().slice(0, 20).replace(/^.*?[區鄉鎮市]/, '') : null;
  const tags = [];
  if (bool(input.subsidy)) tags.push('租金補貼');
  if (bool(input.pets)) tags.push('可養寵物');
  if (bool(input.cooking)) tags.push('可開伙');
  return {
    source: 'manual', sourceUrl: null, sourceId: null,
    title: `${district}${road ?? ''}的${input.kind}`,
    rent, kind: input.kind, ping, rooms: num(input.rooms), layout: null,
    floor, totalFloors, city, district, road: road || null, roadFull: road || null,
    lat, lng, tags,
    deposit: { text: depositMonths != null ? `${depositMonths}個月租金` : null, months: depositMonths },
    feeNote: null, fees: { management: null, electricity: null, water: null },
    serviceFee: null, seller: null, buildingType: null,
    elevator: bool(input.elevator), ageYears: num(input.ageYears), lease: null,
    equipment: { have: [], missing: [] }, description: '',
    addressForGeocode: input.address ? String(input.address).slice(0, 80) : null,
  };
}
