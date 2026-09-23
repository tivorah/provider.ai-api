import { pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { timestamps } from "./shared.js";

export const organisations = pgTable("organisations", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  abn: text("abn"),
  timezone: text("timezone").notNull().default("Australia/Sydney"),
  ...timestamps
}, (table) => [uniqueIndex("organisations_slug_unique").on(table.slug)]);
