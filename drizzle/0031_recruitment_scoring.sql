-- What a job looks for, and what each applicant was found to meet.
-- Criteria: must-haves and nice-to-haves the recruiter sets (or accepts from Sage's suggestion).
-- Questions: asked on the application form. A yes/no question can be a knock-out: the wrong answer fails a must-have.
CREATE TABLE IF NOT EXISTS job_screening (
  job_id uuid PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  criteria jsonb NOT NULL DEFAULT '[]'::jsonb,
  questions jsonb NOT NULL DEFAULT '[]'::jsonb,
  -- Changes whenever criteria change, so an assessment made against older criteria shows as out of date.
  version text NOT NULL DEFAULT '',
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
-- The applicant's answers to the job's questions, as given on the form.
ALTER TABLE candidates ADD COLUMN IF NOT EXISTS screening_answers jsonb NOT NULL DEFAULT '[]'::jsonb;--> statement-breakpoint
-- One assessment per applicant: each criterion with what was found and the evidence for it. The score is worked out
-- from those findings by Provider.ai (not by the AI), so the same findings always give the same score.
CREATE TABLE IF NOT EXISTS candidate_assessments (
  candidate_id uuid PRIMARY KEY REFERENCES candidates(id) ON DELETE CASCADE,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  job_id uuid REFERENCES jobs(id) ON DELETE SET NULL,
  score integer NOT NULL CHECK (score BETWEEN 0 AND 100),
  recommendation text NOT NULL CHECK (recommendation IN ('strong', 'possible', 'unlikely', 'not_enough_information')),
  summary text NOT NULL DEFAULT '',
  highlights jsonb NOT NULL DEFAULT '[]'::jsonb,
  concerns jsonb NOT NULL DEFAULT '[]'::jsonb,
  interview_questions jsonb NOT NULL DEFAULT '[]'::jsonb,
  findings jsonb NOT NULL DEFAULT '[]'::jsonb,
  source text NOT NULL CHECK (source IN ('ai', 'rules')),
  model text,
  criteria_version text NOT NULL DEFAULT '',
  assessed_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS candidate_assessments_job_idx ON candidate_assessments (organisation_id, job_id, score DESC);
