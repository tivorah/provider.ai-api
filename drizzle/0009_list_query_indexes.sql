-- Indexes behind the organisation-scoped list reads and their sort orders.
-- Already present and relied on: shifts (organisation_id, starts_at), shifts (organisation_id, employee_id, starts_at),
-- participants (organisation_id, status, last_name, first_name), employees (organisation_id, status),
-- candidates (organisation_id, stage), jobs (organisation_id, status), audit_events (organisation_id, created_at).
CREATE INDEX IF NOT EXISTS participants_org_name_idx ON participants (organisation_id, last_name, first_name);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS employees_org_created_idx ON employees (organisation_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS candidates_org_created_idx ON candidates (organisation_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS jobs_org_created_idx ON jobs (organisation_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS invoices_org_created_idx ON invoices (organisation_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS pay_periods_org_end_idx ON pay_periods (organisation_id, period_end DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memberships_user_created_idx ON memberships (user_id, created_at);
