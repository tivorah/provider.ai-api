-- Bot workflows: email alerts, a time limit on shift offers, and a record of what each bot has already sent.
-- New columns are nullable on purpose: a bot put back from Trash may predate them, and the code supplies the default.
ALTER TABLE bots ADD COLUMN notify text CHECK (notify IN ('off', 'attention', 'always'));--> statement-breakpoint
ALTER TABLE bots ADD COLUMN answer_hours integer CHECK (answer_hours BETWEEN 1 AND 72);--> statement-breakpoint
-- Things that start a bot besides the clock ("note.submitted,shift.opened"). Empty means the bot's own default.
ALTER TABLE bots ADD COLUMN triggers text;--> statement-breakpoint
-- A sixth ready-made bot: it reads the web for news that matters to disability providers.
ALTER TABLE bots DROP CONSTRAINT IF EXISTS bots_kind_check;--> statement-breakpoint
ALTER TABLE bots ADD CONSTRAINT bots_kind_check CHECK (kind IN ('shift_filler', 'timesheet_chaser', 'invoice_run', 'overdue_followup', 'note_checker', 'news_watch', 'custom'));--> statement-breakpoint
-- A run can now also start because a worker answered an offer, or because a note was submitted.
ALTER TABLE bot_runs DROP CONSTRAINT IF EXISTS bot_runs_trigger_check;--> statement-breakpoint
ALTER TABLE bot_runs ADD CONSTRAINT bot_runs_trigger_check CHECK (trigger IN ('manual', 'schedule', 'answer', 'event'));--> statement-breakpoint
-- Whether the owners were emailed about the run: 'sent', 'failed', 'not_set_up' or 'no_recipient'. Empty when no email was due.
ALTER TABLE bot_runs ADD COLUMN email_status text;--> statement-breakpoint
ALTER TABLE bot_runs ADD COLUMN email_count integer;--> statement-breakpoint
-- Which bot made an offer, and when the bot dealt with the worker's answer (so each answer is handled once).
ALTER TABLE shift_offers ADD COLUMN bot_id uuid REFERENCES bots(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE shift_offers ADD COLUMN settled_at timestamptz;--> statement-breakpoint
CREATE INDEX shift_offers_bot_unsettled_idx ON shift_offers (bot_id) WHERE bot_id IS NOT NULL AND settled_at IS NULL;--> statement-breakpoint
-- What a bot has already done about one record (a reminder sent, a note sent back), so it never repeats itself.
CREATE TABLE bot_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind text NOT NULL,
  subject_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX bot_actions_subject_idx ON bot_actions (organisation_id, kind, subject_id, created_at DESC);
