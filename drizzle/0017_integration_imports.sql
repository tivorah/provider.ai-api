-- Integrations: which records came from another system (so bringing data in twice never makes duplicates),
-- and a short history of each time data was brought in.
CREATE TABLE integration_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  provider text NOT NULL,
  entity text NOT NULL CHECK (entity IN ('participants', 'workers')),
  external_id text NOT NULL,
  local_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE UNIQUE INDEX integration_records_source_unique ON integration_records (organisation_id, provider, entity, external_id);--> statement-breakpoint
CREATE TABLE integration_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  provider text NOT NULL,
  entity text NOT NULL CHECK (entity IN ('participants', 'workers')),
  source_name text,
  added integer NOT NULL DEFAULT 0,
  skipped integer NOT NULL DEFAULT 0,
  failed integer NOT NULL DEFAULT 0,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX integration_runs_recent_idx ON integration_runs (organisation_id, provider, created_at DESC);
