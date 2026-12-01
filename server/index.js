import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RentIndex } from './analysis/market.js';
import { fetchPlaces, fetchTransitNear, DEFAULT_OVERPASS_URLS } from './analysis/places.js';
import { fetchListing } from './listing/fetch591.js';
import { geocodeRoad, searchPlaceNear } from './geo/nominatim.js';
import { commute, route } from './geo/commute.js';
import { CardStore } from './store.js';
import { createApp } from './app.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;

const rentIndex = RentIndex.fromFile(join(env.DATA_DIR ?? join(ROOT, 'data'), 'rent.json'));
const overpassUrls = env.OVERPASS_URLS ? env.OVERPASS_URLS.split(',').map((s) => s.trim()).filter(Boolean) : DEFAULT_OVERPASS_URLS;

const app = createApp({
  publicDir: join(ROOT, 'public'),
  trustProxy: env.TRUST_PROXY === '1',
  rentIndex,
  store: new CardStore(env.CARDS_DIR ?? join(env.DATA_DIR ?? join(ROOT, 'data'), 'cards')),
  fetchListing: (url) => fetchListing(url),
  fetchPlaces: (lat, lng) => fetchPlaces(lat, lng, { urls: overpassUrls }),
  geocode: (q) => geocodeRoad(q),
  commute: (home, q, homeTransit) => commute(home, q, {
    searchPlace: (s, near) => searchPlaceNear(s, near),
    route: (a, b) => route(a, b, { baseUrl: env.OSRM_URL || undefined }),
    transitNear: (lat, lng) => fetchTransitNear(lat, lng, { urls: overpassUrls }),
    homeTransit,
  }),
  anthropicKey: env.ANTHROPIC_API_KEY || null,
});

const port = Number(env.PORT ?? 3000);
const server = app.server();
server.listen(port, () => {
  console.log(`租前健檢已啟動：http://localhost:${port}`);
  console.log(`實價登錄資料 ${rentIndex.version}（${rentIndex.count} 筆）；Overpass 鏡像 ${overpassUrls.length} 個；AI 摘要 ${env.ANTHROPIC_API_KEY ? '已啟用' : '未啟用（使用規則摘要）'}`);
});

// 容器停止時先處理完進行中的請求再結束
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 10_000).unref(); });
}
