import { boolean, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { roleEnum } from "./enums.js";
import { organisations } from "./organisations.js";
import { timestamps } from "./shared.js";

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull(), firstName: text("first_name").notNull(), lastName: text("last_name").notNull(),
  passwordHash: text("password_hash").notNull(), isActive: boolean("is_active").notNull().default(true),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }), ...timestamps
}, (table) => [uniqueIndex("users_email_unique").on(table.email)]);

export const memberships = pgTable("memberships", {
  id: uuid("id").primaryKey().defaultRandom(), organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }), role: roleEnum("role").notNull(), ...timestamps
}, (table) => [uniqueIndex("memberships_org_user_unique").on(table.organisationId, table.userId), index("memberships_user_idx").on(table.userId)]);

export const invitations = pgTable("invitations", {
  id: uuid("id").primaryKey().defaultRandom(), organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  email: text("email").notNull(), role: roleEnum("role").notNull(), tokenHash: text("token_hash").notNull(),
  invitedBy: uuid("invited_by").notNull().references(() => users.id), expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }), ...timestamps
}, (table) => [index("invitations_org_email_idx").on(table.organisationId, table.email)]);
