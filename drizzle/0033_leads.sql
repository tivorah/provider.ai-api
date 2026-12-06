-- Leads and conversations: enquiries from people who may become participants, from every place they arrive
-- (a watched mailbox, the website form, Meta and Google lead ads, phone calls typed in), each with its conversation.
--
-- Unlike personal Email, an enquiry IS stored: only messages the organisation chose to treat as leads (a mailbox it
-- connected as a lead source, its own forms and ads), and only the ones judged to be enquiries or replies to one.

-- Where leads come from. A mailbox source is read on a schedule using its owner's connection. Form and ad sources are
-- reached at a secret address (`token`) the organisation pastes into its website, Zapier or the ad platform.
CREATE TABLE lead_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('mailbox', 'web_form', 'meta', 'google_ads', 'webhook')),
  name text NOT NULL,
  mailbox_id uuid REFERENCES mailboxes(id) ON DELETE CASCADE,
  token text NOT NULL UNIQUE,
  -- What the source needs besides the token: a Meta page id and its encrypted page token, a Google key, form wording.
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  -- Mailbox sources: emails received before this have been looked at.
  checked_until timestamptz,
  last_checked_at timestamptz,
  last_lead_at timestamptz,
  last_error text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'mailbox') = (mailbox_id IS NOT NULL))
);--> statement-breakpoint
CREATE UNIQUE INDEX lead_sources_mailbox_idx ON lead_sources (organisation_id, mailbox_id) WHERE mailbox_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX lead_sources_org_idx ON lead_sources (organisation_id, created_at);--> statement-breakpoint

-- How the organisation wants leads handled: what it offers and where (for the fit score), how fast it answers, how
-- often it follows up, and how its replies are signed.
CREATE TABLE lead_settings (
  organisation_id uuid PRIMARY KEY REFERENCES organisations(id) ON DELETE CASCADE,
  services text[] NOT NULL DEFAULT ARRAY[]::text[],
  service_area text[] NOT NULL DEFAULT ARRAY[]::text[],
  respond_within_hours integer NOT NULL DEFAULT 4 CHECK (respond_within_hours BETWEEN 1 AND 72),
  follow_up_after_days integer NOT NULL DEFAULT 3 CHECK (follow_up_after_days BETWEEN 1 AND 30),
  max_follow_ups integer NOT NULL DEFAULT 2 CHECK (max_follow_ups BETWEEN 0 AND 6),
  signature text NOT NULL DEFAULT '',
  -- Extra things the drafts should know: waitlist, intake process, what to ask for.
  reply_guidance text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint

CREATE TABLE leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  source_id uuid REFERENCES lead_sources(id) ON DELETE SET NULL,
  channel text NOT NULL CHECK (channel IN ('email', 'web_form', 'meta', 'google_ads', 'phone', 'referral', 'walk_in', 'other')),
  stage text NOT NULL DEFAULT 'new' CHECK (stage IN ('new', 'contacted', 'qualified', 'intake', 'waitlist', 'won', 'lost')),
  -- Who got in touch, and who the support is for (often a parent, support coordinator or plan manager writes).
  contact_name text NOT NULL DEFAULT '',
  contact_email text,
  contact_phone text,
  relationship text NOT NULL DEFAULT 'unknown' CHECK (relationship IN ('self', 'family', 'support_coordinator', 'plan_manager', 'health_professional', 'other', 'unknown')),
  participant_name text NOT NULL DEFAULT '',
  ndis_number text,
  funding text NOT NULL DEFAULT 'unknown' CHECK (funding IN ('ndia', 'plan', 'self', 'private', 'unknown')),
  plan_manager text,
  services text[] NOT NULL DEFAULT ARRAY[]::text[],
  suburb text,
  postcode text,
  state text,
  hours_per_week numeric(5,1),
  start_timing text NOT NULL DEFAULT 'unknown' CHECK (start_timing IN ('now', 'month', 'later', 'unknown')),
  needs text NOT NULL DEFAULT '',
  -- The write-up a person reads first, and where it came from ('ai' or 'rules').
  summary text NOT NULL DEFAULT '',
  triaged_by text NOT NULL DEFAULT 'rules' CHECK (triaged_by IN ('ai', 'rules', 'person')),
  score integer NOT NULL DEFAULT 0 CHECK (score BETWEEN 0 AND 100),
  score_reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  campaign text,
  owner_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  next_action text,
  next_action_on date,
  lost_reason text,
  participant_id uuid REFERENCES participants(id) ON DELETE SET NULL,
  -- The id the lead has where it came from (a Meta lead id, an email's id), so it is never added twice.
  external_id text,
  first_response_at timestamptz,
  last_inbound_at timestamptz,
  last_outbound_at timestamptz,
  follow_ups_sent integer NOT NULL DEFAULT 0,
  received_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE UNIQUE INDEX leads_external_idx ON leads (organisation_id, channel, external_id) WHERE external_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX leads_org_stage_idx ON leads (organisation_id, stage, received_at DESC);--> statement-breakpoint
CREATE INDEX leads_org_email_idx ON leads (organisation_id, lower(contact_email)) WHERE contact_email IS NOT NULL;--> statement-breakpoint

-- The conversation: what they sent, what was sent back, drafts waiting for a person to approve, calls and notes.
CREATE TABLE lead_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('in', 'out', 'internal')),
  kind text NOT NULL CHECK (kind IN ('email', 'form', 'call', 'sms', 'note')),
  -- received: came in. draft: written (often by the bot) and waiting for a person. sent / failed: the outcome.
  status text NOT NULL CHECK (status IN ('received', 'draft', 'sent', 'failed', 'logged', 'discarded')),
  purpose text NOT NULL DEFAULT 'reply' CHECK (purpose IN ('reply', 'follow_up', 'other')),
  subject text NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  from_address text,
  to_address text,
  ai_drafted boolean NOT NULL DEFAULT false,
  -- The email this is, or answers, at the mail service (thread id, message id, references), for threading replies.
  external_id text,
  thread jsonb,
  sent_via text CHECK (sent_via IN ('mailbox', 'provider')),
  error text,
  author_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE UNIQUE INDEX lead_messages_external_idx ON lead_messages (organisation_id, external_id) WHERE external_id IS NOT NULL AND direction = 'in';--> statement-breakpoint
CREATE INDEX lead_messages_lead_idx ON lead_messages (lead_id, created_at);--> statement-breakpoint
CREATE INDEX lead_messages_drafts_idx ON lead_messages (organisation_id, created_at) WHERE status = 'draft';--> statement-breakpoint

-- Every move between stages, for the funnel and time-in-stage.
CREATE TABLE lead_stage_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  lead_id uuid NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  from_stage text,
  to_stage text NOT NULL,
  changed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX lead_stage_changes_idx ON lead_stage_changes (organisation_id, changed_at);--> statement-breakpoint

-- The lead bot: reads the lead mailboxes, drafts replies and follow-ups, and chases leads nobody has answered.
ALTER TABLE bots DROP CONSTRAINT IF EXISTS bots_kind_check;--> statement-breakpoint
ALTER TABLE bots ADD CONSTRAINT bots_kind_check CHECK (kind IN ('shift_filler', 'timesheet_chaser', 'invoice_run', 'overdue_followup', 'note_checker', 'news_watch', 'roster_builder', 'lead_triage', 'custom'));
