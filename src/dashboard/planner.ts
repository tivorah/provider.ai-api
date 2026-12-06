/**
 * Tasks and appointments for the dashboard's Tasks and Appointments widgets.
 *
 * Who sees what is decided by the routes (see `routes/dashboard.ts`); the store only filters by the scope it is given:
 *  - tasks: everyone keeps their own list; managers also see and give out the team's;
 *  - appointments: people who plan the roster or look after participants see the whole calendar, everyone else the
 *    ones they are going to.
 * Done tasks stay listed for a day, so a mis-tap can be undone, and then drop off.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { createDatabaseClient } from "../db/connection.js";
import { MemoryRepository } from "../repositories/index.js";

export const appointmentKinds = ["meeting", "plan_review", "medical", "home_visit", "interview", "training", "other"] as const;
export type AppointmentKind = typeof appointmentKinds[number];
export const appointmentStatuses = ["scheduled", "done", "cancelled"] as const;
export type AppointmentStatus = typeof appointmentStatuses[number];

export interface Task {
  id: string; title: string; notes?: string; dueOn?: string;
  assigneeId?: string; assigneeName?: string; participantId?: string; participantName?: string;
  createdById?: string; createdByName: string; doneAt?: string; doneByName?: string; createdAt: string;
}
export interface TaskInput { title: string; notes?: string | null; dueOn?: string | null; assigneeId?: string | null; participantId?: string | null }
export interface Appointment {
  id: string; title: string; kind: AppointmentKind; startsAt: string; endsAt?: string; location?: string;
  participantId?: string; participantName?: string; attendeeId?: string; attendeeName?: string; notes?: string;
  status: AppointmentStatus; createdById?: string; createdByName: string; createdAt: string;
}
export interface AppointmentInput { title: string; kind: AppointmentKind; startsAt: string; endsAt?: string | null; location?: string | null; participantId?: string | null; attendeeId?: string | null; notes?: string | null }

/** Tasks one person can see: their own (assigned to them or made by them), or the whole team's. */
export interface TaskScope { userId: string; all: boolean }
/** What the notification feed needs about one person's tasks and appointments. */
export interface PlannerFact {
  /** The person's calendar day the counts are for. */
  day: string;
  overdue: number; dueToday: number;
  /** Open tasks someone else gave this person in the last week. */
  given: Array<{ id: string; title: string; by: string; at: string }>;
  /** Appointments this person is going to today (filtered to their calendar day by the caller). */
  appointments: Array<{ id: string; title: string; startsAt: string }>;
}

export interface PlannerStore {
  close(): Promise<void>;
  ready(): Promise<boolean>;
  tasks(organisationId: string, scope: TaskScope, now: Date): Promise<Task[]>;
  task(organisationId: string, id: string): Promise<Task | undefined>;
  addTask(organisationId: string, input: TaskInput, actor: { id: string; name: string }): Promise<Task>;
  updateTask(organisationId: string, id: string, input: Partial<TaskInput> & { done?: boolean }, actorId: string): Promise<Task | undefined>;
  removeTask(organisationId: string, id: string): Promise<boolean>;
  appointments(organisationId: string, window: { from: Date; to: Date; attendeeId?: string }): Promise<Appointment[]>;
  appointment(organisationId: string, id: string): Promise<Appointment | undefined>;
  addAppointment(organisationId: string, input: AppointmentInput, actor: { id: string; name: string }): Promise<Appointment>;
  updateAppointment(organisationId: string, id: string, input: Partial<AppointmentInput> & { status?: AppointmentStatus }): Promise<Appointment | undefined>;
  removeAppointment(organisationId: string, id: string): Promise<boolean>;
  facts(organisationId: string, userId: string, day: { today: string; from: Date; to: Date }): Promise<PlannerFact>;
}

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const missingTable = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
const dayOf = (value: unknown) => (value ? (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10)) : undefined);
const iso = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
const text = (value: unknown) => (value === null || value === undefined || value === "" ? undefined : String(value));
const fullName = (first: unknown, last: unknown) => (first || last ? `${first ?? ""} ${last ?? ""}`.trim() : undefined);

/** Open tasks first, the most pressing at the top: overdue, then by due date (undated last), then newest. Done ones last. */
export function sortTasks(tasks: Task[]) {
  return [...tasks].sort((a, b) => (a.doneAt ? 1 : 0) - (b.doneAt ? 1 : 0)
    || (a.doneAt && b.doneAt ? b.doneAt.localeCompare(a.doneAt) : 0)
    || (a.dueOn ?? "9999").localeCompare(b.dueOn ?? "9999")
    || b.createdAt.localeCompare(a.createdAt));
}

