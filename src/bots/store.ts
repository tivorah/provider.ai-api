/** Where bots and their run history are kept. Every statement is scoped to one organisation. */
import { createDatabaseClient } from "../db/connection.js";

export const botKinds = ["shift_filler", "timesheet_chaser", "invoice_run", "overdue_followup", "note_checker", "news_watch", "roster_builder", "lead_triage", "budget_watch", "policy_watch", "custom"] as const;
export type BotKind = (typeof botKinds)[number];
export const botSchedules = ["manual", "daily", "weekdays", "weekly", "fortnightly"] as const;
export type BotSchedule = (typeof botSchedules)[number];
/** The first six faces, kept so bots made before shapes existed still look the same. */
export const botPersonas = ["sunny", "sky", "mint", "plum", "rose", "slate"] as const;
/** A personality is a shape and a colour, stored as "apple:red". */
export const botShapes = ["blob", "apple", "pear", "orange", "lemon", "strawberry", "berry"] as const;
export const botColours = ["orange", "red", "pink", "violet", "blue", "teal", "green", "gold", "charcoal"] as const;
export type BotPersona = string;
export function isPersona(value: string) {
  if ((botPersonas as readonly string[]).includes(value)) return true;
  const [shape, colour, extra] = value.split(":");
  return extra === undefined && (botShapes as readonly string[]).includes(shape ?? "") && (botColours as readonly string[]).includes(colour ?? "");
}
/** `brief` is the same finding with no participant named, safe to put in an email. Findings without one are only counted there. */
export interface Finding { title: string; detail: string; brief?: string; page?: string; tone?: "info" | "warning" | "done";
  /** A page on the web to read (news items only), and who published it. */
  url?: string; source?: string }
/** What started a run: a person, the clock, a worker answering an offer, or something being submitted. */
export type BotTrigger = "manual" | "schedule" | "answer" | "event";
export const botNotify = ["off", "attention", "always"] as const;
export type BotNotify = (typeof botNotify)[number];
export const answerHourChoices = [2, 4, 12, 24, 48] as const;
/**
 * Things that can start a bot besides the clock. `area` is the part of the workspace it belongs to (the screen
 * groups them by it); `says` is how the event is described to a custom bot.
 */
export const botEvents = [
  { key: "note.submitted", area: "Shift notes", label: "When a shift note is submitted", says: "a support worker submitted a shift note" },
  { key: "shift.opened", area: "Roster", label: "When a shift is left without a worker", says: "a shift was created or left without a worker" },
  { key: "shift.completed", area: "Roster", label: "When a worker clocks out of a shift", says: "a worker clocked out of a shift" },
  { key: "timesheet.ready", area: "Accounting & payroll", label: "When a timesheet comes in", says: "a completed shift became a timesheet waiting for approval" },
  { key: "candidate.applied", area: "Recruitment", label: "When someone applies for a job", says: "someone applied for a job" },
  { key: "incident.reported", area: "Incidents", label: "When an incident is reported", says: "someone reported an incident" },
] as const;
export type BotEventKey = (typeof botEvents)[number]["key"];
export const botEventKeys = botEvents.map((event) => event.key) as [BotEventKey, ...BotEventKey[]];
/** Which events each kind of bot can react to, and which it reacts to until someone chooses otherwise. Custom bots can use any. */
export const eventsFor: Record<BotKind, { allowed: readonly BotEventKey[]; preset: readonly BotEventKey[] }> = {
  shift_filler: { allowed: ["shift.opened"], preset: [] },
  timesheet_chaser: { allowed: ["timesheet.ready"], preset: [] },
  invoice_run: { allowed: [], preset: [] },
  overdue_followup: { allowed: [], preset: [] },
  note_checker: { allowed: ["note.submitted"], preset: ["note.submitted"] },
  news_watch: { allowed: [], preset: [] },
  roster_builder: { allowed: [], preset: [] },
  lead_triage: { allowed: [], preset: [] },
  budget_watch: { allowed: [], preset: [] },
  policy_watch: { allowed: [], preset: [] },
  custom: { allowed: botEventKeys, preset: [] },
};
export interface BotRun { id: string; trigger: BotTrigger; status: "ok" | "failed"; summary: string; findings: Finding[]; startedAt: string; finishedAt?: string; emailStatus?: "sent" | "failed" | "not_set_up" | "no_recipient"; emailCount?: number }
export interface Bot { id: string; organisationId: string; kind: BotKind; name: string; persona: BotPersona; prompt: string; schedule: BotSchedule; runHour: number; mode: "suggest" | "act"; enabled: boolean;
  /** When the owners are emailed: never, when it did something or needs a person, or after every run. */
  notify: BotNotify;
  /** How long a worker has to answer a shift this bot offers them. */
  answerHours: number;
  /** What else starts it, besides its schedule. */
  events: BotEventKey[];
  nextRunAt?: string; lastRunAt?: string; createdBy?: string; lastRun?: BotRun }
