/**
 * Repeating schedules, the roster builder, and when each worker can work. Every statement is scoped to one organisation.
 *
 * Building is safe to repeat: each shift made from a schedule carries the schedule and the date it stands for, and a
 * unique index keeps one shift per occurrence. A shift a coordinator moved keeps its place in the pattern (it is not
 * made again); one they skipped or cancelled stays skipped.
 */
import { createDatabaseClient } from "../db/connection.js";
import { availabilityProblem, rankWorkers, whyNot, type AvailabilityWindow, type LeavePeriod, type MatchCandidate, type TimeSpan, type WorkerAvailability } from "./matching.js";
import { addDays, describePattern, dueOccurrences, landsOn, localToday, nextDates, occurrenceOn, type SchedulePattern } from "./occurrences.js";

export interface Schedule extends SchedulePattern {
  id: string; participantId: string; participantName: string; participantStatus: string;
  location: string; notes: string; supportRateId?: string; supportRateName?: string;
  preferredEmployeeId?: string; preferredWorkerName?: string; paused: boolean;
  summary: string; nextDates: string[]; skips: string[]; upcoming: number; createdAt: string; updatedAt: string;
}
export interface ScheduleInput {
  participantId: string; days: number[]; startTime: string; endTime: string; everyWeeks: 1 | 2; startsOn: string; endsOn?: string | null;
  location: string; notes: string; supportRateId?: string | null; preferredEmployeeId?: string | null; paused?: boolean;
}
export interface RosterSettings { buildWeeks: number; buildStatus: "draft" | "published" }
export interface PlannedShift { scheduleId: string; participantId: string; participantName: string; occursOn: string; startsAt: string; endsAt: string; employeeId?: string; workerName?: string; preferredWorkerName?: string; why?: string; shiftId?: string }
export interface BuildResult { weeks: number; status: "draft" | "published"; schedules: number; planned: PlannedShift[]; created: PlannedShift[]; waiting: Array<{ participantName: string; reason: string }>; endingSoon: Array<{ participantName: string; summary: string; endsOn: string }>; timeZone: string }

/** The newer roster features arrive with a database update; this says so in a way a route can turn into a clear message. */
export class RosterUpdateNeeded extends Error {}
const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
const guard = async <T>(work: () => Promise<T>): Promise<T> => { try { return await work(); } catch (error) { if (missing(error)) throw new RosterUpdateNeeded(); throw error; } };
const stamp = (value: unknown) => new Date(value as string | Date).toISOString();
const DEFAULTS: RosterSettings = { buildWeeks: 2, buildStatus: "draft" };
const SKIP_NOTE = "Skipped: not needed this time.";

