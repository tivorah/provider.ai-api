/**
 * Populate an EXISTING organisation with realistic sample operations data so the
 * roster board, accounting workspace and dashboard have something to show.
 *
 *   SEED_BUSINESS_DATA=true SEED_ORGANISATION_SLUG=<your-org-slug> npm run db:seed:business
 *
 * Safety:
 *  - Refuses NODE_ENV=production.
 *  - A non-local DATABASE_URL also needs SEED_TARGET=<host>/<database> (same rule as db:seed).
 *  - Runs once per organisation (marker audit event); set SEED_FORCE=true to add another batch.
 *  - Everything runs in one transaction: it either all lands or nothing does.
 * All people, emails and NDIS numbers are fictional (emails use the reserved .example domain).
 */
import { createDatabaseClient } from "./connection.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const target = new URL(databaseUrl);
const local = ["localhost", "127.0.0.1", "::1"].includes(target.hostname);
if (process.env.NODE_ENV === "production") throw new Error("Refusing to seed sample data with NODE_ENV=production");
if (!local && process.env.SEED_TARGET !== `${target.hostname}${target.pathname}`) throw new Error(`Remote seeding requires SEED_TARGET=${target.hostname}${target.pathname}`);
if (process.env.SEED_BUSINESS_DATA !== "true") throw new Error("Set SEED_BUSINESS_DATA=true to add sample business data");
const slug = process.env.SEED_ORGANISATION_SLUG;
if (!slug) throw new Error("SEED_ORGANISATION_SLUG is required (the organisation's slug, e.g. harbour-care)");
const force = process.env.SEED_FORCE === "true";
const MARKER = "workspace.sample-data-seeded";

const workers: Array<[string, string, string, string, "active" | "onboarding"]> = [
  ["Ava", "Williams", "Senior Support Worker", "Permanent part-time", "active"],
  ["Jack", "Harris", "Disability Support Worker", "Full-time", "active"],
  ["Amelia", "Taylor", "Disability Support Worker", "Casual", "active"],
  ["Liam", "Smith", "Disability Support Worker", "Casual", "active"],
  ["Zoe", "King", "Support Coordinator", "Full-time", "active"],
  ["Mateo", "Rossi", "Disability Support Worker", "Permanent part-time", "active"],
  ["Priya", "Sharma", "Community Access Worker", "Casual", "active"],
  ["Oliver", "Moore", "Disability Support Worker", "Permanent part-time", "onboarding"],
];

const clients: Array<[string, string, "active" | "intake", string]> = [
  ["Ethan", "Carter", "active", "Parramatta"], ["Grace", "Martin", "active", "Ryde"], ["Lucas", "Brown", "active", "Penrith"],
  ["Isla", "Wilson", "active", "Liverpool"], ["Noah", "Nguyen", "active", "Blacktown"], ["Chloe", "Evans", "active", "Castle Hill"],
  ["Jacob", "Walker", "active", "Campbelltown"], ["Mia", "Robinson", "active", "Bankstown"], ["Harper", "Lee", "active", "Strathfield"],
  ["Leo", "Kelly", "active", "Hornsby"], ["Ruby", "Hughes", "intake", "Auburn"], ["Archie", "Wright", "intake", "Fairfield"],
];

const services = ["Daily activities", "Community access", "Social participation", "Capacity building", "Personal care", "Transport to appointments"];
const payers: Array<[string, string]> = [["NDIA", "ndia_managed"], ["Bright Plan Management", "plan_managed"], ["Self managed", "self_managed"]];
const NDIS_HOURLY = 67.56; // indicative weekday daytime rate
const AWARD_HOURLY = 38.5; // indicative SCHADS level 2 casual-loaded base
const isoDate = (date: Date) => date.toISOString().slice(0, 10);
const round = (value: number) => Math.round(value * 100) / 100;

