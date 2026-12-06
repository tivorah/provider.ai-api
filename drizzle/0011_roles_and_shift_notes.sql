-- Organisation-managed roles, member access status, invitation lifecycle and support-worker shift notes.
-- Custom roles hold an explicit permission map. `base_role` decides record scoping (for example a role based on
-- support_worker only ever sees the member's own shifts); it is never `owner`.
CREATE TABLE IF NOT EXISTS organisation_roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 60),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 240),
  base_role role NOT NULL CHECK (base_role <> 'owner'),
  permissions jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS organisation_roles_org_name_unique ON organisation_roles (organisation_id, lower(name));
--> statement-breakpoint
-- A role that is still assigned (or offered in a pending invitation) cannot be deleted.
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS custom_role_id uuid REFERENCES organisation_roles(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE memberships ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended'));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS memberships_org_custom_role_idx ON memberships (organisation_id, custom_role_id) WHERE custom_role_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE invitations ADD COLUMN IF NOT EXISTS custom_role_id uuid REFERENCES organisation_roles(id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE invitations ADD COLUMN IF NOT EXISTS revoked_at timestamptz;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS invitations_token_hash_unique ON invitations (token_hash);
--> statement-breakpoint
-- Shift notes: progress and completion notes written by the assigned worker, optionally with a voice recording,
-- then approved or returned by a supervisor. Audio bytes live in `audio`; list reads name their columns and never select it.
CREATE TABLE IF NOT EXISTS shift_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  shift_id uuid NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  participant_id uuid NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  author_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  kind text NOT NULL DEFAULT 'progress' CHECK (kind IN ('progress', 'completion')),
  body text NOT NULL CHECK (char_length(body) BETWEEN 10 AND 5000),
  wellbeing text CHECK (wellbeing IN ('great', 'good', 'okay', 'low', 'distressed')),
  goals text CHECK (goals IS NULL OR char_length(goals) <= 1500),
  incident_occurred boolean NOT NULL DEFAULT false,
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ai_assisted', 'voice')),
  transcript text CHECK (transcript IS NULL OR char_length(transcript) <= 10000),
  audio bytea,
  audio_content_type text,
  audio_size_bytes integer CHECK (audio_size_bytes IS NULL OR (audio_size_bytes > 0 AND audio_size_bytes <= 15728640)),
  audio_duration_seconds integer CHECK (audio_duration_seconds IS NULL OR audio_duration_seconds BETWEEN 0 AND 900),
  status text NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'approved', 'returned')),
  reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  review_comment text CHECK (review_comment IS NULL OR char_length(review_comment) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- Recordings are already compressed (AAC, Opus): store out of line without a second compression pass.
ALTER TABLE shift_notes ALTER COLUMN audio SET STORAGE EXTERNAL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shift_notes_org_shift_created_idx ON shift_notes (organisation_id, shift_id, created_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shift_notes_org_status_created_idx ON shift_notes (organisation_id, status, created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shift_notes_org_author_created_idx ON shift_notes (organisation_id, author_user_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shift_notes_org_participant_created_idx ON shift_notes (organisation_id, participant_id, created_at DESC);
