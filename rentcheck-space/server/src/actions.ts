// 地點健檢 actions：地名搜尋建議、產卡、取卡、補地址修正、重查週邊、單一物件租金比對、服務狀態。
// 週邊與安寧沿用原始演算法（server/src/lib/places.ts），行情沿用原始比對（market.ts）。

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, desc, eq } from "drizzle-orm";
import * as schema from "./schema";
import { AppError } from "./lib/errors";
import { buildLocationCard, refineLocationCard, refreshLocationPlaces, type LocationDeps, type LocationStoreLike } from "./lib/card";
import { fetchPlaces } from "./lib/places";
import { geocodeRoad, reverseGeocode } from "./lib/nominatim";
import { searchAll } from "./lib/search";
import { communityInfo } from "./lib/community";
import { resolveGooglePlace, searchGooglePlaces } from "./lib/google";
import { rentIndex } from "./lib/market";
import { lvrIndex, HOME_TYPES } from "./lib/lvr";
import { buildReportV3 } from "./lib/report";
import { schoolZoneInfo } from "./lib/school";
import type { LocationCard, LocationCardDraft, PriceCheckResult } from "./lib/types";

const ID_RE = /^[a-z0-9]{8}$/;
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // 去除易混淆字元（同原始 store）

function newId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length] ?? "a").join("");
}

/** 固定視窗的簡易速率限制（空間環境取不到來源 IP，以全域計數近似每 IP 上限） */
class RateLimiter {
  limit: number;
  windowMs: number;
  hits = new Map<string, { start: number; n: number }>();
  constructor(limit: number, windowMs: number) { this.limit = limit; this.windowMs = windowMs; }
  take(key: string): boolean {
    const now = Date.now();
    const rec = this.hits.get(key);
    if (!rec || now - rec.start >= this.windowMs) { this.hits.set(key, { start: now, n: 1 }); return true; }
    rec.n += 1;
    return rec.n <= this.limit;
  }
}
const createLimiter = new RateLimiter(30, 3600_000);
const searchLimiter = new RateLimiter(120, 3600_000);

/**
 * 舊版卡片的 payload 形狀不同，一律視為不存在，避免新前端讀到舊格式：
 * 企劃書 v2 格式的辨識特徵是 facets 含 rent 面向（舊格式與更早的租屋卡都沒有）。
 */
function asLocationCard(payload: string): LocationCard | null {
  try {
    const parsed = JSON.parse(payload) as LocationCard;
    if (!parsed || typeof parsed !== "object" || !("place" in parsed) || !("facets" in parsed)) return null;
    if (!Array.isArray(parsed.facets) || !parsed.facets.some((f) => f?.key === "rent")) return null;
    return parsed;
  } catch { return null; }
}

function makeStore(ctx: Ctx): LocationStoreLike {
  const db = ctx.db<typeof schema>();
  return {
    async findRecent(source, sourceId) {
      const rows = await db
        .select()
        .from(schema.cards)
        .where(and(eq(schema.cards.source, source), eq(schema.cards.sourceId, sourceId)))
        .orderBy(desc(schema.cards.createdAt))
        .limit(1);
      const row = rows[0];
      if (!row) return null;
      if (Date.now() - row.createdAt >= 6 * 3600_000) return null; // 6 小時內同一地點直接回傳既有卡片
      return asLocationCard(row.payload);
    },
    async save(draft: LocationCardDraft) {
      let id = newId();
      for (let i = 0; i < 5; i++) {
        const existing = await db.select({ id: schema.cards.id }).from(schema.cards).where(eq(schema.cards.id, id)).limit(1);
        if (!existing.length) break;
        id = newId();
      }
      const full: LocationCard = { ...draft, id, createdAt: new Date().toISOString() };
      await db.insert(schema.cards).values({
        id,
        source: "place",
        sourceId: `${draft.place.lat.toFixed(4)},${draft.place.lng.toFixed(4)}`,
        createdAt: Date.parse(full.createdAt),
        payload: JSON.stringify(full),
      });
      return full;
    },
    async update(card: LocationCard) {
      await db.update(schema.cards).set({ payload: JSON.stringify(card) }).where(eq(schema.cards.id, card.id));
      return card;
    },
    async get(id: string) {
      if (!ID_RE.test(id)) return null;
      const rows = await db.select().from(schema.cards).where(eq(schema.cards.id, id)).limit(1);
      const row = rows[0];
      if (!row) return null;
      return asLocationCard(row.payload);
    },
  };
}