/** Pure: a person's facts from their visible tasks and appointments, so both stores agree. */
export function plannerFact(userId: string, tasks: Task[], appointments: Appointment[], today: string, now: Date): PlannerFact {
  const mine = tasks.filter((task) => !task.doneAt && task.assigneeId === userId);
  return {
    day: today,
    overdue: mine.filter((task) => task.dueOn && task.dueOn < today).length,
    dueToday: mine.filter((task) => task.dueOn === today).length,
    given: mine.filter((task) => task.createdById && task.createdById !== userId && now.getTime() - Date.parse(task.createdAt) <= WEEK)
      .map((task) => ({ id: task.id, title: task.title, by: task.createdByName, at: task.createdAt })),
    appointments: appointments.filter((item) => item.attendeeId === userId && item.status === "scheduled").map((item) => ({ id: item.id, title: item.title, startsAt: item.startsAt })),
  };
}

export function createPostgresPlannerStore(databaseUrl: string): PlannerStore {
  const sql = createDatabaseClient(databaseUrl, 1);
  const task = (row: Record<string, unknown>): Task => ({
    id: String(row.id), title: String(row.title), notes: text(row.notes), dueOn: dayOf(row.due_on),
    assigneeId: text(row.assignee_id), assigneeName: fullName(row.assignee_first, row.assignee_last),
    participantId: text(row.participant_id), participantName: fullName(row.participant_first, row.participant_last),
    createdById: text(row.created_by), createdByName: String(row.created_by_name ?? ""),
    doneAt: iso(row.done_at), doneByName: fullName(row.done_first, row.done_last), createdAt: iso(row.created_at)!,
  });
  const appointment = (row: Record<string, unknown>): Appointment => ({
    id: String(row.id), title: String(row.title), kind: row.kind as AppointmentKind, startsAt: iso(row.starts_at)!, endsAt: iso(row.ends_at),
    location: text(row.location), participantId: text(row.participant_id), participantName: fullName(row.participant_first, row.participant_last),
    attendeeId: text(row.attendee_id), attendeeName: fullName(row.attendee_first, row.attendee_last), notes: text(row.notes),
    status: row.status as AppointmentStatus, createdById: text(row.created_by), createdByName: String(row.created_by_name ?? ""), createdAt: iso(row.created_at)!,
  });
  // Names are read at the time, so a renamed person or participant shows their current name.
  const taskSelect = sql`select t.*, a.first_name as assignee_first, a.last_name as assignee_last,
      coalesce(nullif(p.preferred_name, ''), p.first_name) as participant_first, p.last_name as participant_last,
      d.first_name as done_first, d.last_name as done_last
    from tasks t left join users a on a.id = t.assignee_id left join participants p on p.id = t.participant_id left join users d on d.id = t.done_by`;
  const appointmentSelect = sql`select ap.*, u.first_name as attendee_first, u.last_name as attendee_last,
      coalesce(nullif(p.preferred_name, ''), p.first_name) as participant_first, p.last_name as participant_last
    from appointments ap left join users u on u.id = ap.attendee_id left join participants p on p.id = ap.participant_id`;
  const store: PlannerStore = {
    close: () => sql.end({ timeout: 2 }),
    async ready() { try { await sql`select 1 from tasks limit 1`; await sql`select 1 from appointments limit 1`; return true; } catch (error) { if (missingTable(error)) return false; throw error; } },
    async tasks(organisationId, scope, now) {
      const since = new Date(now.getTime() - DAY);
      const rows = await sql`${taskSelect} where t.organisation_id = ${organisationId} and (t.done_at is null or t.done_at >= ${since})
        ${scope.all ? sql`` : sql`and (t.assignee_id = ${scope.userId} or t.created_by = ${scope.userId})`}
        order by t.done_at nulls first, t.due_on nulls last, t.created_at desc limit 300`;
      return sortTasks(rows.map(task));
    },
    async task(organisationId, id) { const [row] = await sql`${taskSelect} where t.organisation_id = ${organisationId} and t.id = ${id}`; return row ? task(row) : undefined; },
    async addTask(organisationId, input, actor) {
      const [row] = await sql`insert into tasks (organisation_id, title, notes, due_on, assignee_id, participant_id, created_by, created_by_name)
        values (${organisationId}, ${input.title}, ${input.notes ?? null}, ${input.dueOn ?? null}, ${input.assigneeId ?? null}, ${input.participantId ?? null}, ${actor.id}, ${actor.name}) returning id`;
      return (await store.task(organisationId, String(row!.id)))!;
    },
    async updateTask(organisationId, id, input, actorId) {
      const current = await store.task(organisationId, id);
      if (!current) return undefined;
      const pick = <K extends keyof TaskInput>(key: K, fallback: unknown) => (input[key] === undefined ? fallback ?? null : input[key]);
      const done = input.done === undefined ? undefined : input.done;
      await sql`update tasks set title = ${input.title ?? current.title}, notes = ${pick("notes", current.notes) as string | null}, due_on = ${pick("dueOn", current.dueOn) as string | null},
          assignee_id = ${pick("assigneeId", current.assigneeId) as string | null}, participant_id = ${pick("participantId", current.participantId) as string | null},
          done_at = ${done === undefined ? sql`done_at` : done ? sql`coalesce(done_at, now())` : null},
          done_by = ${done === undefined ? sql`done_by` : done ? sql`coalesce(done_by, ${actorId}::uuid)` : null}, updated_at = now()
        where organisation_id = ${organisationId} and id = ${id}`;
      return store.task(organisationId, id);
    },
    async removeTask(organisationId, id) { return (await sql`delete from tasks where organisation_id = ${organisationId} and id = ${id} returning id`).length > 0; },
    async appointments(organisationId, window) {
      const rows = await sql`${appointmentSelect} where ap.organisation_id = ${organisationId} and ap.starts_at >= ${window.from} and ap.starts_at < ${window.to} and ap.status <> 'cancelled'
        ${window.attendeeId ? sql`and ap.attendee_id = ${window.attendeeId}` : sql``} order by ap.starts_at limit 300`;
      return rows.map(appointment);
    },
    async appointment(organisationId, id) { const [row] = await sql`${appointmentSelect} where ap.organisation_id = ${organisationId} and ap.id = ${id}`; return row ? appointment(row) : undefined; },
    async addAppointment(organisationId, input, actor) {
      const [row] = await sql`insert into appointments (organisation_id, title, kind, starts_at, ends_at, location, participant_id, attendee_id, notes, created_by, created_by_name)
        values (${organisationId}, ${input.title}, ${input.kind}, ${input.startsAt}, ${input.endsAt ?? null}, ${input.location ?? null}, ${input.participantId ?? null}, ${input.attendeeId ?? null}, ${input.notes ?? null}, ${actor.id}, ${actor.name}) returning id`;
      return (await store.appointment(organisationId, String(row!.id)))!;
    },
    async updateAppointment(organisationId, id, input) {
      const current = await store.appointment(organisationId, id);
      if (!current) return undefined;
      const pick = <K extends keyof AppointmentInput>(key: K, fallback: unknown) => (input[key] === undefined ? fallback ?? null : input[key]);
      await sql`update appointments set title = ${input.title ?? current.title}, kind = ${input.kind ?? current.kind}, starts_at = ${input.startsAt ?? current.startsAt},
          ends_at = ${pick("endsAt", current.endsAt) as string | null}, location = ${pick("location", current.location) as string | null},
          participant_id = ${pick("participantId", current.participantId) as string | null}, attendee_id = ${pick("attendeeId", current.attendeeId) as string | null},
          notes = ${pick("notes", current.notes) as string | null}, status = ${input.status ?? current.status}, updated_at = now()
        where organisation_id = ${organisationId} and id = ${id}`;
      return store.appointment(organisationId, id);
    },
    async removeAppointment(organisationId, id) { return (await sql`delete from appointments where organisation_id = ${organisationId} and id = ${id} returning id`).length > 0; },
    async facts(organisationId, userId, day) {
      const [tasks, appointments] = await Promise.all([
        sql`${taskSelect} where t.organisation_id = ${organisationId} and t.done_at is null and t.assignee_id = ${userId} limit 300`,
        store.appointments(organisationId, { from: day.from, to: day.to, attendeeId: userId }),
      ]);
      return plannerFact(userId, tasks.map(task), appointments, day.today, new Date());
    },
  };
  return store;
}

