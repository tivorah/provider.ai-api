-- Worker link codes: a worker makes a one-time code from their own sign-in (Settings → Linked businesses) and gives it to
-- another business, which enters it in Workforce → Add a worker by code. The business sees who it is, matches them to a
-- record on its list (or adds one) and confirms; only then does the business join the worker's sign-in.
-- Codes belong to a person, not a business. Only an HMAC of the code is kept; one waiting code per person.
CREATE TABLE IF NOT EXISTS worker_link_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  -- The business that accepted it, and who there confirmed it.
  used_in uuid REFERENCES organisations(id) ON DELETE SET NULL,
  used_by uuid REFERENCES users(id) ON DELETE SET NULL,
  employee_id uuid REFERENCES employees(id) ON DELETE SET NULL,
  revoked_at timestamptz
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS worker_link_codes_user_idx ON worker_link_codes (user_id, created_at DESC);
