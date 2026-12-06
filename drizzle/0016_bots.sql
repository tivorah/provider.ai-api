-- Bots: routine work done on a schedule. Five ready-made bots per organisation, plus custom bots written as a prompt.
CREATE TABLE bots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('shift_filler', 'timesheet_chaser', 'invoice_run', 'overdue_followup', 'note_checker', 'custom')),
  name text NOT NULL,
  persona text NOT NULL DEFAULT 'sunny',
  prompt text NOT NULL DEFAULT '',
  schedule text NOT NULL DEFAULT 'manual' CHECK (schedule IN ('manual', 'daily', 'weekdays', 'weekly', 'fortnightly')),
  run_hour integer NOT NULL DEFAULT 7 CHECK (run_hour BETWEEN 0 AND 23),
  -- suggest: reports what it found. act: also does the safe, reversible part (offers shifts, drafts invoices).
  mode text NOT NULL DEFAULT 'suggest' CHECK (mode IN ('suggest', 'act')),
  enabled boolean NOT NULL DEFAULT false,
  next_run_at timestamptz,
  last_run_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
-- One of each ready-made bot per organisation.
CREATE UNIQUE INDEX bots_one_default_per_kind ON bots (organisation_id, kind) WHERE kind <> 'custom';--> statement-breakpoint
CREATE INDEX bots_due_idx ON bots (next_run_at) WHERE enabled AND schedule <> 'manual';--> statement-breakpoint
CREATE TABLE bot_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bot_id uuid NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  trigger text NOT NULL DEFAULT 'manual' CHECK (trigger IN ('manual', 'schedule')),
  status text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'failed')),
  summary text NOT NULL DEFAULT '',
  findings jsonb NOT NULL DEFAULT '[]'::jsonb,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);--> statement-breakpoint
CREATE INDEX bot_runs_bot_idx ON bot_runs (bot_id, started_at DESC);
