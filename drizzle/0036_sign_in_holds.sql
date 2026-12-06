-- Connecting another service (a mailbox, Xero, Facebook) finishes in two steps. The browser comes back from the other
-- service with a one-time code; Provider.ai trades it for tokens and holds them here, encrypted, for ten minutes. The
-- connection is only saved when the same person, signed in to the same workspace, confirms it from the app. This stops
-- someone sending their own "connect" link to a person at another provider and catching that person's account.
create table if not exists sign_in_holds (
  id text primary key,
  purpose text not null,
  organisation_id uuid not null references organisations(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  payload text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
--> statement-breakpoint
create index if not exists sign_in_holds_expires_at on sign_in_holds (expires_at);