/** The same store over the in-memory repository, for tests. */
export function createMemoryPlannerStore(repository: MemoryRepository): PlannerStore {
  type Stored<T> = T & { organisationId: string; doneById?: string };
  const tasks: Array<Stored<Task>> = [];
  const appointments: Array<Stored<Appointment>> = [];
  const userName = (id?: string) => { const user = id ? repository.users.find((item) => item.id === id) : undefined; return user ? `${user.firstName} ${user.lastName}` : undefined; };
  const participantName = (id?: string) => { const found = id ? repository.participants.find((item) => item.id === id) : undefined; return found ? `${found.preferredName || found.firstName} ${found.lastName}` : undefined; };
  const showTask = ({ organisationId: _organisationId, doneById, ...rest }: Stored<Task>): Task => ({ ...rest, assigneeName: userName(rest.assigneeId), participantName: participantName(rest.participantId), doneByName: rest.doneAt ? userName(doneById) : undefined });
  const showAppointment = ({ organisationId: _organisationId, doneById: _doneById, ...rest }: Stored<Appointment>): Appointment => ({ ...rest, attendeeName: userName(rest.attendeeId), participantName: participantName(rest.participantId) });
  const clean = <T extends object>(value: T) => Object.fromEntries(Object.entries(value).map(([key, item]) => [key, item === null ? undefined : item])) as T;
  const store: PlannerStore = {
    async close() {},
    async ready() { return true; },
    async tasks(organisationId, scope, now) {
      const since = now.getTime() - DAY;
      return sortTasks(tasks.filter((item) => item.organisationId === organisationId && (!item.doneAt || Date.parse(item.doneAt) >= since) && (scope.all || item.assigneeId === scope.userId || item.createdById === scope.userId)).map(showTask));
    },
    async task(organisationId, id) { const found = tasks.find((item) => item.organisationId === organisationId && item.id === id); return found ? showTask(found) : undefined; },
    async addTask(organisationId, input, actor) {
      const created: Stored<Task> = { ...clean(input), id: randomUUID(), organisationId, createdById: actor.id, createdByName: actor.name, createdAt: new Date().toISOString() } as Stored<Task>;
      tasks.push(created);
      return showTask(created);
    },
    async updateTask(organisationId, id, input, actorId) {
      const found = tasks.find((item) => item.organisationId === organisationId && item.id === id);
      if (!found) return undefined;
      const { done, ...fields } = input;
      for (const [key, value] of Object.entries(fields)) if (value !== undefined) (found as unknown as Record<string, unknown>)[key] = value ?? undefined;
      if (done === true && !found.doneAt) { found.doneAt = new Date().toISOString(); found.doneById = actorId; }
      if (done === false) { found.doneAt = undefined; found.doneById = undefined; }
      return showTask(found);
    },
    async removeTask(organisationId, id) { const index = tasks.findIndex((item) => item.organisationId === organisationId && item.id === id); if (index < 0) return false; tasks.splice(index, 1); return true; },
    async appointments(organisationId, window) {
      return appointments.filter((item) => item.organisationId === organisationId && item.status !== "cancelled" && Date.parse(item.startsAt) >= window.from.getTime() && Date.parse(item.startsAt) < window.to.getTime() && (!window.attendeeId || item.attendeeId === window.attendeeId))
        .sort((a, b) => a.startsAt.localeCompare(b.startsAt)).map(showAppointment);
    },
    async appointment(organisationId, id) { const found = appointments.find((item) => item.organisationId === organisationId && item.id === id); return found ? showAppointment(found) : undefined; },
    async addAppointment(organisationId, input, actor) {
      const created = { ...clean(input), id: randomUUID(), organisationId, status: "scheduled", createdById: actor.id, createdByName: actor.name, createdAt: new Date().toISOString() } as Stored<Appointment>;
      appointments.push(created);
      return showAppointment(created);
    },
    async updateAppointment(organisationId, id, input) {
      const found = appointments.find((item) => item.organisationId === organisationId && item.id === id);
      if (!found) return undefined;
      for (const [key, value] of Object.entries(input)) if (value !== undefined) (found as unknown as Record<string, unknown>)[key] = value ?? undefined;
      return showAppointment(found);
    },
    async removeAppointment(organisationId, id) { const index = appointments.findIndex((item) => item.organisationId === organisationId && item.id === id); if (index < 0) return false; appointments.splice(index, 1); return true; },
    async facts(organisationId, userId, day) {
      const open = tasks.filter((item) => item.organisationId === organisationId && !item.doneAt && item.assigneeId === userId).map(showTask);
      return plannerFact(userId, open, await store.appointments(organisationId, { from: day.from, to: day.to, attendeeId: userId }), day.today, new Date());
    },
  };
  return store;
}

const stores = new WeakMap<object, PlannerStore>();
export function plannerStoreFor(app: FastifyInstance): PlannerStore {
  const key = app.repository as object;
  let store = stores.get(key);
  if (!store) {
    store = app.repository instanceof MemoryRepository || !process.env.DATABASE_URL ? createMemoryPlannerStore(app.repository as MemoryRepository) : createPostgresPlannerStore(process.env.DATABASE_URL);
    stores.set(key, store);
    app.addHook("onClose", async () => { await store!.close(); });
  }
  return store;
}
