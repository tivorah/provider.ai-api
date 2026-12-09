-- Document control: the business's policies and procedures, each with an owner, a review cycle, versions, and a record
-- of who has opened and acknowledged the version they must read. Evidence for NDIS audits.
CREATE TABLE IF NOT EXISTS controlled_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  reference text NOT NULL CHECK (char_length(reference) BETWEEN 1 AND 30),
  title text NOT NULL CHECK (char_length(title) BETWEEN 2 AND 160),
  kind text NOT NULL DEFAULT 'policy' CHECK (kind IN ('policy', 'procedure', 'form', 'guide', 'plan', 'other')),
  area text NOT NULL DEFAULT 'governance' CHECK (area IN ('governance', 'rights', 'supports', 'environment', 'workforce', 'incidents', 'risk', 'clinical', 'privacy', 'other')),
  summary text CHECK (summary IS NULL OR char_length(summary) <= 1000),
  owner_id uuid REFERENCES users(id) ON DELETE SET NULL,
  review_months integer NOT NULL DEFAULT 12 CHECK (review_months BETWEEN 1 AND 60),
  next_review_on date,
  last_reviewed_on date,
  audience text NOT NULL DEFAULT 'everyone' CHECK (audience IN ('everyone', 'roles', 'people', 'nobody')),
  audience_roles text[] NOT NULL DEFAULT '{}',
  audience_user_ids uuid[] NOT NULL DEFAULT '{}',
  acknowledge_within_days integer NOT NULL DEFAULT 14 CHECK (acknowledge_within_days BETWEEN 1 AND 90),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  current_version_id uuid,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, reference)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS controlled_documents_review_idx ON controlled_documents (organisation_id, next_review_on) WHERE status = 'active';--> statement-breakpoint
-- Each version is a file. A draft becomes the published version; the one before it is then superseded.
CREATE TABLE IF NOT EXISTS controlled_document_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES controlled_documents(id) ON DELETE CASCADE,
  version_no integer NOT NULL CHECK (version_no >= 1),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'superseded')),
  change_summary text CHECK (change_summary IS NULL OR char_length(change_summary) <= 500),
  -- A small correction can be published without asking everyone to read it again.
  needs_acknowledgement boolean NOT NULL DEFAULT true,
  file_name text NOT NULL,
  content_type text NOT NULL,
  size_bytes integer NOT NULL,
  content bytea NOT NULL,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  published_at timestamptz,
  published_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version_no)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS controlled_document_versions_one_draft ON controlled_document_versions (document_id) WHERE status = 'draft';--> statement-breakpoint
ALTER TABLE controlled_documents DROP CONSTRAINT IF EXISTS controlled_documents_current_version_fk;--> statement-breakpoint
ALTER TABLE controlled_documents ADD CONSTRAINT controlled_documents_current_version_fk FOREIGN KEY (current_version_id) REFERENCES controlled_document_versions(id) ON DELETE SET NULL;--> statement-breakpoint
-- Who opened which version, and when they confirmed they had read and understood it.
CREATE TABLE IF NOT EXISTS document_acknowledgements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES controlled_documents(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES controlled_document_versions(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  opened_at timestamptz,
  acknowledged_at timestamptz,
  UNIQUE (version_id, user_id)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS document_acknowledgements_user_idx ON document_acknowledgements (organisation_id, user_id);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS document_acknowledgements_document_idx ON document_acknowledgements (document_id);--> statement-breakpoint
-- Dot: a ready-made bot that keeps reviews and acknowledgements up to date.
ALTER TABLE bots DROP CONSTRAINT IF EXISTS bots_kind_check;--> statement-breakpoint
ALTER TABLE bots ADD CONSTRAINT bots_kind_check CHECK (kind IN ('shift_filler', 'timesheet_chaser', 'invoice_run', 'overdue_followup', 'note_checker', 'news_watch', 'roster_builder', 'lead_triage', 'budget_watch', 'policy_watch', 'custom'));
--> statement-breakpoint
-- Open screens refresh when documents, versions or acknowledgements change (see 0038_live_updates).
drop trigger if exists provider_announce_change on controlled_documents;--> statement-breakpoint
create trigger provider_announce_change after insert or update or delete on controlled_documents for each row execute function provider_announce_change();--> statement-breakpoint
drop trigger if exists provider_announce_change on controlled_document_versions;--> statement-breakpoint
create trigger provider_announce_change after insert or update or delete on controlled_document_versions for each row execute function provider_announce_change();--> statement-breakpoint
drop trigger if exists provider_announce_change on document_acknowledgements;--> statement-breakpoint
create trigger provider_announce_change after insert or update or delete on document_acknowledgements for each row execute function provider_announce_change();
