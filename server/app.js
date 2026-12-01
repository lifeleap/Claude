import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, normalize, extname, sep } from 'node:path';
import { AppError } from './errors.js';
import { buildCard, refreshPlaces } from './card.js';
import { isValidId } from './store.js';
import { VERDICT_LABEL } from './analysis/market.js';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json',
  '.png': 'image/png', '.ico': 'image/x-icon',
};

const SECURITY_HEADERS = {
  'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'x-frame-options': 'DENY',
};

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** 只接受台灣本島與離島範圍內的座標 */
function validHome(h) {
  const lat = Number(h?.lat), lng = Number(h?.lng);
  return Number.isFinite(lat) && Number.isFinite(lng) && lat >= 21.8 && lat <= 26.5 && lng >= 118 && lng <= 122.1 ? { lat, lng } : null;
}
function validTransit(t) {
  if (!t || typeof t !== 'object') return null;
  const d = (v) => (v == null ? null : Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 5000 ? Number(v) : null);
  return { bus: d(t.bus), metro: d(t.metro), train: d(t.train) };
}

/** 固定視窗的簡易速率限制（單機版；多機部署時請改用共用儲存） */
class RateLimiter {
  constructor(limit, windowMs) { this.limit = limit; this.windowMs = windowMs; this.hits = new Map(); }
  take(key) {
    const now = Date.now();
    const rec = this.hits.get(key);
    if (!rec || now - rec.start >= this.windowMs) { this.hits.set(key, { start: now, n: 1 }); this.#gc(now); return true; }
    rec.n += 1;
    return rec.n <= this.limit;
  }
  #gc(now) {
    if (this.hits.size < 5000) return;
    for (const [k, v] of this.hits) if (now - v.start >= this.windowMs) this.hits.delete(k);
  }
}

/**
 * @param {object} deps buildCard 需要的服務，加上 publicDir、trustProxy、limits
 */
