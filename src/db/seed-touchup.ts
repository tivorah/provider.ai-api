/**
 * Keep a sample-seeded workspace looking like a living roster. Safe to run any time:
 *  - past shifts still "published" with a worker   -> completed (clock times + note)
 *  - past shifts that never got a worker           -> cancelled ("unfilled")
 *  - a shift under way right now with a worker      -> in_progress
 *  - if the last fortnight has no cancellations     -> cancels three completed shifts, with reasons
 * A shift is never completed before it has ended.
 *
 * It also fills in the participant record where a sample participant has nothing on file yet (never overwriting):
 *  - a date of birth and phone number, and a critical alert on two participants if nobody has one
 *  - a current plan for each active participant (a few ending soon, some with an earlier plan)
 *  - one or two contacts, one of them primary
 *  - a signed service agreement for most
 *  - a few case notes (skipped until the participant_notes table has been migrated in)
 * No documents are created: files are only ever uploaded by people.
 *
 *   SEED_ORGANISATION_SLUG=<slug> [SEED_TARGET=<host>/<database>] npm run db:seed:touchup
 *
 * Only runs on organisations that were sample-seeded (db:seed or db:seed:business). One transaction.
 */
import { createDatabaseClient } from "./connection.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const target = new URL(databaseUrl);
const local = ["localhost", "127.0.0.1", "::1"].includes(target.hostname);
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production");
if (!local && process.env.SEED_TARGET !== `${target.hostname}${target.pathname}`) throw new Error(`Remote touch-up requires SEED_TARGET=${target.hostname}${target.pathname}`);
const slug = process.env.SEED_ORGANISATION_SLUG;
if (!slug) throw new Error("SEED_ORGANISATION_SLUG is required");

