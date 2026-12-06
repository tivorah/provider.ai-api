-- Imports now also bring in shifts and rates, so the import history accepts those kinds.
ALTER TABLE integration_runs DROP CONSTRAINT IF EXISTS integration_runs_entity_check;--> statement-breakpoint
ALTER TABLE integration_runs ADD CONSTRAINT integration_runs_entity_check CHECK (entity IN ('participants', 'workers', 'shifts', 'support_rates', 'pay_rates'));
