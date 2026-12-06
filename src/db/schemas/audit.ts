import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organisations } from "./organisations.js";
import { users } from "./users.js";

export const auditEvents = pgTable("audit_events", {
  id: uuid("id").primaryKey().defaultRandom(), organisationId: uuid("organisation_id").references(() => organisations.id, { onDelete: "restrict" }),
  actorUserId: uuid("actor_user_id").references(() => users.id, { onDelete: "set null" }), action: text("action").notNull(), entityType: text("entity_type").notNull(),
  entityId: text("entity_id"), requestId: text("request_id"), ipAddress: text("ip_address"), metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
}, (table) => [index("audit_events_org_created_idx").on(table.organisationId, table.createdAt), index("audit_events_org_entity_created_idx").on(table.organisationId, table.entityType, table.entityId, table.createdAt.desc())]);
