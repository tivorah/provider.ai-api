-- How people apply for each job, and the files they send.
-- Kept in their own tables so jobs and candidates work unchanged for anything that does not use them.
CREATE TABLE job_application_settings (
  job_id uuid PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  resume text NOT NULL DEFAULT 'optional' CHECK (resume IN ('required', 'optional', 'off')),
  cover_letter text NOT NULL DEFAULT 'optional' CHECK (cover_letter IN ('required', 'optional', 'off')),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE TABLE candidate_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  candidate_id uuid NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('resume', 'cover_letter')),
  file_name text NOT NULL,
  content_type text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  content bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX candidate_documents_candidate_idx ON candidate_documents (organisation_id, candidate_id);
