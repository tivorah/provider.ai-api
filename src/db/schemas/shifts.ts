import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organisations } from "./organisations.js";
import { participants } from "./participants.js";
import { employees } from "./recruitment.js";
import { users } from "./users.js";
import { timestamps } from "./shared.js";

export const shifts = pgTable("shifts", {
  id: uuid("id").primaryKey().defaultRandom(),
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  participantId: uuid("participant_id").notNull().references(() => participants.id),
  employeeId: uuid("employee_id").references(() => employees.id),
  startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
  endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
  status: text("status").$type<"draft" | "published" | "in_progress" | "completed" | "cancelled">().notNull().default("draft"),
  location: text("location").notNull().default(""),
  notes: text("notes").notNull().default(""),
  clockedInAt: timestamp("clocked_in_at", { withTimezone: true }),
  clockedOutAt: timestamp("clocked_out_at", { withTimezone: true }),
  completionNote: text("completion_note"),
  noteSource: text("note_source").$type<"manual" | "ai_assisted">(),
  createdBy: uuid("created_by").notNull().references(() => users.id),
  ...timestamps,
}, (table) => [index("shifts_org_start_idx").on(table.organisationId, table.startsAt), index("shifts_org_employee_start_idx").on(table.organisationId, table.employeeId, table.startsAt), index("shifts_org_participant_start_idx").on(table.organisationId, table.participantId, table.startsAt)]);
