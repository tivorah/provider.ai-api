-- Combining two sign-ins: someone who ended up with two (one email per business, say) folds the other into the one they
-- are signed in to. They prove the other is theirs with its password and a code emailed to its address; then every
-- business, Workforce record, shift, note and setting on it moves across, and the other sign-in is closed.
-- One row per attempt. Only an HMAC of the code is kept.
CREATE TABLE IF NOT EXISTS sign_in_merges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Cleared when the merge finishes and that sign-in is closed; other_email keeps who it was.
  other_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  other_email text NOT NULL,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  sends integer NOT NULL DEFAULT 1,
  last_sent_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  -- The code was right: the merge can be confirmed until expires_at.
  verified_at timestamptz,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS sign_in_merges_user_idx ON sign_in_merges (user_id, created_at DESC);
