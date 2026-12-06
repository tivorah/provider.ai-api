/**
 * Fill every screen of a sample-seeded organisation, so nothing in the workspace is empty:
 *
 *  - six months of past shifts (a growing business: more participants and hours each month), with notes
 *  - finance set-up, support rates, who pays for each participant, pay rates
 *  - travel and expenses on shifts (kilometres, parking, tolls, activities, meals; some with receipts), older ones
 *    paid back and billed, last week's at every stage (waiting, needs a receipt, over Tick's limit, approved, not approved)
 *  - approved timesheets, pay runs, and invoices at every stage (draft, approved, sent, overdue, paid)
 *  - a couple of sample documents on each participant, a resume on each job applicant, apply settings on each job
 *  - pending invitations, import history, shift offers waiting for an answer, something in Trash
 *  - bots switched on in "Suggests" mode with a real first run each (the news bot reads the web if Sage is on)
 *  - incident reports at every stage (new, being looked into, actions under way, closed), some linked to shift notes
 *  - repeating schedules (weekly, fortnightly, overnight, one paused, one ending soon) and the roster they build,
 *    and weekly availability and leave for most workers (a few with gaps, so matching visibly leaves them out)
 *
 * Safe to run again: each part only adds what is missing and never overwrites or removes anything.
 * Invoices, pay runs, timesheets, bot runs, offers and Trash go through the same code the app uses, so they
 * follow the same rules as records a person makes. All people, emails and numbers are fictional samples.
 *
 *   SEED_ORGANISATION_SLUG=<slug> [SEED_TARGET=<host>/<database>] npm run db:seed:fill
 *
 * Only runs on organisations that were sample-seeded. Refuses NODE_ENV=production.
 */
import { createHash, randomBytes } from "node:crypto";
import { assistantConfigured } from "../ai/assistant.js";
import { runBot } from "../bots/run.js";
import { createBotStore, defaultBots } from "../bots/store.js";
import { createClaimStore } from "../claims/store.js";
import { createFinanceStore } from "../finance/store.js";
import { createIncidentStore, type IncidentCategory, type IncidentChange, type IncidentSeverity, type ReportableKind } from "../incidents/store.js";
import { createRepository } from "../repositories/index.js";
import { createRosterStore } from "../roster/store.js";
import { createTrashStore } from "../trash/store.js";
import { createDatabaseClient } from "./connection.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const target = new URL(databaseUrl);
const local = ["localhost", "127.0.0.1", "::1"].includes(target.hostname);
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production");
if (!local && process.env.SEED_TARGET !== `${target.hostname}${target.pathname}`) throw new Error(`Remote seeding requires SEED_TARGET=${target.hostname}${target.pathname}`);
const slug = process.env.SEED_ORGANISATION_SLUG;
if (!slug) throw new Error("SEED_ORGANISATION_SLUG is required");

const DAY = 86_400_000;
const WEEKS_OF_HISTORY = 26;
/** A small number that is always the same for the same inputs, so a second run would plan the same history. */
const pick = (...parts: number[]) => { let value = 2166136261; for (const part of parts) { value ^= part + 0x9e3779b9; value = Math.imul(value, 16777619) >>> 0; } return value; };
const isoDate = (date: Date) => date.toISOString().slice(0, 10);
const addDays = (day: string, count: number) => isoDate(new Date(new Date(`${day}T00:00:00Z`).getTime() + count * DAY));
const said: string[] = [];
const say = (line: string) => { said.push(line); process.stdout.write(`  ${line}\n`); };

