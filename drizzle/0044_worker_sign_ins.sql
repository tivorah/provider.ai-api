-- Tie each Workforce record to the sign-in of the person it is about.
-- Until now a worker's shifts, offers and clock-ins found them by matching the email on their Workforce record to the
-- email they sign in with. Once a record is tied to a sign-in it follows that person, even when the business holds a
-- different email for them or either email changes later. Records not tied yet still match on email, as before.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS user_id uuid REFERENCES users(id) ON DELETE SET NULL;--> statement-breakpoint
-- One record per person in each business.
CREATE UNIQUE INDEX IF NOT EXISTS employees_org_user_unique ON employees (organisation_id, user_id) WHERE user_id IS NOT NULL;--> statement-breakpoint

-- The email a Workforce record signs in with: its sign-in's when it has one, otherwise the email on the record.
-- Every "is this the signed-in worker?" check compares against this, lower-cased.
CREATE OR REPLACE FUNCTION employee_sign_in_email(employee_user_id uuid, employee_email text) RETURNS text
  LANGUAGE sql STABLE AS $$
    SELECT lower(coalesce((SELECT u.email FROM users u WHERE u.id = employee_user_id), employee_email))
  $$;--> statement-breakpoint

-- Tie records that already match a member of the same business by email.
UPDATE employees e SET user_id = m.user_id
  FROM memberships m JOIN users u ON u.id = m.user_id
  WHERE e.user_id IS NULL AND m.organisation_id = e.organisation_id AND lower(u.email) = lower(e.email)
    AND NOT EXISTS (SELECT 1 FROM employees x WHERE x.organisation_id = e.organisation_id AND x.user_id = m.user_id);--> statement-breakpoint

-- A new or re-emailed record that is not tied yet is tied to the member of the business with that email.
CREATE OR REPLACE FUNCTION employees_tie_sign_in() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.user_id IS NULL THEN
    SELECT m.user_id INTO NEW.user_id FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.organisation_id = NEW.organisation_id AND lower(u.email) = lower(NEW.email)
        AND NOT EXISTS (SELECT 1 FROM employees x WHERE x.organisation_id = NEW.organisation_id AND x.user_id = m.user_id AND x.id <> NEW.id)
      LIMIT 1;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS employees_tie_sign_in ON employees;--> statement-breakpoint
CREATE TRIGGER employees_tie_sign_in BEFORE INSERT OR UPDATE OF email ON employees FOR EACH ROW EXECUTE FUNCTION employees_tie_sign_in();--> statement-breakpoint

-- Someone joining a business is tied to the untied record there with their email.
CREATE OR REPLACE FUNCTION memberships_tie_worker() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE employees e SET user_id = NEW.user_id
    WHERE e.organisation_id = NEW.organisation_id AND e.user_id IS NULL
      AND lower(e.email) = (SELECT lower(u.email) FROM users u WHERE u.id = NEW.user_id)
      AND NOT EXISTS (SELECT 1 FROM employees x WHERE x.organisation_id = NEW.organisation_id AND x.user_id = NEW.user_id);
  RETURN NEW;
END $$;--> statement-breakpoint
DROP TRIGGER IF EXISTS memberships_tie_worker ON memberships;--> statement-breakpoint
CREATE TRIGGER memberships_tie_worker AFTER INSERT ON memberships FOR EACH ROW EXECUTE FUNCTION memberships_tie_worker();
