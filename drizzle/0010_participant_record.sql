-- Participant record: case notes, documents, and the indexes behind the per-participant reads.
CREATE TABLE IF NOT EXISTS participant_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  participant_id uuid NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  author_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  category text NOT NULL DEFAULT 'general' CHECK (category IN ('general', 'support', 'health', 'incident', 'family')),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS participant_notes_org_participant_created_idx ON participant_notes (organisation_id, participant_id, created_at DESC);
--> statement-breakpoint
-- File bytes live in `content`. List and record reads name their columns and never select it.
CREATE TABLE IF NOT EXISTS participant_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  participant_id uuid NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
  category text NOT NULL DEFAULT 'other' CHECK (category IN ('plan', 'agreement', 'assessment', 'consent', 'identity', 'report', 'other')),
  content_type text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10485760),
  content bytea NOT NULL,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- Most uploads (PDF, images, Office files) are already compressed: store them out of line without a second compression pass.
ALTER TABLE participant_documents ALTER COLUMN content SET STORAGE EXTERNAL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS participant_documents_org_participant_created_idx ON participant_documents (organisation_id, participant_id, created_at DESC);
--> statement-breakpoint
-- A participant's shifts (record page, next-shift lookup in the directory).
CREATE INDEX IF NOT EXISTS shifts_org_participant_start_idx ON shifts (organisation_id, participant_id, starts_at);
--> statement-breakpoint
-- A record's change history (timeline) without scanning the organisation's whole audit log.
CREATE INDEX IF NOT EXISTS audit_events_org_entity_created_idx ON audit_events (organisation_id, entity_type, entity_id, created_at DESC);
--> statement-breakpoint
-- One primary contact per participant: keep the earliest if more than one was ever flagged, then enforce it.
UPDATE participant_representatives SET is_primary = false, updated_at = now()
WHERE id IN (
  SELECT id FROM (
    SELECT id, row_number() OVER (PARTITION BY organisation_id, participant_id ORDER BY created_at, id) AS position
    FROM participant_representatives WHERE is_primary
  ) ranked WHERE position > 1
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS participant_representatives_one_primary_idx ON participant_representatives (organisation_id, participant_id) WHERE is_primary;
