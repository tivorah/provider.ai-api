-- Subscriptions: each business's plan (Starter, Growth or Scale), paid monthly or yearly per staff member through
-- Stripe. A business starts with a 30-day trial of everything; after it, with no plan chosen, records stay readable
-- but new work can't be added. Existing businesses get a fresh 30-day trial from when this update is applied.
create table if not exists subscriptions (
  organisation_id uuid primary key references organisations(id) on delete cascade,
  plan text not null default 'growth' check (plan in ('starter', 'growth', 'scale')),
  billing_interval text not null default 'month' check (billing_interval in ('month', 'year')),
  status text not null default 'none' check (status in ('none', 'trialing', 'active', 'past_due', 'canceled', 'incomplete', 'unpaid', 'paused')),
  trial_ends_at timestamptz not null,
  current_period_end timestamptz,
  cancel_at_period_end boolean not null default false,
  stripe_customer_id text,
  stripe_subscription_id text unique,
  stripe_item_id text,
  seats integer not null default 0,
  reminded jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now()
);
--> statement-breakpoint
insert into subscriptions (organisation_id, trial_ends_at)
  select id, now() + interval '30 days' from organisations
  on conflict (organisation_id) do nothing;
