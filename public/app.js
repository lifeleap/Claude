// 租前健檢前端：原生 JS，無建置步驟。所有外部內容一律以 textContent 渲染，避免 XSS。
const $app = document.getElementById('app');

/* ---------- 小工具 ---------- */
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') for (const [p, val] of Object.entries(v)) el.style.setProperty(p, val);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  return el;
};
const svgEl = (tag, attrs = {}) => {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
};
const money = (n) => (n == null ? '—' : `NT$${Math.round(n).toLocaleString('en-US')}`);
const dist = (m) => (m == null ? '—' : m < 1000 ? `${m} 公尺` : `${(m / 1000).toFixed(1)} 公里`);
const ym = (n) => `${String(n).slice(0, 4)}/${String(n).slice(4)}`;

const store = {
  get(key, fallback) { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } },
  set(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch { /* 隱私模式等情況，忽略 */ } },
};
const savedCards = () => store.get('rc.cards', []);
const picks = () => store.get('rc.pick', []);

function saveCard(card) {
  const l = card.listing;
  const entry = { id: card.id, title: `${l.district ?? ''}${l.road ?? ''} ${l.kind ?? ''}`.trim() || '房源', rent: l.rent, score: card.scores.total, at: card.createdAt };
  const list = [entry, ...savedCards().filter((c) => c.id !== card.id)];
  store.set('rc.cards', list.slice(0, 30));
  // 完整卡片也存一份在這台裝置；超出清單的舊卡片一併清掉
  store.set(`rc.full.${card.id}`, card);
  for (const old of list.slice(30)) { try { localStorage.removeItem(`rc.full.${old.id}`); } catch { /* 忽略 */ } }
}
const localCard = (id) => store.get(`rc.full.${id}`, null);

/** 先向伺服器取卡片；伺服器上已經沒有時，改用裝置保存的版本 */
async function loadCard(id) {
  try { return { card: (await api(`/api/cards/${id}`)).card, local: false }; } catch (e) {
    const card = localCard(id);
    if (card) return { card, local: true };
    throw e;
  }
}

let toastTimer;
function toast(msg) {
  document.querySelector('.toast')?.remove();
  const t = h('div', { class: 'toast', role: 'status' }, msg);
  document.body.append(t);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.remove(), 2200);
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {
    const ta = h('textarea', { class: 'sr' }, text);
    document.body.append(ta); ta.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch { /* 不支援 */ }
    ta.remove(); return ok;
  }
}

async function api(path, opts) {
  let res;
  try { res = await fetch(path, opts); } catch { throw new Error('網路連線有問題，請檢查後再試一次'); }
  let data = null; try { data = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok) throw new Error(data?.error?.message ?? `發生錯誤（${res.status}）`);
  return data;
}

/* ---------- 路由 ---------- */
function go(path, { replace = false } = {}) {
  history[replace ? 'replaceState' : 'pushState'](null, '', path);
  render();
}
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-nav]');
  if (!a || e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  go(a.getAttribute('href'));
});
addEventListener('popstate', render);

function shell(...children) {
  return [
    h('header', { class: 'top' },
      h('a', { class: 'logo', href: '/', 'data-nav': true, 'aria-label': '租前健檢首頁' },
        (() => { const s = svgEl('svg', { viewBox: '0 0 32 32', 'aria-hidden': 'true' });
          s.append(svgEl('rect', { width: 32, height: 32, rx: 8, fill: 'var(--brand)' }), svgEl('path', { d: 'M6 15.5 16 7l10 8.5V25a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1z', fill: 'var(--brand-ink)' }),
            svgEl('path', { d: 'm11.5 18.5 3.2 3.2 6-6.4', fill: 'none', stroke: 'var(--brand)', 'stroke-width': 2.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })); return s; })(),
        '租前健檢')),
    ...children,
  ];
}
function mount(...nodes) { $app.replaceChildren(...nodes.flat(Infinity).filter((n) => n != null && n !== false)); window.scrollTo(0, 0); }

function render() {
  const { pathname, search } = location;
  let m;
  if ((m = pathname.match(/^\/c\/([a-z0-9]+)$/))) return renderCard(m[1]);
  if (pathname === '/compare') return renderCompare((new URLSearchParams(search).get('ids') ?? '').split(',').filter(Boolean).slice(0, 4));
  return renderHome();
}

/* ---------- 首頁 ---------- */
const CITIES = ['臺北市', '新北市', '桃園市', '臺中市', '臺南市', '高雄市', '基隆市', '新竹市', '新竹縣', '苗栗縣', '彰化縣', '南投縣', '雲林縣', '嘉義市', '嘉義縣', '屏東縣', '宜蘭縣', '花蓮縣', '臺東縣', '澎湖縣', '金門縣'];
const KINDS = ['整層住家', '獨立套房', '分租套房', '雅房'];
const DEFAULT_CITY = '臺中市';
// 591 台中市（region=8）各類型搜尋頁：開新分頁挑物件，再把物件連結複製回來貼上
const SEARCH_LINKS = [
  ['台中全部', 'https://rent.591.com.tw/list?region=8'],
  ['台中整層住家', 'https://rent.591.com.tw/list?region=8&kind=1'],
  ['台中獨立套房', 'https://rent.591.com.tw/list?region=8&kind=2'],
  ['台中分租套房', 'https://rent.591.com.tw/list?region=8&kind=3'],
];

