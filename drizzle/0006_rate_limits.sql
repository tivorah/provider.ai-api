CREATE TABLE IF NOT EXISTS api_rate_limits (
  key_hash text PRIMARY KEY,
  count integer NOT NULL,
  expires_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS api_rate_limits_expires_idx ON api_rate_limits (expires_at);
