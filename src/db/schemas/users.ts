import { boolean, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { PermissionMap } from "../../domain.js";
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
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }), role: roleEnum("role").notNull(),
  customRoleId: uuid("custom_role_id").references(() => organisationRoles.id, { onDelete: "restrict" }),
  status: text("status").$type<"active" | "suspended">().notNull().default("active"), ...timestamps
}, (table) => [uniqueIndex("memberships_org_user_unique").on(table.organisationId, table.userId), index("memberships_user_idx").on(table.userId), index("memberships_user_created_idx").on(table.userId, table.createdAt)]);

export const invitations = pgTable("invitations", {
  id: uuid("id").primaryKey().defaultRandom(), organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  email: text("email").notNull(), role: roleEnum("role").notNull(), tokenHash: text("token_hash").notNull(),
  invitedBy: uuid("invited_by").notNull().references(() => users.id), expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  customRoleId: uuid("custom_role_id").references(() => organisationRoles.id, { onDelete: "restrict" }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }), ...timestamps
}, (table) => [index("invitations_org_email_idx").on(table.organisationId, table.email)]);

/** Roles an organisation defines for itself. `baseRole` decides record scoping; `permissions` decides what the member may do. */
export const organisationRoles = pgTable("organisation_roles", {
  id: uuid("id").primaryKey().defaultRandom(),
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  name: text("name").notNull(), description: text("description").notNull().default(""),
  baseRole: roleEnum("base_role").notNull(),
  permissions: jsonb("permissions").$type<PermissionMap>().notNull().default({}),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }), ...timestamps
});
