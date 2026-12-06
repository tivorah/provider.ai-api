import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { users } from "./users.js";
import { organisations } from "./organisations.js";
import {
  agreementStatusEnum,
  participantStatusEnum,
  planManagementEnum,
  referralStatusEnum,
} from "./enums.js";
import { timestamps } from "./shared.js";

export const referrals = pgTable("referrals", {
  id: uuid("id").primaryKey().defaultRandom(),
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  email: text("email"),
  phone: text("phone"),
  source: text("source").notNull(),
  requestedServices: text("requested_services").array().notNull().default(sql`ARRAY[]::text[]`),
  status: referralStatusEnum("status").notNull().default("new"),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  assignedTo: uuid("assigned_to").references(() => users.id, { onDelete: "set null" }),
  notes: text("notes"),
  ...timestamps,
}, (table) => [
  index("referrals_org_status_received_idx").on(table.organisationId, table.status, table.receivedAt),
]);

export const participants = pgTable("participants", {
  id: uuid("id").primaryKey().defaultRandom(),
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  referralId: uuid("referral_id").references(() => referrals.id, { onDelete: "set null" }),
  firstName: text("first_name").notNull(),
  lastName: text("last_name").notNull(),
  preferredName: text("preferred_name"),
  dateOfBirth: date("date_of_birth"),
  ndisNumber: text("ndis_number"),
  email: text("email"),
  phone: text("phone"),
  status: participantStatusEnum("status").notNull().default("intake"),
  communicationPreferences: jsonb("communication_preferences").$type<Record<string, unknown>>().notNull().default({}),
  criticalAlerts: text("critical_alerts").array().notNull().default(sql`ARRAY[]::text[]`),
  exitedAt: timestamp("exited_at", { withTimezone: true }),
  ...timestamps,
}, (table) => [
  index("participants_org_status_name_idx").on(table.organisationId, table.status, table.lastName, table.firstName),
  index("participants_org_name_idx").on(table.organisationId, table.lastName, table.firstName),
  uniqueIndex("participants_org_ndis_number_unique").on(table.organisationId, table.ndisNumber),
]);

export const participantRepresentatives = pgTable("participant_representatives", {
  id: uuid("id").primaryKey().defaultRandom(),
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  participantId: uuid("participant_id").notNull().references(() => participants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  relationship: text("relationship").notNull(),
  email: text("email"),
  phone: text("phone"),
  isPrimary: boolean("is_primary").notNull().default(false),
  ...timestamps,
}, (table) => [
  index("participant_representatives_org_participant_idx").on(table.organisationId, table.participantId),
  uniqueIndex("participant_representatives_one_primary_idx").on(table.organisationId, table.participantId).where(sql`${table.isPrimary}`),
]);

export const participantConsents = pgTable("participant_consents", {
  id: uuid("id").primaryKey().defaultRandom(),
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  participantId: uuid("participant_id").notNull().references(() => participants.id, { onDelete: "cascade" }),
  purpose: text("purpose").notNull(),
  granted: boolean("granted").notNull(),
  effectiveAt: timestamp("effective_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  recordedBy: uuid("recorded_by").notNull().references(() => users.id, { onDelete: "restrict" }),
  evidenceDocumentId: uuid("evidence_document_id"),
  ...timestamps,
}, (table) => [index("participant_consents_org_participant_idx").on(table.organisationId, table.participantId, table.effectiveAt)]);

export const participantPlans = pgTable("participant_plans", {
  id: uuid("id").primaryKey().defaultRandom(),
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  participantId: uuid("participant_id").notNull().references(() => participants.id, { onDelete: "cascade" }),
  planNumber: text("plan_number"),
  management: planManagementEnum("management").notNull(),
  startsOn: date("starts_on").notNull(),
  endsOn: date("ends_on").notNull(),
  totalBudget: numeric("total_budget", { precision: 14, scale: 2 }).notNull(),
  budgetStructure: jsonb("budget_structure").$type<Array<{ category: string; allocated: string }>>().notNull().default([]),
  ...timestamps,
}, (table) => [index("participant_plans_org_participant_dates_idx").on(table.organisationId, table.participantId, table.startsOn, table.endsOn)]);

export const serviceAgreements = pgTable("service_agreements", {
  id: uuid("id").primaryKey().defaultRandom(),
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  participantId: uuid("participant_id").notNull().references(() => participants.id, { onDelete: "restrict" }),
  planId: uuid("plan_id").references(() => participantPlans.id, { onDelete: "restrict" }),
  version: text("version").notNull(),
  status: agreementStatusEnum("status").notNull().default("draft"),
  startsOn: date("starts_on").notNull(),
  endsOn: date("ends_on").notNull(),
  signedAt: timestamp("signed_at", { withTimezone: true }),
  signedByName: text("signed_by_name"),
  terms: jsonb("terms").$type<Record<string, unknown>>().notNull().default({}),
  createdBy: uuid("created_by").notNull().references(() => users.id, { onDelete: "restrict" }),
  ...timestamps,
}, (table) => [
  uniqueIndex("service_agreements_org_participant_version_unique").on(table.organisationId, table.participantId, table.version),
  index("service_agreements_org_status_idx").on(table.organisationId, table.status),
]);


export const participantNoteCategories = ["general", "support", "health", "incident", "family"] as const;
export const participantNotes = pgTable("participant_notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  participantId: uuid("participant_id").notNull().references(() => participants.id, { onDelete: "cascade" }),
  authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
  category: text("category").$type<(typeof participantNoteCategories)[number]>().notNull().default("general"),
  body: text("body").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("participant_notes_org_participant_created_idx").on(table.organisationId, table.participantId, table.createdAt.desc())]);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

export const participantDocumentCategories = ["plan", "agreement", "assessment", "consent", "identity", "report", "other"] as const;
/** `content` holds the file bytes. Every read except the download names its columns so the bytes are never loaded by accident. */
export const participantDocuments = pgTable("participant_documents", {
  id: uuid("id").primaryKey().defaultRandom(),
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  participantId: uuid("participant_id").notNull().references(() => participants.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  category: text("category").$type<(typeof participantDocumentCategories)[number]>().notNull().default("other"),
  contentType: text("content_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  content: bytea("content").notNull(),
  uploadedBy: uuid("uploaded_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("participant_documents_org_participant_created_idx").on(table.organisationId, table.participantId, table.createdAt.desc())]);
