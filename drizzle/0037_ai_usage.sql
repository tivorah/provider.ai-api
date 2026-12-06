-- AI credits. Every call to the AI service is recorded here with what it used and the credits it cost: never what was
-- asked or answered, and nothing about participants. Each business has a monthly allowance from its plan, can buy more
-- credits, and sets its own limits and alerts.
create table if not exists ai_usage_settings (
  organisation_id uuid primary key references organisations(id) on delete cascade,
  plan text not null default 'trial',
  hard_stop boolean not null default true,
  monthly_cap integer,
  features jsonb not null default '{}'::jsonb,
  sage_daily_per_person integer,
  bot_limits jsonb not null default '{}'::jsonb,
  auto_top_up boolean not null default false,
  auto_top_up_pack text not null default 'small',
  alert_emails boolean not null default true,
  stripe_customer_id text,
  stripe_payment_method_id text,
  last_auto_top_up_at timestamptz,
  updated_by uuid references users(id) on delete set null,
  updated_at timestamptz not null default now()
);
--> statement-breakpoint
create table if not exists ai_usage_events (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references organisations(id) on delete cascade,
  at timestamptz not null default now(),
  feature text not null,
  bot_id uuid,
  run_id text,
  user_id uuid references users(id) on delete set null,
  model text not null,
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cache_read_tokens integer not null default 0,
  cache_write_tokens integer not null default 0,
  web_searches integer not null default 0,
  credits numeric(12,2) not null,
  cost_aud numeric(12,5) not null,
  over_credits numeric(12,2) not null default 0
);
--> statement-breakpoint
create index if not exists ai_usage_events_org_at on ai_usage_events (organisation_id, at desc);
--> statement-breakpoint
create index if not exists ai_usage_events_org_bot on ai_usage_events (organisation_id, bot_id, at desc) where bot_id is not null;
--> statement-breakpoint
create table if not exists ai_credit_purchases (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references organisations(id) on delete cascade,
  pack text not null,
  credits integer not null,
  used numeric(12,2) not null default 0,
  price_aud numeric(10,2) not null,
  source text not null,
  status text not null default 'paid',
  payment_ref text,
  purchased_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
--> statement-breakpoint
create unique index if not exists ai_credit_purchases_payment_ref on ai_credit_purchases (payment_ref) where payment_ref is not null;
--> statement-breakpoint
create index if not exists ai_credit_purchases_org on ai_credit_purchases (organisation_id, expires_at);
--> statement-breakpoint
create table if not exists ai_usage_alerts (
  organisation_id uuid not null references organisations(id) on delete cascade,
  month text not null,
  threshold integer not null,
  sent_at timestamptz not null default now(),
  primary key (organisation_id, month, threshold)
);