/** A worker's answer to an offer a bot made, waiting for the bot to deal with it. */
export interface OfferAnswer { offerId: string; botId: string; organisationId: string; shiftId: string; status: "accepted" | "declined" | "expired" | "withdrawn"; workerName: string; startsAt: string }
export interface OfferOnShift { shiftId: string; employeeId: string; workerName: string; status: string; expiresAt: string; createdAt: string }
const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
/** The newer bot features arrive with a database update; this says so in a way the route can turn into a clear message. */
export class BotUpdateNeeded extends Error {}

/** The ready-made bots every organisation starts with: paused, so nothing happens until someone switches one on. */
export const defaultBots: Array<{ kind: Exclude<BotKind, "custom">; name: string; persona: BotPersona; schedule: BotSchedule; runHour: number }> = [
  { kind: "shift_filler", name: "Rosie", persona: "sunny", schedule: "daily", runHour: 7 },
  { kind: "timesheet_chaser", name: "Tick", persona: "sky", schedule: "weekdays", runHour: 9 },
  { kind: "invoice_run", name: "Penny", persona: "mint", schedule: "fortnightly", runHour: 8 },
  { kind: "overdue_followup", name: "Chase", persona: "rose", schedule: "weekdays", runHour: 10 },
  { kind: "note_checker", name: "Scribe", persona: "plum", schedule: "daily", runHour: 16 },
  { kind: "news_watch", name: "Scout", persona: "slate", schedule: "weekly", runHour: 8 },
  { kind: "roster_builder", name: "Mason", persona: "blob:teal", schedule: "daily", runHour: 6 },
  { kind: "lead_triage", name: "Ivy", persona: "berry:violet", schedule: "weekdays", runHour: 8 },
  { kind: "budget_watch", name: "Bea", persona: "lemon:gold", schedule: "weekly", runHour: 7 },
  { kind: "policy_watch", name: "Dot", persona: "pear:blue", schedule: "weekly", runHour: 9 },
];

/**
 * The next time a bot should run: the next occurrence of its hour in the organisation's own time zone,
 * on a day its schedule allows. Fortnightly bots run on alternating weeks counted from a fixed Monday.
 */
export function nextRun(schedule: BotSchedule, runHour: number, timeZone: string, from = new Date()): Date | undefined {
  if (schedule === "manual") return undefined;
  const parts = new Intl.DateTimeFormat("en-AU", { timeZone, hour: "numeric", hourCycle: "h23", weekday: "short" });
  const start = new Date(Math.ceil((from.getTime() + 1) / 3_600_000) * 3_600_000); // the next whole hour
  for (let step = 0; step < 24 * 15; step += 1) {
    const moment = new Date(start.getTime() + step * 3_600_000);
    const local = Object.fromEntries(parts.formatToParts(moment).map((part) => [part.type, part.value]));
    if (Number(local.hour) !== runHour) continue;
    const weekday = local.weekday;
    if (schedule === "weekdays" && (weekday === "Sat" || weekday === "Sun")) continue;
    if ((schedule === "weekly" || schedule === "fortnightly") && weekday !== "Mon") continue;
    if (schedule === "fortnightly" && Math.floor(moment.getTime() / (7 * 86_400_000)) % 2 !== 0) continue;
    return moment;
  }
  return undefined;
}