export function createApp(deps) {
  const { publicDir, trustProxy = false, rentIndex, store } = deps;
  const createLimiter = new RateLimiter(deps.createPerHour ?? 20, 3600_000);
  const commuteLimiter = new RateLimiter(deps.commutePerHour ?? 60, 3600_000);
  const generalLimiter = new RateLimiter(deps.reqPerMinute ?? 240, 60_000);
  const maxConcurrent = deps.maxConcurrent ?? 6;
  let running = 0;
  const indexHtml = () => readFileSync(join(publicDir, 'index.html'), 'utf8');

  const clientIp = (req) => (trustProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '') || req.socket.remoteAddress || 'unknown';

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
    res.end(body);
  }
  const sendJson = (res, status, obj) => send(res, status, JSON.stringify(obj), { 'content-type': MIME['.json'], 'cache-control': 'no-store' });

  async function readJson(req, maxBytes = 20_000) {
    let size = 0;
    const chunks = [];
    for await (const c of req) {
      size += c.length;
      if (size > maxBytes) throw new AppError('TOO_LARGE', '送出的資料太大', 413);
      chunks.push(c);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new AppError('BAD_JSON', '送出的資料格式不正確'); }
  }

  /** 分享頁：把卡片摘要寫進 meta，讓 LINE、Threads、Facebook 貼連結時有預覽 */
  function renderSharePage(card) {
    const l = card.listing;
    const where = [l.district, l.road].filter(Boolean).join('');
    const verdict = card.market?.status === 'ok' ? `租金${VERDICT_LABEL[card.market.verdict]}` : '租金行情資料不足';
    const title = `${where}${l.kind ?? ''}｜租前健檢 ${card.scores.total} 分`;
    const desc = `${verdict}・機能 ${card.places?.amenity?.score ?? '—'}・安寧 ${card.places?.quiet?.score ?? '—'}。${card.summary.text}`.slice(0, 180);
    const tags = `<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(desc)}">
<meta property="og:type" content="website">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(desc)}">
<meta property="og:locale" content="zh_TW">
<meta name="twitter:card" content="summary">`;
    return indexHtml().replace('<!--META-->', tags);
  }

  function serveStatic(res, pathname) {
    const rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
    const full = join(publicDir, rel);
    if (!full.startsWith(publicDir + sep) || !existsSync(full) || !statSync(full).isFile()) return false;
    const type = MIME[extname(full)] ?? 'application/octet-stream';
    send(res, 200, readFileSync(full), { 'content-type': type, 'cache-control': extname(full) === '.html' ? 'no-cache' : 'public, max-age=300' });
    return true;
  }

  async function handler(req, res) {
    const ip = clientIp(req);
    try {
      if (!generalLimiter.take(ip)) throw new AppError('RATE_LIMIT', '請求太頻繁，請稍後再試', 429);
      const url = new URL(req.url, 'http://local');
      const { pathname } = url;

      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, rentData: { version: rentIndex.version, seasons: rentIndex.seasons, rows: rentIndex.count } });
      }

      if (req.method === 'POST' && pathname === '/api/cards') {
        if (!String(req.headers['content-type'] ?? '').includes('application/json')) throw new AppError('BAD_JSON', '請以 JSON 格式送出');
        if (!createLimiter.take(ip)) throw new AppError('RATE_LIMIT', '一小時內產生的卡片已達上限，請稍後再試', 429);
        if (running >= maxConcurrent) throw new AppError('BUSY', '目前使用人數較多，請稍後再試', 503);
        const body = await readJson(req);
        running++;
        try {
          const { card, reused } = await buildCard({ url: body.url, manual: body.manual }, deps);
          return sendJson(res, reused ? 200 : 201, { card, reused });
        } finally { running--; }
      }

      let m = pathname.match(/^\/api\/cards\/([a-z0-9]+)\/places$/);
      if (req.method === 'POST' && m) {
        const card = isValidId(m[1]) ? store.get(m[1]) : null;
        if (!card) throw new AppError('NOT_FOUND', '找不到這張卡片，連結可能有誤', 404);
        if (card.places) return sendJson(res, 200, { card }); // 已有週邊資料，不重複查詢
        if (!createLimiter.take(ip)) throw new AppError('RATE_LIMIT', '重試次數已達上限，請稍後再試', 429);
        if (running >= maxConcurrent) throw new AppError('BUSY', '目前使用人數較多，請稍後再試', 503);
        running++;
        try { return sendJson(res, 200, { card: await refreshPlaces(card, deps) }); } finally { running--; }
      }

      // 通勤估算：目的地只用來計算，不會被儲存
      m = pathname.match(/^\/api\/cards\/([a-z0-9]+)\/commute$/);
      if (req.method === 'POST' && m) {
        if (!isValidId(m[1])) throw new AppError('NOT_FOUND', '找不到這張卡片，連結可能有誤', 404);
        if (!deps.commute) throw new AppError('NOT_AVAILABLE', '通勤估算未啟用', 501);
        const body = await readJson(req, 2000);
        const card = store.get(m[1]);
        let home, homeTransit = null;
        if (card) {
          if (card.listing.lat == null) throw new AppError('NO_COORDS', '這張卡片沒有座標，無法估算通勤', 422);
          home = { lat: card.listing.lat, lng: card.listing.lng };
          // 物件端站點距離取自卡片的週邊資料（週邊分析失敗時就不估大眾運輸）
          const s = card.places?.summary;
          if (s) homeTransit = { bus: s.bus?.nearest?.distance ?? null, metro: s.metro?.nearest?.distance ?? null, train: s.train?.nearest?.distance ?? null };
        } else {
          // 免費主機重啟後伺服器上的卡片會消失；改用使用者裝置上保存的卡片座標（限台灣範圍）
          home = validHome(body.home);
          if (!home) throw new AppError('NOT_FOUND', '找不到這張卡片，連結可能有誤', 404);
          homeTransit = validTransit(body.homeTransit);
        }
        if (!commuteLimiter.take(ip)) throw new AppError('RATE_LIMIT', '通勤查詢次數已達上限，請稍後再試', 429);
        return sendJson(res, 200, { commute: await deps.commute(home, body.q, homeTransit) });
      }

      m = pathname.match(/^\/api\/cards\/([a-z0-9]+)$/);
      if (req.method === 'GET' && m) {
        const card = isValidId(m[1]) ? store.get(m[1]) : null;
        if (!card) throw new AppError('NOT_FOUND', '找不到這張卡片，連結可能有誤', 404);
        return sendJson(res, 200, { card });
      }

      m = pathname.match(/^\/c\/([a-z0-9]+)$/);
      if (req.method === 'GET' && m) {
        const card = isValidId(m[1]) ? store.get(m[1]) : null;
        const html = card ? renderSharePage(card) : indexHtml().replace('<!--META-->', '<title>找不到卡片｜租前健檢</title>');
        return send(res, card ? 200 : 404, html, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/compare')) {
        return send(res, 200, indexHtml().replace('<!--META-->', '<title>租前健檢｜貼上租屋連結，一分鐘看懂這間房</title>'), { 'content-type': MIME['.html'], 'cache-control': 'no-cache' });
      }

      if (req.method === 'GET' && serveStatic(res, pathname)) return;
      throw new AppError('NOT_FOUND', '找不到頁面', 404);
    } catch (e) {
      if (e instanceof AppError) return sendJson(res, e.status, { error: { code: e.code, message: e.message } });
      console.error('[error]', e);
      return sendJson(res, 500, { error: { code: 'INTERNAL', message: '系統發生錯誤，請稍後再試' } });
    }
  }

  return { handler, server: () => createServer(handler) };
}
