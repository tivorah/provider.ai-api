-- Two-step sign-in: after the password, a six-digit code sent to the person's email.
-- A person can switch it on for themselves; an owner or administrator can require it for everyone in the business.
CREATE TABLE IF NOT EXISTS user_security (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email_code boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
ALTER TABLE organisations ADD COLUMN IF NOT EXISTS require_two_step boolean NOT NULL DEFAULT false;--> statement-breakpoint
-- One row per sign-in waiting for its code. Only an HMAC of the code is kept. The session the password opened is held
-- here sealed (AES-GCM, key derived from AUTH_SECRET) and handed to the browser or app only once the code is right.
CREATE TABLE IF NOT EXISTS sign_in_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  organisation_id uuid REFERENCES organisations(id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  sealed_session text NOT NULL,
  mobile boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0,
  sends integer NOT NULL DEFAULT 1,
  last_sent_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS sign_in_challenges_user_idx ON sign_in_challenges (user_id, created_at DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS sign_in_challenges_expiry_idx ON sign_in_challenges (expires_at);