function makeDeps(ctx: Ctx): LocationDeps {
  return {
    rentIndex: rentIndex(),
    fetchPlaces: (lat, lng) => fetchPlaces(lat, lng),
    search: (q) => searchAll(q),
    geocode: (q) => geocodeRoad(q),
    reverse: (lat, lng) => reverseGeocode(lat, lng),
    report: (place, places) => buildReportV3(place, places),
    store: makeStore(ctx),
  };
}

/** AppError 的訊息是給使用者看的繁體中文，直接轉成 action 錯誤訊息 */
function toUserError(e: unknown): Error {
  if (e instanceof AppError) return new Error(e.message);
  if (e instanceof Error) return e;
  return new Error("系統發生錯誤，請稍後再試");
}

const selectionSchema = z.object({
  name: z.string().min(1).max(100),
  displayName: z.string().max(400).nullish(),
  lat: z.number(),
  lng: z.number(),
  city: z.string().max(10).nullish(),
  district: z.string().max(10).nullish(),
  road: z.string().max(40).nullish(),
  approx: z.boolean(),
  precision: z.enum(["exact", "road", "district"]).optional(),
  village: z.string().max(20).nullish(),
});

const suggestionSchema = z.object({
  label: z.string(),
  displayName: z.string(),
  typeLabel: z.string(),
  lat: z.number(),
  lng: z.number(),
  city: z.string().nullable(),
  district: z.string().nullable(),
  road: z.string().nullable(),
  approx: z.boolean(),
  placeId: z.string().nullable(),
  village: z.string().nullable().optional(),
  layer: z.enum(["local", "osm"]).optional(),
});

const healthResponse = z.object({
  ok: z.literal(true),
  rentData: z.object({ version: z.string(), seasons: z.array(z.string()), rows: z.number() }),
  /** v3 新增：買賣實價登錄（價格診斷）、本地社區索引、學區對照表的版本與筆數 */
  lvrData: z.object({
    version: z.string(), seasons: z.array(z.string()), rows: z.number(),
    registeredUntil: z.number().nullable(), coverageEnd: z.number(), builtAt: z.string(),
  }),
  communityIndex: z.object({ version: z.string(), count: z.number(), hasCoordinates: z.boolean() }),
  schoolZones: z.object({ version: z.string(), status: z.string(), coverage: z.array(z.string()), zones: z.number(), updatedAt: z.string().nullable() }),
});

const cardResponse = z.object({ card: z.any(), reused: z.boolean() });

