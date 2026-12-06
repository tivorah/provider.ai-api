-- Incident reports. Each one gets a number people can quote (INC-2026-0007), counted per organisation per year.
-- Incidents are care records that must be kept, so there is no delete: a report is closed, never removed.
-- A participant or person named on an incident therefore cannot be deleted either (RESTRICT).
CREATE TABLE IF NOT EXISTS incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  number text NOT NULL CHECK (number ~ '^INC-[0-9]{4}-[0-9]{4,}$'),
  year integer NOT NULL CHECK (year BETWEEN 2000 AND 2999),
  sequence integer NOT NULL CHECK (sequence > 0),
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'reviewing', 'actions', 'closed')),
  category text NOT NULL CHECK (category IN ('injury', 'health', 'medication', 'behaviour', 'abuse_neglect', 'property', 'missing_person', 'vehicle', 'near_miss', 'complaint', 'other')),
  severity text NOT NULL CHECK (severity IN ('low', 'medium', 'high', 'critical')),
  occurred_at timestamptz NOT NULL,
  location text CHECK (location IS NULL OR char_length(location) <= 200),
  participant_id uuid REFERENCES participants(id) ON DELETE RESTRICT,
  shift_id uuid REFERENCES shifts(id) ON DELETE SET NULL,
  reported_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reporter_name text NOT NULL DEFAULT '' CHECK (char_length(reporter_name) <= 160),
  summary text NOT NULL CHECK (char_length(summary) BETWEEN 5 AND 160),
  description text NOT NULL CHECK (char_length(description) BETWEEN 20 AND 5000),
  immediate_actions text NOT NULL CHECK (char_length(immediate_actions) BETWEEN 5 AND 3000),
  others_involved text CHECK (others_involved IS NULL OR char_length(others_involved) <= 1000),
  injury boolean NOT NULL DEFAULT false,
  medical_attention boolean NOT NULL DEFAULT false,
  police_notified boolean NOT NULL DEFAULT false,
  family_notified boolean NOT NULL DEFAULT false,
  -- What the reporter thought it might be; the reviewer then decides whether it is reportable to the NDIS Commission.
  reportable_kind text CHECK (reportable_kind IS NULL OR reportable_kind IN ('death', 'serious_injury', 'abuse_neglect', 'unlawful_contact', 'sexual_misconduct', 'restrictive_practice')),
  reportable text NOT NULL DEFAULT 'not_assessed' CHECK (reportable IN ('not_assessed', 'yes', 'no')),
  commission_notified_at timestamptz,
  commission_reference text CHECK (commission_reference IS NULL OR char_length(commission_reference) <= 60),
  investigation text CHECK (investigation IS NULL OR char_length(investigation) <= 5000),
  corrective_actions text CHECK (corrective_actions IS NULL OR char_length(corrective_actions) <= 5000),
  outcome text CHECK (outcome IS NULL OR char_length(outcome) <= 5000),
  reviewer_id uuid REFERENCES users(id) ON DELETE SET NULL,
  closed_at timestamptz,
  closed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, number),
  UNIQUE (organisation_id, year, sequence)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS incidents_org_status_idx ON incidents (organisation_id, status, occurred_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS incidents_org_reporter_idx ON incidents (organisation_id, reported_by);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS incidents_participant_idx ON incidents (participant_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS incidents_shift_idx ON incidents (shift_id);
--> statement-breakpoint
-- Everything that happens to a report, in order: who reported it, each review step, comments, notes linked to it.
CREATE TABLE IF NOT EXISTS incident_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  incident_id uuid NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
  author_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  author_name text NOT NULL DEFAULT '' CHECK (char_length(author_name) <= 160),
  kind text NOT NULL CHECK (kind IN ('submitted', 'comment', 'status', 'reportable', 'commission', 'review', 'note_linked')),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 3000),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS incident_updates_incident_idx ON incident_updates (incident_id, created_at);
--> statement-breakpoint
-- A shift note that says an incident happened carries the number of its report.
ALTER TABLE shift_notes ADD COLUMN IF NOT EXISTS incident_id uuid REFERENCES incidents(id) ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shift_notes_incident_idx ON shift_notes (incident_id) WHERE incident_id IS NOT NULL;
