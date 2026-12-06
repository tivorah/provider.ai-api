/**
 * Grow a sample-seeded organisation: more support workers (each able to sign in), more participants,
 * and five weeks of shifts for them (two back, three ahead) that never double-book anyone.
 * Also gives the new workers their checks (some current, some expiring, a few missing or expired), birthdays,
 * start dates and review dates, so the dashboard's team widgets have real variety.
 *
 *   SEED_ORGANISATION_SLUG=<slug> [SEED_TARGET=<host>/<database>] [SEED_WORKER_PASSWORD=<12+ chars>] npm run db:seed:grow
 *
 * New workers sign in with SEED_WORKER_PASSWORD; without it a password is made up and printed once.
 * Safe to run again: people already on file (same name or email) are skipped, and shifts are only made for
 * the people this run adds. One transaction. Refuses NODE_ENV=production. All people are fictional.
 */
import { hash } from "@node-rs/argon2";
import { randomBytes } from "node:crypto";
import { credentialNames } from "../dashboard/store.js";
import { createDatabaseClient } from "./connection.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const target = new URL(databaseUrl);
const local = ["localhost", "127.0.0.1", "::1"].includes(target.hostname);
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production");
if (!local && process.env.SEED_TARGET !== `${target.hostname}${target.pathname}`) throw new Error(`Remote seeding requires SEED_TARGET=${target.hostname}${target.pathname}`);
const slug = process.env.SEED_ORGANISATION_SLUG;
if (!slug) throw new Error("SEED_ORGANISATION_SLUG is required");
const suppliedPassword = process.env.SEED_WORKER_PASSWORD;
if (suppliedPassword && suppliedPassword.length < 12) throw new Error("SEED_WORKER_PASSWORD must be at least 12 characters");
const password = suppliedPassword ?? `Harbour-${randomBytes(6).toString("base64url")}-26`;

type Worker = [first: string, last: string, title: string, type: string, suburb: string];
const workers: Worker[] = [
  ["Olivia", "Chen", "Disability Support Worker", "Casual", "Parramatta"],
  ["Ethan", "Patel", "Disability Support Worker", "Permanent part-time", "Harris Park"],
  ["Charlotte", "Nguyen", "Senior Support Worker", "Full-time", "Blacktown"],
  ["James", "O'Brien", "Disability Support Worker", "Casual", "Penrith"],
  ["Sienna", "Rahman", "Community Access Worker", "Casual", "Auburn"],
  ["William", "Tran", "Disability Support Worker", "Full-time", "Cabramatta"],
  ["Isabella", "Fernando", "Disability Support Worker", "Permanent part-time", "Westmead"],
  ["Hudson", "Kaur", "Disability Support Worker", "Casual", "Seven Hills"],
  ["Matilda", "Clarke", "Team Leader", "Full-time", "Castle Hill"],
  ["Kai", "Tupou", "Disability Support Worker", "Casual", "Mount Druitt"],
  ["Layla", "Haddad", "Community Access Worker", "Permanent part-time", "Granville"],
  ["Samuel", "Mensah", "Disability Support Worker", "Casual", "Liverpool"],
  ["Ivy", "Papadopoulos", "Disability Support Worker", "Permanent part-time", "Ryde"],
  ["Noah", "Ahmadi", "Disability Support Worker", "Casual", "Merrylands"],
  ["Georgia", "Walsh", "Senior Support Worker", "Full-time", "Hornsby"],
  ["Arjun", "Singh", "Disability Support Worker", "Casual", "Rouse Hill"],
];

type Client = [first: string, last: string, suburb: string, status: "active" | "intake"];
const clients: Client[] = [
  ["Aaliyah", "Thompson", "Parramatta", "active"], ["Benjamin", "Russo", "Baulkham Hills", "active"], ["Eleanor", "Kim", "Epping", "active"],
  ["Felix", "Morgan", "Penrith", "active"], ["Hazel", "Ibrahim", "Lakemba", "active"], ["Jasper", "Lowe", "Kellyville", "active"],
  ["Lily", "Douglas", "Wentworthville", "active"], ["Max", "Pereira", "Fairfield", "active"], ["Nina", "Sato", "Chatswood", "active"],
  ["Oscar", "Bennett", "Campbelltown", "active"], ["Poppy", "Costa", "Bankstown", "active"], ["Rory", "Afolabi", "Blacktown", "active"],
  ["Scarlett", "Jovanovic", "Liverpool", "active"], ["Theo", "Murray", "Ryde", "active"], ["Violet", "Ong", "Strathfield", "active"],
  ["Xavier", "Daly", "Quakers Hill", "active"], ["Willow", "Abdi", "Granville", "intake"], ["Zachary", "Lam", "Hurstville", "intake"],
];

