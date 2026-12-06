-- Repeating client schedules: a weekly (or fortnightly) pattern of support for one participant. The roster builds
-- shifts from each pattern a few weeks ahead. Every shift made from a pattern remembers which pattern and which date
-- it stands for, so the same occurrence is never made twice, and one a coordinator cancelled or skipped is never remade.
CREATE TABLE support_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  participant_id uuid NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  -- ISO weekdays: 1 is Monday, 7 is Sunday.
  days smallint[] NOT NULL CHECK (cardinality(days) BETWEEN 1 AND 7 AND days <@ ARRAY[1, 2, 3, 4, 5, 6, 7]::smallint[]),
  start_time text NOT NULL CHECK (start_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  -- An end at or before the start means the shift runs past midnight into the next day.
  end_time text NOT NULL CHECK (end_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND end_time <> start_time),
  every_weeks smallint NOT NULL DEFAULT 1 CHECK (every_weeks IN (1, 2)),
  starts_on date NOT NULL,
  ends_on date CHECK (ends_on IS NULL OR ends_on >= starts_on),
  location text NOT NULL DEFAULT '' CHECK (char_length(location) <= 200),
  notes text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 1000),
  support_rate_id uuid REFERENCES support_rates(id) ON DELETE SET NULL,
  preferred_employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  paused boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX support_schedules_org_participant_idx ON support_schedules (organisation_id, participant_id);--> statement-breakpoint
-- Dates a coordinator said to leave out, so the roster never builds them.
CREATE TABLE schedule_skips (
  schedule_id uuid NOT NULL REFERENCES support_schedules(id) ON DELETE CASCADE,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  occurs_on date NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (schedule_id, occurs_on)
);--> statement-breakpoint
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS schedule_id uuid REFERENCES support_schedules(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS occurs_on date;--> statement-breakpoint
-- The support item a shift is billed at, when it differs from the participant's usual one.
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS support_rate_id uuid REFERENCES support_rates(id) ON DELETE SET NULL;--> statement-breakpoint
CREATE UNIQUE INDEX shifts_schedule_occurrence_unique ON shifts (schedule_id, occurs_on) WHERE schedule_id IS NOT NULL;--> statement-breakpoint
-- How far ahead the roster builds itself, and whether the shifts it makes start as drafts or go straight to workers.
CREATE TABLE roster_settings (
  organisation_id uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  build_weeks smallint NOT NULL DEFAULT 2 CHECK (build_weeks BETWEEN 1 AND 8),
  build_status text NOT NULL DEFAULT 'draft' CHECK (build_status IN ('draft', 'published')),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
-- The roster builder joins the ready-made bots.
ALTER TABLE bots DROP CONSTRAINT IF EXISTS bots_kind_check;--> statement-breakpoint
ALTER TABLE bots ADD CONSTRAINT bots_kind_check CHECK (kind IN ('shift_filler', 'timesheet_chaser', 'invoice_run', 'overdue_followup', 'note_checker', 'news_watch', 'roster_builder', 'custom'));
