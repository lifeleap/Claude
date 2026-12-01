// Drizzle schema：健檢卡片一列一張，payload 存完整卡片 JSON（與原始檔案版 store 的格式相同）。
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const cards = sqliteTable(
  "cards",
  {
    id: text("id").primaryKey(),
    source: text("source"),
    sourceId: text("source_id"),
    createdAt: integer("created_at").notNull(), // epoch ms
    payload: text("payload").notNull(),
  },
  (t) => [index("cards_source_idx").on(t.source, t.sourceId)],
);