const services = ["Daily activities", "Community access", "Social participation", "Capacity building", "Personal care", "Transport to appointments", "Skill building", "Group outing"];
const credentialPlan = ["ndis_worker_screening", "ndis_orientation", "first_aid", "cpr", "police_check", "drivers_licence"] as const;
const DAY = 86_400_000;
const isoDate = (date: Date) => date.toISOString().slice(0, 10);
/** The same small number for the same inputs, so the plan is stable. */
const pick = (...parts: number[]) => { let value = 2166136261; for (const part of parts) { value ^= part + 0x9e3779b9; value = Math.imul(value, 16777619) >>> 0; } return value; };

const sql = createDatabaseClient(databaseUrl, 1);
try {
  const passwordHash = await hash(password, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
  const summary = await sql.begin(async (tx) => {
    const [organisation] = await tx`select id, name from organisations where slug=${slug}`;
    if (!organisation) throw new Error(`No organisation with slug "${slug}"`);
    const [owner] = await tx`select user_id from memberships where organisation_id=${organisation.id} order by (role='owner') desc, created_at asc limit 1`;
    if (!owner) throw new Error("Organisation has no members to attribute records to");
    const domain = slug.replace(/-/g, "") + ".com.au";
    const hasColumn = async (table: string, column: string) => (await tx`select 1 from information_schema.columns where table_name=${table} and column_name=${column}`).length > 0;
    const [employeeDob, employeeReview, credentialsTable] = await Promise.all([hasColumn("employees", "date_of_birth"), hasColumn("employees", "next_review_on"), hasColumn("worker_credentials", "kind")]);
    const today = new Date(); today.setHours(0, 0, 0, 0);

    // Workers, each with a sign-in (support worker role; the team leader is a roster coordinator).
    const addedWorkers: Array<{ id: string; first: string }> = [];
    for (const [index, [first, last, title, type]] of workers.entries()) {
      const email = `${first}.${last}`.toLowerCase().replace(/[^a-z.]/g, "") + `@${domain}`;
      const [exists] = await tx`select id from employees where organisation_id=${organisation.id} and (lower(email)=${email} or (lower(first_name)=lower(${first}) and lower(last_name)=lower(${last})))`;
      if (exists) continue;
      const started = new Date(today.getTime() - (60 + pick(index, 1) % 1400) * DAY);
      if (index % 5 === 2) started.setTime(today.getTime() - (365 * (1 + (index % 3)) - 3 - (index % 20)) * DAY); // anniversaries in the next few weeks
      const [employee] = await tx`insert into employees (organisation_id, first_name, last_name, email, phone, job_title, employment_type, status, start_date)
        values (${organisation.id}, ${first}, ${last}, ${email}, ${`04${String(10_000_000 + pick(index, 2) % 89_999_999).padStart(8, "0")}`}, ${title}, ${type}, ${index === workers.length - 1 ? "onboarding" : "active"}, ${started}) returning id`;
      addedWorkers.push({ id: employee!.id, first });
      if (employeeDob) {
        const born = new Date(today); born.setFullYear(today.getFullYear() - (21 + pick(index, 3) % 35));
        born.setDate(born.getDate() + (index % 4 === 0 ? 3 + index : 20 + pick(index, 4) % 300)); // a few birthdays soon
        await tx`update employees set date_of_birth=${isoDate(born)} where id=${employee!.id}`;
      }
      if (employeeReview) await tx`update employees set next_review_on=${isoDate(new Date(today.getTime() + ((index % 6) * 9 - 7) * DAY))} where id=${employee!.id}`;
      if (credentialsTable) {
        for (const [slot, kind] of credentialPlan.entries()) {
          const roll = pick(index, slot, 5) % 10;
          if (roll === 0 && slot < 4) continue; // missing: shows on the compliance widget
          const days = roll === 1 ? -(5 + slot * 3) : roll <= 3 ? 7 + ((index + slot) % 50) : 120 + pick(index, slot) % 900; // expired, expiring, current
          const expires = kind === "ndis_orientation" ? null : isoDate(new Date(today.getTime() + days * DAY));
          await tx`insert into worker_credentials (organisation_id, employee_id, kind, label, reference, issued_on, expires_on)
            values (${organisation.id}, ${employee!.id}, ${kind}, ${credentialNames[kind]}, ${`REF-${(pick(index, slot, 6) % 900000 + 100000)}`}, ${isoDate(new Date(today.getTime() - (200 + slot * 40) * DAY))}, ${expires})`;
        }
      }
      const [user] = await tx`insert into users (email, first_name, last_name, password_hash, is_active) values (${email}, ${first}, ${last}, ${passwordHash}, true)
        on conflict (email) do update set updated_at=now() returning id, created_at, updated_at`;
      await tx`insert into memberships (organisation_id, user_id, role) values (${organisation.id}, ${user!.id}, ${title === "Team Leader" ? "roster_coordinator" : "support_worker"}::role) on conflict (organisation_id, user_id) do nothing`;
      await tx`insert into auth_users (id, name, email, created_at, updated_at) values (${user!.id}, ${`${first} ${last}`}, ${email}, ${user!.created_at}, ${user!.updated_at}) on conflict (id) do nothing`;
      await tx`insert into auth_accounts (account_id, provider_id, user_id, password) values (${user!.id}, 'credential', ${user!.id}, ${passwordHash}) on conflict (provider_id, account_id) do nothing`;
    }

    // Participants.
    const addedClients: Array<{ id: string; suburb: string; active: boolean }> = [];
    for (const [index, [first, last, suburb, status]] of clients.entries()) {
      const [exists] = await tx`select id from participants where organisation_id=${organisation.id} and lower(first_name)=lower(${first}) and lower(last_name)=lower(${last})`;
      if (exists) continue;
      let ndis = 0;
      for (let attempt = 0; attempt < 20; attempt++) {
        const candidate = 430_000_000 + pick(index, attempt, 7) % 9_999_999;
        if (!(await tx`select 1 from participants where organisation_id=${organisation.id} and ndis_number=${String(candidate)}`).length) { ndis = candidate; break; }
      }
      const born = new Date(today); born.setFullYear(today.getFullYear() - (8 + pick(index, 8) % 60)); born.setDate(born.getDate() + pick(index, 9) % 365);
      const [participant] = await tx`insert into participants (organisation_id, first_name, last_name, preferred_name, date_of_birth, ndis_number, email, phone, status, communication_preferences, critical_alerts)
        values (${organisation.id}, ${first}, ${last}, ${first}, ${isoDate(born)}, ${ndis ? String(ndis) : null}, ${`${first}.${last}@participants.example`.toLowerCase()},
          ${`04${String(10_000_000 + pick(index, 10) % 89_999_999).padStart(8, "0")}`}, ${status}, '{"preferred":"phone"}'::jsonb,
          ${index % 6 === 1 ? ["Epilepsy: seizure plan in the record"] : index % 7 === 3 ? ["Anaphylaxis: carries an EpiPen"] : []}) returning id`;
      addedClients.push({ id: participant!.id, suburb, active: status === "active" });
    }

    // Shifts for the new participants, and new workers picking up existing participants too.
    const windowStart = new Date(today.getTime() - 14 * DAY);
    const windowEnd = new Date(today.getTime() + 22 * DAY);
    const team = await tx`select id from employees where organisation_id=${organisation.id} and status='active'`;
    const booked = new Map<string, Array<[number, number]>>();
    for (const row of await tx`select employee_id, starts_at, ends_at from shifts where organisation_id=${organisation.id} and employee_id is not null and status <> 'cancelled' and starts_at < ${windowEnd} and ends_at > ${windowStart}`) {
      const list = booked.get(String(row.employee_id)) ?? [];
      list.push([new Date(row.starts_at as string).getTime(), new Date(row.ends_at as string).getTime()]);
      booked.set(String(row.employee_id), list);
    }
    const hours = new Map<string, number>();
    const free = (id: string, start: number, end: number) => !(booked.get(id) ?? []).some(([from, to]) => start < to && from < end);
    const newIds = new Set(addedWorkers.map((worker) => worker.id));
    const existingClients = (await tx`select id from participants where organisation_id=${organisation.id} and status='active' and not (id = any(${addedClients.map((client) => client.id)}::uuid[]))`).map((row) => ({ id: String(row.id), suburb: "Community", active: true }));
    const rostered = [...addedClients.filter((client) => client.active), ...(addedWorkers.length ? existingClients.slice(0, 8) : [])];
    const now = Date.now();
    const slots = [[7, 3], [8.5, 2], [9, 3], [10, 4], [12, 3], [13.5, 2.5], [15, 3], [17, 3]] as const;
    let made = 0, open = 0, drafts = 0, cancelled = 0;
    for (const [clientIndex, client] of rostered.entries()) {
      const isNew = clientIndex < addedClients.length;
      for (let offset = -14; offset <= 21; offset++) {
        const roll = pick(clientIndex, offset + 100);
        if (roll % 10 >= (isNew ? 4 : 2)) continue; // new participants: about 4 days in 10; existing: 2 in 10
        const [hour, length] = slots[roll % slots.length]!;
        const startsAt = new Date(today.getTime() + offset * DAY); startsAt.setHours(Math.floor(hour), (hour % 1) * 60, 0, 0);
        const endsAt = new Date(startsAt.getTime() + length * 3_600_000);
        const ended = endsAt.getTime() <= now, underway = startsAt.getTime() <= now && now < endsAt.getTime(), upcoming = startsAt.getTime() > now;
        const isCancelled = ended ? roll % 13 === 4 : upcoming && roll % 29 === 9;
        const isOpen = upcoming && !isCancelled && offset >= 1 && roll % 8 === 3;
        const isDraft = upcoming && !isCancelled && !isOpen && offset >= 7 && roll % 6 === 1;
        // Prefer the new workers, then whoever has the fewest hours, among those free for the whole shift.
        const worker = isOpen ? undefined : team.map((row) => String(row.id)).filter((id) => free(id, startsAt.getTime(), endsAt.getTime()))
          .sort((a, b) => Number(newIds.has(b)) - Number(newIds.has(a)) || (hours.get(a) ?? 0) - (hours.get(b) ?? 0))[0];
        const status = isCancelled ? "cancelled" : ended && worker ? "completed" : underway && worker ? "in_progress" : isDraft ? "draft" : "published";
        const service = services[roll % services.length]!;
        const attended = status === "completed" || status === "in_progress";
        await tx`insert into shifts (organisation_id, participant_id, employee_id, starts_at, ends_at, status, location, notes, created_by, completion_note, clocked_in_at, clocked_out_at)
          values (${organisation.id}, ${client.id}, ${worker ?? null}, ${startsAt}, ${endsAt}, ${status}, ${client.suburb}, ${isCancelled ? `${service}. Cancelled by participant (short notice).` : service}, ${owner.user_id},
            ${status === "completed" ? `${service} delivered as planned. Participant engaged well; no incidents.` : null},
            ${attended ? new Date(startsAt.getTime() + ((roll % 7) - 3) * 60_000) : null}, ${status === "completed" ? new Date(endsAt.getTime() + ((roll % 5) - 1) * 60_000) : null})`;
        made++;
        if (isCancelled) { cancelled++; continue; }
        if (!worker) { open++; continue; }
        if (isDraft) drafts++;
        booked.set(worker, [...(booked.get(worker) ?? []), [startsAt.getTime(), endsAt.getTime()]]);
        hours.set(worker, (hours.get(worker) ?? 0) + length);
      }
    }

    await tx`insert into audit_events (organisation_id, actor_user_id, action, entity_type, entity_id, metadata)
      values (${organisation.id}, ${owner.user_id}, 'workspace.sample-data-grown', 'organisation', ${organisation.id}, ${tx.json({ workers: addedWorkers.length, participants: addedClients.length, shifts: made })})`;
    return { organisation: organisation.name as string, workers: addedWorkers.length, participants: addedClients.length, made, open, drafts, cancelled, domain };
  });
  process.stdout.write(`Grew ${summary.organisation}: ${summary.workers} new workers, ${summary.participants} new participants, ${summary.made} shifts (${summary.open} open, ${summary.drafts} drafts, ${summary.cancelled} cancelled).\n`);
  if (summary.workers) process.stdout.write(`New workers sign in as first.last@${summary.domain} with password: ${suppliedPassword ? "(the SEED_WORKER_PASSWORD you set)" : password}\n`);
} finally {
  await sql.end();
}