function renderHome(prefill = '') {
  const errBox = h('div', { class: 'error', role: 'alert', hidden: true });
  const input = h('input', { class: 'input', id: 'url', name: 'url', type: 'text', inputmode: 'url', autocomplete: 'off', placeholder: '貼上 591 物件連結', value: prefill, 'aria-describedby': 'url-hint' });
  const btn = h('button', { class: 'btn primary', type: 'submit' }, '產生健檢卡');

  const run = async (body) => {
    errBox.hidden = true;
    btn.disabled = true;
    mount(shell(loadingView()));
    try {
      const { card } = await api('/api/cards', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      saveCard(card);
      go(`/c/${card.id}`, { replace: true });
    } catch (e) {
      renderHome(body.url ?? '');
      const box = document.querySelector('.error');
      box.textContent = e.message; box.hidden = false; box.scrollIntoView({ block: 'center' });
    }
  };

  const form = h('form', { class: 'search', onsubmit: (e) => { e.preventDefault(); if (input.value.trim()) run({ url: input.value.trim() }); else { errBox.textContent = '請先貼上租屋連結'; errBox.hidden = false; } } },
    h('label', { class: 'sr', for: 'url' }, '租屋物件連結'),
    h('div', { class: 'row' }, input, btn),
    h('p', { class: 'hint', id: 'url-hint' }, '目前支援 591 租屋網。連結只會用來讀取這一個物件頁。'),
    h('p', { class: 'search-links' }, '還沒挑好物件？先去 591 找：',
      SEARCH_LINKS.map(([label, href]) => h('a', { class: 'chip', href, target: '_blank', rel: 'noopener noreferrer' }, label))),
    errBox);

  const list = savedCards();
  const chosen = new Set(picks());
  const recent = list.length ? h('section', { class: 'recent' },
    h('h2', {}, '我的看房清單'),
    h('p', { class: 'hint' }, '勾選 2 到 4 張卡片可以並排比較。清單只存在這支手機的瀏覽器。'),
    h('ul', { class: 'recent-list' }, list.map((c) => h('li', { class: 'recent-item' },
      h('input', { type: 'checkbox', 'aria-label': `選取 ${c.title} 做比較`, checked: chosen.has(c.id), onchange: (e) => {
        const cur = new Set(picks()); e.target.checked ? cur.add(c.id) : cur.delete(c.id); store.set('rc.pick', [...cur]); updateCmp(); } }),
      h('div', {}, h('a', { href: `/c/${c.id}`, 'data-nav': true }, c.title), h('small', {}, `${money(c.rent)}／月`)),
      h('span', { class: 'pill-score' }, `${c.score} 分`)))),
    h('p', {}, h('button', { class: 'btn small', id: 'cmpbtn', type: 'button', onclick: () => { const ids = picks().slice(0, 4); if (ids.length >= 2) go(`/compare?ids=${ids.join(',')}`); else toast('請至少勾選 2 張'); } }, '比較已選取的卡片'))) : null;
  const updateCmp = () => { const b = document.getElementById('cmpbtn'); if (b) b.textContent = `比較已選取的卡片（${picks().length}）`; };

  mount(shell(
    h('section', { class: 'hero' },
      h('h1', {}, '貼上租屋連結，一分鐘看懂這間房'),
      h('p', {}, '租金貴不貴、周邊吵不吵、看房要問什麼——整理成一張卡片，還能直接傳給室友或家人一起討論。'),
      form,
      manualForm(run)),
    recent,
    h('ol', { class: 'steps' },
      h('li', {}, h('div', {}, h('b', {}, '貼上連結'), h('span', {}, '從租屋網複製物件頁網址。'))),
      h('li', {}, h('div', {}, h('b', {}, '自動比對'), h('span', {}, '對照內政部實價登錄租賃資料，並分析周邊生活機能與噪音來源。'))),
      h('li', {}, h('div', {}, h('b', {}, '拿到卡片'), h('span', {}, '行情結論、風險提醒、該問房東的問題與現場檢查清單，一頁看完。')))),
    h('p', { class: 'foot' }, '資料來源：內政部實價登錄（已排除社會住宅）、OpenStreetMap。結果僅供參考，不構成法律或投資意見。')));
  updateCmp();
}

function manualForm(run) {
  const f = (name, label, el, hint) => h('div', { class: 'field' }, h('label', { for: name }, label), el, hint ? h('span', { class: 'hint' }, hint) : null);
  const num = (name, ph, step = 'any') => h('input', { class: 'input', id: name, name, type: 'number', inputmode: 'decimal', step, placeholder: ph });
  const sel = (name, opts, first, def) => h('select', { class: 'input', id: name, name }, first ? h('option', { value: '' }, first) : null, opts.map((o) => h('option', { value: o, selected: o === def }, o)));
  const chk = (name, label) => h('label', {}, h('input', { type: 'checkbox', name }), label);
  const err = h('div', { class: 'error', role: 'alert', hidden: true });

  return h('details', { class: 'manual' },
    h('summary', {}, '沒有連結？改用手動輸入'),
    h('form', { class: 'form-grid', onsubmit: (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const v = (k) => fd.get(k) || null;
      if (!v('city') || !v('district') || !v('kind') || !v('rent') || !v('ping')) { err.textContent = '縣市、行政區、類型、月租、坪數都要填'; err.hidden = false; return; }
      run({ manual: { city: v('city'), district: v('district'), road: v('road'), kind: v('kind'), rent: v('rent'), ping: v('ping'), rooms: v('rooms'), floor: v('floor'), totalFloors: v('totalFloors'),
        depositMonths: v('depositMonths'), elevator: v('elevator'), subsidy: fd.has('subsidy'), pets: fd.has('pets'), cooking: fd.has('cooking'), address: v('address') } });
    } },
      h('div', { class: 'form-grid two' }, f('city', '縣市', sel('city', CITIES, '請選擇', DEFAULT_CITY)), f('district', '行政區', h('input', { class: 'input', id: 'district', name: 'district', placeholder: '例如：西屯區' }))),
      h('div', { class: 'form-grid two' }, f('road', '路段（選填）', h('input', { class: 'input', id: 'road', name: 'road', placeholder: '例如：台灣大道三段' }), '填了會優先用同路段比對行情'),
        f('address', '地址或路名（選填）', h('input', { class: 'input', id: 'address', name: 'address', placeholder: '用來查周邊，不會被儲存' }))),
      h('div', { class: 'form-grid two' }, f('kind', '類型', sel('kind', KINDS, '請選擇')), f('rent', '月租（元）', num('rent', '例如：18000', '100'))),
      h('div', { class: 'form-grid two' }, f('ping', '坪數', num('ping', '例如：8.5')), f('rooms', '房數（整層住家）', num('rooms', '例如：2', '1'))),
      h('div', { class: 'form-grid two' }, f('floor', '所在樓層', num('floor', '例如：5', '1')), f('totalFloors', '總樓層', num('totalFloors', '例如：12', '1'))),
      h('div', { class: 'form-grid two' }, f('depositMonths', '押金（月）', num('depositMonths', '例如：2', '0.5')), f('elevator', '電梯', sel('elevator', ['true', 'false'], '不確定'))),
      h('div', { class: 'checks' }, chk('subsidy', '可租金補貼'), chk('pets', '可養寵物'), chk('cooking', '可開伙')),
      err,
      h('button', { class: 'btn primary', type: 'submit' }, '產生健檢卡')));
}

function loadingView() {
  const msg = h('p', { role: 'status', 'aria-live': 'polite' }, '正在讀取房源頁面…');
  const phases = ['正在讀取房源頁面…', '比對實價登錄租賃行情…', '分析周邊生活機能與噪音來源…', '快好了，整理成卡片…'];
  [3500, 8000, 16000].forEach((ms, i) => setTimeout(() => { if (msg.isConnected) msg.textContent = phases[i + 1]; }, ms));
  return h('section', { class: 'loading' }, h('div', { class: 'spinner', 'aria-hidden': 'true' }), h('h2', {}, '正在幫你健檢這間房'), msg, h('p', { class: 'hint' }, '通常需要 10 到 30 秒，週邊資料來自公開地圖服務。'));
}

/* ---------- 卡片頁 ---------- */
async function renderCard(id) {
  mount(shell(loadingView()));
  let card, local;
  try { ({ card, local } = await loadCard(id)); } catch (e) {
    return mount(shell(h('section', { class: 'hero' }, h('h1', {}, '找不到這張卡片'), h('p', {}, e.message), h('p', {}, h('a', { class: 'btn primary', href: '/', 'data-nav': true }, '回首頁自己做一張')))));
  }
  saveCard(card);
  document.title = `${card.listing.district ?? ''}${card.listing.road ?? ''}${card.listing.kind ?? ''}｜租前健檢 ${card.scores.total} 分`;
  const l = card.listing;
  const url = `${location.origin}/c/${card.id}`;

  const share = async () => {
    const data = { title: document.title, text: `${l.district ?? ''}${l.kind ?? ''}，月租 ${money(l.rent)}，健檢 ${card.scores.total} 分`, url };
    if (navigator.share) { try { await navigator.share(data); return; } catch (e) { if (e.name === 'AbortError') return; } }
    toast((await copyText(url)) ? '連結已複製，貼給室友或家人吧' : '複製失敗，請手動複製網址');
  };
  const picked = () => picks().includes(card.id);
  const pickBtn = h('button', { class: 'btn', type: 'button', onclick: () => {
    const cur = new Set(picks());
    if (cur.has(card.id) && cur.size >= 2) return go(`/compare?ids=${[...cur].slice(0, 4).join(',')}`);
    cur.has(card.id) ? cur.delete(card.id) : cur.add(card.id);
    store.set('rc.pick', [...cur]); refreshPick();
  } });
  const refreshPick = () => {
    const n = picks().length;
    pickBtn.textContent = picked() ? (n >= 2 ? `前往比較（${n} 張）` : '已加入，再選一張就能比較') : n ? `加入比較（已選 ${n} 張）` : '加入比較';
  };
  refreshPick();

  mount(shell(
    h('section', { class: 'card listing-head' },
      h('h1', {}, l.title),
      h('div', { class: 'meta' }, [l.city && l.district ? `${l.city}${l.district}${l.road ?? ''}` : null, l.kind, l.ping ? `${l.ping} 坪` : null, l.floor != null ? `${l.floor}${l.totalFloors ? `/${l.totalFloors}` : ''} 樓` : null, l.elevator === true ? '有電梯' : l.elevator === false ? '無電梯' : null].filter(Boolean).map((t) => h('span', {}, t))),
      h('div', { class: 'rent' }, h('strong', {}, money(l.rent)), h('span', {}, '／月')),
      l.sourceUrl ? h('p', { class: 'src' }, h('a', { href: l.sourceUrl, target: '_blank', rel: 'noopener noreferrer' }, '查看原始物件頁 ↗')) : null),
    local ? h('div', { class: 'warnbox' }, '伺服器上的這張卡片已過期，這是你手機保存的版本。分享連結給別人可能打不開，可以改用「複製重點」。') : null,
    scoreCard(card),
    h('section', { class: 'card' }, h('h2', { class: 'section-title' }, '一句話看重點'),
      h('p', { class: 'summary' }, card.summary.text, card.summary.source === 'ai' ? h('span', { class: 'tag-ai' }, 'AI 摘要') : null)),
    marketCard(card),
    placesCard(card),
    commuteCard(card),
    flagsCard(card),
    todoCard('該問房東的問題', '看房或傳訊息時直接問，並把談好的條件寫進租約。', card.questions, `rc.q.${card.id}`, '複製問題清單'),
    todoCard('現場檢查清單', '到場時一項項檢查，勾完就不容易漏。', card.checklist, `rc.c.${card.id}`),
    h('section', { class: 'card cta' }, h('p', {}, h('b', {}, '手上還有別間在比？')), h('a', { class: 'btn primary', href: '/', 'data-nav': true }, '貼另一個連結再做一張')),
    h('p', { class: 'disclaimer' }, '本卡片由公開資料自動產生，僅供參考，不構成法律、投資或租賃建議。行情來自內政部實價登錄租賃資料（已排除社會住宅，且只涵蓋有登記的案件）；週邊資料來自 OpenStreetMap，店家資訊可能不完整。'),
    h('p', { class: 'foot' }, `資料版本：實價登錄 ${card.market?.dataVersion ?? '—'}　卡片建立：${new Date(card.createdAt).toLocaleDateString('zh-TW')}`),
    h('div', { class: 'bottom-bar' }, h('div', { class: 'wrap' }, h('button', { class: 'btn primary', type: 'button', onclick: share }, '分享這張卡片'),
      h('button', { class: 'btn', type: 'button', onclick: async () => toast((await copyText(digest(card))) ? '重點已複製，可以直接貼到 LINE' : '複製失敗') }, '複製重點'), pickBtn))));
}

function scoreCard(card) {
  const s = card.scores;
  const R = 62, C = 2 * Math.PI * R;
  const ring = svgEl('svg', { viewBox: '0 0 150 150', 'aria-hidden': 'true' });
  const val = svgEl('circle', { class: 'val', cx: 75, cy: 75, r: R, fill: 'none', 'stroke-width': 12, 'stroke-linecap': 'round', 'stroke-dasharray': C, 'stroke-dashoffset': C });
  ring.append(svgEl('circle', { class: 'track', cx: 75, cy: 75, r: R, fill: 'none', 'stroke-width': 12 }), val);
  requestAnimationFrame(() => requestAnimationFrame(() => val.setAttribute('stroke-dashoffset', C * (1 - s.total / 100))));
  const bar = (label, v, w) => h('div', { class: `bar-row${v == null ? ' na' : ''}` },
    h('span', {}, `${label}`), h('div', { class: 'bar', role: 'img', 'aria-label': `${label} ${v ?? '無資料'}` }, v == null ? null : h('i', { style: { width: `${v}%` } })), h('b', {}, v == null ? '—' : v));
  return h('section', { class: `card score-card ${s.grade.key}` },
    h('div', { class: 'ring', role: 'img', 'aria-label': `總分 ${s.total} 分，${s.grade.label}` }, ring, h('div', { class: 'num' }, h('b', {}, s.total), h('small', {}, '總分'))),
    h('div', {}, h('p', { style: { margin: '0 0 10px' } }, h('span', { class: 'grade' }, s.grade.label), s.capped ? h('span', { class: 'hint' }, '（有高風險提醒，總分上限 69）') : null),
      h('div', { class: 'bars' }, bar('租金行情', s.parts.price), bar('生活機能', s.parts.amenity), bar('安寧度', s.parts.quiet), bar('資訊透明', s.parts.transparency)),
      s.partial ? h('p', { class: 'hint', style: { margin: '10px 0 0' } }, '部分項目沒有資料，總分只計算有資料的部分。') : null));
}

const VERDICT = { very_low: '異常偏低', low: '偏低', fair: '合理', high: '偏高', very_high: '明顯偏高' };
function marketCard(card) {
  const m = card.market, l = card.listing;
  if (!m || m.status !== 'ok') {
    return h('section', { class: 'card' }, h('h2', { class: 'section-title' }, '租金行情'), h('span', { class: 'badge na' }, '無法比對'), h('p', {}, m?.reason ?? '資料不足'), h('p', { class: 'note' }, '樣本太少時不硬給結論，避免誤導。可以用手動輸入補上路段或坪數再試一次。'));
  }
  const ping = l.ping, v = (k) => m.perPing[k] * ping;
  const lo = Math.min(v('p5'), l.rent) * 0.92, hi = Math.max(v('p95'), l.rent) * 1.06;
  const pos = (x) => Math.min(97, Math.max(3, ((x - lo) / (hi - lo)) * 100));
  const scope = { road: '同路段', district: `${l.district}`, city: `${l.city}全區（本區樣本不足）` }[m.scope];
  const bar = h('div', { class: 'market-bar', role: 'img', 'aria-label': `這間租金 ${money(l.rent)}，合理區間 ${money(m.fairRange.low)} 到 ${money(m.fairRange.high)}` },
    h('div', { class: 'track' }),
    h('div', { class: 'band', style: { left: `${pos(m.fairRange.low)}%`, width: `${pos(m.fairRange.high) - pos(m.fairRange.low)}%` } }),
    h('div', { class: 'tick', style: { left: `${pos(m.fairRange.mid)}%` } }),
    h('div', { class: 'me', style: { left: `${pos(l.rent)}%` } }, `這間 ${money(l.rent)}`));
  return h('section', { class: 'card' },
    h('h2', { class: 'section-title' }, '租金行情'),
    h('p', { class: 'section-sub' }, `對照${scope}、${l.kind}、坪數相近的實價登錄租賃案件`),
    h('p', {}, h('span', { class: `badge ${m.verdict}` }, VERDICT[m.verdict]), ` 　比同類案件中的 ${m.percentile}% 還貴`),
    bar,
    h('div', { class: 'scale' }, h('span', {}, `較便宜 ${money(v('p5'))}`), h('span', {}, `較貴 ${money(v('p95'))}`)),
    h('div', { class: 'kv' },
      h('div', {}, h('small', {}, '合理區間（P25–P75）'), h('b', {}, `${money(m.fairRange.low)}–${money(m.fairRange.high)}`)),
      h('div', {}, h('small', {}, '同類中位數'), h('b', {}, money(m.fairRange.mid))),
      h('div', {}, h('small', {}, '這間每坪租金'), h('b', {}, money(m.unitPerPing))),
      h('div', {}, h('small', {}, '與中位數差距'), h('b', {}, `${m.diffFromMedianPct > 0 ? '+' : ''}${m.diffFromMedianPct}%`))),
    m.confidence === 'low' ? h('div', { class: 'warnbox' }, `樣本只有 ${m.n} 筆或範圍較寬，參考性較低。`) : null,
    h('p', { class: 'note' }, `樣本 ${m.n} 筆，成交期間 ${ym(m.period.from)}–${ym(m.period.to)}，可信度${{ high: '高', medium: '中', low: '低' }[m.confidence]}。實價登錄只含有登記的案件，已排除社會住宅；實際行情也受屋況、裝潢與租金是否含費用影響。`));
}

const PLACE_ROWS = [
  ['convenience', '便利商店', 600], ['fresh', '市場／超市', 600], ['transit', '捷運／火車站', 1000], ['bus', '公車站', 400],
  ['food', '餐飲', 500], ['health', '藥局／診所', 600], ['park', '公園', 600], ['laundry', '洗衣店', 600], ['school', '國中小學', 800], ['kindergarten', '幼兒園', 800],
];
function placesCard(card) {
  const p = card.places;
  if (!p) {
    const retry = h('button', { class: 'btn small', type: 'button', onclick: async (e) => {
      e.target.disabled = true; e.target.textContent = '分析中，約需 10–30 秒…';
      try { await api(`/api/cards/${card.id}/places`, { method: 'POST' }); renderCard(card.id); } catch (err) { toast(err.message); e.target.disabled = false; e.target.textContent = '重新分析周邊'; }
    } }, '重新分析周邊');
    return h('section', { class: 'card' }, h('h2', { class: 'section-title' }, '周邊生活機能'), h('span', { class: 'badge na' }, '暫時無法分析'), h('p', {}, card.placesError ?? '沒有取得周邊資料'),
      h('p', { class: 'note' }, '公開地圖服務偶爾會忙碌，稍後重試通常就能取得。'), card.listing.lat != null ? h('div', { class: 'row-actions' }, retry) : null);
  }
  const s = p.summary;
  const tone = (v) => (v == null ? 'none' : v >= 70 ? '' : v >= 35 ? 'mid' : 'low');
  const rows = PLACE_ROWS.map(([key, label, radius]) => {
    let item = s[key], name = label, part = p.amenity.parts[key];
    if (key === 'transit') {
      const cands = [['metro', '捷運站'], ['train', '火車站']].filter(([k]) => s[k]).sort((a, b) => s[a[0]].nearest.distance - s[b[0]].nearest.distance);
      item = cands[0] ? s[cands[0][0]] : null; name = cands[0] ? cands[0][1] : label;
    }
    if (key === 'bus') part = p.amenity.parts.transit;
    const sub = !item ? `${radius} 公尺內沒有找到` : key === 'food' ? `500 公尺內約 ${item.count} 間` : [item.nearest.name, item.count > 1 && key !== 'transit' ? `${radius} 公尺內共 ${item.count} 處` : null].filter(Boolean).join('・');
    return h('div', { class: 'place' }, h('span', { class: 'name' }, h('span', { class: `dot ${tone(key === 'food' ? p.amenity.parts.food : part)}` }), name), h('span', { class: 'dist' }, key === 'food' ? (item ? `${item.count} 間` : '0 間') : dist(item?.nearest?.distance)), h('small', {}, sub));
  });
  const q = p.quiet;
  return h('section', { class: 'card' },
    h('h2', { class: 'section-title' }, '周邊生活機能與安寧度'),
    h('p', { class: 'section-sub' }, `機能 ${p.amenity.score} 分・安寧 ${q.score} 分${p.approxLocation ? '（位置為路段約略值）' : ''}`),
    p.lowCoverage ? h('div', { class: 'warnbox' }, '這一帶在 OpenStreetMap 上的店家資料偏少，數字可能低估，請以實際走訪為準。') : null,
    h('div', { class: 'places' }, rows),
    h('h3', { style: { margin: '16px 0 0', fontSize: '1rem' } }, '噪音與環境來源'),
    q.sources.length ? h('ul', { class: 'quiet-list' }, q.sources.map((x) => h('li', {}, h('b', {}, `${x.label}，約 ${x.distance} 公尺`), h('br'), x.why))) : h('p', { class: 'quiet-ok' }, '附近沒有找到明顯的噪音來源（鐵道、主幹道、夜店、宮廟、加油站、工業區）。'),
    h('p', { class: 'note' }, '資料來自 OpenStreetMap，距離為直線距離。建議白天和晚上各去一次。'));
}

/* ---------- 通勤 ---------- */
const DEST_KEY = 'rc.dest';
const commuteCache = (id, q) => store.get(`rc.cm2.${id}`, {})[q] ?? null;
const putCommute = (id, q, r) => store.set(`rc.cm2.${id}`, { ...store.get(`rc.cm2.${id}`, {}), [q]: r });

async function getCommute(card, q) {
  const cardId = card.id;
  const hit = commuteCache(cardId, q);
  if (hit) return hit;
  const s = card.places?.summary;
  const body = { q, home: { lat: card.listing.lat, lng: card.listing.lng },
    homeTransit: s ? { bus: s.bus?.nearest?.distance ?? null, metro: s.metro?.nearest?.distance ?? null, train: s.train?.nearest?.distance ?? null } : null };
  const { commute } = await api(`/api/cards/${cardId}/commute`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  putCommute(cardId, q, commute);
  return commute;
}
/** Google 地圖大眾運輸路線（不需金鑰；使用者點了才會開啟） */
const transitLink = (l, d) => `https://www.google.com/maps/dir/?api=1&origin=${l.lat},${l.lng}&destination=${d.lat},${d.lng}&travelmode=transit`;
const fmtMin = (m) => (m == null ? '不建議' : m >= 60 ? `${Math.floor(m / 60)} 小時 ${m % 60} 分` : `${m} 分鐘`);

function commuteCard(card) {
  if (card.listing.lat == null) {
    return h('section', { class: 'card' }, h('h2', { class: 'section-title' }, '通勤時間'), h('p', {}, '這張卡片沒有座標，無法估算通勤。'));
  }
  const box = h('div', { class: 'commute-result', 'aria-live': 'polite' });
  const input = h('input', { class: 'input', type: 'text', name: 'dest', placeholder: '公司、學校或地標，例如：逢甲大學', value: store.get(DEST_KEY, ''), 'aria-label': '通勤目的地' });
  const btn = h('button', { class: 'btn primary', type: 'submit' }, '估算');
  const show = (c) => box.replaceChildren(
    h('div', { class: 'kv' },
      h('div', {}, h('small', {}, '機車'), h('b', {}, fmtMin(c.minutes.scooter))),
      h('div', {}, h('small', {}, '開車（含停車）'), h('b', {}, fmtMin(c.minutes.car))),
      h('div', {}, h('small', {}, '步行'), h('b', {}, fmtMin(c.minutes.walk))),
      h('div', {}, h('small', {}, '路程'), h('b', {}, `${c.distanceKm} 公里`)),
      c.transit ? h('div', {}, h('small', {}, c.transit.minutes != null ? `${c.transit.label}（粗估）` : '公車／捷運'), h('b', {}, c.transit.minutes != null ? `約 ${fmtMin(c.transit.minutes)}` : '—')) : null),
    c.transit ? h('p', { class: 'note' }, c.transit.minutes != null
      ? `${c.transit.label}：步行約 ${c.transit.walk} 分＋候車 ${c.transit.wait} 分＋乘車 ${c.transit.ride} 分。只依站點距離推估，不確定有沒有直達路線，請用地圖確認實際班次。`
      : c.transit.reason) : null,
    h('p', { class: 'row-actions' }, h('a', { class: 'btn small', href: transitLink(card.listing, c.dest), target: '_blank', rel: 'noopener noreferrer' }, '用 Google 地圖查實際公車／捷運班次 ↗')),
    h('p', { class: 'note' }, `目的地對應到：${c.dest.name}${c.dest.approx ? '（門牌查不到，以路段估算）' : ''}。為非尖峰時段估計，上下班時間請多抓 30% 到 50%。`));
  // 不鎖按鈕：自動估算進行中時使用者仍可改目的地，以最後一次送出的為準
  let seq = 0;
  const run = async (q) => {
    const mine = ++seq;
    box.replaceChildren(h('p', { class: 'hint' }, `正在估算到「${q}」的通勤時間…`));
    try {
      const c = await getCommute(card, q);
      if (mine !== seq) return;
      show(c); store.set(DEST_KEY, q);
    } catch (e) { if (mine === seq) box.replaceChildren(h('div', { class: 'error' }, e.message)); }
  };
  const saved = store.get(DEST_KEY, '');
  if (saved) queueMicrotask(() => run(saved));
  return h('section', { class: 'card' },
    h('h2', { class: 'section-title' }, '通勤時間'),
    h('p', { class: 'section-sub' }, '輸入每天要去的地方。目的地只存在這台裝置，比較頁也會一起列出。'),
    h('form', { class: 'row', onsubmit: (e) => { e.preventDefault(); const q = input.value.trim(); if (q) run(q); } }, input, btn),
    box);
}

/** 給 LINE 的純文字重點（不需要部署，本機也能用） */
function digest(card) {
  const l = card.listing, m = card.market, p = card.places;
  const high = card.flags.filter((f) => f.level === 'high');
  return [
    `【租前健檢 ${card.scores.total} 分】${l.city ?? ''}${l.district ?? ''}${l.road ?? ''} ${l.kind ?? ''}`,
    `月租 ${money(l.rent)}${l.ping ? `・${l.ping} 坪` : ''}${l.floor != null ? `・${l.floor}/${l.totalFloors ?? '?'} 樓` : ''}`,
    m?.status === 'ok' ? `行情：${VERDICT[m.verdict]}（合理 ${money(m.fairRange.low)}–${money(m.fairRange.high)}）` : '行情：資料不足',
    p ? `生活機能 ${p.amenity.score} 分・安寧 ${p.quiet.score} 分` : null,
    high.length ? `⚠ 高風險：${high.map((f) => f.title).join('、')}` : null,
    card.summary.text,
    l.sourceUrl ? `物件：${l.sourceUrl}` : null,
  ].filter(Boolean).join('\n');
}

function flagsCard(card) {
  const LV = { high: '高', mid: '中', low: '低' };
  return h('section', { class: 'card' },
    h('h2', { class: 'section-title' }, '風險提醒'),
    h('p', { class: 'section-sub' }, '這些是「建議確認」的事項，不代表一定有問題。'),
    card.flags.length ? h('ul', { class: 'flags' }, card.flags.map((f) => h('li', { class: `flag ${f.level}` }, h('b', {}, h('span', { class: 'lv' }, `${LV[f.level]}`), f.title), h('p', {}, f.detail), h('p', { class: 'do' }, `→ ${f.action}`)))) : h('p', { class: 'quiet-ok' }, '沒有發現需要特別提醒的項目。'));
}

function todoCard(title, sub, items, storageKey, copyLabel) {
  const done = new Set(store.get(storageKey, []));
  return h('section', { class: 'card' },
    h('h2', { class: 'section-title' }, title), h('p', { class: 'section-sub' }, sub),
    h('ul', { class: 'todo' }, items.map((t, i) => h('li', {}, h('label', {}, h('input', { type: 'checkbox', checked: done.has(i), onchange: (e) => { e.target.checked ? done.add(i) : done.delete(i); store.set(storageKey, [...done]); } }), h('span', {}, t))))),
    copyLabel ? h('div', { class: 'row-actions' }, h('button', { class: 'btn small', type: 'button', onclick: async () => toast((await copyText(items.map((t, i) => `${i + 1}. ${t}`).join('\n'))) ? '已複製，可以貼到 LINE 問房東' : '複製失敗') }, copyLabel)) : null);
}

/* ---------- 比較頁 ---------- */
async function renderCompare(ids) {
  if (ids.length < 2) return mount(shell(h('section', { class: 'hero' }, h('h1', {}, '比較看房卡片'), h('p', {}, '請先在首頁的看房清單勾選 2 到 4 張卡片。'), h('p', {}, h('a', { class: 'btn primary', href: '/', 'data-nav': true }, '回首頁')))));
  mount(shell(loadingView()));
  const cards = (await Promise.all(ids.map((id) => loadCard(id).then((r) => r.card).catch(() => null)))).filter(Boolean);
  if (cards.length < 2) return mount(shell(h('section', { class: 'hero' }, h('h1', {}, '有卡片找不到'), h('p', {}, '部分卡片已不存在，請重新選取。'), h('a', { class: 'btn primary', href: '/', 'data-nav': true }, '回首頁'))));
  const rows = [
    ['總分', (c) => c.scores.total, 'max', (v) => `${v} 分`],
    ['月租', (c) => c.listing.rent, null, money],
    ['坪數', (c) => c.listing.ping, null, (v) => (v ? `${v} 坪` : '—')],
    ['每坪租金', (c) => (c.listing.ping ? Math.round(c.listing.rent / c.listing.ping) : null), null, (v) => (v ? money(v) : '—')],
    ['租金行情', (c) => (c.market?.status === 'ok' ? c.market.percentile : null), 'min', (v, c) => (v == null ? '無法比對' : `${VERDICT[c.market.verdict]}（P${v}）`)],
    ['與中位數差距', (c) => (c.market?.status === 'ok' ? c.market.diffFromMedianPct : null), 'min', (v) => (v == null ? '—' : `${v > 0 ? '+' : ''}${v}%`)],
    ['生活機能', (c) => c.places?.amenity.score ?? null, 'max', (v) => (v == null ? '—' : `${v} 分`)],
    ['安寧度', (c) => c.places?.quiet.score ?? null, 'max', (v) => (v == null ? '—' : `${v} 分`)],
    ['高風險提醒', (c) => c.flags.filter((f) => f.level === 'high').length, 'min', (v) => `${v} 項`],
    ['需確認事項', (c) => c.flags.filter((f) => f.level === 'mid').length, 'min', (v) => `${v} 項`],
    ['樓層', (c) => c.listing.floor, null, (v, c) => (v == null ? '—' : `${v}${c.listing.totalFloors ? `/${c.listing.totalFloors}` : ''} 樓`)],
    ['電梯', (c) => c.listing.elevator, null, (v) => (v === true ? '有' : v === false ? '無' : '—')],
    ['押金', (c) => c.listing.deposit?.text, null, (v) => v ?? '—'],
  ];
  const dest = store.get(DEST_KEY, '');
  if (dest) {
    const cm = [];
    for (const c of cards) cm.push(c.listing.lat == null ? null : await getCommute(c, dest).catch(() => null));
    rows.splice(4, 0, [`通勤（機車到${dest.slice(0, 8)}）`, (c) => cm[cards.indexOf(c)]?.minutes.scooter ?? null, 'min', (v) => (v == null ? '—' : `${v} 分鐘`)]);
    rows.splice(5, 0, ['大眾運輸（粗估）', (c) => cm[cards.indexOf(c)]?.transit?.minutes ?? null, 'min', (v, c) => (v == null ? '—' : `約 ${v} 分（${cm[cards.indexOf(c)].transit.label}）`)]);
  }
  const head = h('tr', {}, h('th', { scope: 'col' }), cards.map((c) => h('th', { scope: 'col' }, h('a', { href: `/c/${c.id}`, 'data-nav': true }, `${c.listing.district ?? ''}${c.listing.road ?? ''}`), h('br'), h('small', { class: 'hint' }, c.listing.kind ?? ''))));
  const body = rows.map(([label, get, best, fmt]) => {
    const vals = cards.map(get);
    const nums = vals.filter((x) => typeof x === 'number');
    const allSame = nums.every((x) => x === nums[0]);
    const target = best && nums.length > 1 && !allSame ? (best === 'max' ? Math.max(...nums) : Math.min(...nums)) : null;
    return h('tr', {}, h('th', { scope: 'row' }, label), cards.map((c, i) => h('td', { class: `num${target != null && vals[i] === target ? ' best' : ''}` }, fmt(vals[i], c))));
  });
  mount(shell(
    h('section', { class: 'hero' }, h('h1', {}, '看房卡片比較'), h('p', {}, '綠底代表該項目較佳（全部相同的項目不標示）。月租與每坪租金會受坪數與類型影響，所以只以行情百分位判斷貴或便宜。')),
    h('div', { class: 'cmp-scroll' }, h('table', { class: 'cmp' }, h('thead', {}, head), h('tbody', {}, body))),
    h('p', { class: 'foot' }, h('a', { href: '/', 'data-nav': true }, '← 回首頁'))));
}

render();