/** A one-page PDF with a few lines of text. Enough for a document that opens, clearly marked as a sample. */
function samplePdf(lines: string[]): Buffer {
  const text = lines.map((line, index) => `BT /F1 ${index === 0 ? 16 : 11} Tf 56 ${770 - index * 22} Td (${line.replace(/[\\()]/g, "\\$&")}) Tj ET`).join("\n");
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>", `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}\nendstream`, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => { offsets.push(Buffer.byteLength(body)); body += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const start = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

const noteTemplates: Array<{ body: string; wellbeing: string }> = [
  { body: "{name} was up and ready when I arrived. We made breakfast together and {name} did the toast and tea without prompting. Tidied the kitchen afterwards. Morning medication taken as charted. No concerns to hand over.", wellbeing: "good" },
  { body: "Travelled to the shops by bus. {name} checked the timetable and tapped on without help. Bought everything on the list and paid with their own card. Home on time and in good spirits.", wellbeing: "great" },
  { body: "Quiet shift at home. {name} said they were tired and preferred not to go out, so we did a puzzle and some gardening. Ate a full lunch. Nothing to follow up.", wellbeing: "okay" },
  { body: "Attended the community group for two hours. {name} sat with the same people as last week and stayed for the whole session. Talked about it all the way home.", wellbeing: "great" },
  { body: "Personal care completed with prompting only. {name} chose their own clothes for the day. We then cleaned the bathroom together and put a load of washing on.", wellbeing: "good" },
  { body: "Physio exercises completed: all three sets with a rest between each. {name} said the left knee was a little sore afterwards. Applied the cold pack as per the plan. Please check in on the next shift.", wellbeing: "okay" },
  { body: "Cooked dinner together. {name} chopped the vegetables with the adapted knife and set the table. Ate well and helped wash up. Evening medication taken as charted.", wellbeing: "good" },
  { body: "Went for a walk along the foreshore and stopped for a coffee. {name} ordered and paid by themselves. We talked about goals for the next plan review. A good, settled shift.", wellbeing: "great" },
];
const cancelReasons = ["Cancelled by participant (short notice).", "Participant unwell; visit rescheduled.", "Worker called in sick; no replacement available.", "Participant away for the week."];
const places = ["Participant's home", "Participant's home", "Community access", "Participant's home", "Local shopping centre"];

const sql = createDatabaseClient(databaseUrl, 2);
const repository = createRepository();
const finance = createFinanceStore(databaseUrl);
const claims = createClaimStore(databaseUrl);
const bots = createBotStore(databaseUrl);
const trash = createTrashStore(databaseUrl);
const incidents = createIncidentStore(databaseUrl);
const roster = createRosterStore(databaseUrl);

try {
  const [organisation] = await sql`select id, name, timezone from organisations where slug = ${slug}`;
  if (!organisation) throw new Error(`No organisation with slug "${slug}"`);
  const [seeded] = await sql`select 1 from audit_events where organisation_id = ${organisation.id} and action in ('workspace.seeded', 'workspace.sample-data-seeded') limit 1`;
  if (!seeded) throw new Error(`${organisation.name} was not sample-seeded; refusing to add sample data to a real workspace`);
  const org = organisation.id as string;
  const timeZone = (organisation.timezone as string) ?? "Australia/Sydney";
  const [owner] = await sql`select u.id, u.email from memberships m join users u on u.id = m.user_id where m.organisation_id = ${org} and m.role = 'owner' and m.status = 'active' order by m.created_at limit 1`;
  if (!owner) throw new Error(`${organisation.name} has no active owner to record the sample data against`);
  const ownerId = owner.id as string;
  const [{ today }] = await sql`select to_char(now() at time zone ${timeZone}, 'YYYY-MM-DD') as today` as unknown as [{ today: string }];
  process.stdout.write(`${organisation.name} (${timeZone}), today is ${today}\n`);

  // ── 1. Six months of past shifts ───────────────────────────────────────────
  const participants = await sql`select id, first_name from participants where organisation_id = ${org} and status = 'active' order by created_at, id`;
  const workers = await sql`select id, email from employees where organisation_id = ${org} and status = 'active' order by created_at, id`;
  if (!participants.length || !workers.length) throw new Error("The organisation needs active participants and workers first (run db:seed:business)");
  const [span] = await sql`select to_char(min(starts_at) at time zone ${timeZone}, 'YYYY-MM-DD') as first, count(*) filter (where starts_at < now() - interval '60 days')::int as old from shifts where organisation_id = ${org}`;
  const historyStart = addDays(today, -WEEKS_OF_HISTORY * 7);
  const historyEnd = addDays((span?.first as string) ?? today, -1);
  if ((span?.old ?? 0) >= 60 || historyEnd <= historyStart) say("Shift history: already there, nothing added");
  else {
    const rows: Array<Record<string, string | number | null>> = [];
    for (let day = historyStart; day <= historyEnd; day = addDays(day, 1)) {
      const date = new Date(`${day}T00:00:00Z`);
      const weekday = date.getUTCDay() || 7; // 1 = Monday … 7 = Sunday
      const weeksAgo = Math.floor((new Date(`${today}T00:00:00Z`).getTime() - date.getTime()) / (7 * DAY));
      for (const [index, person] of participants.entries()) {
        // The business grew: the first participants have been here all along, later ones joined as the months went by.
        if (weeksAgo > WEEKS_OF_HISTORY - Math.floor((index * 18) / participants.length)) continue;
        // Two or three weekday visits each, and a Saturday for some.
        const visits = [(index % 5) + 1, ((index + 2) % 5) + 1, ...(index % 3 !== 1 ? [((index + 4) % 5) + 1] : []), ...(index % 4 === 0 ? [6] : [])];
        if (!visits.includes(weekday)) continue;
        const slot = index % 5;
        const minutes = index % 3 === 0 ? 90 : 120;
        const chance = pick(index, weekday, weeksAgo) % 100;
        const status = chance < 6 ? "cancelled" : chance < 9 ? "unfilled" : "completed";
        const worker = workers[(Math.floor(index / 5) + slot * 7 + weekday * 3 + weeksAgo) % workers.length]!;
        rows.push({
          participant_id: person.id as string, employee_id: status === "unfilled" ? null : (worker.id as string), local: `${day} ${String(7 + slot * 2).padStart(2, "0")}:${index % 2 ? "30" : "00"}:00`, minutes,
          status: status === "completed" ? "completed" : "cancelled", location: places[(index + weekday) % places.length]!,
          notes: status === "cancelled" ? cancelReasons[chance % cancelReasons.length]! : status === "unfilled" ? "Unfilled: no worker was available." : "",
          late: status === "completed" ? pick(index, weeksAgo) % 5 : null, over: status === "completed" ? (pick(weekday, index, weeksAgo) % 9) - 3 : null,
        });
      }
    }
    const added: string[] = [];
    for (let start = 0; start < rows.length; start += 500) {
      const inserted = await sql`insert into shifts (organisation_id, participant_id, employee_id, starts_at, ends_at, status, location, notes, clocked_in_at, clocked_out_at, completion_note, created_by, created_at, updated_at)
        select ${org}, r.participant_id::uuid, r.employee_id::uuid, r.local::timestamp at time zone ${timeZone}, (r.local::timestamp at time zone ${timeZone}) + make_interval(mins => r.minutes), r.status, r.location, r.notes,
          case when r.late is not null then (r.local::timestamp at time zone ${timeZone}) + make_interval(mins => r.late) end,
          case when r.over is not null then (r.local::timestamp at time zone ${timeZone}) + make_interval(mins => r.minutes + r.over) end,
          case when r.status = 'completed' then 'Support delivered as planned. No incidents.' end,
          ${ownerId}, (r.local::timestamp at time zone ${timeZone}) - interval '6 days', (r.local::timestamp at time zone ${timeZone}) + interval '3 hours'
        from jsonb_to_recordset(${sql.json(rows.slice(start, start + 500) as never)}::jsonb) as r(participant_id text, employee_id text, local text, minutes int, status text, location text, notes text, late int, over int) returning id`;
      added.push(...inserted.map((row) => row.id as string));
    }
    // Most completed visits in the last twelve weeks have a worker's note that a supervisor has approved.
    let notes = 0;
    for (let start = 0; start < added.length; start += 500) {
      const written = await sql`insert into shift_notes (organisation_id, shift_id, participant_id, author_user_id, kind, body, wellbeing, source, status, reviewed_by, reviewed_at, created_at, updated_at)
        select s.organisation_id, s.id, s.participant_id, u.id, 'completion', replace(t.body, '{name}', p.first_name), t.wellbeing, 'manual', 'approved', ${ownerId}, s.ends_at + interval '1 day', s.ends_at + interval '20 minutes', s.ends_at + interval '1 day'
        from shifts s join participants p on p.id = s.participant_id left join employees e on e.id = s.employee_id left join users u on lower(u.email) = lower(e.email)
          join jsonb_to_recordset(${sql.json(noteTemplates.map((template, n) => ({ n, ...template })) as never)}::jsonb) as t(n int, body text, wellbeing text) on t.n = abs(hashtext(s.id::text)) % ${noteTemplates.length}
        where s.id in ${sql(added.slice(start, start + 500))} and s.status = 'completed' and s.starts_at > now() - interval '84 days' and abs(hashtext(s.id::text || 'n')) % 10 < 8 returning id`;
      notes += written.length;
    }
    say(`Shift history: ${added.length} past shifts from ${historyStart} to ${historyEnd}, with ${notes} approved shift notes`);
  }

  // ── 2. Finance set-up ───────────────────────────────────────────────────────
  const settings = await finance.getSettings(org);
  if (!settings.businessName.trim()) {
    await finance.updateSettings(org, { businessName: `${organisation.name} Pty Ltd`, abn: "51 824 753 556", paymentTermsDays: 14, gstRegistered: true, paymentDetails: `BSB 062-000 · Account 1234 5678 · ${organisation.name} Pty Ltd\nPlease quote the invoice number.` });
    say("Finance: business details and payment terms filled in");
  }
  // Sample prices in the shape of NDIS support items. Check them against the current pricing arrangements before real use.
  const sampleRates: Record<string, [string, number]> = {
    "weekday daytime": ["01_011_0107_1_1", 67.56], "weekday evening": ["01_015_0107_1_1", 74.44], Saturday: ["01_013_0107_1_1", 95.07], Sunday: ["01_014_0107_1_1", 122.59], "public holiday": ["01_012_0107_1_1", 150.1],
    "Community participation": ["04_104_0125_6_1", 67.56], "Support coordination": ["07_002_0106_8_3", 100.14], sleepover: ["01_010_0107_1_1", 286.56], travel: ["01_799_0107_1_1", 0.99],
  };
  let rates = await finance.listRates(org);
  let priced = 0;
  for (const rate of rates) {
    if (rate.rate > 0 && rate.code) continue;
    const match = Object.entries(sampleRates).find(([key]) => rate.name.toLowerCase().startsWith(key.toLowerCase()) || rate.name.toLowerCase().includes(key.toLowerCase()));
    if (!match) continue;
    await finance.saveRate(org, { id: rate.id, code: rate.code || match[1][0], name: rate.name, unit: rate.unit, rate: rate.rate > 0 ? rate.rate : match[1][1], gstFree: rate.gstFree, active: rate.active });
    priced += 1;
  }
  if (priced) { say(`Finance: ${priced} support rates given a sample price and item number`); rates = await finance.listRates(org); }
  const standard = rates.find((rate) => rate.active && rate.unit === "hour" && rate.rate > 0);

  const billing = await finance.listBilling(org);
  const plans = new Map((await sql`select distinct on (participant_id) participant_id, management from participant_plans where organisation_id = ${org} order by participant_id, ends_on desc`).map((row) => [row.participant_id as string, row.management as string]));
  const planManagers = [["Bright Plan Management", "accounts@brightplan.example"], ["Harbourside Plan Partners", "invoices@harboursideplans.example"], ["Clear Path Plan Managers", "payables@clearpath.example"]] as const;
  let payers = 0;
  for (const [index, row] of billing.entries()) {
    if (!row.problem && row.payerName && row.defaultRateId) continue;
    const management = plans.get(row.participantId) ?? ["plan", "agency", "self", "plan"][index % 4]!;
    const manager = planManagers[index % planManagers.length]!;
    const payer = management === "self" ? { payerType: "self_managed" as const, payerName: row.participantName, payerEmail: `${row.participantName.toLowerCase().replace(/[^a-z]+/g, ".")}@example.com` }
      : management === "agency" ? { payerType: "ndia_managed" as const, payerName: "NDIA", payerEmail: "" }
      : { payerType: "plan_managed" as const, payerName: manager[0], payerEmail: manager[1] };
    await finance.saveBilling(org, row.participantId, { ...payer, payerName: row.payerName || payer.payerName, payerEmail: row.payerEmail || payer.payerEmail, defaultRateId: row.defaultRateId ?? standard?.id ?? null });
    payers += 1;
  }
  if (payers) say(`Finance: who pays, and the usual rate, set for ${payers} participants`);

  const pay = await finance.listPay(org);
  let paid = 0;
  for (const [index, person] of pay.entries()) {
    if (person.hourlyRate > 0) continue;
    await finance.savePay(org, person.employeeId, { hourlyRate: [34.85, 36.2, 38.45, 41.1][index % 4]!, classification: ["SCHADS Level 2.1", "SCHADS Level 2.3", "SCHADS Level 3.1", "SCHADS Level 3.2"][index % 4]! });
    paid += 1;
  }
  if (paid) say(`Finance: pay rate and classification set for ${paid} team members`);

  // ── 2b. Travel and expenses on shifts ─────────────────────────────────────
  // Older claims are approved, so the pay runs and invoices in part 3 pay them back and bill them through the app's own
  // steps. Last week's are left at every stage: waiting, needing a receipt, over Tick's limit, approved and not approved.
  if (await claims.ready()) {
    const [{ count: existingClaims }] = await sql`select count(*)::int as count from shift_claims where organisation_id = ${org}` as unknown as [{ count: number }];
    if (!existingClaims) {
      let ratesNow = await finance.listRates(org);
      const ensureRate = async (name: string, code: string, unit: "km" | "each", rate: number) => {
        const found = ratesNow.find((item) => item.name.toLowerCase() === name.toLowerCase());
        if (found) return found.id;
        const saved = await finance.saveRate(org, { code, name, unit, rate, gstFree: true, active: true });
        ratesNow = await finance.listRates(org);
        return saved!.id;
      };
      const current = await claims.settings(org);
      if (current.kmReimbursementRate === null) {
        // Sample item numbers in the shape of NDIS support items. Check them against the current pricing arrangements before real use.
        const abt = await ensureRate("Activity-based transport", "04_590_0125_6_1", "km", 0.99);
        const travel = ratesNow.find((item) => item.unit === "km" && /travel/i.test(item.name))?.id ?? (await ensureRate("Provider travel", "01_799_0107_1_1", "km", 0.99));
        const costs = await ensureRate("Participant activity costs", "", "each", 0);
        await claims.saveSettings(org, { kmReimbursementRate: 0.88, claimBetweenTravel: true, participantKmRateId: abt, travelKmRateId: travel, travelTimeRateId: null, expenseRateId: costs, receiptRequiredOver: 10, autoApproveLimit: 30 });
        say("Travel and expenses: 88c a km paid back, travel between shifts claimed, activity-based transport and provider travel billed, receipts over $10, Tick may approve up to $30");
      }
      const receipt = (what: string, amount: string) => ({ name: `receipt-${what.toLowerCase().replace(/[^a-z]+/g, "-")}.pdf`, contentType: "application/pdf", content: samplePdf([`SAMPLE RECEIPT`, what, `Total paid: ${amount}`, "This is a fictional sample receipt."]) });
      const userFor = new Map((await sql`select e.id, u.id as user_id from employees e join users u on lower(u.email) = lower(e.email) where e.organisation_id = ${org}`).map((row) => [row.id as string, row.user_id as string]));
      // Ava first, so the sample worker sign-in has claims to look at in the app.
      const recent = await sql`select s.id, s.employee_id, lower(e.email) as email from shifts s join employees e on e.id = s.employee_id join organisations o on o.id = s.organisation_id
        where s.organisation_id = ${org} and s.status = 'completed' and s.ends_at < now() and (s.starts_at at time zone o.timezone)::date > ${addDays(today, -7)}::date
        order by (lower(e.email) like 'ava.%') desc, s.starts_at desc limit 12`;
      const older = await sql`select s.id, s.employee_id from shifts s join organisations o on o.id = s.organisation_id
        where s.organisation_id = ${org} and s.status = 'completed' and s.employee_id is not null
          and (s.starts_at at time zone o.timezone)::date between ${addDays(today, -84)}::date and ${addDays(today, -15)}::date
        order by s.starts_at`;
      let made = 0;
      const add = async (shift: Record<string, unknown>, inputs: Parameters<typeof claims.create>[3]) => { const saved = await claims.create(org, shift.id as string, userFor.get(shift.employee_id as string) ?? ownerId, inputs); made += saved.length; return saved; };
      // Older: about one shift in six had a drive with the participant; some had parking or an activity.
      const places = ["Library and shops", "Hydrotherapy pool", "Day program and back", "GP appointment", "Beach walk and cafe", "Men's shed"];
      let approvedOld = 0;
      for (const [index, shift] of older.entries()) {
        if (pick(index, 61) % 6) continue;
        const inputs: Parameters<typeof claims.create>[3] = [{ kind: "participant_km", quantity: 6 + (pick(index, 7) % 300) / 10, note: places[index % places.length] }];
        if (index % 4 === 0) inputs.push({ kind: "expense", category: "parking", amount: [4.5, 6, 7.2][index % 3]!, note: "Shopping centre car park" });
        if (index % 9 === 0) inputs.push({ kind: "expense", category: "activity", amount: 18.5, note: "Pool entry" });
        const saved = await add(shift, inputs);
        for (const claim of saved.filter((item) => item.kind === "expense" && item.amount > 10)) await claims.saveReceipt(org, claim.id, ownerId, receipt("Pool entry", "$18.50"));
        approvedOld += (await claims.decide(org, saved.map((item) => item.id), "approve", ownerId)).length;
      }
      // Last week: one of each situation a coordinator meets.
      const plan: Array<{ inputs: Parameters<typeof claims.create>[3]; receipts?: Array<[string, string]>; decide?: "approve" | "reject"; reason?: string }> = [
        { inputs: [{ kind: "participant_km", quantity: 18.4, note: "Library and Woolworths" }] },
        { inputs: [{ kind: "expense", category: "parking", amount: 6.5, note: "Hospital car park" }] },
        { inputs: [{ kind: "expense", category: "activity", amount: 24.5, note: "Cinema tickets" }], receipts: [["Cinema tickets", "$24.50"]] },
        { inputs: [{ kind: "expense", category: "meal", amount: 18.9, note: "Lunch at the cafe" }], receipts: [["Cafe lunch", "$18.90"]] },
        { inputs: [{ kind: "expense", category: "parking", amount: 14, note: "City parking station" }] },
        { inputs: [{ kind: "expense", category: "activity", amount: 62, note: "Aquarium entry" }], receipts: [["Aquarium entry", "$62.00"]] },
        { inputs: [{ kind: "expense", category: "meal", amount: 35, note: "Dinner out" }], receipts: [["Restaurant", "$35.00"]], decide: "reject", reason: "Only the participant's own meal can be claimed. Your share isn't covered." },
        { inputs: [{ kind: "travel_km", quantity: 12.6, note: "From the shift before" }, { kind: "travel_time", quantity: 22 }], decide: "approve" },
        { inputs: [{ kind: "participant_km", quantity: 31, note: "Day program and back" }, { kind: "expense", category: "tolls", amount: 8.42, note: "M5 toll" }], decide: "approve" },
        { inputs: [{ kind: "participant_km", quantity: 7.5, note: "Chemist and post office" }] },
      ];
      let waitingNew = 0;
      for (const [index, step] of plan.entries()) {
        const shift = recent[index];
        if (!shift) break;
        const saved = await add(shift, step.inputs);
        for (const [position, [what, amount]] of (step.receipts ?? []).entries()) { const expense = saved.filter((item) => item.kind === "expense")[position]; if (expense) await claims.saveReceipt(org, expense.id, ownerId, receipt(what, amount)); }
        if (step.decide) await claims.decide(org, saved.map((item) => item.id), step.decide, ownerId, step.reason);
        else waitingNew += saved.length;
      }
      say(`Travel and expenses: ${made} claims. ${approvedOld} older ones approved (they are paid back and billed below); last week has ${waitingNew} waiting (one needs a receipt, one is over Tick's limit), some approved and one not approved with a reason`);
    } else say("Travel and expenses: already there, nothing added");
  } else say("Travel and expenses: skipped until the latest database update is applied");

  // ── 3. Timesheets, pay runs and invoices, through the same steps a person takes ───
  const sheets = (await finance.timesheets(org, addDays(today, -WEEKS_OF_HISTORY * 7 - 1), addDays(today, -8))).filter((row) => row.status === "pending" && !row.inPayRun);
  let approved = 0;
  for (let start = 0; start < sheets.length; start += 400) approved += await finance.setTimesheets(org, sheets.slice(start, start + 400).map((row) => row.shiftId), true, ownerId);
  if (approved) say(`Timesheets: ${approved} older timesheets approved; the last week is left waiting for you`);

  // Fortnights ending on a Sunday. Older ones are approved pay runs; the most recent complete one is left for review.
  const weekdayToday = new Date(`${today}T00:00:00Z`).getUTCDay() || 7;
  const lastSunday = addDays(today, -weekdayToday);
  let payRuns = 0;
  for (let back = 12; back >= 0; back -= 1) {
    const periodEnd = addDays(lastSunday, -back * 14 - 7);
    const periodStart = addDays(periodEnd, -13);
    if (periodEnd >= addDays(today, -7)) continue;
    try {
      const runId = await finance.createPayRun(org, { periodStart, periodEnd, paymentDate: addDays(periodEnd, 4) });
      if (back > 0) await finance.approvePayRun(org, runId, ownerId);
      payRuns += 1;
    } catch (error) { if (!["NOTHING_TO_PAY", "PAY_RUN_EXISTS"].includes((error as { code?: string }).code ?? "")) throw error; }
  }
  if (payRuns) say(`Pay runs: ${payRuns} fortnightly pay runs created (the latest is waiting for review)`);

  // One invoice run per calendar month. Old months are paid; last month is sent, with a few overdue; this month stays as drafts.
  const month = (offset: number) => { const first = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 + offset, 1)); const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)); return { from: isoDate(first), to: isoDate(last) }; };
  const counts = { drafted: 0, paid: 0, sent: 0, overdue: 0, approved: 0 };
  for (let offset = -6; offset <= 0; offset += 1) {
    const period = month(offset);
    // This month is only invoiced up to a week ago, so the latest shifts are still "ready to invoice".
    const to = offset === 0 ? addDays(today, -8) : period.to;
    if (to < period.from) continue;
    const result = await finance.generateInvoices(org, period.from, to);
    for (const [index, invoice] of result.created.entries()) {
      counts.drafted += 1;
      const issued = addDays(to, 2);
      if (offset === 0) { if (index % 3 === 0) { await finance.actOnInvoice(org, invoice.id, "approve"); counts.approved += 1; } continue; }
      await finance.actOnInvoice(org, invoice.id, "approve");
      await finance.actOnInvoice(org, invoice.id, "send");
      // An invoice issued at the end of its month falls due a fortnight later: backdate what "send" stamped today.
      await sql`update invoices set created_at = ${issued}::date + interval '10 hours', due_date = ${addDays(issued, 14)}::date where id = ${invoice.id} and organisation_id = ${org}`;
      const unpaid = offset === -1 && index % 3 !== 0;
      if (unpaid) {
        // Of last month's unpaid invoices, half went out late and are not due yet; the rest are past their due date.
        if (index % 2 === 0) { await sql`update invoices set created_at = ${addDays(today, -5)}::date + interval '10 hours', due_date = ${addDays(today, 9)}::date where id = ${invoice.id} and organisation_id = ${org}`; counts.sent += 1; }
        else if (addDays(issued, 14) < today) counts.overdue += 1; else counts.sent += 1;
        continue;
      }
      await finance.actOnInvoice(org, invoice.id, "pay", addDays(issued, 8 + (index % 9)));
      counts.paid += 1;
    }
  }
  if (counts.drafted) say(`Invoices: ${counts.drafted} created from the shifts: ${counts.paid} paid, ${counts.sent} sent, ${counts.overdue} overdue, ${counts.approved} approved, ${counts.drafted - counts.paid - counts.sent - counts.overdue - counts.approved} drafts`);

  // ── 4. Documents on participants, resumes on applicants, apply settings on jobs ───
  const bare = await sql`select p.id, p.first_name, p.last_name from participants p where p.organisation_id = ${org} and p.status = 'active' and not exists (select 1 from participant_documents d where d.participant_id = p.id) order by p.created_at`;
  for (const [index, person] of bare.entries()) {
    const name = `${person.first_name} ${person.last_name}`;
    const files: Array<[string, string, string[]]> = [
      ["Service agreement (signed).pdf", "agreement", ["Service agreement", `Between ${organisation.name} and ${name}`, "Sample document created for demonstration. Not a real agreement."]],
      index % 2 ? ["NDIS plan summary.pdf", "plan", ["NDIS plan summary", `Participant: ${name}`, "Sample document created for demonstration. Not a real plan."]] : ["Support needs assessment.pdf", "assessment", ["Support needs assessment", `Participant: ${name}`, "Sample document created for demonstration. Not a real assessment."]],
    ];
    for (const [offset, [file, category, lines]] of files.entries()) {
      const content = samplePdf(lines);
      await sql`insert into participant_documents (organisation_id, participant_id, name, category, content_type, size_bytes, content, uploaded_by, created_at) values (${org}, ${person.id}, ${file}, ${category}, 'application/pdf', ${content.length}, ${content}, ${ownerId}, ${new Date(Date.now() - (40 + index * 6 + offset * 11) * DAY)})`;
    }
  }
  if (bare.length) say(`Participants: ${bare.length * 2} sample documents added (each one says it is a sample)`);

  const applicants = await sql`select c.id, c.first_name, c.last_name, c.created_at from candidates c where c.organisation_id = ${org} and not exists (select 1 from candidate_documents d where d.candidate_id = c.id)`;
  for (const person of applicants) {
    const content = samplePdf([`${person.first_name} ${person.last_name}`, "Resume", "Sample document created for demonstration. Not a real resume."]);
    await sql`insert into candidate_documents (organisation_id, candidate_id, kind, file_name, content_type, size_bytes, content, created_at) values (${org}, ${person.id}, 'resume', ${`${person.first_name} ${person.last_name} resume.pdf`}, 'application/pdf', ${content.length}, ${content}, ${person.created_at})`;
  }
  if (applicants.length) say(`Recruitment: a sample resume added for ${applicants.length} applicants`);
  const jobs = await sql`insert into job_application_settings (job_id, organisation_id, resume, cover_letter) select j.id, j.organisation_id, 'required', 'optional' from jobs j where j.organisation_id = ${org} on conflict do nothing returning job_id`;
  if (jobs.length) say(`Recruitment: apply settings saved on ${jobs.length} jobs (resume required, cover letter optional)`);

  // ── 5. Team invitations, import history ────────────────────────────────────
  const [waiting] = await sql`select count(*)::int as count from invitations where organisation_id = ${org} and accepted_at is null and revoked_at is null and expires_at > now()`;
  if (!waiting?.count) {
    for (const [email, role] of [["sam.keller@harbour-care.example", "roster_coordinator"], ["priya.nair@harbour-care.example", "support_worker"]] as const) {
      await repository.createInvitation(org, ownerId, email, role, createHash("sha256").update(randomBytes(32)).digest("hex"), new Date(Date.now() + 6 * DAY));
    }
    say("Team & access: 2 invitations waiting to be accepted (sample addresses; no email is sent)");
  }
  const [history] = await sql`select count(*)::int as count from integration_runs where organisation_id = ${org}`;
  if (!history?.count) {
    const runs: Array<[string, string, number, number, number, number]> = [["participants", "participants-export.csv", participants.length, 2, 0, 150], ["workers", "staff-list.csv", workers.length, 1, 0, 149], ["shifts", "roster-october.csv", 64, 3, 1, 40], ["support_rates", "price-list.csv", 9, 0, 0, 148]];
    for (const [entity, file, added, skipped, failed, daysAgo] of runs) await sql`insert into integration_runs (organisation_id, provider, entity, source_name, added, skipped, failed, actor_user_id, created_at) values (${org}, 'spreadsheet', ${entity}, ${file}, ${added}, ${skipped}, ${failed}, ${ownerId}, ${new Date(Date.now() - daysAgo * DAY)})`;
    say("Integrations: import history added (4 past spreadsheet imports)");
  }

  // ── 6. Shift offers waiting for an answer ──────────────────────────────────
  const [open] = await sql`select count(*)::int as count from shift_offers where organisation_id = ${org} and status = 'pending' and expires_at > now()`;
  if (!open?.count) {
    const reachable = [...(await bots.workersWhoCanSignIn(org)).keys()];
    const openShifts = await sql`select id from shifts where organisation_id = ${org} and employee_id is null and status in ('draft', 'published') and starts_at > now() + interval '6 hours' order by starts_at limit 6`;
    let offered = 0;
    for (const [index, shift] of openShifts.entries()) {
      if (offered >= 2 || !reachable.length) break;
      for (let attempt = 0; attempt < reachable.length; attempt += 1) {
        const result = await repository.createShiftOffer(org, ownerId, { shiftId: shift.id as string, employeeId: reachable[(index + attempt) % reachable.length]!, message: "Can you take this one?", expiresAt: new Date(Date.now() + 2 * DAY) });
        if (result.ok) { offered += 1; break; }
      }
    }
    if (offered) say(`Roster: ${offered} open shifts offered to workers, waiting for their answer (the offers run out in 2 days)`);
  }

  // ── 7. Something in Trash, so the screen shows how putting back works ─────
  if (await trash.ready()) {
    const [binned] = await sql`select count(*)::int as count from trash_items where organisation_id = ${org}`;
    if (!binned?.count) {
      const [job] = await sql`select id from jobs where organisation_id = ${org} order by created_at limit 1`;
      const [candidate] = await sql`insert into candidates (organisation_id, job_id, first_name, last_name, email, location, stage, score, source, notes) values (${org}, ${job?.id ?? null}, 'Jordan', 'Sample', 'jordan.sample@harbour-care.example', 'Parramatta, NSW', 'rejected', 48, 'careers', 'Applied twice by mistake. Duplicate removed.') returning id`;
      const resume = samplePdf(["Jordan Sample", "Resume", "Sample document created for demonstration."]);
      await sql`insert into candidate_documents (organisation_id, candidate_id, kind, file_name, content_type, size_bytes, content) values (${org}, ${candidate!.id}, 'resume', 'Jordan Sample resume.pdf', 'application/pdf', ${resume.length}, ${resume})`;
      await trash.moveToTrash(org, "candidate", candidate!.id as string, ownerId);
      const [note] = await sql`insert into participant_notes (organisation_id, participant_id, author_user_id, category, body) values (${org}, ${participants[0]!.id}, ${ownerId}, 'general', 'Entered on the wrong participant. Removed and re-entered on the right record.') returning id`;
      await trash.moveToTrash(org, "participant_note", note!.id as string, ownerId);
      say("Trash: a duplicate applicant and a misfiled note, both ready to put back or delete for good");
    }
  }

  // ── 8. Bots: switched on (reporting only), each with a real first run ─────
  if (await bots.ready()) {
    let list = await bots.list(org, ownerId);
    const anyOn = list.some((bot) => bot.enabled);
    let ran = 0;
    for (const preset of defaultBots) {
      let bot = list.find((item) => item.kind === preset.kind);
      if (!bot) continue;
      await bots.sponsor(org, bot.id, ownerId);
      // Nobody had switched any bot on yet: switch the ready-made ones on, in "Suggests" mode, so they report but change nothing.
      if (!anyOn) bot = (await bots.update(org, bot.id, { enabled: true, mode: "suggest" })) ?? bot;
      if ((await bots.runs(org, bot.id)).length) continue;
      if (bot.kind === "news_watch" && !assistantConfigured()) continue; // it reads the web through Sage; it will run once Sage is on
      const startedAt = new Date();
      const result = await runBot({ repository, finance, bots, send: async () => ({ status: "not_set_up", count: 0 }), emailReady: false }, { ...bot, mode: "suggest", createdBy: ownerId });
      await bots.recordRun(bot, "schedule", result, startedAt);
      ran += 1;
    }
    list = await bots.list(org, ownerId);
    say(`Bots: ${list.filter((bot) => bot.enabled).length} switched on${anyOn ? " (your own choices were kept)" : " in Suggests mode"}; ${ran} given a first run from the workspace's own data`);
  } else say("Bots: skipped until the latest database update is applied");

  // ── 9. Incident reports at every stage, the way workers and reviewers make them ───
  if (await incidents.ready()) {
    const [filed] = await sql`select count(*)::int as count from incidents where organisation_id = ${org}`;
    if (!filed?.count) {
      // Reported by workers who can sign in, about shifts they worked; reviewed by the compliance manager (or the owner).
      const [reviewer] = await sql`select u.id, u.first_name, u.last_name from memberships m join users u on u.id = m.user_id where m.organisation_id = ${org} and m.status = 'active' and m.role = 'compliance_manager' and m.custom_role_id is null order by m.created_at limit 1`;
      const reviewerOf = reviewer ? { id: reviewer.id as string, name: `${reviewer.first_name} ${reviewer.last_name}` } : { id: ownerId, name: "The owner" };
      type Plan = { daysAgo: number; category: IncidentCategory; severity: IncidentSeverity; summary: string; description: string; actions: string; location: string; injury?: boolean; medical?: boolean; family?: boolean; police?: boolean; others?: string; reportable?: ReportableKind; review?: IncidentChange & { notifiedAfterHours?: number }; comments?: string[]; linkNote?: boolean };
      const plans: Plan[] = [
        { daysAgo: 118, category: "injury", severity: "medium", summary: "Slipped on the wet bathroom floor", location: "Participant's home, bathroom", injury: true, family: true, linkNote: true,
          description: "{name} stepped out of the shower onto the tiles before the mat was down and slipped, landing on their right hip. They got up with help and said it was sore but could walk. No visible swelling.",
          actions: "Helped {name} up, checked for injuries, applied a cold pack for 15 minutes and called the on-call supervisor. Told their sister at the end of the shift.",
          review: { investigation: "The bath mat had been taken for washing and not replaced. No non-slip strip in the shower recess.", correctiveActions: "Two bath mats bought so one is always down. Non-slip strips fitted on 12 June. Added to the home safety checklist.", outcome: "Bruising only; the GP saw no need for further treatment. Home made safer.", status: "closed" },
          comments: ["Spoke with the family: they are happy with the plan and bought the strips themselves."] },
        { daysAgo: 92, category: "medication", severity: "low", summary: "Evening medication given 90 minutes late", location: "Participant's home",
          description: "The evening dose was due at 6 pm. The previous shift ran late and handover happened at 7:15 pm, so the dose was given at 7:30 pm. {name} had no ill effects.",
          actions: "Gave the dose as soon as it was noticed, recorded the time on the chart and rang the pharmacist, who said no further action was needed.",
          review: { investigation: "Handover was late and the dose was not on the handover sheet.", correctiveActions: "Medication times are now printed on the handover sheet. Coordinators phone ahead if a shift runs late.", outcome: "No harm. Pharmacist's advice followed.", status: "closed" } },
        { daysAgo: 61, category: "injury", severity: "high", summary: "Fall on the footpath, wrist fracture", location: "Footpath outside the shopping centre", injury: true, medical: true, family: true, reportable: "serious_injury", linkNote: true,
          description: "Walking back from the shops, {name} tripped on a raised section of footpath and put their hand out to break the fall. Their left wrist was painful and swelling within minutes.",
          actions: "Kept {name} seated and still, called an ambulance, and went with them to the emergency department. Called the on-call supervisor and the family from the hospital.",
          review: { reportable: "yes", notifiedAfterHours: 6, commissionReference: "SAMPLE-48213", investigation: "The raised footpath had been reported to council the month before. The route was familiar to the participant.", correctiveActions: "New route agreed that avoids that stretch. Council told again in writing. Falls risk plan reviewed with the OT.", outcome: "Wrist set in a cast; healed in six weeks. NDIS Commission notified within 24 hours and the 5-day report sent.", status: "closed" },
          comments: ["Five-day report sent to the NDIS Commission."] },
        { daysAgo: 23, category: "behaviour", severity: "medium", summary: "Distressed at the bus stop, left the area", location: "Bus interchange", family: true,
          description: "The bus was cancelled and {name} became very distressed, shouting and walking away from the stop toward the road. They calmed down after about ten minutes in a quieter spot.",
          actions: "Followed at a safe distance, guided {name} away from the road to a quiet bench and used the calming strategies in their behaviour support plan. Took a taxi home.",
          review: { investigation: "Sudden change to the routine with no warning. The plan does not cover transport disruption.", correctiveActions: "Behaviour support practitioner to add a transport-disruption section. Workers to carry a taxi voucher.", status: "actions" } },
        { daysAgo: 9, category: "property", severity: "low", summary: "Kettle cord damaged", location: "Participant's home, kitchen",
          description: "Noticed the kettle cord was frayed near the plug. {name} said it had been caught in the cupboard door. Nobody was hurt.",
          actions: "Unplugged the kettle, put it out of reach with a note on it, and boiled water in a saucepan instead.",
          review: { investigation: "Kettle is about eight years old; cord was trapped in the door repeatedly." } },
        { daysAgo: 5, category: "complaint", severity: "low", summary: "Family unhappy about a late start", location: "By phone", others: "{name}'s mother (rang the office)",
          description: "{name}'s mother rang to say the worker arrived 40 minutes late on Tuesday and nobody let them know. {name} missed the start of their art class.",
          actions: "Apologised, explained what happened, and promised a call back from the coordinator by the end of the week.",
          review: { status: "reviewing" }, comments: ["Called the worker: their previous shift ran over. Following up on the late notice process."] },
        { daysAgo: 2, category: "near_miss", severity: "low", summary: "Back door found unlocked overnight", location: "Participant's home", linkNote: true,
          description: "On arriving for the morning shift the back door was unlocked. {name} was safe and asleep. Nothing was missing.",
          actions: "Locked the door, checked the house, and told the on-call supervisor. Added a reminder to the evening checklist." },
        { daysAgo: 1, category: "health", severity: "medium", summary: "Rash on both arms after a new soap", location: "Participant's home", others: "Housemate saw the rash first",
          description: "{name} had a red, itchy rash on both forearms in the morning. They started using a new soap two days ago. No trouble breathing and no swelling of the face.",
          actions: "Stopped the new soap, washed with water only, and booked a GP appointment for tomorrow. Told the on-call supervisor." },
      ];
      const reporters = await sql`select distinct on (e.id) e.id as employee_id, u.id as user_id, u.first_name, u.last_name from employees e join users u on lower(u.email) = lower(e.email)
        join memberships m on m.user_id = u.id and m.organisation_id = e.organisation_id and m.status = 'active' where e.organisation_id = ${org} and e.status = 'active' order by e.id`;
      let made = 0;
      let linked = 0;
      for (const [index, plan] of plans.entries()) {
        if (!reporters.length) break;
        const reporter = reporters[index % reporters.length]!;
        const around = new Date(Date.now() - plan.daysAgo * DAY);
        // A shift this worker had around then (else anyone's), so the report sits on the roster where it happened.
        const [shift] = await sql`select s.id, s.participant_id, s.starts_at, p.first_name from shifts s join participants p on p.id = s.participant_id
          where s.organisation_id = ${org} and s.status = 'completed' and s.starts_at <= now() - interval '3 hours'
          order by (s.employee_id = ${reporter.employee_id as string}) desc, abs(extract(epoch from s.starts_at - ${around})) limit 1`;
        if (!shift) continue;
        const name = shift.first_name as string;
        const fill = (value: string) => value.replaceAll("{name}", name);
        const occurredAt = new Date(new Date(shift.starts_at as string).getTime() + 75 * 60_000);
        const author = { id: reporter.user_id as string, name: `${reporter.first_name} ${reporter.last_name}` };
        const incident = await incidents.create(org, author, { category: plan.category, severity: plan.severity, occurredAt: occurredAt.toISOString(), location: plan.location, shiftId: shift.id as string, participantId: shift.participant_id as string,
          summary: plan.summary, description: fill(plan.description), immediateActions: fill(plan.actions), othersInvolved: plan.others ? fill(plan.others) : undefined,
          injury: Boolean(plan.injury), medicalAttention: Boolean(plan.medical), policeNotified: Boolean(plan.police), familyNotified: Boolean(plan.family), reportableKind: plan.reportable });
        if (plan.linkNote) {
          const [note] = await sql`select id from shift_notes where organisation_id = ${org} and shift_id = ${shift.id} order by created_at limit 1`;
          if (note) { await sql`update shift_notes set incident_occurred = true where id = ${note.id}`; await incidents.linkNote(org, note.id as string, { id: incident.id, number: incident.number }, author); linked += 1; }
        }
        if (plan.review) {
          const { notifiedAfterHours, ...review } = plan.review;
          await incidents.change(org, incident.id, reviewerOf, { ...review, ...(notifiedAfterHours ? { commissionNotifiedAt: new Date(occurredAt.getTime() + notifiedAfterHours * 3_600_000).toISOString() } : {}) });
        }
        for (const comment of plan.comments ?? []) await incidents.comment(org, incident.id, reviewerOf, comment);
        // Written today, but dated as if each step happened in turn after the incident: reported within the hour, then a step every day or so.
        const reportedAt = new Date(occurredAt.getTime() + 50 * 60_000);
        const gap = Math.max(1, Math.min(30, plan.daysAgo - 0.2)) * DAY / Math.max(2, (await sql`select count(*)::int as count from incident_updates where incident_id = ${incident.id}`)[0]!.count as number);
        await sql`with ranked as (select id, row_number() over (order by created_at, id) - 1 as step from incident_updates where incident_id = ${incident.id})
          update incident_updates u set created_at = ${reportedAt} + ranked.step * (${gap / 1000} * interval '1 second') from ranked where u.id = ranked.id`;
        await sql`update incidents set created_at = ${reportedAt}, updated_at = (select max(created_at) from incident_updates where incident_id = ${incident.id}),
          closed_at = case when closed_at is null then null else (select max(created_at) from incident_updates where incident_id = ${incident.id}) end where id = ${incident.id}`;
        made += 1;
      }
      say(`Incidents: ${made} incident reports at every stage (new, being looked into, actions under way, closed)${linked ? `, ${linked} linked to the shift note that mentions them` : ""}`);
    }
  } else say("Incidents: skipped until the latest database update is applied");

  // ── 10. Repeating schedules and worker availability ───────────────────────
  if (await roster.ready()) {
    const team = await sql`select id, first_name from employees where organisation_id = ${org} and status = 'active' order by created_at, id`;
    const people = await sql`select id, first_name from participants where organisation_id = ${org} and status = 'active' order by created_at, id`;
    // Shapes of a working week, as a worker would set them. Times are where the business is.
    const weekdays = (from: string, to: string, days = [1, 2, 3, 4, 5]) => days.map((weekday) => ({ weekday, starts: from, ends: to }));
    const patterns: Array<{ name: string; windows: Array<{ weekday: number; starts: string; ends: string }> }> = [
      { name: "weekdays 7 am to 7 pm", windows: weekdays("07:00", "19:00") },
      { name: "weekdays 7 am to 7 pm", windows: weekdays("07:00", "19:00") },
      { name: "weekends", windows: [{ weekday: 5, starts: "15:00", ends: "24:00" }, ...weekdays("00:00", "24:00", [6, 7])] },
      { name: "nights", windows: [...weekdays("20:00", "24:00", [7, 1, 2, 3, 4]), ...weekdays("00:00", "08:00", [1, 2, 3, 4, 5])] },
      { name: "weekdays 7 am to 7 pm", windows: weekdays("07:00", "19:00") },
      { name: "school hours", windows: weekdays("09:00", "15:00") },
      { name: "mornings", windows: weekdays("06:00", "13:00", [1, 2, 3, 4, 5, 6]) },
      { name: "Mon to Wed", windows: weekdays("08:00", "16:00", [1, 2, 3]) },
      { name: "afternoons and evenings", windows: weekdays("12:00", "22:00") },
      { name: "most of the week", windows: weekdays("07:00", "21:00", [1, 2, 3, 4, 5, 6]) },
    ];
    const [{ withAvailability }] = await sql`select count(*)::int as "withAvailability" from worker_availability_set where organisation_id = ${org}` as unknown as [{ withAvailability: number }];
    if (!withAvailability && team.length) {
      // Most workers say when they can work; the last two have not yet (matching treats them as free any time).
      // Each one's hours are a typical pattern widened to cover the shifts they already have, as a real person's would
      // be, so the only roster warnings are the deliberate ones below (leave, a day off).
      const booked = await sql`select employee_id, extract(isodow from starts_at at time zone ${timeZone})::int as start_day, to_char(starts_at at time zone ${timeZone}, 'HH24:MI') as starts,
          extract(isodow from ends_at at time zone ${timeZone})::int as end_day, to_char(ends_at at time zone ${timeZone}, 'HH24:MI') as ends
        from shifts where organisation_id = ${org} and employee_id is not null and status in ('draft', 'published', 'in_progress') and starts_at between now() - interval '1 day' and now() + interval '70 days'`;
      const hour = (time: string, up: boolean) => { const [h, m] = time.split(":").map(Number); const whole = up && m ? h! + 1 : h!; return whole >= 24 ? "24:00" : `${String(whole).padStart(2, "0")}:00`; };
      const merge = (windows: Array<{ weekday: number; starts: string; ends: string }>) => {
        const sorted = [...windows].sort((a, b) => a.weekday - b.weekday || a.starts.localeCompare(b.starts));
        const merged: typeof windows = [];
        for (const window of sorted) { const last = merged.at(-1); if (last && last.weekday === window.weekday && window.starts <= last.ends) { if (window.ends > last.ends) last.ends = window.ends; } else merged.push({ ...window }); }
        return merged;
      };
      const saying = team.slice(0, Math.max(1, team.length - 2));
      for (const [index, worker] of saying.entries()) {
        const theirs = booked.filter((shift) => shift.employee_id === worker.id).flatMap((shift) => (shift.start_day === shift.end_day || shift.ends === "00:00"
          ? [{ weekday: Number(shift.start_day), starts: hour(shift.starts as string, false), ends: shift.ends === "00:00" ? "24:00" : hour(shift.ends as string, true) }]
          : [{ weekday: Number(shift.start_day), starts: hour(shift.starts as string, false), ends: "24:00" }, { weekday: Number(shift.end_day), starts: "00:00", ends: hour(shift.ends as string, true) }]));
        await roster.setAvailability(org, worker.id as string, merge([...patterns[index % patterns.length]!.windows, ...theirs]).filter((window) => window.ends > window.starts), ownerId);
      }
      say(`Availability: ${saying.length} workers have weekly hours (${[...new Set(saying.map((_, index) => patterns[index % patterns.length]!.name))].join(", ")}); ${team.length - saying.length} have not said yet`);
    } else say("Availability: already there, nothing added");
    const [{ leaveCount }] = await sql`select count(*)::int as "leaveCount" from worker_leave where organisation_id = ${org}` as unknown as [{ leaveCount: number }];
    if (!leaveCount && team.length > 3) {
      // Next Monday to Friday off for the worker behind the Tuesday and Thursday schedule, so the builder leaves those open.
      const nextMonday = addDays(today, ((8 - (new Date(`${today}T00:00:00Z`).getUTCDay() || 7)) % 7) || 7);
      const away = [
        { worker: team[1]!, startsOn: nextMonday, endsOn: addDays(nextMonday, 4), kind: "leave" as const, note: "Annual leave" },
        { worker: team[5 % team.length]!, startsOn: addDays(today, 3), endsOn: addDays(today, 3), kind: "unavailable" as const, note: "Uni exam" },
        { worker: team[6 % team.length]!, startsOn: addDays(today, 20), endsOn: addDays(today, 24), kind: "leave" as const, note: "Family trip" },
      ];
      for (const item of away) await roster.addLeave(org, item.worker.id as string, { startsOn: item.startsOn, endsOn: item.endsOn, kind: item.kind, note: item.note }, ownerId);
      say(`Leave: ${away.map((item) => `${item.worker.first_name} ${item.kind === "leave" ? "on leave" : "unavailable"} ${item.startsOn}${item.endsOn !== item.startsOn ? ` to ${item.endsOn}` : ""}`).join("; ")}`);
    } else say("Leave: already there, nothing added");
    const [{ scheduleCount }] = await sql`select count(*)::int as "scheduleCount" from support_schedules where organisation_id = ${org}` as unknown as [{ scheduleCount: number }];
    if (!scheduleCount && people.length >= 4 && team.length >= 4) {
      const [rate] = await sql`select id from support_rates where organisation_id = ${org} and active and unit = 'hour' order by sort, created_at limit 1`.catch(() => []);
      const person = (index: number) => people[index % people.length]!;
      const worker = (index: number) => team[index % team.length]!;
      const startsOn = addDays(today, -28);
      const plans = [
        { who: person(0), days: [1, 3, 5], startTime: "09:00", endTime: "12:00", everyWeeks: 1 as const, preferred: worker(0), location: "Participant's home", notes: "Morning routine, breakfast and a walk to the park if the weather is good." },
        { who: person(1), days: [2, 4], startTime: "13:00", endTime: "16:00", everyWeeks: 1 as const, preferred: worker(1), location: "Community access", notes: "Library and shopping. Bring the Opal card." },
        { who: person(2), days: [6], startTime: "10:00", endTime: "14:00", everyWeeks: 2 as const, preferred: worker(2), location: "Community access", notes: "Every second Saturday: swimming at the leisure centre." },
        { who: person(3), days: [3], startTime: "17:00", endTime: "20:00", everyWeeks: 1 as const, location: "Participant's home", notes: "Dinner preparation and evening routine." },
        { who: person(4), days: [7], startTime: "22:00", endTime: "07:00", everyWeeks: 1 as const, preferred: worker(3), location: "Participant's home", notes: "Overnight active support. Handover notes are on the fridge." },
        { who: person(5), days: [5], startTime: "10:00", endTime: "13:00", everyWeeks: 1 as const, preferred: worker(4), location: "Participant's home", notes: "Cleaning and meal prep for the weekend.", endsOn: addDays(today, 10) },
        { who: person(6), days: [4], startTime: "09:00", endTime: "11:00", everyWeeks: 1 as const, preferred: worker(5), location: "Participant's home", notes: "Physio exercises. Paused while they are in hospital.", paused: true },
      ];
      for (const plan of plans) await roster.createSchedule(org, ownerId, { participantId: plan.who.id as string, days: plan.days, startTime: plan.startTime, endTime: plan.endTime, everyWeeks: plan.everyWeeks, startsOn, endsOn: plan.endsOn ?? null, location: plan.location, notes: plan.notes, supportRateId: (rate?.id as string) ?? null, preferredEmployeeId: (plan.preferred?.id as string) ?? null, paused: plan.paused ?? false });
      const built = await roster.build(org, { actorUserId: ownerId });
      say(`Schedules: ${plans.length} repeating schedules (weekly, fortnightly, overnight, one paused, one ending soon); built ${built.created.length} shifts for the next ${built.weeks} weeks, ${built.created.filter((shift) => !shift.employeeId).length} left open for the open-shift bot`);
    } else say("Schedules: already there, nothing added");
  } else say("Schedules and availability: skipped until the latest database update is applied");

  await sql`insert into audit_events (organisation_id, actor_user_id, action, entity_type, metadata) values (${org}, ${ownerId}, 'workspace.sample-data-filled', 'organisation', ${sql.json({ parts: said.length })})`;
  process.stdout.write(`Done: ${organisation.name} is filled.\n`);
} finally {
  await Promise.allSettled([sql.end(), repository.close(), finance.close(), claims.close(), bots.close(), trash.close(), incidents.close(), roster.close()]);
}