export const Actions = {
  health: defineAction({
    description: "回傳服務狀態與實價登錄行情資料版本、季度與筆數。",
    request: z.object({}),
    response: healthResponse,
    async handler(): Promise<z.infer<typeof healthResponse>> {
      const idx = rentIndex();
      const lvr = lvrIndex();
      const ci = communityInfo();
      const sz = schoolZoneInfo();
      return {
        ok: true as const,
        rentData: { version: idx.version, seasons: idx.seasons, rows: idx.count },
        lvrData: { version: lvr.version, seasons: lvr.seasons, rows: lvr.count, registeredUntil: lvr.registeredUntil, coverageEnd: lvr.coverageEnd, builtAt: lvr.builtAt },
        communityIndex: { version: ci.version, count: ci.count, hasCoordinates: ci.hasCoordinates },
        schoolZones: { version: sz.version, status: sz.status, coverage: sz.coverage, zones: sz.zones, updatedAt: sz.updatedAt },
      };
    },
  }),

  searchPlaces: defineAction({
    description: "依使用者輸入的文字搜尋地點建議（社區、地址、路名、地標、捷運站名皆可），供搜尋框下拉清單使用。帶 googleKey 時優先用 Google Maps 模糊搜尋；否則（或失敗、無結果時）走免費三層搜尋：本地社區索引（預售屋備查建案）→ OpenStreetMap（Nominatim），每筆以 layer 標示來源層。",
    request: z.object({ q: z.string().min(1).max(100), googleKey: z.string().max(200).optional() }),
    response: z.object({
      suggestions: z.array(suggestionSchema),
      engine: z.enum(["google", "nominatim"]),
      googleError: z.string().nullable(),
    }),
    async handler(_ctx, args): Promise<{ suggestions: z.infer<typeof suggestionSchema>[]; engine: "google" | "nominatim"; googleError: string | null }> {
      if (!searchLimiter.take("search")) return { suggestions: [], engine: "nominatim", googleError: null };
      if (args.q.trim().length < 2) return { suggestions: [], engine: args.googleKey ? "google" : "nominatim", googleError: null }; // 最少 2 個字才查（企劃書 6.3）
      const key = args.googleKey?.trim();
      if (key) {
        let googleError: string | null = null;
        try {
          const hits = await searchGooglePlaces(key, args.q);
          if (hits.length) return { suggestions: hits, engine: "google", googleError: null };
        } catch (e) {
          googleError = e instanceof Error ? e.message : "Google 搜尋失敗";
        }
        return { suggestions: await searchAll(args.q), engine: "nominatim", googleError };
      }
      return { suggestions: await searchAll(args.q), engine: "nominatim", googleError: null };
    },
  }),

  resolveGooglePlace: defineAction({
    description: "把使用者選定的 Google Maps 建議（placeId）解析成精確座標與地址組成，供 createCard 的 selection 使用。",
    request: z.object({ placeId: z.string().min(1).max(300), googleKey: z.string().min(10).max(200) }),
    response: z.object({ selection: selectionSchema }),
    async handler(_ctx, args): Promise<{ selection: z.infer<typeof selectionSchema> }> {
      if (!searchLimiter.take("search")) throw new Error("查詢太頻繁，請稍後再試");
      try {
        return { selection: await resolveGooglePlace(args.googleKey.trim(), args.placeId) };
      } catch (e) {
        throw toUserError(e);
      }
    },
  }),

  createCard: defineAction({
    description: "為一個地點產生健檢卡：可帶入搜尋建議選定的地點，或只給查詢文字由伺服器定位（找不到精確地點時退回路段約略位置）。",
    request: z.object({
      selection: selectionSchema.optional(),
      query: z.string().max(100).optional(),
    }),
    response: cardResponse,
    async handler(ctx, args): Promise<z.infer<typeof cardResponse>> {
      if (!createLimiter.take("create")) {
        throw new Error("一小時內產生的卡片已達上限，請稍後再試");
      }
      try {
        const { card, reused } = await buildLocationCard({ selection: args.selection, query: args.query }, makeDeps(ctx));
        ctx.invalidateQueries();
        return { card, reused };
      } catch (e) {
        throw toUserError(e);
      }
    },
  }),

  getCard: defineAction({
    description: "依卡片 ID 取得一張地點健檢卡；不存在或為舊格式時 card 為 null。",
    request: z.object({ id: z.string().max(20) }),
    response: z.object({ card: z.any().nullable() }),
    async handler(ctx, args) {
      const store = makeStore(ctx);
      return { card: await store.get(args.id) };
    },
  }),

  refineCard: defineAction({
    description: "使用者補上地址或路段後，重新定位並重算這張卡的週邊、面向與行情（卡片 ID 不變）。",
    request: z.object({ id: z.string().max(20), address: z.string().min(2).max(120) }),
    response: z.object({ card: z.any() }),
    async handler(ctx, args) {
      const deps = makeDeps(ctx);
      const card = await deps.store.get(args.id);
      if (!card) throw new Error("找不到這張卡片");
      if (!createLimiter.take("create")) throw new Error("修正次數已達上限，請稍後再試");
      try {
        const updated = await refineLocationCard(card, args.address, deps);
        ctx.invalidateQueries();
        return { card: updated };
      } catch (e) {
        throw toUserError(e);
      }
    },
  }),

  refreshPlaces: defineAction({
    description: "為週邊分析失敗（全部或單組查詢失敗）的地點卡重新查詢 OpenStreetMap 週邊資料並重算面向佔比。",
    request: z.object({ id: z.string().max(20) }),
    response: z.object({ card: z.any() }),
    async handler(ctx, args) {
      const deps = makeDeps(ctx);
      const card = await deps.store.get(args.id);
      if (!card) throw new Error("找不到這張卡片");
      const grp = card.places?.groups;
      const incomplete = !card.places || (grp != null && (!grp.near || !grp.mid || !grp.far));
      if (!incomplete) return { card }; // 週邊資料完整，不重複查詢
      if (!createLimiter.take("create")) throw new Error("重試次數已達上限，請稍後再試");
      try {
        const updated = await refreshLocationPlaces(card, deps);
        ctx.invalidateQueries();
        return { card: updated };
      } catch (e) {
        throw toUserError(e);
      }
    },
  }),

  priceCheck: defineAction({
    description: "把使用者看的房子開價（總價、坪數，可扣車位價）對照這張地點卡同路段（樣本不足放寬到同行政區）、同建物型態近一年的實價登錄成交單價：比中位數貴／便宜幾 %、落在第幾百分位。樣本少於 5 筆時回傳樣本不足、不下判斷。",
    request: z.object({
      id: z.string().max(20),
      type: z.enum(HOME_TYPES as [string, ...string[]]),
      totalWan: z.number().min(10).max(1_000_000),
      ping: z.number().min(1).max(1000),
      parkingWan: z.number().min(0).max(100_000).optional(),
      age: z.enum(["all", "new", "old"]).optional(),
    }),
    response: z.object({ result: z.any() }),
    async handler(ctx, args): Promise<{ result: PriceCheckResult }> {
      const card = await makeStore(ctx).get(args.id);
      if (!card) throw new Error("找不到這張卡片");
      const parking = args.parkingWan ?? 0;
      if (parking >= args.totalWan) throw new Error("車位價格不能大於或等於總價");
      return {
        result: lvrIndex().check(card.place, {
          type: args.type as "大樓" | "華廈" | "公寓" | "透天", age: args.age ?? "all", totalWan: args.totalWan, parkingWan: parking, ping: args.ping,
        }),
      };
    },
  }),

  diagnose: defineAction({
    description: "重新產生這張地點卡的決策報告診斷（價格、學區、災害風險、交通）並存回卡片；舊版卡片或診斷資料來源暫時失敗時使用。",
    request: z.object({ id: z.string().max(20) }),
    response: z.object({ card: z.any() }),
    async handler(ctx, args) {
      const deps = makeDeps(ctx);
      const card = await deps.store.get(args.id);
      if (!card) throw new Error("找不到這張卡片");
      if (!createLimiter.take("create")) throw new Error("重試次數已達上限，請稍後再試");
      try {
        // 里可能沒存到（舊卡）：用座標反查補上，學區診斷需要
        let place = card.place;
        if (!place.village && deps.reverse) {
          const rev = await deps.reverse(place.lat, place.lng).catch(() => null);
          if (rev?.village) place = { ...place, village: rev.village };
        }
        const v3 = await buildReportV3(place, card.places);
        const updated = await deps.store.update({ ...card, place, v3 });
        ctx.invalidateQueries();
        return { card: updated };
      } catch (e) {
        throw toUserError(e);
      }
    },
  }),

  rentCheck: defineAction({
    description: "把某間房的月租、坪數、類型對照這張地點卡所在行政區的實價登錄行情（原始比對規則），回傳落點與合理區間。",
    request: z.object({
      id: z.string().max(20),
      rent: z.number().min(1000).max(1_000_000),
      ping: z.number().min(1).max(300),
      kind: z.enum(["整層住家", "獨立套房", "分租套房", "雅房"]),
      rooms: z.number().int().min(0).max(20).nullish(),
    }),
    response: z.object({ market: z.any() }),
    async handler(ctx, args) {
      const store = makeStore(ctx);
      const card = await store.get(args.id);
      if (!card) throw new Error("找不到這張卡片");
      const market = rentIndex().evaluate({
        city: card.place.city, district: card.place.district, road: card.place.road,
        kind: args.kind, ping: args.ping, rent: args.rent, rooms: args.rooms ?? null,
      });
      return { market };
    },
  }),
} satisfies ActionsModule;
