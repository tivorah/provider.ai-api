-- Emails sent to job applicants from the recruitment board (an interview invitation, an offer, a kind no): what was
-- sent, when, by whom and for which step, so the team can see what each person has been told.
CREATE TABLE IF NOT EXISTS candidate_emails (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  candidate_id uuid NOT NULL REFERENCES candidates(id) ON DELETE CASCADE,
  stage text NOT NULL,
  to_email text NOT NULL,
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 2 AND 200),
  body text NOT NULL CHECK (char_length(body) BETWEEN 10 AND 8000),
  status text NOT NULL CHECK (status IN ('sent', 'failed')),
  drafted_by_ai boolean NOT NULL DEFAULT false,
  sent_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS candidate_emails_candidate_idx ON candidate_emails (organisation_id, candidate_id, created_at DESC);
