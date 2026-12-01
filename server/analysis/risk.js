// 風險旗標、該問房東的問題、現場檢查清單：全部規則式，每一條都附原因與建議動作
import { VERDICT_LABEL } from './market.js';

const SUBSIDY_TAGS = ['租金補貼', '可報稅', '可入籍'];

/**
 * @returns {Array<{id:string, level:'high'|'mid'|'low', title:string, detail:string, action:string}>}
 */
export function buildFlags(listing, market, places) {
  const flags = [];
  const add = (id, level, title, detail, action) => flags.push({ id, level, title, detail, action });
  const text = `${listing.title ?? ''}\n${listing.description ?? ''}\n${listing.buildingType ?? ''}`;

  if (market?.status === 'ok' && market.verdict === 'very_low') {
    const ratio = market.unitPerPing / market.perPing.p50;
    // 樣本少時 P10 很不穩定；只有明顯偏離（低於中位數七成）或樣本夠多時才列為高風險
    const severe = ratio < 0.7 || market.n >= 20;
    add('rent_very_low', severe ? 'high' : 'mid', severe ? '租金低得異常' : '租金明顯低於行情',
      `每坪租金比同類案件的 90% 都低（約為中位數的 ${Math.round(ratio * 100)}%，樣本 ${market.n} 筆）。`,
      '先確認是否有隱藏費用、坪數是否灌水、是不是已出租的誘餌；看到房子之前不要匯訂金。');
  }
  if (market?.status === 'ok' && market.verdict === 'very_high') {
    add('rent_very_high', 'mid', '租金明顯高於行情',
      `比同類案件的 90% 都貴，高出中位數約 ${market.diffFromMedianPct}%。`,
      '詢問租金是否含管理費、水電、網路、家具家電，並可用行情區間議價。');
  }
  if (listing.deposit?.months != null && listing.deposit.months > 2) {
    add('deposit_over_limit', 'high', '押金超過法定上限',
      `押金為 ${listing.deposit.months} 個月租金。依《租賃住宅市場發展及管理條例》，押金不得超過 2 個月租金。`,
      '請房東調整為 2 個月以內，並在租約寫明退還時點。');
  }
  if (listing.deposit?.months == null && listing.deposit?.text) {
    add('deposit_unclear', 'low', '押金未明確', `頁面寫的是「${listing.deposit.text}」。`, '簽約前確認押金月數，法定上限為 2 個月租金。');
  }
  if (/頂加|頂樓加蓋|加蓋|鐵皮/.test(text)) {
    add('rooftop_addition', 'mid', '可能是頂樓加蓋',
      '頂樓加蓋常見問題：消防與逃生條件較弱、夏天悶熱、漏水，且可能無法申請租金補貼或報稅。',
      '確認是否為合法登記的使用空間，並詢問能否報稅與申請補貼。');
  }
  if (!SUBSIDY_TAGS.some((t) => listing.tags?.includes(t))) {
    add('no_subsidy_tag', 'mid', '頁面沒有標示可租金補貼／報稅',
      '未標示不代表不行，但不少房東不願意配合，常到簽約才發現。',
      '看房時就問：能否申請租金補貼、報稅、設籍，並寫進租約。');
  }
  if (listing.elevator === false && (listing.floor ?? 0) >= 4) {
    add('walkup_high_floor', 'low', '高樓層無電梯', `位於 ${listing.floor} 樓且沒有電梯。`, '想清楚搬家與大型家電的搬運，以及日常提重物的負擔。');
  }
  if (listing.kind === '分租套房' || listing.kind === '雅房') {
    add('shared_unit', 'low', `${listing.kind}：水電與公共空間要問清楚`,
      '分租房常見爭議是電費單價、公共區域清潔與其他房客的作息。', '確認電費每度多少、是否獨立電表，以及共用空間使用規則。');
  }
  if (listing.serviceFee) {
    add('service_fee', 'low', '需要付服務費', '頁面標示會收取服務費。', '簽約前確認金額、付款時間與是否有談降空間。');
  }
  if (listing.floor != null && (listing.floor <= 1)) {
    add('low_floor', 'low', '一樓或地下樓層', '低樓層較容易潮濕、有蟲害，也要留意安全。', '看房時檢查牆角壁癌與窗戶防護，並了解門禁。');
  }
  const missing = [];
  if (!listing.ping) missing.push('坪數');
  if (listing.floor == null) missing.push('樓層');
  if (!listing.road) missing.push('路段');
  if (missing.length) {
    add('info_incomplete', 'mid', '資訊不完整', `頁面缺少：${missing.join('、')}。`, '請房東或仲介補齊；資訊刻意模糊的物件要提高警覺。');
  }
  if (places?.quiet?.score != null && places.quiet.score < 70) {
    const srcs = places.quiet.sources.map((s) => `${s.label}（約 ${s.distance} 公尺）`).join('、');
    add('noisy', 'mid', '周邊可能比較吵', `扣分來源：${srcs}。`, '建議白天、晚上各去一次，關窗與開窗各聽一下。');
  }
  if (listing.ageYears != null && listing.ageYears >= 30) {
    add('old_building', 'low', `屋齡 ${listing.ageYears} 年`, '老屋常見水電管線老化、漏水與壁癌。', '請看電箱與管線更新情況，並檢查天花板與牆角。');
  }
  const order = { high: 0, mid: 1, low: 2 };
  return flags.sort((a, b) => order[a.level] - order[b.level]);
}

