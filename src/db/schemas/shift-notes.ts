import { boolean, customType, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organisations } from "./organisations.js";
import { participants } from "./participants.js";
import { shifts } from "./shifts.js";
import { users } from "./users.js";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/** Notes the assigned worker writes during or after a shift. `audio` holds an optional voice recording and is never selected by list reads. */
export const shiftNotes = pgTable("shift_notes", {
  id: uuid("id").primaryKey().defaultRandom(),
  organisationId: uuid("organisation_id").notNull().references(() => organisations.id, { onDelete: "cascade" }),
  shiftId: uuid("shift_id").notNull().references(() => shifts.id, { onDelete: "cascade" }),
  participantId: uuid("participant_id").notNull().references(() => participants.id, { onDelete: "cascade" }),
  authorUserId: uuid("author_user_id").references(() => users.id, { onDelete: "set null" }),
  kind: text("kind").$type<"progress" | "completion">().notNull().default("progress"),
  body: text("body").notNull(),
  wellbeing: text("wellbeing").$type<"great" | "good" | "okay" | "low" | "distressed">(),
  goals: text("goals"),
  incidentOccurred: boolean("incident_occurred").notNull().default(false),
  source: text("source").$type<"manual" | "ai_assisted" | "voice">().notNull().default("manual"),
  transcript: text("transcript"),
  audio: bytea("audio"),
  audioContentType: text("audio_content_type"),
  audioSizeBytes: integer("audio_size_bytes"),
  audioDurationSeconds: integer("audio_duration_seconds"),
  status: text("status").$type<"submitted" | "approved" | "returned">().notNull().default("submitted"),
  reviewedBy: uuid("reviewed_by").references(() => users.id, { onDelete: "set null" }),
  reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  reviewComment: text("review_comment"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (table) => [index("shift_notes_org_shift_created_idx").on(table.organisationId, table.shiftId, table.createdAt)]);
