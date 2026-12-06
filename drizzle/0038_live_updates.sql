-- Live updates. When a row changes in one of these tables, Postgres announces "<business id>:<table>" on the
-- provider_changes channel. The API listens and tells that business's open screens which area changed, so they refresh
-- at once instead of asking the server every minute. Only the business id and the table name are sent: never a row's
-- contents. Screens re-read through the normal, permission-checked endpoints.
-- The announcement is only sent if the change commits, and Postgres sends one per table per transaction however many
-- rows changed, so a bulk import is one message.
create or replace function provider_announce_change() returns trigger language plpgsql as $$
declare
  business uuid;
begin
  if tg_op = 'DELETE' then business := old.organisation_id; else business := new.organisation_id; end if;
  if business is not null then perform pg_notify('provider_changes', business::text || ':' || tg_table_name); end if;
  return null;
end
$$;
--> statement-breakpoint
do $$
declare
  watched text;
begin
  foreach watched in array array[
    'leads', 'lead_messages', 'lead_sources', 'lead_stage_changes', 'lead_settings', 'lead_ad_spend', 'meta_connections',
    'incidents', 'incident_updates',
    'shifts', 'shift_claims', 'shift_offers', 'shift_notes',
    'bots', 'bot_runs', 'bot_actions',
    'ai_usage_events', 'ai_usage_settings', 'ai_credit_purchases',
    'homes', 'home_rooms', 'home_residencies', 'home_notes', 'home_documents',
    'participants', 'participant_plans', 'participant_notes', 'participant_documents',
    'worker_availability', 'worker_availability_set', 'worker_leave',
    'candidates', 'candidate_assessments',
    'notification_reads'
  ] loop
    -- Tables from a migration that has not run yet are skipped; running this file again later adds them.
    if to_regclass('public.' || watched) is not null then
      execute format('drop trigger if exists provider_announce_change on %I', watched);
      execute format('create trigger provider_announce_change after insert or update or delete on %I for each row execute function provider_announce_change()', watched);
    end if;
  end loop;
end
$$;
