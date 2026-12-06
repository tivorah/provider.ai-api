-- Leads from each business's own accounts: a Facebook connection (pages, lead forms, ad accounts), ad spend for cost
-- per lead, and a monthly cap on how many enquiries Sage reads for each organisation.

-- One Facebook connection per organisation. "demo" is the sample connection used before Provider.ai's Meta app is
-- approved; it holds no tokens. Page tokens live on each lead source; the user token here reads ad spend.
CREATE TABLE meta_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL UNIQUE REFERENCES organisations(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('live', 'demo')),
  account_id text NOT NULL,
  account_name text NOT NULL DEFAULT '',
  user_token text,
  token_expires_at timestamptz,
  -- Pages the person may add, with their page tokens encrypted: [{ id, name, category, token }].
  pages jsonb NOT NULL DEFAULT '[]'::jsonb,
  ad_accounts jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired')),
  last_error text,
  last_checked_at timestamptz,
  spend_synced_at timestamptz,
  connected_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint

-- What was spent on ads, by platform, campaign and day. Synced from Meta, or typed in (a month at a time) for Google
-- Ads and anything else. Amounts are in cents of the ad account's currency.
CREATE TABLE lead_ad_spend (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  platform text NOT NULL CHECK (platform IN ('meta', 'google_ads', 'other')),
  campaign text NOT NULL DEFAULT '',
  day date NOT NULL,
  spend_cents bigint NOT NULL DEFAULT 0 CHECK (spend_cents >= 0),
  impressions integer NOT NULL DEFAULT 0,
  clicks integer NOT NULL DEFAULT 0,
  origin text NOT NULL CHECK (origin IN ('sync', 'demo', 'manual')),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organisation_id, platform, campaign, day, origin)
);--> statement-breakpoint
CREATE INDEX lead_ad_spend_org_day ON lead_ad_spend (organisation_id, day);--> statement-breakpoint

-- How much Sage read for each organisation each month, so the platform's AI bill has a ceiling per business.
CREATE TABLE lead_ai_usage (
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  month date NOT NULL,
  calls integer NOT NULL DEFAULT 0,
  input_tokens bigint NOT NULL DEFAULT 0,
  output_tokens bigint NOT NULL DEFAULT 0,
  -- Times the cap was reached and the rules read the enquiry instead.
  over_limit integer NOT NULL DEFAULT 0,
  PRIMARY KEY (organisation_id, month)
);--> statement-breakpoint

ALTER TABLE lead_settings ADD COLUMN ai_monthly_limit integer NOT NULL DEFAULT 500 CHECK (ai_monthly_limit BETWEEN 0 AND 100000);--> statement-breakpoint

-- Sample leads (example.com addresses) are never really emailed; their replies are recorded as "demo".
ALTER TABLE lead_messages DROP CONSTRAINT IF EXISTS lead_messages_sent_via_check;--> statement-breakpoint
ALTER TABLE lead_messages ADD CONSTRAINT lead_messages_sent_via_check CHECK (sent_via IN ('mailbox', 'provider', 'demo'));
