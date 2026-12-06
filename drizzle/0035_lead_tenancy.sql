-- A Facebook page takes leads for one business on Provider.ai at a time, so a lead can never land in two businesses.
-- Sample pages share made-up ids across businesses and are left out.
create unique index if not exists lead_sources_meta_page_once on lead_sources ((settings->>'pageId'))
  where kind = 'meta' and enabled and coalesce(settings->>'demo', 'false') <> 'true';
--> statement-breakpoint
-- Requests from Facebook account holders to delete what Provider.ai holds about them (Meta's data deletion callback).
create table if not exists meta_data_deletions (
  code text primary key,
  facebook_user text not null,
  connections integer not null default 0,
  requested_at timestamptz not null default now(),
  completed_at timestamptz
);