/** The stored list, limited to what this kind of bot may react to. Nothing stored means the kind's own default. */
function readEvents(kind: BotKind, stored: string | null | undefined): BotEventKey[] {
  const rule = eventsFor[kind] ?? eventsFor.custom;
  if (stored == null) return [...rule.preset];
  return stored.split(",").filter((key): key is BotEventKey => (rule.allowed as readonly string[]).includes(key));
}

export function createBotStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 2);
  const stamp = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
  const runRow = (row: Record<string, unknown>): BotRun => ({ id: row.id as string, trigger: row.trigger as BotRun["trigger"], status: row.status as BotRun["status"], summary: row.summary as string, findings: (row.findings as Finding[]) ?? [], startedAt: stamp(row.started_at)!, finishedAt: stamp(row.finished_at), emailStatus: (row.email_status as BotRun["emailStatus"]) ?? undefined, emailCount: row.email_count == null ? undefined : Number(row.email_count) });
  const botRow = (row: Record<string, unknown>): Bot => ({ id: row.id as string, organisationId: row.organisation_id as string, kind: row.kind as BotKind, name: row.name as string, persona: row.persona as BotPersona, prompt: row.prompt as string, schedule: row.schedule as BotSchedule, runHour: Number(row.run_hour), mode: row.mode as Bot["mode"], enabled: Boolean(row.enabled), notify: (row.notify as BotNotify) ?? "attention", answerHours: Number(row.answer_hours ?? 12), events: readEvents(row.kind as BotKind, row.triggers as string | null | undefined), nextRunAt: stamp(row.next_run_at), lastRunAt: stamp(row.last_run_at), createdBy: (row.created_by as string) ?? undefined });
  const timeZone = async (organisationId: string) => ((await sql`select timezone from organisations where id = ${organisationId}`)[0]?.timezone as string) ?? "Australia/Sydney";

  return {
    close: () => sql.end({ timeout: 2 }),
    async list(organisationId: string, actorUserId?: string): Promise<Bot[]> {
      // First visit: give the organisation its ready-made bots.
      for (const bot of defaultBots) {
        try { await sql`insert into bots (organisation_id, kind, name, persona, schedule, run_hour, created_by) values (${organisationId}, ${bot.kind}, ${bot.name}, ${bot.persona}, ${bot.schedule}, ${bot.runHour}, ${actorUserId ?? null}) on conflict do nothing`; }
        // A newer ready-made bot the database does not know yet (23514): it appears once the database update is applied.
        catch (error) { if ((error as { code?: string }).code !== "23514") throw error; }
      }
      const rows = await sql`select b.*, (select row_to_json(r) from (select * from bot_runs r where r.bot_id = b.id order by r.started_at desc limit 1) r) as last_run
        from bots b where b.organisation_id = ${organisationId} order by (b.kind = 'custom'), b.created_at`;
      return rows.map((row) => ({ ...botRow(row), lastRun: row.last_run ? runRow(row.last_run as Record<string, unknown>) : undefined }));
    },
    async get(organisationId: string, botId: string) { const [row] = await sql`select * from bots where organisation_id = ${organisationId} and id = ${botId}`; return row ? botRow(row) : undefined; },
    async create(organisationId: string, actorUserId: string, input: { name: string; persona: BotPersona; prompt: string; schedule: BotSchedule; runHour: number }) {
      const [row] = await sql`insert into bots (organisation_id, kind, name, persona, prompt, schedule, run_hour, mode, created_by) values (${organisationId}, 'custom', ${input.name}, ${input.persona}, ${input.prompt}, ${input.schedule}, ${input.runHour}, 'suggest', ${actorUserId}) returning *`;
      return botRow(row!);
    },
    async update(organisationId: string, botId: string, input: Partial<Pick<Bot, "name" | "persona" | "prompt" | "schedule" | "runHour" | "mode" | "enabled" | "notify" | "answerHours" | "events">>) {
      const current = await this.get(organisationId, botId);
      if (!current) return undefined;
      const next = { ...current, ...input };
      // A switched-on bot with a schedule always knows when it runs next; otherwise it has no next run.
      const due = next.enabled ? nextRun(next.schedule, next.runHour, await timeZone(organisationId)) : undefined;
      // The newer settings are only written when they were sent, so everything else keeps working before the database update.
      const triggers = next.events.filter((key) => eventsFor[current.kind].allowed.includes(key)).join(",");
      try {
        const [row] = await sql`update bots set name = ${next.name}, persona = ${next.persona}, prompt = ${current.kind === "custom" ? next.prompt : ""}, schedule = ${next.schedule}, run_hour = ${next.runHour}, mode = ${next.mode}, enabled = ${next.enabled},
          ${input.notify !== undefined ? sql`notify = ${next.notify},` : sql``} ${input.answerHours !== undefined ? sql`answer_hours = ${next.answerHours},` : sql``} ${input.events !== undefined ? sql`triggers = ${triggers},` : sql``} next_run_at = ${due ? due.toISOString() : null}, updated_at = now() where organisation_id = ${organisationId} and id = ${botId} returning *`;
        return row ? botRow(row) : undefined;
      } catch (error) { if (missing(error)) throw new BotUpdateNeeded(); throw error; }
    },
    async remove(organisationId: string, botId: string) { return (await sql`delete from bots where organisation_id = ${organisationId} and id = ${botId} and kind = 'custom' returning id`).length > 0; },
    async runs(organisationId: string, botId: string): Promise<BotRun[]> { return (await sql`select * from bot_runs where organisation_id = ${organisationId} and bot_id = ${botId} order by started_at desc limit 20`).map(runRow); },
    async recordRun(bot: Bot, trigger: BotRun["trigger"], result: { status: BotRun["status"]; summary: string; findings: Finding[] }, startedAt: Date) {
      const insert = (as: BotRun["trigger"]) => sql`insert into bot_runs (bot_id, organisation_id, trigger, status, summary, findings, started_at, finished_at) values (${bot.id}, ${bot.organisationId}, ${as}, ${result.status}, ${result.summary}, ${sql.json(result.findings as never)}, ${startedAt.toISOString()}, now()) returning *`;
      // Before the database update the newer kinds of trigger are not accepted (23514): keep the run, filed as a scheduled one.
      const [row] = await insert(trigger).catch((error) => { if ((error as { code?: string }).code === "23514") return insert("schedule"); throw error; });
      await sql`update bots set last_run_at = now() where id = ${bot.id}`;
      return runRow(row!);
    },
    /** Bots whose time has come. Each is claimed by moving its next run forward first, so two servers never run the same bot twice. */
    async claimDue(): Promise<Bot[]> {
      const due = await sql`select b.*, o.timezone from bots b join organisations o on o.id = b.organisation_id where b.enabled and b.schedule <> 'manual' and b.next_run_at <= now() order by b.next_run_at limit 20`;
      const claimed: Bot[] = [];
      for (const row of due) {
        const next = nextRun(row.schedule, Number(row.run_hour), row.timezone);
        const taken = await sql`update bots set next_run_at = ${next ? next.toISOString() : null} where id = ${row.id} and next_run_at = ${row.next_run_at} returning id`;
        if (taken.length) claimed.push(botRow(row));
      }
      return claimed;
    },
    /** Whether the database has what the newer workflows need (offers with a time limit, reminders, email alerts). */
    async ready() { try { await sql`select bot_id, settled_at from shift_offers limit 1`; await sql`select 1 from bot_actions limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },
    async markEmailed(runId: string, status: NonNullable<BotRun["emailStatus"]>, count: number) {
      try { await sql`update bot_runs set email_status = ${status}, email_count = ${count} where id = ${runId}`; } catch (error) { if (!missing(error)) throw error; }
    },
    async organisation(organisationId: string) {
      const [row] = await sql`select name, timezone, contact_email from organisations where id = ${organisationId}`;
      return { name: (row?.name as string) ?? "your organisation", timeZone: (row?.timezone as string) ?? "Australia/Sydney", contactEmail: (row?.contact_email as string) ?? undefined };
    },
    /** The people who own the organisation: bot alerts go to them. */
    async owners(organisationId: string): Promise<Array<{ email: string; firstName: string }>> {
      const rows = await sql`select u.email, u.first_name from memberships m join users u on u.id = m.user_id where m.organisation_id = ${organisationId} and m.role = 'owner' and m.custom_role_id is null and m.status = 'active' and u.is_active order by m.created_at`;
      return rows.map((row) => ({ email: row.email as string, firstName: row.first_name as string }));
    },
    async userContact(organisationId: string, userId: string) {
      const [row] = await sql`select u.email, u.first_name from memberships m join users u on u.id = m.user_id where m.organisation_id = ${organisationId} and m.user_id = ${userId} and m.status = 'active' and u.is_active`;
      return row ? { email: row.email as string, firstName: row.first_name as string } : undefined;
    },
    /** Workers who can sign in (their email belongs to an active member), so an offer can actually reach them. */
    async workersWhoCanSignIn(organisationId: string): Promise<Map<string, string>> {
      const rows = await sql`select e.id, e.email from employees e where e.organisation_id = ${organisationId}
        and exists (select 1 from memberships m join users u on u.id = m.user_id where m.organisation_id = e.organisation_id and m.status = 'active' and u.is_active and lower(u.email) = employee_sign_in_email(e.user_id, e.email))`;
      return new Map(rows.map((row) => [row.id as string, row.email as string]));
    },
    /** Every offer ever made for these shifts, newest first: who is being waited on and who has already said no. */
    async offersOn(organisationId: string, shiftIds: string[]): Promise<OfferOnShift[]> {
      if (!shiftIds.length) return [];
      const rows = await sql`select o.shift_id, o.employee_id, o.status, o.expires_at, o.created_at, trim(e.first_name || ' ' || e.last_name) as worker_name
        from shift_offers o join employees e on e.id = o.employee_id where o.organisation_id = ${organisationId} and o.shift_id in ${sql(shiftIds)} order by o.created_at desc`;
      return rows.map((row) => ({ shiftId: row.shift_id as string, employeeId: row.employee_id as string, workerName: row.worker_name as string, status: row.status as string, expiresAt: stamp(row.expires_at)!, createdAt: stamp(row.created_at)! }));
    },
    async tagOffer(offerId: string, botId: string) { try { await sql`update shift_offers set bot_id = ${botId} where id = ${offerId}`; } catch (error) { if (!missing(error)) throw error; } },
    /** What an offer email needs: who to write to and when. Only for workers who can sign in to answer. */
    async offerContact(organisationId: string, offerId: string) {
      const [row] = await sql`select e.email, e.first_name, s.starts_at, s.ends_at, o.expires_at, o.status from shift_offers o join employees e on e.id = o.employee_id join shifts s on s.id = o.shift_id
        where o.organisation_id = ${organisationId} and o.id = ${offerId}
          and exists (select 1 from memberships m join users u on u.id = m.user_id where m.organisation_id = o.organisation_id and m.status = 'active' and u.is_active and lower(u.email) = employee_sign_in_email(e.user_id, e.email))`;
      return row ? { email: row.email as string, firstName: row.first_name as string, startsAt: stamp(row.starts_at)!, endsAt: stamp(row.ends_at)!, expiresAt: stamp(row.expires_at)!, status: row.status as string } : undefined;
    },
    /**
     * Answers to bot-made offers that nobody has dealt with yet. Offers whose time ran out are closed first.
     * Each answer is claimed as it is read, so two servers never act on the same one.
     */
    async claimAnswers(): Promise<OfferAnswer[]> {
      await sql`update shift_offers set status = 'expired' where bot_id is not null and status = 'pending' and expires_at <= now()`;
      const rows = await sql`update shift_offers o set settled_at = now() from employees e, shifts s
        where e.id = o.employee_id and s.id = o.shift_id and o.bot_id is not null and o.settled_at is null and o.status <> 'pending'
        returning o.id, o.bot_id, o.organisation_id, o.shift_id, o.status, trim(e.first_name || ' ' || e.last_name) as worker_name, s.starts_at`;
      return rows.map((row) => ({ offerId: row.id as string, botId: row.bot_id as string, organisationId: row.organisation_id as string, shiftId: row.shift_id as string, status: row.status as OfferAnswer["status"], workerName: row.worker_name as string, startsAt: stamp(row.starts_at)! }));
    },
    /** Switched-on bots in this organisation that react to this event. */
    async listening(organisationId: string, key: BotEventKey): Promise<Bot[]> {
      try { return (await sql`select * from bots where organisation_id = ${organisationId} and enabled`).map(botRow).filter((bot) => bot.events.includes(key)); }
      catch (error) { if (missing(error)) return []; throw error; }
    },
    /** Acting needs a person to act as. A bot with nobody behind it takes the person who is setting it up. */
    async sponsor(organisationId: string, botId: string, userId: string) { await sql`update bots set created_by = ${userId} where organisation_id = ${organisationId} and id = ${botId} and (created_by is null or not exists (select 1 from memberships m where m.organisation_id = bots.organisation_id and m.user_id = bots.created_by and m.status = 'active'))`; },
    async byId(botId: string) { const [row] = await sql`select * from bots where id = ${botId}`; return row ? botRow(row) : undefined; },
    async byKind(organisationId: string, kind: BotKind) { const [row] = await sql`select * from bots where organisation_id = ${organisationId} and kind = ${kind} order by created_at limit 1`; return row ? botRow(row) : undefined; },
    /** How many times something has already been done about each record, and when last. */
    async actions(organisationId: string, kind: string, subjectIds: string[]): Promise<Map<string, { count: number; lastAt: string }>> {
      if (!subjectIds.length) return new Map();
      const rows = await sql`select subject_id, count(*) as count, max(created_at) as last_at from bot_actions where organisation_id = ${organisationId} and kind = ${kind} and subject_id in ${sql(subjectIds)} group by subject_id`;
      return new Map(rows.map((row) => [row.subject_id as string, { count: Number(row.count), lastAt: stamp(row.last_at)! }]));
    },
    async recordAction(organisationId: string, kind: string, subjectId: string) { await sql`insert into bot_actions (organisation_id, kind, subject_id) values (${organisationId}, ${kind}, ${subjectId})`; },
    /**
     * Completed shifts from the last week that ended over a day ago with no note, and notes waiting for review that are
     * too short to rely on. `noteId` narrows the second list to one note (used the moment a note is submitted).
     */
    async noteGaps(organisationId: string, noteId?: string) {
      const missingNotes = noteId ? [] : await sql`select s.id as shift_id, trim(p.first_name || ' ' || p.last_name) as participant, coalesce(nullif(trim(coalesce(e.first_name, '') || ' ' || coalesce(e.last_name, '')), ''), 'No worker') as worker, e.first_name as worker_first, e.email as worker_email, s.ends_at
        from shifts s join participants p on p.id = s.participant_id left join employees e on e.id = s.employee_id
        where s.organisation_id = ${organisationId} and s.status = 'completed' and s.ends_at between now() - interval '7 days' and now() - interval '24 hours'
          and not exists (select 1 from shift_notes n where n.shift_id = s.id) order by s.ends_at desc limit 50`;
      const thin = await sql`select n.id, trim(p.first_name || ' ' || p.last_name) as participant, coalesce(nullif(p.preferred_name, ''), p.first_name) as participant_first, n.body, n.author_user_id, u.email as author_email, u.first_name as author_first, trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')) as author
        from shift_notes n join participants p on p.id = n.participant_id left join users u on u.id = n.author_user_id
        where n.organisation_id = ${organisationId} and n.status = 'submitted' and length(trim(n.body)) < 160 ${noteId ? sql`and n.id = ${noteId}` : sql`and n.created_at > now() - interval '7 days'`} order by n.created_at desc limit 50`;
      // Notes that say an incident happened but name no incident report (none before the database update that adds reports).
      const unreported = await sql`select n.id, trim(p.first_name || ' ' || p.last_name) as participant, n.author_user_id, u.first_name as author_first, trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')) as author, n.created_at
        from shift_notes n join participants p on p.id = n.participant_id left join users u on u.id = n.author_user_id
        where n.organisation_id = ${organisationId} and n.incident_occurred and n.incident_id is null ${noteId ? sql`and n.id = ${noteId}` : sql`and n.created_at > now() - interval '7 days'`} order by n.created_at desc limit 50`
        .catch((error) => { if (missing(error)) return []; throw error; });
      return {
        unreported: unreported.map((row) => ({ noteId: row.id as string, participant: row.participant as string, authorUserId: (row.author_user_id as string) ?? undefined, authorFirst: (row.author_first as string) ?? undefined, author: ((row.author as string) || "the author").trim(), at: stamp(row.created_at)! })),
        missing: missingNotes.map((row) => ({ shiftId: row.shift_id as string, participant: row.participant as string, worker: row.worker as string, workerFirst: (row.worker_first as string) ?? undefined, workerEmail: (row.worker_email as string) ?? undefined, endedAt: stamp(row.ends_at)! })),
        thin: thin.map((row) => ({ noteId: row.id as string, participant: row.participant as string, participantFirst: row.participant_first as string, body: row.body as string, authorUserId: (row.author_user_id as string) ?? undefined, authorEmail: (row.author_email as string) ?? undefined, authorFirst: (row.author_first as string) ?? undefined, author: ((row.author as string) || "the author").trim() })),
      };
    },
    /** Bots that are switched on, each with its latest run: for the faces on Home and in the side menu. */
    async presence(organisationId: string) {
      const rows = await sql`select b.*, (select row_to_json(r) from (select * from bot_runs r where r.bot_id = b.id order by r.started_at desc limit 1) r) as last_run
        from bots b where b.organisation_id = ${organisationId} and b.enabled order by (b.kind = 'custom'), b.created_at`;
      return rows.map((row) => ({ ...botRow(row), lastRun: row.last_run ? runRow(row.last_run as Record<string, unknown>) : undefined }));
    },
    /** The newest finished news read-up from the last two weeks, while the news bot is switched on. */
    async briefing(organisationId: string) {
      const [row] = await sql`select b.name, b.persona, r.id, r.started_at, r.findings from bots b join bot_runs r on r.bot_id = b.id
        where b.organisation_id = ${organisationId} and b.kind = 'news_watch' and b.enabled and r.status = 'ok' and jsonb_array_length(r.findings) > 0 and r.started_at > now() - interval '14 days' order by r.started_at desc limit 1`;
      return row ? { runId: row.id as string, botName: row.name as string, persona: row.persona as BotPersona, at: stamp(row.started_at)!, items: ((row.findings as Finding[]) ?? []).filter((item) => item.url).map((item) => ({ title: item.title, summary: item.detail, url: item.url!, source: item.source ?? "" })) } : undefined;
    },
    /** Links the news bot has already reported, so it does not repeat itself. */
    async reportedLinks(botId: string): Promise<string[]> {
      const rows = await sql`select findings from bot_runs where bot_id = ${botId} and status = 'ok' order by started_at desc limit 6`;
      return rows.flatMap((row) => ((row.findings as Finding[]) ?? []).flatMap((item) => (item.url ? [item.url] : [])));
    },
  };
}
export type BotStore = ReturnType<typeof createBotStore>;
