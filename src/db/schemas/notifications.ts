import { sql } from "drizzle-orm";
import { index, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organisations } from "./organisations.js";
import { users } from "./users.js";

/**
 * Which derived notifications a user has read, per organisation. `keys` holds
 * notification fingerprints (not row ids): when the facts behind a notification
 * change, its fingerprint changes and it shows as unread again.
 */
export const notificationReads = pgTable("notification_reads", {
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  keys: text("keys").array().notNull().default(sql`ARRAY[]::text[]`),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [primaryKey({ columns: [table.organisationId, table.userId] }), index("notification_reads_user_idx").on(table.userId)]);
