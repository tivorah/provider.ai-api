CREATE TABLE auth_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, email text NOT NULL UNIQUE,
  email_verified boolean NOT NULL DEFAULT false, image text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE TABLE auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), expires_at timestamptz NOT NULL, token text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  ip_address text, user_agent text, user_id uuid NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX auth_sessions_user_idx ON auth_sessions(user_id);--> statement-breakpoint
CREATE INDEX auth_sessions_expiry_idx ON auth_sessions(expires_at);--> statement-breakpoint
CREATE TABLE auth_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), account_id text NOT NULL, provider_id text NOT NULL,
  user_id uuid NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  access_token text, refresh_token text, id_token text,
  access_token_expires_at timestamptz, refresh_token_expires_at timestamptz,
  scope text, password text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(provider_id, account_id)
);--> statement-breakpoint
CREATE INDEX auth_accounts_user_idx ON auth_accounts(user_id);--> statement-breakpoint
CREATE TABLE auth_verifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), identifier text NOT NULL, value text NOT NULL,
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX auth_verifications_identifier_idx ON auth_verifications(identifier);--> statement-breakpoint
INSERT INTO auth_users (id, name, email, created_at, updated_at)
SELECT id, trim(first_name || ' ' || last_name), email, created_at, updated_at FROM users
ON CONFLICT (id) DO NOTHING;--> statement-breakpoint
INSERT INTO auth_accounts (account_id, provider_id, user_id, password)
SELECT id::text, 'credential', id, password_hash FROM users
WHERE password_hash LIKE '$argon2%'
ON CONFLICT (provider_id, account_id) DO NOTHING;
