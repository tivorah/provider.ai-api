-- Plan budgets: how an NDIS plan's money is split by support category. A line is either a whole purpose
-- ('core', 'capacity', 'capital') or one NDIS support category ('01' to '15'). Spending is matched to the line
-- for its own category first, then to the line for its purpose.
CREATE TABLE IF NOT EXISTS plan_budget_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES participant_plans(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN ('core', 'capacity', 'capital', '01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12', '13', '14', '15')),
  allocated numeric(14,2) NOT NULL CHECK (allocated >= 0),
  note text CHECK (note IS NULL OR char_length(note) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plan_id, category)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS plan_budget_lines_org_idx ON plan_budget_lines (organisation_id, plan_id);--> statement-breakpoint
-- Plans already split into purposes (stored as JSON) become budget lines.
INSERT INTO plan_budget_lines (organisation_id, plan_id, category, allocated)
SELECT p.organisation_id, p.id,
  CASE lower(item->>'category') WHEN 'core supports' THEN 'core' WHEN 'core' THEN 'core' WHEN 'capacity building' THEN 'capacity' WHEN 'capacity' THEN 'capacity' WHEN 'capital supports' THEN 'capital' WHEN 'capital' THEN 'capital' END,
  round((item->>'allocated')::numeric, 2)
FROM participant_plans p, jsonb_array_elements(p.budget_structure) AS item
WHERE jsonb_typeof(p.budget_structure) = 'array'
  AND lower(item->>'category') IN ('core supports', 'core', 'capacity building', 'capacity', 'capital supports', 'capital')
  AND (item->>'allocated') ~ '^[0-9]+(\.[0-9]+)?$'
ON CONFLICT (plan_id, category) DO NOTHING;--> statement-breakpoint
-- Budget watch: a ready-made bot that looks at every current plan's spending.
ALTER TABLE bots DROP CONSTRAINT IF EXISTS bots_kind_check;--> statement-breakpoint
ALTER TABLE bots ADD CONSTRAINT bots_kind_check CHECK (kind IN ('shift_filler', 'timesheet_chaser', 'invoice_run', 'overdue_followup', 'note_checker', 'news_watch', 'roster_builder', 'lead_triage', 'budget_watch', 'custom'));
--> statement-breakpoint
-- Open screens refresh when a plan's budget lines change (see 0038_live_updates).
drop trigger if exists provider_announce_change on plan_budget_lines;--> statement-breakpoint
create trigger provider_announce_change after insert or update or delete on plan_budget_lines for each row execute function provider_announce_change();
