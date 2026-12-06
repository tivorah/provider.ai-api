-- Worker credentials: the checks and certificates a support worker must hold, with the date each one runs out.
-- They feed the Expiring documents and Worker compliance widgets, and the open-shift matching can rely on them later.
CREATE TABLE IF NOT EXISTS worker_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('ndis_worker_screening', 'ndis_orientation', 'police_check', 'wwcc', 'first_aid', 'cpr', 'drivers_licence', 'car_insurance', 'manual_handling', 'medication', 'infection_control', 'other')),
  label text NOT NULL DEFAULT '' CHECK (char_length(label) <= 120),
  reference text CHECK (reference IS NULL OR char_length(reference) <= 80),
  issued_on date,
  expires_on date,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT worker_credentials_dates CHECK (expires_on IS NULL OR issued_on IS NULL OR expires_on >= issued_on)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS worker_credentials_employee_idx ON worker_credentials (organisation_id, employee_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS worker_credentials_expiry_idx ON worker_credentials (organisation_id, expires_on);--> statement-breakpoint
-- Birthdays and the next performance review, for the Celebrations and Reviews widgets.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS date_of_birth date;--> statement-breakpoint
ALTER TABLE employees ADD COLUMN IF NOT EXISTS next_review_on date;--> statement-breakpoint
-- Short posts from the business to its team, shown in the Announcements widget.
CREATE TABLE IF NOT EXISTS announcements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  author_id uuid REFERENCES users(id) ON DELETE SET NULL,
  author_name text NOT NULL DEFAULT '',
  title text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 140),
  body text NOT NULL CHECK (char_length(body) BETWEEN 2 AND 4000),
  pinned boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS announcements_org_idx ON announcements (organisation_id, pinned DESC, created_at DESC);--> statement-breakpoint
-- Each person's dashboard: which widgets, in what order, at what size. One layout per person per business.
CREATE TABLE IF NOT EXISTS dashboard_layouts (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  widgets jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, organisation_id)
);
