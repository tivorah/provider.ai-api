CREATE TABLE IF NOT EXISTS shifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  participant_id uuid NOT NULL REFERENCES participants(id) ON DELETE RESTRICT,
  employee_id uuid REFERENCES employees(id) ON DELETE RESTRICT,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','in_progress','completed','cancelled')),
  location text NOT NULL DEFAULT '',
  notes text NOT NULL DEFAULT '',
  clocked_in_at timestamptz,
  clocked_out_at timestamptz,
  completion_note text,
  note_source text CHECK (note_source IN ('manual','ai_assisted')),
  created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shifts_valid_time CHECK (ends_at > starts_at)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shifts_org_start_idx ON shifts (organisation_id, starts_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shifts_org_employee_start_idx ON shifts (organisation_id, employee_id, starts_at);
