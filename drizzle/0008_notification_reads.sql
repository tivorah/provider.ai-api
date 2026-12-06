CREATE TABLE IF NOT EXISTS notification_reads (
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  keys text[] NOT NULL DEFAULT ARRAY[]::text[],
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organisation_id, user_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS notification_reads_user_idx ON notification_reads (user_id);
