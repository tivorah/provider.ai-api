-- App access: a business gives a team member a one-time access code. With it, the worker sets up their sign-in (or adds
-- the business to the sign-in they already have, if they work for more than one) and the shift app opens on their shifts.
-- Only a hash of the code is kept. A code works once, and for 7 days.
CREATE TABLE IF NOT EXISTS worker_access_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz,
  used_by uuid REFERENCES users(id) ON DELETE SET NULL,
  revoked_at timestamptz
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS worker_access_codes_hash_unique ON worker_access_codes (code_hash);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS worker_access_codes_employee_idx ON worker_access_codes (organisation_id, employee_id, created_at DESC);