const sql = createDatabaseClient(databaseUrl, 1);
try {
  const summary = await sql.begin(async (tx) => {
    const [organisation] = await tx`select id, name from organisations where slug=${slug}`;
    if (!organisation) throw new Error(`No organisation with slug "${slug}"`);
    const [already] = await tx`select id from audit_events where organisation_id=${organisation.id} and action=${MARKER} limit 1`;
    if (already && !force) return `Sample data already added to ${organisation.name}; set SEED_FORCE=true to add another batch.`;
    const [owner] = await tx`select user_id from memberships where organisation_id=${organisation.id} order by (role='owner') desc, created_at asc limit 1`;
    if (!owner) throw new Error("Organisation has no members to attribute records to");
    const batch = Date.now().toString(36).slice(-4);

    // Team
    for (const [first, last, title, type, status] of workers) {
      const email = `${first}.${last}@${slug}.example`.toLowerCase();
      // Skip anyone already on file under the same name, so re-seeding never duplicates people.
      await tx`insert into employees (organisation_id, first_name, last_name, email, job_title, employment_type, status)
        select ${organisation.id}, ${first}, ${last}, ${email}, ${title}, ${type}, ${status}
        where not exists (select 1 from employees where organisation_id=${organisation.id} and lower(first_name)=lower(${first}) and lower(last_name)=lower(${last}))
        on conflict (organisation_id, email) do nothing`;
    }
    const team = await tx`select id, first_name, last_name from employees where organisation_id=${organisation.id} and status='active' order by first_name, last_name`;

    // Participants
    for (const [index, [first, last, status]] of clients.entries()) {
      const ndis = `43${String(1000000 + index * 7919 + (force ? Number.parseInt(batch, 36) % 9000 : 0)).padStart(7, "0")}`;
      await tx`insert into participants (organisation_id, first_name, last_name, preferred_name, ndis_number, email, status, communication_preferences, critical_alerts)
        select ${organisation.id}, ${first}, ${last}, ${first}, ${ndis}, ${`${first}.${last}@participants.example`.toLowerCase()}, ${status}, '{}', ARRAY[]::text[]
        where not exists (select 1 from participants where organisation_id=${organisation.id} and lower(first_name)=lower(${first}) and lower(last_name)=lower(${last}))
        on conflict (organisation_id, ndis_number) do nothing`;
    }
    const people = await tx`select id, first_name, last_name from participants where organisation_id=${organisation.id} and status='active' order by first_name, last_name`;
    if (!team.length || !people.length) throw new Error("No active employees or participants to roster");

    // Shifts: 7 days back to 14 days ahead, with the statuses a real roster accumulates.
    //  - ended, worker attended  -> completed (clock times a few minutes either side of the plan)
    //  - ended, cancelled        -> cancelled, with the reason in the notes (about 1 in 11 past shifts)
    //  - under way right now     -> in_progress
    //  - upcoming                -> published; a few open (no worker yet), a few drafts, the odd cancellation
    // A shift is only ever "completed" when it has already ended, and no worker is double-booked.
    const now = new Date();
    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    const slots = [[7, 3], [9, 3], [11.5, 2.5], [13, 4], [15.5, 2.5]] as const;
    const cancellations = ["Cancelled by participant (short notice).", "Participant unwell; visit rescheduled.", "Worker called in sick; no replacement available.", "Cancelled by family; participant away."];
    const completedHours = new Map<string, number>(); // employee id -> hours worked in the pay period
    const billable = new Map<string, { hours: number; first: Date; last: Date }>(); // participant id -> delivered support
    const booked = new Map<string, Array<[number, number]>>(); // employee id -> [start, end] ms
    const weekHours = new Map<string, number>(); // `${employee}:${week}` -> hours
    const free = (employeeId: string, start: number, end: number) => !(booked.get(employeeId) ?? []).some(([from, to]) => start < to && from < end);
    let shiftCount = 0; let cursor = 0; let cancelledCount = 0;
    for (let offset = -7; offset <= 14; offset++) {
      const day = new Date(startOfToday); day.setDate(day.getDate() + offset);
      const weekend = day.getDay() === 0 || day.getDay() === 6;
      const perDay = weekend ? 2 : 5;
      const week = Math.floor((offset + 700) / 7);
      for (let slot = 0; slot < perDay; slot++) {
        const index = cursor + slot;
        const [hour, length] = slots[(slot + offset + 21) % slots.length]!;
        const participant = people[index % people.length]!;
        const startsAt = new Date(day); startsAt.setHours(Math.floor(hour), (hour % 1) * 60, 0, 0);
        const endsAt = new Date(startsAt.getTime() + length * 3_600_000);
        const ended = endsAt <= now;
        const underway = startsAt <= now && now < endsAt;
        const upcoming = startsAt > now;
        const cancelled = ended ? index % 11 === 5 : upcoming && index % 23 === 7;
        const open = upcoming && !cancelled && offset >= 1 && index % 9 === 0;
        const draft = upcoming && !cancelled && !open && offset >= 8 && index % 7 === 0;
        // Fewest hours that week among workers who are free for the whole shift.
        const worker = open ? undefined : [...team].filter((member) => free(member.id, startsAt.getTime(), endsAt.getTime()))
          .sort((a, b) => (weekHours.get(`${a.id}:${week}`) ?? 0) - (weekHours.get(`${b.id}:${week}`) ?? 0))[0];
        const status = cancelled ? "cancelled" : ended && worker ? "completed" : underway && worker ? "in_progress" : draft ? "draft" : "published";
        const service = services[index % services.length]!;
        const attended = status === "completed" || status === "in_progress";
        const clockIn = attended ? new Date(startsAt.getTime() + ((index % 7) - 3) * 60_000) : null;
        const clockOut = status === "completed" ? new Date(endsAt.getTime() + ((index % 5) - 1) * 60_000) : null;
        const notes = cancelled ? `${service}. ${cancellations[cancelledCount % cancellations.length]}` : service;
        await tx`insert into shifts (organisation_id, participant_id, employee_id, starts_at, ends_at, status, location, notes, created_by, completion_note, clocked_in_at, clocked_out_at)
          values (${organisation.id}, ${participant.id}, ${worker?.id ?? null}, ${startsAt}, ${endsAt}, ${status}, ${clients.find(([f, l]) => f === participant.first_name && l === participant.last_name)?.[3] ?? "Community"}, ${notes},
            ${owner.user_id}, ${status === "completed" ? `${service} delivered as planned. Participant engaged well; no incidents.` : null}, ${clockIn}, ${clockOut})`;
        shiftCount++;
        if (cancelled) { cancelledCount++; continue; }
        if (worker) {
          booked.set(worker.id, [...(booked.get(worker.id) ?? []), [startsAt.getTime(), endsAt.getTime()]]);
          weekHours.set(`${worker.id}:${week}`, (weekHours.get(`${worker.id}:${week}`) ?? 0) + length);
        }
        if (status === "completed" && worker) {
          completedHours.set(worker.id, (completedHours.get(worker.id) ?? 0) + length);
          const entry = billable.get(participant.id) ?? { hours: 0, first: startsAt, last: startsAt };
          entry.hours += length; if (startsAt < entry.first) entry.first = startsAt; if (startsAt > entry.last) entry.last = startsAt;
          billable.set(participant.id, entry);
        }
      }
      cursor += perDay;
    }

    // Pay period for the last fortnight + payroll lines from completed hours.
    const periodEnd = new Date(startOfToday); periodEnd.setDate(periodEnd.getDate() - 1);
    const periodStart = new Date(periodEnd); periodStart.setDate(periodStart.getDate() - 13);
    const payDate = new Date(startOfToday); payDate.setDate(payDate.getDate() + 3);
    const [period] = await tx`insert into pay_periods (organisation_id, period_start, period_end, payment_date, status)
      values (${organisation.id}, ${isoDate(periodStart)}, ${isoDate(periodEnd)}, ${isoDate(payDate)}, 'review')
      on conflict (organisation_id, period_start, period_end) do update set payment_date=excluded.payment_date returning id`;
    let payrollCount = 0;
    for (const worker of team) {
      const ordinary = round(completedHours.get(worker.id) ?? 0);
      if (!ordinary) continue;
      const penalty = round(ordinary * 0.12); const allowances = round(ordinary * 0.9);
      const gross = round(ordinary * AWARD_HOURLY + penalty * AWARD_HOURLY * 0.5 + allowances);
      const tax = round(gross * 0.19); const superannuation = round(gross * 0.12); const net = round(gross - tax);
      await tx`insert into payroll_lines (organisation_id, pay_period_id, employee_id, classification, ordinary_hours, overtime_hours, penalty_hours, allowances, reimbursements, gross_pay, tax, superannuation, deductions, net_pay, leave_hours, status, source)
        values (${organisation.id}, ${period!.id}, ${worker.id}, 'SCHADS Award Level 2.1', ${ordinary}, 0, ${penalty}, ${allowances}, 0, ${gross}, ${tax}, ${superannuation}, 0, ${net}, 0, 'review', '{"basis":"completed shifts","award":"SCHADS","sample":true}'::jsonb)
        on conflict (pay_period_id, employee_id) do update set ordinary_hours=excluded.ordinary_hours, penalty_hours=excluded.penalty_hours, allowances=excluded.allowances, gross_pay=excluded.gross_pay, tax=excluded.tax, superannuation=excluded.superannuation, net_pay=excluded.net_pay, updated_at=now()`;
      payrollCount++;
    }

    // Invoices for delivered support: a mix of paid, approved and draft.
    let invoiceCount = 0;
    for (const [index, participant] of people.entries()) {
      const delivered = billable.get(participant.id);
      if (!delivered) continue;
      const amount = round(delivered.hours * NDIS_HOURLY);
      const [payerName, payerType] = payers[index % payers.length]!;
      const status = index % 4 === 0 ? "paid" : index % 4 === 3 ? "draft" : "approved";
      const due = new Date(delivered.last); due.setDate(due.getDate() + 14);
      const reference = `INV-${new Date().getFullYear()}-${batch.toUpperCase()}-${String(index + 1).padStart(3, "0")}`;
      const [invoice] = await tx`insert into invoices (organisation_id, reference, participant_id, payer_name, payer_type, service_period_start, service_period_end, subtotal, tax, total, status, due_date)
        values (${organisation.id}, ${reference}, ${participant.id}, ${payerName}, ${payerType}, ${isoDate(delivered.first)}, ${isoDate(delivered.last)}, ${amount}, 0, ${amount}, ${status}, ${isoDate(due)})
        on conflict (organisation_id, reference) do nothing returning id`;
      if (!invoice) continue;
      await tx`insert into invoice_lines (invoice_id, support_item_number, description, service_date, quantity, unit_amount, line_total, evidence)
        values (${invoice.id}, '04_104_0125_6_1', 'Assistance with social, economic and community participation', ${isoDate(delivered.last)}, ${round(delivered.hours)}, ${NDIS_HOURLY}, ${amount}, '{"shiftApproved":true,"caseNoteComplete":true,"serviceAgreementValid":true,"sample":true}'::jsonb)`;
      invoiceCount++;
    }

    // Recruitment pipeline
    const jobRows: Array<[string, string, string, string]> = [
      ["Disability Support Worker", "Western Sydney, NSW", "Casual", "Support participants with daily living and community access across Western Sydney."],
      ["Senior Support Worker", "Parramatta, NSW", "Permanent part-time", "Lead complex-support shifts and mentor newer team members."],
      ["Support Coordinator", "Sydney, NSW", "Full-time", "Coordinate supports and build participant capacity across a caseload."],
    ];
    const jobIds: string[] = [];
    for (const [title, location, type, description] of jobRows) {
      const [job] = await tx`insert into jobs (organisation_id, title, location, employment_type, description, status, channels, created_by)
        values (${organisation.id}, ${title}, ${location}, ${type}, ${description}, 'open', ARRAY['SEEK','Provider careers page','VivaWorkbench job board']::text[], ${owner.user_id}) returning id`;
      jobIds.push(job!.id);
    }
    const candidateRows: Array<[string, string, string, number, string, string]> = [
      ["Sophie", "Nguyen", "applied", 82, "LinkedIn", "Sydney, NSW"], ["Noah", "Wilson", "applied", 79, "SEEK", "Penrith, NSW"],
      ["Lachlan", "Reid", "screening", 88, "Referral", "Blacktown, NSW"], ["Hannah", "Scott", "screening", 74, "SEEK", "Ryde, NSW"],
      ["Mia", "Thompson", "interview", 94, "SEEK", "Parramatta, NSW"], ["Daniel", "Okoro", "interview", 86, "Direct", "Liverpool, NSW"],
      ["Amara", "Okafor", "offer", 91, "Direct", "Liverpool, NSW"], ["Ella", "Murphy", "rejected", 58, "SEEK", "Hornsby, NSW"],
    ];
    for (const [index, [first, last, stage, score, source, location]] of candidateRows.entries()) {
      await tx`insert into candidates (organisation_id, job_id, first_name, last_name, email, location, stage, score, source)
        values (${organisation.id}, ${jobIds[index % jobIds.length]!}, ${first}, ${last}, ${`${first}.${last}.${batch}@candidates.example`.toLowerCase()}, ${location}, ${stage}, ${score}, ${source})`;
    }

    await tx`insert into audit_events (organisation_id, actor_user_id, action, entity_type, entity_id, metadata)
      values (${organisation.id}, ${owner.user_id}, ${MARKER}, 'organisation', ${organisation.id}, ${sql.json({ batch, shifts: shiftCount, cancelled: cancelledCount, invoices: invoiceCount, payroll: payrollCount })})`;
    return `Added sample data to ${organisation.name}: ${team.length} active staff, ${people.length} active participants, ${shiftCount} shifts (${cancelledCount} cancelled), ${payrollCount} payroll lines, ${invoiceCount} invoices, ${jobRows.length} jobs, ${candidateRows.length} candidates.`;
  });
  process.stdout.write(`${summary}\n`);
} finally {
  await sql.end();
}