const sql = createDatabaseClient(databaseUrl, 1);
try {
  const summary = await sql.begin(async (tx) => {
    const [organisation] = await tx`select id, name from organisations where slug=${slug}`;
    if (!organisation) throw new Error(`No organisation with slug "${slug}"`);
    const [seeded] = await tx`select 1 from audit_events where organisation_id=${organisation.id} and action in ('workspace.seeded', 'workspace.sample-data-seeded') limit 1`;
    if (!seeded) throw new Error(`${organisation.name} was not sample-seeded; refusing to change real roster data`);

    const completed = await tx`update shifts set status='completed',
        clocked_in_at=coalesce(clocked_in_at, starts_at + interval '2 minutes'), clocked_out_at=coalesce(clocked_out_at, ends_at + interval '1 minute'),
        completion_note=coalesce(completion_note, 'Support delivered as planned. Participant engaged well; no incidents.'), updated_at=now()
      where organisation_id=${organisation.id} and status in ('published', 'in_progress') and employee_id is not null and ends_at <= now() returning id`;
    const unfilled = await tx`update shifts set status='cancelled', notes=trim(notes || ' Unfilled: no worker was available.'), updated_at=now()
      where organisation_id=${organisation.id} and status in ('published', 'draft') and employee_id is null and ends_at <= now() returning id`;
    const underway = await tx`update shifts set status='in_progress', clocked_in_at=coalesce(clocked_in_at, starts_at + interval '1 minute'), updated_at=now()
      where organisation_id=${organisation.id} and status='published' and employee_id is not null and starts_at <= now() and ends_at > now() returning id`;

    const [recent] = await tx`select count(*)::int as count from shifts where organisation_id=${organisation.id} and status='cancelled' and starts_at > now() - interval '14 days' and starts_at <= now()`;
    let cancelled = 0;
    if ((recent?.count ?? 0) === 0) {
      // Spread three cancellations across the last fortnight (never today, so today's timeline stays intact).
      const picks = await tx`
        with ranked as (
          select id, row_number() over (order by starts_at) as position, count(*) over () as total
          from shifts where organisation_id=${organisation.id} and status='completed'
            and starts_at > now() - interval '14 days' and ends_at < date_trunc('day', now())
        ) select id, position from ranked where total >= 9 and position in (greatest(1, total / 6), total / 2, total - total / 6)`;
      const reasons = ["Cancelled by participant (short notice).", "Participant unwell; visit rescheduled.", "Worker called in sick; no replacement available."];
      for (const [index, pick] of picks.entries()) {
        await tx`update shifts set status='cancelled', clocked_in_at=null, clocked_out_at=null, completion_note=null,
          notes=trim(notes || ' ' || ${reasons[index % reasons.length]!}), updated_at=now() where id=${pick.id}`;
        cancelled++;
      }
    }
    const [future] = await tx`select count(*)::int as count from shifts where organisation_id=${organisation.id} and status='completed' and ends_at > now()`;
    if ((future?.count ?? 0) > 0) throw new Error("Found a completed shift that has not ended; nothing was changed");

    // ── Participant records ────────────────────────────────────────────────
    const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const people = await tx`select id, first_name, last_name, status, date_of_birth, phone from participants where organisation_id=${organisation.id} and status in ('active', 'intake') order by created_at, id`;
    const active = people.filter((person) => person.status === "active");
    const staff = await tx`select u.id from memberships m join users u on u.id=m.user_id where m.organisation_id=${organisation.id} and m.role in ('owner', 'administrator', 'roster_coordinator', 'compliance_manager') order by case m.role when 'owner' then 0 when 'administrator' then 1 else 2 end, m.created_at`;
    const added = { details: 0, alerts: 0, plans: 0, contacts: 0, agreements: 0, notes: 0 };

    for (const [index, person] of people.entries()) {
      if (person.date_of_birth && person.phone) continue;
      const born = `${1958 + ((index * 7) % 45)}-${String(1 + ((index * 5) % 12)).padStart(2, "0")}-${String(3 + ((index * 11) % 25)).padStart(2, "0")}`;
      await tx`update participants set date_of_birth=coalesce(date_of_birth, ${born}::date), phone=coalesce(phone, ${`04${String(12 + index).padStart(2, "0")} ${String(555 + index * 3).padStart(3, "0")} ${String(100 + index * 37).padStart(3, "0")}`}), updated_at=now() where id=${person.id}`;
      added.details++;
    }
    const [alerted] = await tx`select count(*)::int as count from participants where organisation_id=${organisation.id} and cardinality(critical_alerts) > 0`;
    if ((alerted?.count ?? 0) === 0) {
      const alerts = [["Epilepsy: seizure management plan on file", "Allergic to penicillin"], ["Choking risk: follow the mealtime management plan"]];
      for (const [index, list] of alerts.entries()) {
        const person = active[index * 3];
        if (!person) continue;
        await tx`update participants set critical_alerts=${list}, updated_at=now() where id=${person.id}`;
        added.alerts++;
      }
    }

    const managements = ["plan", "agency", "self", "plan"] as const;
    const withPlans = new Set((await tx`select distinct participant_id from participant_plans where organisation_id=${organisation.id}`).map((row) => row.participant_id));
    for (const [index, person] of active.entries()) {
      if (withPlans.has(person.id)) continue;
      // Most plans are mid-way through their year; every fifth ends within three weeks and another within seven, so "ending soon" has something to show.
      const endsIn = index % 5 === 1 ? 19 : index % 5 === 3 ? 47 : 95 + ((index * 53) % 230);
      const budget = 48_000 + ((index * 17_350) % 118_000);
      const structure = [{ category: "Core supports", allocated: (budget * 0.62).toFixed(2) }, { category: "Capacity building", allocated: (budget * 0.3).toFixed(2) }, { category: "Capital supports", allocated: (budget * 0.08).toFixed(2) }];
      const created = new Date(Date.now() + (endsIn - 365) * 86_400_000 + 9 * 3_600_000);
      await tx`insert into participant_plans (organisation_id, participant_id, plan_number, management, starts_on, ends_on, total_budget, budget_structure, created_at, updated_at)
        values (${organisation.id}, ${person.id}, ${`PL-${4100 + index * 13}`}, ${managements[index % managements.length]!}, ${day(endsIn - 364)}, ${day(endsIn)}, ${budget.toFixed(2)}, ${tx.json(structure)}, ${created}, ${created})`;
      if (index % 2 === 0) {
        const earlier = new Date(created.getTime() - 365 * 86_400_000);
        await tx`insert into participant_plans (organisation_id, participant_id, plan_number, management, starts_on, ends_on, total_budget, budget_structure, created_at, updated_at)
          values (${organisation.id}, ${person.id}, ${`PL-${3100 + index * 13}`}, 'agency', ${day(endsIn - 729)}, ${day(endsIn - 365)}, ${(budget * 0.88).toFixed(2)}, ${tx.json([])}, ${earlier}, ${earlier})`;
        added.plans++;
      }
      added.plans++;
    }

    // A sample participant who has had plans for years was not "created" yesterday: keep the record's start ahead of its first plan.
    await tx`update participants p set created_at = first.created_at - interval '21 days'
      from (select participant_id, min(created_at) as created_at from participant_plans where organisation_id=${organisation.id} group by participant_id) first
      where p.id = first.participant_id and p.organisation_id=${organisation.id} and p.created_at > first.created_at`;

    const relatives = [["Karen", "Parent"], ["David", "Parent"], ["Priya", "Sibling"], ["Michael", "Partner"], ["Helen", "Guardian"]] as const;
    const professionals = [["Dr Anita Rao", "GP"], ["Tom Nguyen", "Support coordinator"], ["Sarah Bennett", "Plan manager"], ["Jo Martin", "Occupational therapist"]] as const;
    const withContacts = new Set((await tx`select distinct participant_id from participant_representatives where organisation_id=${organisation.id}`).map((row) => row.participant_id));
    for (const [index, person] of active.entries()) {
      if (withContacts.has(person.id)) continue;
      const [given, relationship] = relatives[index % relatives.length]!;
      const created = new Date(Date.now() - (200 + index * 9) * 86_400_000);
      await tx`insert into participant_representatives (organisation_id, participant_id, name, relationship, email, phone, is_primary, created_at, updated_at)
        values (${organisation.id}, ${person.id}, ${`${given} ${person.last_name}`}, ${relationship}, ${`${given}.${person.last_name}`.toLowerCase() + "@example.com"}, ${`0421 ${String(300 + index * 7).padStart(3, "0")} ${String(210 + index * 31).padStart(3, "0")}`}, true, ${created}, ${created})`;
      added.contacts++;
      if (index % 3 !== 2) {
        const [name, role] = professionals[index % professionals.length]!;
        await tx`insert into participant_representatives (organisation_id, participant_id, name, relationship, email, phone, is_primary, created_at, updated_at)
          values (${organisation.id}, ${person.id}, ${name}, ${role}, ${name.replace(/^Dr /, "").replace(/\s+/g, ".").toLowerCase() + "@example.com"}, ${`02 9${String(100 + index * 3).padStart(3, "0")} ${String(4000 + index * 111).padStart(4, "0")}`}, false, ${created}, ${created})`;
        added.contacts++;
      }
    }

    if (staff[0]) {
      const withAgreements = new Set((await tx`select distinct participant_id from service_agreements where organisation_id=${organisation.id}`).map((row) => row.participant_id));
      for (const [index, person] of active.entries()) {
        if (withAgreements.has(person.id) || index % 4 === 3) continue;
        const [plan] = await tx`select id, starts_on, ends_on, created_at, to_char(starts_on, 'YYYY') as year from participant_plans where organisation_id=${organisation.id} and participant_id=${person.id} order by ends_on desc limit 1`;
        if (!plan) continue;
        const [primary] = await tx`select name from participant_representatives where organisation_id=${organisation.id} and participant_id=${person.id} and is_primary limit 1`;
        const created = new Date(new Date(plan.created_at as string).getTime() + 3 * 86_400_000);
        const status = index % 6 === 4 ? "sent" : "active";
        await tx`insert into service_agreements (organisation_id, participant_id, plan_id, version, status, starts_on, ends_on, signed_at, signed_by_name, created_by, created_at, updated_at)
          values (${organisation.id}, ${person.id}, ${plan.id}, ${`${plan.year}.1`}, ${status}, ${plan.starts_on}, ${plan.ends_on}, ${status === "active" ? new Date(created.getTime() + 4 * 86_400_000) : null}, ${status === "active" ? primary?.name ?? `${person.first_name} ${person.last_name}` : null}, ${staff[0].id}, ${created}, ${created})`;
        added.agreements++;
      }

      const [notesTable] = await tx`select to_regclass('public.participant_notes') as name`;
      if (notesTable?.name) {
        const samples: Array<[string, string]> = [
          ["support", "Reviewed the weekly routine. Prefers morning supports and a consistent worker where possible."],
          ["family", "Spoke with the primary contact about the upcoming plan review. They would like more community access hours."],
          ["health", "Attended the GP review. No change to medication; next appointment booked in six weeks."],
          ["general", "Confirmed contact details and communication preferences are up to date."],
          ["support", "Goal progress: travelled independently to the community centre with a worker shadowing."],
          ["incident", "Minor fall at home during a morning visit. No injury; incident report lodged and family informed."],
        ];
        const withNotes = new Set((await tx`select distinct participant_id from participant_notes where organisation_id=${organisation.id}`).map((row) => row.participant_id));
        for (const [index, person] of active.entries()) {
          if (withNotes.has(person.id) || index % 3 === 2) continue;
          for (let offset = 0; offset < 1 + (index % 3); offset++) {
            const [category, body] = samples[(index + offset * 2) % samples.length]!;
            await tx`insert into participant_notes (organisation_id, participant_id, author_user_id, category, body, created_at)
              values (${organisation.id}, ${person.id}, ${staff[(index + offset) % staff.length]!.id}, ${category}, ${body}, ${new Date(Date.now() - (2 + index + offset * 9) * 86_400_000 - index * 3_600_000)})`;
            added.notes++;
          }
        }
      }
    }
    const [primaries] = await tx`select count(*)::int as count from (select participant_id from participant_representatives where organisation_id=${organisation.id} and is_primary group by participant_id having count(*) > 1) duplicated`;
    if ((primaries?.count ?? 0) > 0) throw new Error("A participant would have two primary contacts; nothing was changed");

    return `${organisation.name}: ${completed.length} past shifts completed, ${unfilled.length} unfilled shifts closed, ${underway.length} marked in progress, ${cancelled + 0} cancellations added. `
      + `Participant records: ${added.details} given a date of birth or phone, ${added.alerts} given alerts, ${added.plans} plans, ${added.contacts} contacts, ${added.agreements} agreements, ${added.notes} notes added.`;
  });
  process.stdout.write(`${summary}\n`);
} finally {
  await sql.end();
}