/** 依房源條件產生該問房東的問題（去重、保持順序） */
export function buildQuestions(listing) {
  const qs = [
    '租金實際包含哪些費用？（管理費、水費、電費、網路、清潔費、第四台）',
    '最短租期與提前解約的條件、違約金怎麼算？',
    '押金多少、什麼時候退、哪些情況會扣？',
    '家電或設備壞了，誰負責修、多久能處理？',
  ];
  if (!SUBSIDY_TAGS.some((t) => listing.tags?.includes(t))) qs.push('能否申請租金補貼、報稅、設籍？（請寫進租約）');
  if (listing.kind === '分租套房' || listing.kind === '雅房') {
    qs.push('電費每度多少？是否為獨立電表、有沒有冷氣另計？');
    qs.push('公共區域（廁所、廚房、洗衣機）怎麼使用、誰負責清潔？');
  } else {
    qs.push('電費與水費是依台電、台水計價，還是房東另訂單價？');
  }
  if (listing.serviceFee) qs.push('服務費是多少、由誰支付、什麼時候收？');
  if (listing.elevator === false && (listing.floor ?? 0) >= 3) qs.push('沒有電梯，搬家與大型家具怎麼上樓？');
  if (/頂加|頂樓加蓋|加蓋|鐵皮/.test(`${listing.title}${listing.description}${listing.buildingType}`)) {
    qs.push('這間是否為合法登記的使用空間？消防與逃生動線如何？');
  }
  if (!listing.tags?.includes('可開伙')) qs.push('可以開伙嗎？有沒有油煙或用火限制？');
  if (!listing.tags?.includes('可養寵物')) qs.push('如果有養寵物，是否可以？有沒有額外押金？');
  if (listing.ageYears != null && listing.ageYears >= 25) qs.push('水電管線與電箱近年有更新嗎？有沒有漏水或壁癌的紀錄？');
  qs.push('垃圾怎麼處理？（社區代收、定點丟、清潔費）');
  return [...new Set(qs)];
}

/** 現場檢查清單：通用項目加上依條件追加的項目 */
export function buildChecklist(listing, places) {
  const list = [
    '水壓與熱水：同時開蓮蓬頭和水龍頭試試看',
    '馬桶、洗手台、地板排水是否順暢',
    '天花板與牆角有沒有水漬、壁癌、發霉',
    '窗戶關上後的隔音，以及採光與通風',
    '每個房間的插座數量與位置、手機訊號、網路速度',
    '冷氣、熱水器、洗衣機等設備實際開機測試',
    '大門與房門的鎖、逃生動線、滅火器與煙霧警報器',
    '電表與水表是否獨立，並拍下目前度數',
    '入住前把所有瑕疵拍照或錄影，留作退租比對',
  ];
  if (listing.kind === '分租套房' || listing.kind === '雅房') list.push('公共空間的整潔程度，以及其他房客的作息');
  if (listing.floor != null && listing.floor <= 2) list.push('牆腳與衣櫃後方是否潮濕，窗戶是否有防護');
  if (listing.floor != null && listing.totalFloors && listing.floor === listing.totalFloors) list.push('頂樓：檢查屋頂防水、夏天隔熱與漏水痕跡');
  if (listing.ageYears != null && listing.ageYears >= 25) list.push('老屋：檢查電箱、延長線與管線老化情況');
  if (places?.quiet?.sources?.length) list.push(`晚上再去一次，注意${places.quiet.sources.map((s) => s.label).join('、')}的噪音`);
  return list;
}

export { VERDICT_LABEL };
