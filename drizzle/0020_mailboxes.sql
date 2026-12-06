-- Email: a person connects their own mailbox (Google, Microsoft or Zoho) and reads and sends from inside Provider.ai.
-- Only the connection is kept here, with its tokens encrypted. No email is ever stored: each one is read from the
-- mail service when the person opens it.
CREATE TABLE mailboxes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  -- A mailbox belongs to one person. Nobody else in the organisation can open it.
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider text NOT NULL,
  address text NOT NULL,
  display_name text NOT NULL DEFAULT '',
  -- What the mail service needs besides the token (an account number, which region it lives in). Never a secret.
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  access_token_encrypted text NOT NULL,
  refresh_token_encrypted text NOT NULL DEFAULT '',
  access_token_expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'error')),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE UNIQUE INDEX mailboxes_owner_address_idx ON mailboxes (organisation_id, user_id, provider, lower(address));--> statement-breakpoint
CREATE INDEX mailboxes_owner_idx ON mailboxes (organisation_id, user_id, created_at);
