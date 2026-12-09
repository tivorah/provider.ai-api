import { sql } from "drizzle-orm";
import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { candidateStageEnum, employmentStatusEnum, jobStatusEnum } from "./enums.js";
import { organisations } from "./organisations.js";
import { timestamps } from "./shared.js";
import { users } from "./users.js";

export const jobs = pgTable("jobs", {
  id: uuid("id").primaryKey().defaultRandom(), organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  title: text("title").notNull(), location: text("location").notNull(), employmentType: text("employment_type").notNull(),
  description: text("description").notNull(), status: jobStatusEnum("status").notNull().default("draft"), channels: text("channels").array().notNull().default(sql`ARRAY[]::text[]`),
  createdBy: uuid("created_by").notNull().references(() => users.id), ...timestamps
}, (table) => [index("jobs_org_status_idx").on(table.organisationId, table.status), index("jobs_org_created_idx").on(table.organisationId, table.createdAt.desc())]);

export const candidates = pgTable("candidates", {
  id: uuid("id").primaryKey().defaultRandom(), organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  jobId: uuid("job_id").references(() => jobs.id, { onDelete: "set null" }), firstName: text("first_name").notNull(), lastName: text("last_name").notNull(),
  email: text("email").notNull(), phone: text("phone"), location: text("location").notNull(), stage: candidateStageEnum("stage").notNull().default("applied"),
  score: integer("score").notNull().default(0), source: text("source").notNull().default("direct"), notes: text("notes"), ...timestamps
}, (table) => [index("candidates_org_stage_idx").on(table.organisationId, table.stage), index("candidates_org_created_idx").on(table.organisationId, table.createdAt.desc()), uniqueIndex("candidates_org_email_job_unique").on(table.organisationId, table.email, table.jobId)]);

export const employees = pgTable("employees", {
  id: uuid("id").primaryKey().defaultRandom(), organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  candidateId: uuid("candidate_id").references(() => candidates.id, { onDelete: "set null" }), firstName: text("first_name").notNull(), lastName: text("last_name").notNull(),
  email: text("email").notNull(), phone: text("phone"), jobTitle: text("job_title").notNull(), employmentType: text("employment_type").notNull(),
  status: employmentStatusEnum("status").notNull().default("onboarding"), startDate: timestamp("start_date", { withTimezone: true }),
  /** The sign-in this record belongs to (0044). Not set yet: the worker is matched on the record's email. */
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }), ...timestamps
}, (table) => [uniqueIndex("employees_org_email_unique").on(table.organisationId, table.email), index("employees_org_status_idx").on(table.organisationId, table.status), index("employees_org_created_idx").on(table.organisationId, table.createdAt.desc())]);
