-- Trash: a deleted record is kept here, whole, for 30 days so it can be put back. After that it is removed for good.
CREATE TABLE trash_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind text NOT NULL,
  record_id uuid NOT NULL,
  label text NOT NULL,
  detail text NOT NULL DEFAULT '',
  -- What went with it ("2 files", "14 past runs").
  includes text NOT NULL DEFAULT '',
  -- The record and everything that hangs off it, exactly as stored, so it can be put back unchanged.
  snapshot jsonb NOT NULL,
  deleted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  deleted_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days')
);--> statement-breakpoint
CREATE INDEX trash_items_recent_idx ON trash_items (organisation_id, deleted_at DESC);--> statement-breakpoint
CREATE INDEX trash_items_expiry_idx ON trash_items (expires_at);