export function createRosterStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 2);
  const timeZone = async (organisationId: string) => ((await sql`select timezone from organisations where id = ${organisationId}`)[0]?.timezone as string) || "Australia/Sydney";

  const scheduleRow = (row: Record<string, unknown>, zone: string): Schedule => {
    const pattern: SchedulePattern = { days: (row.days as number[]).map(Number), startTime: row.start_time as string, endTime: row.end_time as string, everyWeeks: Number(row.every_weeks) as 1 | 2, startsOn: row.starts_on as string, endsOn: (row.ends_on as string) ?? undefined };
    return {
      ...pattern, id: row.id as string, participantId: row.participant_id as string, participantName: row.participant_name as string, participantStatus: row.participant_status as string,
      location: row.location as string, notes: row.notes as string, supportRateId: (row.support_rate_id as string) ?? undefined, supportRateName: (row.rate_name as string) ?? undefined,
      preferredEmployeeId: (row.preferred_employee_id as string) ?? undefined, preferredWorkerName: (row.worker_name as string) ?? undefined, paused: Boolean(row.paused),
      summary: describePattern(pattern), nextDates: row.paused ? [] : nextDates(pattern, zone, 3), skips: ((row.skips as string[]) ?? []).filter(Boolean).sort(), upcoming: Number(row.upcoming ?? 0),
      createdAt: stamp(row.created_at), updatedAt: stamp(row.updated_at),
    };
  };
  const scheduleQuery = (organisationId: string) => sql`select s.id, s.participant_id, s.days, s.start_time, s.end_time, s.every_weeks, s.starts_on::text as starts_on, s.ends_on::text as ends_on,
      s.location, s.notes, s.support_rate_id, s.preferred_employee_id, s.paused, s.created_at, s.updated_at,
      trim(coalesce(nullif(p.preferred_name, ''), p.first_name) || ' ' || p.last_name) as participant_name, p.status::text as participant_status,
      r.name as rate_name, trim(e.first_name || ' ' || e.last_name) as worker_name,
      (select array_agg(k.occurs_on::text) from schedule_skips k where k.schedule_id = s.id and k.occurs_on >= current_date - 1) as skips,
      (select count(*) from shifts x where x.schedule_id = s.id and x.starts_at > now() and x.status <> 'cancelled') as upcoming
    from support_schedules s join participants p on p.id = s.participant_id left join support_rates r on r.id = s.support_rate_id left join employees e on e.id = s.preferred_employee_id
    where s.organisation_id = ${organisationId}`;

  /** Worker availability for the organisation, keyed by worker. Workers with nothing stored are "not set". */
  async function availabilityMap(organisationId: string, employeeIds?: string[]): Promise<Map<string, WorkerAvailability>> {
    const only = employeeIds?.length ? sql`and employee_id in ${sql(employeeIds)}` : sql``;
    const [windows, set, leave] = await Promise.all([
      sql`select employee_id, weekday, starts, ends from worker_availability where organisation_id = ${organisationId} ${only} order by weekday, starts`,
      sql`select employee_id from worker_availability_set where organisation_id = ${organisationId} ${only}`,
      sql`select id, employee_id, starts_on::text as starts_on, ends_on::text as ends_on, kind, note from worker_leave where organisation_id = ${organisationId} and ends_on >= current_date - 1 ${only} order by starts_on`,
    ]);
    const map = new Map<string, WorkerAvailability>();
    const entry = (id: string) => { let found = map.get(id); if (!found) { found = { set: false, windows: [], leave: [] }; map.set(id, found); } return found; };
    for (const row of set) entry(row.employee_id as string).set = true;
    for (const row of windows) entry(row.employee_id as string).windows.push({ weekday: Number(row.weekday), starts: row.starts as string, ends: row.ends as string });
    for (const row of leave) entry(row.employee_id as string).leave.push({ id: row.id as string, startsOn: row.starts_on as string, endsOn: row.ends_on as string, kind: row.kind as LeavePeriod["kind"], note: (row.note as string) || undefined });
    return map;
  }

  /** Every worker, with their live shifts in a window, availability, and how often they have supported a participant. */
  async function candidates(organisationId: string, from: Date, to: Date, participantId?: string): Promise<MatchCandidate[]> {
    const [workers, shifts, availability, history] = await Promise.all([
      sql`select id, first_name, last_name, status::text as status from employees where organisation_id = ${organisationId}`,
      sql`select id, employee_id, starts_at, ends_at from shifts where organisation_id = ${organisationId} and employee_id is not null and status <> 'cancelled' and starts_at < ${to.toISOString()} and ends_at > ${from.toISOString()}`,
      availabilityMap(organisationId).catch((error) => { if (missing(error)) return new Map<string, WorkerAvailability>(); throw error; }),
      participantId ? sql`select employee_id, count(*) as count from shifts where organisation_id = ${organisationId} and participant_id = ${participantId} and status = 'completed' and starts_at > now() - interval '365 days' and employee_id is not null group by employee_id` : Promise.resolve([]),
    ]);
    const before = new Map(history.map((row) => [row.employee_id as string, Number(row.count)]));
    return workers.map((worker) => ({
      id: worker.id as string, firstName: worker.first_name as string, lastName: worker.last_name as string, status: worker.status as string,
      availability: availability.get(worker.id as string) ?? { set: false, windows: [], leave: [] },
      shifts: shifts.filter((shift) => shift.employee_id === worker.id).map((shift) => ({ id: shift.id as string, startsAt: stamp(shift.starts_at), endsAt: stamp(shift.ends_at) })),
      supportedBefore: before.get(worker.id as string) ?? 0,
    }));
  }

  async function settings(organisationId: string): Promise<RosterSettings> {
    const [row] = await sql`select build_weeks, build_status from roster_settings where organisation_id = ${organisationId}`;
    return row ? { buildWeeks: Number(row.build_weeks), buildStatus: row.build_status as RosterSettings["buildStatus"] } : { ...DEFAULTS };
  }
  /** Someone to record as having made the shifts when nobody pressed a button: the first owner. */
  async function fallbackActor(organisationId: string) {
    const [row] = await sql`select m.user_id from memberships m where m.organisation_id = ${organisationId} and m.role = 'owner' and m.status = 'active' order by m.created_at limit 1`;
    return row?.user_id as string | undefined;
  }
  /** Generated shifts from today on that still look exactly as the old pattern made them, and have not started. */
  async function untouched(organisationId: string, schedule: Schedule, zone: string) {
    const rows = await sql`select id, occurs_on::text as occurs_on, starts_at, ends_at, location, employee_id from shifts
      where organisation_id = ${organisationId} and schedule_id = ${schedule.id} and status in ('draft', 'published') and clocked_in_at is null and starts_at > now()`;
    return rows.filter((row) => {
      const was = occurrenceOn(schedule, row.occurs_on as string, zone);
      return stamp(row.starts_at) === was.startsAt && stamp(row.ends_at) === was.endsAt && row.location === schedule.location;
    }).map((row) => ({ id: row.id as string, occursOn: row.occurs_on as string, employeeId: (row.employee_id as string) ?? undefined }));
  }
  async function cancelShifts(organisationId: string, ids: string[], note: string) {
    if (!ids.length) return 0;
    await sql`update shift_offers set status = 'withdrawn', responded_at = now() where organisation_id = ${organisationId} and shift_id in ${sql(ids)} and status = 'pending'`.catch((error) => { if (!missing(error)) throw error; });
    const rows = await sql`update shifts set status = 'cancelled', notes = trim(notes || ' ' || ${note}), updated_at = now() where organisation_id = ${organisationId} and id in ${sql(ids)} and status in ('draft', 'published') and clocked_in_at is null returning id`;
    return rows.length;
  }

  return {
    close: () => sql.end({ timeout: 2 }),
    timeZone,
    candidates,
    availabilityMap,
    /** Whether the database has schedules and availability. */
    async ready() { try { await sql`select 1 from support_schedules limit 1`; await sql`select 1 from worker_availability limit 1`; await sql`select schedule_id, occurs_on from shifts limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },
    settings: (organisationId: string) => guard(() => settings(organisationId)),
    saveSettings: (organisationId: string, input: Partial<RosterSettings>) => guard(async () => {
      const next = { ...(await settings(organisationId)), ...input };
      await sql`insert into roster_settings (organisation_id, build_weeks, build_status) values (${organisationId}, ${next.buildWeeks}, ${next.buildStatus})
        on conflict (organisation_id) do update set build_weeks = excluded.build_weeks, build_status = excluded.build_status, updated_at = now()`;
      return next;
    }),

    // ── Schedules ──────────────────────────────────────────────────────────
    listSchedules: (organisationId: string, participantId?: string) => guard(async () => {
      const zone = await timeZone(organisationId);
      const rows = await sql`${scheduleQuery(organisationId)} ${participantId ? sql`and s.participant_id = ${participantId}` : sql``} order by s.paused, participant_name, s.start_time`;
      return rows.map((row) => scheduleRow(row, zone));
    }),
    getSchedule: (organisationId: string, scheduleId: string) => guard(async () => {
      const [row] = await sql`${scheduleQuery(organisationId)} and s.id = ${scheduleId}`;
      return row ? scheduleRow(row, await timeZone(organisationId)) : undefined;
    }),
    /** Checks the participant, worker and rate belong to the organisation. Returns which one does not, if any. */
    async checkLinks(organisationId: string, input: Partial<ScheduleInput>) {
      if (input.participantId && !(await sql`select 1 from participants where organisation_id = ${organisationId} and id = ${input.participantId}`).length) return "participant";
      if (input.preferredEmployeeId && !(await sql`select 1 from employees where organisation_id = ${organisationId} and id = ${input.preferredEmployeeId}`).length) return "worker";
      if (input.supportRateId && !(await sql`select 1 from support_rates where organisation_id = ${organisationId} and id = ${input.supportRateId}`.catch((error) => { if (missing(error)) return []; throw error; })).length) return "rate";
      return undefined;
    },
    createSchedule: (organisationId: string, actorUserId: string, input: ScheduleInput) => guard(async () => {
      const [row] = await sql`insert into support_schedules (organisation_id, participant_id, days, start_time, end_time, every_weeks, starts_on, ends_on, location, notes, support_rate_id, preferred_employee_id, paused, created_by)
        values (${organisationId}, ${input.participantId}, ${input.days}, ${input.startTime}, ${input.endTime}, ${input.everyWeeks}, ${input.startsOn}, ${input.endsOn ?? null}, ${input.location}, ${input.notes}, ${input.supportRateId ?? null}, ${input.preferredEmployeeId ?? null}, ${input.paused ?? false}, ${actorUserId}) returning id`;
      return row!.id as string;
    }),
    /**
     * Change a schedule. With `applyToFuture`, upcoming shifts it made (that nobody has changed by hand) follow the new
     * pattern: their times, place and notes are updated, and dates the pattern no longer lands on are cancelled.
     */
    updateSchedule: (organisationId: string, scheduleId: string, input: Partial<Omit<ScheduleInput, "participantId">>, applyToFuture: boolean) => guard(async () => {
      const zone = await timeZone(organisationId);
      const [beforeRow] = await sql`${scheduleQuery(organisationId)} and s.id = ${scheduleId}`;
      if (!beforeRow) return undefined;
      const before = scheduleRow(beforeRow, zone);
      const ahead = applyToFuture ? await untouched(organisationId, before, zone) : [];
      const set = (key: string, value: unknown) => (value === undefined ? sql`` : sql`${sql(key)} = ${value as never},`);
      await sql`update support_schedules set ${set("days", input.days)} ${set("start_time", input.startTime)} ${set("end_time", input.endTime)} ${set("every_weeks", input.everyWeeks)}
        ${set("starts_on", input.startsOn)} ${input.endsOn !== undefined ? sql`ends_on = ${input.endsOn},` : sql``} ${set("location", input.location)} ${set("notes", input.notes)}
        ${input.supportRateId !== undefined ? sql`support_rate_id = ${input.supportRateId},` : sql``} ${input.preferredEmployeeId !== undefined ? sql`preferred_employee_id = ${input.preferredEmployeeId},` : sql``}
        ${set("paused", input.paused)} updated_at = now() where organisation_id = ${organisationId} and id = ${scheduleId}`;
      const [afterRow] = await sql`${scheduleQuery(organisationId)} and s.id = ${scheduleId}`;
      const after = scheduleRow(afterRow!, zone);
      let moved = 0, removed = 0;
      if (applyToFuture && ahead.length) {
        const drop: string[] = [];
        for (const shift of ahead) {
          if (!landsOn(after, shift.occursOn)) { drop.push(shift.id); continue; }
          const next = occurrenceOn(after, shift.occursOn, zone);
          // The usual worker follows the schedule only where the shift was with the old usual worker (or nobody).
          const worker = input.preferredEmployeeId !== undefined && (!shift.employeeId || shift.employeeId === before.preferredEmployeeId) ? after.preferredEmployeeId ?? null : shift.employeeId ?? null;
          await sql`update shifts set starts_at = ${next.startsAt}, ends_at = ${next.endsAt}, location = ${after.location}, notes = ${after.notes}, support_rate_id = ${after.supportRateId ?? null}, employee_id = ${worker}, updated_at = now()
            where organisation_id = ${organisationId} and id = ${shift.id}`;
          moved += 1;
        }
        removed = await cancelShifts(organisationId, drop, "Cancelled: the repeating schedule changed.");
      }
      return { before, after, moved, removed };
    }),
    /** Delete a schedule. With `removeFuture`, its upcoming shifts that nobody changed by hand are cancelled too. */
    deleteSchedule: (organisationId: string, scheduleId: string, removeFuture: boolean) => guard(async () => {
      const zone = await timeZone(organisationId);
      const [row] = await sql`${scheduleQuery(organisationId)} and s.id = ${scheduleId}`;
      if (!row) return undefined;
      const schedule = scheduleRow(row, zone);
      const cancelled = removeFuture ? await cancelShifts(organisationId, (await untouched(organisationId, schedule, zone)).map((shift) => shift.id), "Cancelled: the repeating schedule ended.") : 0;
      await sql`delete from support_schedules where organisation_id = ${organisationId} and id = ${scheduleId}`;
      return { schedule, cancelled };
    }),
    /** Leave one date out. If its shift is already on the roster and has not started, it is cancelled (offers are withdrawn). */
    skip: (organisationId: string, scheduleId: string, occursOn: string, actorUserId: string) => guard(async () => {
      const [schedule] = await sql`select id from support_schedules where organisation_id = ${organisationId} and id = ${scheduleId}`;
      if (!schedule) return undefined;
      await sql`insert into schedule_skips (schedule_id, organisation_id, occurs_on, created_by) values (${scheduleId}, ${organisationId}, ${occursOn}, ${actorUserId}) on conflict do nothing`;
      const shifts = await sql`select id, status, clocked_in_at from shifts where organisation_id = ${organisationId} and schedule_id = ${scheduleId} and occurs_on = ${occursOn}`;
      const started = shifts.some((shift) => shift.clocked_in_at || ["in_progress", "completed"].includes(shift.status as string));
      const cancelled = started ? 0 : await cancelShifts(organisationId, shifts.map((shift) => shift.id as string), SKIP_NOTE);
      return { cancelled, started };
    }),
    /** Put a skipped date back. A shift that was cancelled by the skip comes back as a draft, if it is still ahead. */
    unskip: (organisationId: string, scheduleId: string, occursOn: string) => guard(async () => {
      const removed = await sql`delete from schedule_skips where organisation_id = ${organisationId} and schedule_id = ${scheduleId} and occurs_on = ${occursOn} returning occurs_on`;
      if (!removed.length) return undefined;
      const restored = await sql`update shifts set status = 'draft', notes = trim(replace(notes, ${SKIP_NOTE}, '')), updated_at = now()
        where organisation_id = ${organisationId} and schedule_id = ${scheduleId} and occurs_on = ${occursOn} and status = 'cancelled' and starts_at > now() and position(${SKIP_NOTE} in notes) > 0 returning id`;
      return { restored: restored.length };
    }),
    /** Which schedule (and date) each shift was made from. */
    async tags(organisationId: string, shiftIds: string[]): Promise<Map<string, { scheduleId: string; occursOn: string }>> {
      if (!shiftIds.length) return new Map();
      try {
        const rows = await sql`select id, schedule_id, occurs_on::text as occurs_on from shifts where organisation_id = ${organisationId} and schedule_id is not null and id in ${sql(shiftIds)}`;
        return new Map(rows.map((row) => [row.id as string, { scheduleId: row.schedule_id as string, occursOn: row.occurs_on as string }]));
      } catch (error) { if (missing(error)) return new Map(); throw error; }
    },

    /**
     * Work out (and unless `dryRun`, make) the shifts every active schedule needs from now until the build horizon.
     * Each goes to the schedule's usual worker when they can take it; otherwise it is left open for the open-shift bot.
     */
    build: (organisationId: string, options: { actorUserId?: string; scheduleId?: string; dryRun?: boolean; now?: Date } = {}) => guard(async (): Promise<BuildResult> => {
      const now = options.now ?? new Date();
      const [zone, rules] = await Promise.all([timeZone(organisationId), settings(organisationId)]);
      const today = localToday(zone, now);
      const until = addDays(today, rules.buildWeeks * 7);
      const rows = await sql`${scheduleQuery(organisationId)} ${options.scheduleId ? sql`and s.id = ${options.scheduleId}` : sql``} and not s.paused order by participant_name, s.start_time`;
      const schedules = rows.map((row) => scheduleRow(row, zone));
      const waiting = schedules.filter((schedule) => schedule.participantStatus !== "active").map((schedule) => ({ participantName: schedule.participantName, reason: schedule.participantStatus === "intake" ? "is still in intake, so their schedule waits until they are active" : "is not active, so no shifts are made" }));
      const live = schedules.filter((schedule) => schedule.participantStatus === "active");
      const endingSoon = live.filter((schedule) => schedule.endsOn && schedule.endsOn >= today && schedule.endsOn <= addDays(today, 14)).map((schedule) => ({ participantName: schedule.participantName, summary: schedule.summary, endsOn: schedule.endsOn! }));
      const ids = live.map((schedule) => schedule.id);
      const [existing, skipped] = ids.length ? await Promise.all([
        sql`select schedule_id, occurs_on::text as occurs_on from shifts where organisation_id = ${organisationId} and schedule_id in ${sql(ids)} and occurs_on between ${addDays(today, -1)} and ${until}`,
        sql`select schedule_id, occurs_on::text as occurs_on from schedule_skips where organisation_id = ${organisationId} and schedule_id in ${sql(ids)} and occurs_on between ${addDays(today, -1)} and ${until}`,
      ]) : [[], []];
      const planned: PlannedShift[] = [];
      for (const schedule of live) {
        const done = new Set([...existing, ...skipped].filter((row) => row.schedule_id === schedule.id).map((row) => row.occurs_on as string));
        for (const occurrence of dueOccurrences(schedule, done, today, until, zone, now)) planned.push({ scheduleId: schedule.id, participantId: schedule.participantId, participantName: schedule.participantName, ...occurrence, preferredWorkerName: schedule.preferredWorkerName });
      }
      planned.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
      // The usual worker, checked against everything they already have, including what this build gives them.
      const pool = new Map<string, MatchCandidate[]>();
      const extra: Array<TimeSpan & { employeeId: string }> = [];
      const from = new Date(now.getTime() - 4 * 86_400_000), to = new Date(new Date(`${until}T00:00:00Z`).getTime() + 5 * 86_400_000);
      for (const shift of planned) {
        const schedule = live.find((item) => item.id === shift.scheduleId)!;
        if (!schedule.preferredEmployeeId) { shift.why = "No usual worker"; continue; }
        if (!pool.has(schedule.participantId)) pool.set(schedule.participantId, await candidates(organisationId, from, to, schedule.participantId));
        const person = pool.get(schedule.participantId)!.find((item) => item.id === schedule.preferredEmployeeId);
        if (!person) { shift.why = "The usual worker is no longer in the team"; continue; }
        const reason = whyNot({ ...person, shifts: [...person.shifts, ...extra.filter((item) => item.employeeId === person.id)] }, shift, zone);
        if (reason) { shift.why = `${person.firstName}: ${reason.charAt(0).toLowerCase()}${reason.slice(1)}`; continue; }
        shift.employeeId = person.id; shift.workerName = `${person.firstName} ${person.lastName}`;
        extra.push({ employeeId: person.id, startsAt: shift.startsAt, endsAt: shift.endsAt });
      }
      const created: PlannedShift[] = [];
      if (!options.dryRun && planned.length) {
        const actor = options.actorUserId ?? (await fallbackActor(organisationId));
        if (!actor) throw new Error("NO_ACTOR");
        for (const shift of planned) {
          const schedule = live.find((item) => item.id === shift.scheduleId)!;
          const [row] = await sql`insert into shifts (organisation_id, participant_id, employee_id, starts_at, ends_at, status, location, notes, created_by, schedule_id, occurs_on, support_rate_id)
            values (${organisationId}, ${shift.participantId}, ${shift.employeeId ?? null}, ${shift.startsAt}, ${shift.endsAt}, ${rules.buildStatus}, ${schedule.location}, ${schedule.notes}, ${actor}, ${schedule.id}, ${shift.occursOn}, ${schedule.supportRateId ?? null})
            on conflict (schedule_id, occurs_on) where schedule_id is not null do nothing returning id`;
          if (row) created.push({ ...shift, shiftId: row.id as string });
        }
      }
      return { weeks: rules.buildWeeks, status: rules.buildStatus, schedules: live.length, planned, created, waiting, endingSoon, timeZone: zone };
    }),

    /** One shift's time and participant, for matching. */
    shift: (organisationId: string, shiftId: string) => guard(async () => {
      const [row] = await sql`select id, participant_id, employee_id, starts_at, ends_at, status from shifts where organisation_id = ${organisationId} and id = ${shiftId}`;
      return row ? { id: row.id as string, participantId: row.participant_id as string, employeeId: (row.employee_id as string) ?? undefined, startsAt: stamp(row.starts_at), endsAt: stamp(row.ends_at), status: row.status as string } : undefined;
    }),
    /** For one shift: who can take it, best first, and who cannot and why. */
    match: (organisationId: string, shift: TimeSpan & { id?: string; participantId: string }) => guard(async () => {
      const zone = await timeZone(organisationId);
      const start = new Date(shift.startsAt);
      const people = await candidates(organisationId, new Date(start.getTime() - 4 * 86_400_000), new Date(start.getTime() + 4 * 86_400_000), shift.participantId);
      return rankWorkers(shift, people.map((person) => ({ ...person, shifts: person.shifts.filter((other) => (other as { id?: string }).id !== shift.id) })), zone);
    }),
    /** For one worker and a time: whether it is inside their availability, and if not, why. */
    check: (organisationId: string, employeeId: string, shift: TimeSpan & { id?: string; participantId?: string }) => guard(async () => {
      const zone = await timeZone(organisationId);
      const start = new Date(shift.startsAt);
      const [person] = (await candidates(organisationId, new Date(start.getTime() - 4 * 86_400_000), new Date(start.getTime() + 4 * 86_400_000), shift.participantId)).filter((item) => item.id === employeeId);
      if (!person) return undefined;
      const reason = whyNot({ ...person, status: "active", shifts: person.shifts.filter((other) => (other as { id?: string }).id !== shift.id) }, shift, zone);
      return { ok: !reason, reason, availabilitySet: Boolean(person.availability?.set) };
    }),
    /** Assigned shifts in a window whose worker is away or outside their hours. */
    warnings: (organisationId: string, from: Date, to: Date) => guard(async () => {
      const zone = await timeZone(organisationId);
      const [shifts, availability] = await Promise.all([
        sql`select s.id, s.employee_id, s.starts_at, s.ends_at, trim(e.first_name || ' ' || e.last_name) as worker_name from shifts s join employees e on e.id = s.employee_id
          where s.organisation_id = ${organisationId} and s.status in ('draft', 'published') and s.starts_at >= ${from.toISOString()} and s.starts_at < ${to.toISOString()}`,
        availabilityMap(organisationId),
      ]);
      return shifts.flatMap((shift) => {
        const reason = availabilityProblem(availability.get(shift.employee_id as string), { startsAt: stamp(shift.starts_at), endsAt: stamp(shift.ends_at) }, zone);
        return reason ? [{ shiftId: shift.id as string, employeeId: shift.employee_id as string, workerName: shift.worker_name as string, startsAt: stamp(shift.starts_at), reason }] : [];
      });
    }),

    // ── Availability ───────────────────────────────────────────────────────
    employeeByEmail: (organisationId: string, email: string) => guard(async () => {
      const [row] = await sql`select id, first_name, last_name, status::text as status from employees where organisation_id = ${organisationId} and employee_sign_in_email(user_id, email) = lower(${email}) order by (status = 'active') desc, user_id is null limit 1`;
      return row ? { id: row.id as string, firstName: row.first_name as string, lastName: row.last_name as string, status: row.status as string } : undefined;
    }),
    employee: (organisationId: string, employeeId: string) => guard(async () => {
      const [row] = await sql`select id, first_name, last_name, email, status::text as status from employees where organisation_id = ${organisationId} and id = ${employeeId}`;
      return row ? { id: row.id as string, firstName: row.first_name as string, lastName: row.last_name as string, email: row.email as string, status: row.status as string } : undefined;
    }),
    availabilityOf: (organisationId: string, employeeId: string) => guard(async () => (await availabilityMap(organisationId, [employeeId])).get(employeeId) ?? { set: false, windows: [], leave: [] }),
    /** Replace a worker's weekly hours. An empty list with `set` means they are not available on any day. */
    setAvailability: (organisationId: string, employeeId: string, windows: AvailabilityWindow[], actorUserId: string) => guard(async () => {
      await sql.begin(async (tx) => {
        await tx`delete from worker_availability where organisation_id = ${organisationId} and employee_id = ${employeeId}`;
        for (const window of windows) await tx`insert into worker_availability (organisation_id, employee_id, weekday, starts, ends) values (${organisationId}, ${employeeId}, ${window.weekday}, ${window.starts}, ${window.ends})`;
        await tx`insert into worker_availability_set (employee_id, organisation_id, updated_by) values (${employeeId}, ${organisationId}, ${actorUserId}) on conflict (employee_id) do update set updated_by = excluded.updated_by, updated_at = now()`;
      });
    }),
    /** Back to "not said": the worker counts as available any time. */
    clearAvailability: (organisationId: string, employeeId: string) => guard(async () => {
      await sql`delete from worker_availability where organisation_id = ${organisationId} and employee_id = ${employeeId}`;
      await sql`delete from worker_availability_set where organisation_id = ${organisationId} and employee_id = ${employeeId}`;
    }),
    addLeave: (organisationId: string, employeeId: string, input: { startsOn: string; endsOn: string; kind: LeavePeriod["kind"]; note: string }, actorUserId: string) => guard(async () => {
      const [row] = await sql`insert into worker_leave (organisation_id, employee_id, starts_on, ends_on, kind, note, created_by) values (${organisationId}, ${employeeId}, ${input.startsOn}, ${input.endsOn}, ${input.kind}, ${input.note}, ${actorUserId}) returning id`;
      // Shifts already given to them in that time: the roster needs to know.
      const zone = await timeZone(organisationId);
      const clashes = await sql`select s.id, s.starts_at, trim(coalesce(nullif(p.preferred_name, ''), p.first_name) || ' ' || p.last_name) as participant_name from shifts s join participants p on p.id = s.participant_id
        where s.organisation_id = ${organisationId} and s.employee_id = ${employeeId} and s.status in ('draft', 'published') and s.starts_at > now()
          and (s.starts_at at time zone ${zone})::date <= ${input.endsOn}::date and (s.ends_at at time zone ${zone})::date >= ${input.startsOn}::date order by s.starts_at`;
      return { id: row!.id as string, clashes: clashes.map((shift) => ({ shiftId: shift.id as string, startsAt: stamp(shift.starts_at), participantName: shift.participant_name as string })) };
    }),
    removeLeave: (organisationId: string, employeeId: string, leaveId: string) => guard(async () => (await sql`delete from worker_leave where organisation_id = ${organisationId} and employee_id = ${employeeId} and id = ${leaveId} returning id`).length > 0),
    /** Everyone's availability at once, for the roster and the team list. */
    team: (organisationId: string) => guard(async () => {
      const [workers, map] = await Promise.all([sql`select id, first_name, last_name, status::text as status from employees where organisation_id = ${organisationId} and status in ('active', 'onboarding') order by first_name, last_name`, availabilityMap(organisationId)]);
      return workers.map((worker) => ({ employeeId: worker.id as string, name: `${worker.first_name} ${worker.last_name}`, status: worker.status as string, ...(map.get(worker.id as string) ?? { set: false, windows: [], leave: [] }) }));
    }),
  };
}
export type RosterStore = ReturnType<typeof createRosterStore>;
