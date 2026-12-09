-- Business link codes: a business gives someone who already uses VivaWorkbench (an owner of another business, a
-- manager who works across two companies) a one-time code that adds this business to their sign-in, with a role chosen
-- by the business. They share the table with worker access codes, so one code box works for both.
--   kind 'worker': for a person on the Workforce list; they join as a support worker (the original codes, see 0023).
--   kind 'member': for an email address; they join with the role on the code, and only a sign-in with that email can use it.
ALTER TABLE worker_access_codes ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'worker';--> statement-breakpoint
ALTER TABLE worker_access_codes ALTER COLUMN employee_id DROP NOT NULL;--> statement-breakpoint
ALTER TABLE worker_access_codes ADD COLUMN IF NOT EXISTS email text;--> statement-breakpoint
ALTER TABLE worker_access_codes ADD COLUMN IF NOT EXISTS role role;--> statement-breakpoint
ALTER TABLE worker_access_codes ADD COLUMN IF NOT EXISTS custom_role_id uuid REFERENCES organisation_roles(id) ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE worker_access_codes ADD COLUMN IF NOT EXISTS note text;--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE worker_access_codes ADD CONSTRAINT worker_access_codes_kind_check CHECK (
    (kind = 'worker' AND employee_id IS NOT NULL)
    OR (kind = 'member' AND employee_id IS NULL AND email IS NOT NULL AND char_length(email) <= 254 AND role IS NOT NULL AND (note IS NULL OR char_length(note) <= 120))
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS worker_access_codes_member_idx ON worker_access_codes (organisation_id, created_at DESC) WHERE kind = 'member';
