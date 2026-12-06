import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { can, requirePermission } from "../auth/permissions.js";
import { buildInsights, credentialKinds, dashboardStoreFor, type Insights } from "../dashboard/store.js";
import { appointmentKinds, plannerStoreFor, type Appointment, type Task } from "../dashboard/planner.js";
import { readsAllIncidents } from "./incidents.js";
import type { SessionPrincipal, Shift } from "../domain.js";
import { requestTimeZone } from "../http/time-zone.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const money = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD", maximumFractionDigits: 0 });
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

// One set of formatters per time zone the API has been asked for (a handful in practice; capped so a client cannot grow it without limit).
const formatterCache = new Map<string, ReturnType<typeof buildFormatters>>();
function buildFormatters(timeZone: string) {
  return {
    time: new Intl.DateTimeFormat("en-AU", { hour: "numeric", minute: "2-digit", timeZone }),
    day: new Intl.DateTimeFormat("en-AU", { weekday: "short", hour: "numeric", minute: "2-digit", timeZone }),
    dayKey: new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }),
  };
}
function formattersFor(timeZone: string) {
  let formatters = formatterCache.get(timeZone);
  if (!formatters) {
    if (formatterCache.size >= 64) formatterCache.clear();
    formatters = buildFormatters(timeZone);
    formatterCache.set(timeZone, formatters);
  }
  return formatters;
}

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => !Number.isNaN(Date.parse(`${value}T12:00:00Z`)), "Not a real date");
const credentialFields = { kind: z.enum(credentialKinds), label: z.string().trim().max(120).optional(), reference: z.string().trim().max(80).nullable().optional(), issuedOn: isoDay.nullable().optional(), expiresOn: isoDay.nullable().optional() };
const datesInOrder = (value: { issuedOn?: string | null; expiresOn?: string | null }) => !value.issuedOn || !value.expiresOn || value.expiresOn >= value.issuedOn;
const widgetIds = z.string().regex(/^[a-z0-9-]{2,40}$/);

// ── Tasks and appointments: who may do what ──────────────────────────────────
/** Managers give out tasks, see the team's, and book appointments. */
export const plansForTeam = (principal: SessionPrincipal) => can(principal, "organisation", "admin") || can(principal, "workforce", "manage") || can(principal, "roster", "manage") || can(principal, "participants", "manage");
/** Who sees every appointment; anyone else sees only the ones they are going to. */
export const seesWholeCalendar = (principal: SessionPrincipal) => plansForTeam(principal) || can(principal, "participants", "read") || can(principal, "workforce", "read");
const uuid = z.string().uuid();
const optionalText = (max: number) => z.string().trim().max(max).transform((value) => value || null).nullable().optional();
const taskFields = { title: z.string().trim().min(2).max(200), notes: optionalText(2000), dueOn: isoDay.nullable().optional(), assigneeId: uuid.nullable().optional(), participantId: uuid.nullable().optional() };
const instant = z.string().datetime({ offset: true }).refine((value) => !Number.isNaN(Date.parse(value)), "Not a real time");
const appointmentFields = { title: z.string().trim().min(2).max(160), kind: z.enum(appointmentKinds).default("meeting"), startsAt: instant, endsAt: instant.nullable().optional(), location: optionalText(200), participantId: uuid.nullable().optional(), attendeeId: uuid.nullable().optional(), notes: optionalText(2000) };
const endsAfterStart = (value: { startsAt?: string; endsAt?: string | null }) => !value.startsAt || !value.endsAt || Date.parse(value.endsAt) > Date.parse(value.startsAt);

export const dashboardRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);
  const store = dashboardStoreFor(app);
  const storeReady = () => store.ready().catch(() => false);
  const plannerStore = plannerStoreFor(app);
  const plannerReady = () => plannerStore.ready().catch(() => false);
  const unavailable = { error: { code: "FEATURE_UNAVAILABLE", message: "This needs the latest database update. Ask your administrator to apply it." } };
  // `?tz=` is the viewer's IANA zone: "today" and the seven-day outlook are bucketed by their calendar day, not the server's.
  app.get("/dashboard", async (request) => {
    const principal = request.principal!;
    const organisationId = principal.organisation.id;
    const canRoster = can(principal, "roster", "read");
    const canWorkforce = can(principal, "workforce", "read");
    const canFinance = can(principal, "finance", "read");
    const { time, day, dayKey } = formattersFor(requestTimeZone(request.query));

    const now = new Date();
    // Only the shifts this page can show: from the start of "today" in any time zone to the end of the seven-day outlook.
    const window = { from: new Date(now.getTime() - 2 * DAY_MS), to: new Date(now.getTime() + 8 * DAY_MS) };
    const [shifts, workforce, finance] = await Promise.all([
      canRoster ? app.repository.listShifts(organisationId, { ...window, workerEmail: principal.role === "support_worker" ? principal.email : undefined }) : Promise.resolve([] as Shift[]),
      canWorkforce ? app.repository.getWorkforceSummary(organisationId) : Promise.resolve(undefined),
      canFinance ? app.repository.getFinanceSummary(organisationId) : Promise.resolve(undefined),
    ]);

    const todayKey = dayKey.format(now);
    const weekEnd = new Date(now.getTime() + 7 * DAY_MS);
    const live = shifts.filter((shift) => shift.status !== "cancelled").map((shift) => ({ shift, key: dayKey.format(new Date(shift.startsAt)) }));
    const todayShifts = live.filter((item) => item.key === todayKey).map((item) => item.shift).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    const upcomingWeek = live.map((item) => item.shift).filter((shift) => { const start = new Date(shift.startsAt); return start >= now && start <= weekEnd; });
    const needsWorker = (shift: Shift) => !shift.employeeId && shift.status !== "completed";
    const todayOpen = todayShifts.filter(needsWorker);
    const weekOpen = upcomingWeek.filter(needsWorker);
    const weekDrafts = upcomingWeek.filter((shift) => shift.status === "draft" && shift.employeeId);
    const weekConfirmed = upcomingWeek.length - weekOpen.length - weekDrafts.length;

    // Seven-day outlook (today first), bucketed by calendar day in the viewer's time zone.
    // Noon-anchored steps keep each key on the intended day across daylight-saving changes.
    const [year, month, date] = todayKey.split("-").map(Number) as [number, number, number];
    const week = Array.from({ length: 7 }, (_, index) => {
      const key = new Date(Date.UTC(year, month - 1, date + index, 12)).toISOString().slice(0, 10);
      const onDay = live.filter((item) => item.key === key).map((item) => item.shift);
      return { date: key, total: onDay.length, open: onDay.filter(needsWorker).length };
    });

    const widgets: Array<{ id: string; title: string; value: string; detail: string; trend?: string; tone: string }> = [];
    if (canRoster) widgets.push({ id: "today-shifts", title: "Today’s shifts", value: String(todayShifts.length), detail: `${todayShifts.length - todayOpen.length} assigned · ${todayOpen.length} open`, tone: "indigo" });
    if (workforce) widgets.push({ id: "team-ready", title: "Active team", value: String(workforce.active), detail: workforce.onboarding ? `${workforce.onboarding} onboarding` : `${plural(workforce.total, "person")} on file`, tone: "mint" });
    if (finance) widgets.push({ id: "claims", title: "Claims awaiting", value: money.format(finance.unpaid.total), detail: `${plural(finance.unpaid.count, "invoice")} not yet paid`, tone: "amber" });
    if (canRoster) widgets.push({ id: "open-shifts", title: "Open shifts · 7 days", value: String(weekOpen.length), detail: weekOpen.length ? "Need a worker assigned" : "Every shift has a worker", tone: "rose" });

    const attention: Array<{ id: string; title: string; detail: string; kind: string; participant?: string; startsAt?: string }> = [];
    if (principal.role !== "support_worker") {
      for (const shift of weekOpen.slice(0, 4)) attention.push({ id: `shift-${shift.id}`, title: "Shift needs a worker", detail: `${shift.participantName} · ${day.format(new Date(shift.startsAt))}`, kind: "roster", participant: shift.participantName, startsAt: shift.startsAt });
      if (finance) {
        if (finance.drafts.count) attention.push({ id: "invoices-draft", title: `${plural(finance.drafts.count, "draft invoice")} to review`, detail: money.format(finance.drafts.total) + " ready for approval", kind: "invoice" });
        if (finance.payrollReview.count) attention.push({ id: "payroll-review", title: `${plural(finance.payrollReview.count, "payroll line")} awaiting review`, detail: finance.payrollReview.paymentDate ? `Pay date ${finance.payrollReview.paymentDate}` : "Current pay period", kind: "claim" });
      }
    }

    // Widgets beyond the roster: each part only for people whose role can see the records behind it.
    const canParticipants = can(principal, "participants", "read");
    const canIncidents = readsAllIncidents(principal);
    let insights: Partial<Insights> | undefined;
    let layout: unknown;
    if (await storeReady()) {
      const full = buildInsights(await store.snapshot(organisationId), todayKey);
      layout = await store.layout(principal.id, organisationId);
      insights = {
        counts: {
          ...full.counts,
          ...(canWorkforce ? {} : { activeStaff: undefined, onboardingStaff: undefined, expiredDocuments: undefined }),
          ...(canParticipants ? {} : { activeParticipants: undefined, intakeParticipants: undefined }),
          ...(canIncidents ? {} : { incidentsThisWeek: undefined, openIncidents: undefined, reportablePending: undefined }),
        } as Insights["counts"],
        announcements: full.announcements,
        celebrations: full.celebrations.filter((item) => (item.who === "worker" ? canWorkforce : canParticipants)),
        ...(canWorkforce ? { workerCompliance: full.workerCompliance, expiring: full.expiring, reviews: full.reviews, onboarding: full.onboarding } : {}),
        ...(canParticipants ? { participantCompliance: full.participantCompliance, plansEnding: full.plansEnding } : {}),
      };
    }

    // Tasks and appointments. Appointments from yesterday to two weeks out; the page groups them by the viewer's day.
    let planner: { tasks: Task[]; appointments: Appointment[]; canPlan: boolean; me: string; people: Array<{ id: string; name: string }>; participants: Array<{ id: string; name: string }> } | undefined;
    if (await plannerReady()) {
      const team = plansForTeam(principal);
      const [tasks, appointments, members, participants] = await Promise.all([
        plannerStore.tasks(organisationId, { userId: principal.id, all: team }, now),
        plannerStore.appointments(organisationId, { from: new Date(now.getTime() - DAY_MS), to: new Date(now.getTime() + 15 * DAY_MS), attendeeId: seesWholeCalendar(principal) ? undefined : principal.id }),
        team ? app.repository.listMembers(organisationId) : Promise.resolve([]),
        team && canParticipants ? app.repository.listParticipants(organisationId, undefined, undefined, { limit: 1000 }) : Promise.resolve([]),
      ]);
      planner = {
        tasks, appointments, canPlan: team, me: principal.id,
        people: members.filter((member) => member.status === "active").map((member) => ({ id: member.userId, name: `${member.firstName} ${member.lastName}`.trim() })),
        participants: participants.filter((item) => item.status === "active" || item.status === "intake").map((item) => ({ id: item.id, name: `${item.preferredName || item.firstName} ${item.lastName}` })).sort((a, b) => a.name.localeCompare(b.name)),
      };
    }

    return { data: {
      insights,
      planner,
      layout,
      canAnnounce: can(principal, "organisation", "admin") || can(principal, "workforce", "manage"),
      greeting: `Welcome back, ${principal.firstName}`,
      summary: `${plural(todayShifts.length, "shift")} scheduled today.`,
      widgets,
      pulse: canRoster ? { confirmed: weekConfirmed, needsAction: weekOpen.length + weekDrafts.length, coverage: upcomingWeek.length ? Math.round((weekConfirmed / upcomingWeek.length) * 100) : 100, total: upcomingWeek.length } : undefined,
      week: canRoster ? week : undefined,
      roster: todayShifts.slice(0, 10).map((shift) => ({ id: shift.id, startsAt: shift.startsAt, time: time.format(new Date(shift.startsAt)), participant: shift.participantName, worker: shift.workerName ?? "Open shift", status: shift.status === "in_progress" ? "In progress" : shift.status === "completed" ? "Completed" : shift.employeeId ? (shift.status === "draft" ? "Draft" : "Confirmed") : "Needs worker", colour: "blue" })),
      attention,
    } };
  });

  // ── Layout: which widgets this person sees, in what order and size ─────────
  app.put("/dashboard/layout", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ widgets: z.array(z.object({ id: widgetIds, size: z.enum(["small", "medium", "large"]).optional() }).strict()).max(40) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "That layout can’t be saved" } });
    if (!(await storeReady())) return reply.code(503).send(unavailable);
    const unique = parsed.data.widgets.filter((item, index, all) => all.findIndex((other) => other.id === item.id) === index);
    await store.saveLayout(request.principal!.id, request.principal!.organisation.id, unique);
    return { data: { widgets: unique } };
  });

  // ── Announcements from the business to its team ───────────────────────────
  app.post("/dashboard/announcements", { config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!(can(principal, "organisation", "admin") || can(principal, "workforce", "manage"))) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Only managers can post announcements" } });
    const parsed = z.object({ title: z.string().trim().min(2).max(140), body: z.string().trim().min(2).max(4000), pinned: z.boolean().default(false) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Add a title and a message", fields: parsed.error.flatten().fieldErrors } });
    if (!(await storeReady())) return reply.code(503).send(unavailable);
    const created = await store.addAnnouncement(principal.organisation.id, { ...parsed.data, authorId: principal.id, authorName: `${principal.firstName} ${principal.lastName}` });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "announcement.posted", entityType: "announcement", entityId: created.id, requestId: request.id, ipAddress: request.ip });
    return reply.code(201).send({ data: created });
  });
  app.delete("/dashboard/announcements/:id", async (request, reply) => {
    const principal = request.principal!;
    if (!(can(principal, "organisation", "admin") || can(principal, "workforce", "manage"))) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Only managers can remove announcements" } });
    const id = z.string().uuid().safeParse((request.params as { id?: string }).id);
    if (!id.success || !(await store.removeAnnouncement(principal.organisation.id, id.data))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Announcement not found" } });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "announcement.removed", entityType: "announcement", entityId: id.data, requestId: request.id, ipAddress: request.ip });
    return reply.code(204).send();
  });

  // ── Tasks ─────────────────────────────────────────────────────────────────
  const plannerUnavailable = async (reply: import("fastify").FastifyReply) => ((await plannerReady()) ? undefined : reply.code(503).send(unavailable));
  const invalid = (reply: import("fastify").FastifyReply, message: string, error?: z.ZodError) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message, ...(error ? { fields: error.flatten().fieldErrors } : {}) } });
  const forbidden = (reply: import("fastify").FastifyReply, message: string) => reply.code(403).send({ error: { code: "FORBIDDEN", message } });
  const idParam = (request: { params: unknown }) => uuid.safeParse((request.params as { id?: string }).id);
  const fullName = (principal: SessionPrincipal) => `${principal.firstName} ${principal.lastName}`.trim();
  /** Checks a person and a participant named in a request belong to this business (and that the caller may name them). */
  const checkLinks = async (principal: SessionPrincipal, input: { assigneeId?: string | null; attendeeId?: string | null; participantId?: string | null }) => {
    const personId = input.assigneeId ?? input.attendeeId;
    if (personId) {
      const member = await app.repository.getMember(principal.organisation.id, personId);
      if (!member || member.status !== "active") return "That person isn’t an active member of this business";
    }
    if (input.participantId) {
      if (!can(principal, "participants", "read")) return "You can’t link participants";
      if (!(await app.repository.getParticipant(principal.organisation.id, input.participantId))) return "That participant wasn’t found";
    }
    return undefined;
  };
  const audit = (request: import("fastify").FastifyRequest, action: string, entityType: string, entityId: string, metadata?: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType, entityId, requestId: request.id, ipAddress: request.ip, ...(metadata ? { metadata } : {}) });

  app.post("/dashboard/tasks", { config: { rateLimit: { max: 120, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    const parsed = z.object(taskFields).strict().safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Give the task a title", parsed.error);
    if (await plannerUnavailable(reply)) return reply;
    // A task with no assignee named is the creator's own. Only managers give tasks to others (or leave them for anyone).
    const input = { ...parsed.data, assigneeId: parsed.data.assigneeId === undefined ? principal.id : parsed.data.assigneeId };
    if (input.assigneeId !== principal.id && !plansForTeam(principal)) return forbidden(reply, "Only managers can give tasks to other people");
    const problem = await checkLinks(principal, input);
    if (problem) return invalid(reply, problem);
    const created = await plannerStore.addTask(principal.organisation.id, input, { id: principal.id, name: fullName(principal) });
    await audit(request, "task.created", "task", created.id, created.assigneeId && created.assigneeId !== principal.id ? { assigneeId: created.assigneeId } : undefined);
    return reply.code(201).send({ data: created });
  });

  app.patch("/dashboard/tasks/:id", { config: { rateLimit: { max: 300, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    const id = idParam(request);
    const parsed = z.object({ ...taskFields, title: taskFields.title.optional(), done: z.boolean().optional() }).strict().safeParse(request.body);
    if (!id.success) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Task not found" } });
    if (!parsed.success) return invalid(reply, "Check the task details", parsed.error);
    if (await plannerUnavailable(reply)) return reply;
    const current = await plannerStore.task(principal.organisation.id, id.data);
    const team = plansForTeam(principal);
    const mine = current && (current.assigneeId === principal.id || current.createdById === principal.id);
    if (!current || (!team && !mine)) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Task not found" } });
    const { done, ...fields } = parsed.data;
    const editing = Object.values(fields).some((value) => value !== undefined);
    // The person doing it can tick it off; changing what the task is belongs to whoever set it, or a manager.
    if (editing && !team && current.createdById !== principal.id) return forbidden(reply, "Only the person who set this task, or a manager, can change it");
    if (fields.assigneeId !== undefined && fields.assigneeId !== principal.id && !team) return forbidden(reply, "Only managers can give tasks to other people");
    const problem = await checkLinks(principal, { assigneeId: fields.assigneeId, participantId: fields.participantId });
    if (problem) return invalid(reply, problem);
    const updated = await plannerStore.updateTask(principal.organisation.id, id.data, parsed.data, principal.id);
    if (!updated) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Task not found" } });
    if (done !== undefined && Boolean(current.doneAt) !== done) await audit(request, done ? "task.completed" : "task.reopened", "task", updated.id);
    if (editing) await audit(request, "task.updated", "task", updated.id, fields.assigneeId !== undefined && fields.assigneeId !== current.assigneeId ? { assigneeId: fields.assigneeId } : undefined);
    return { data: updated };
  });

  app.delete("/dashboard/tasks/:id", async (request, reply) => {
    const principal = request.principal!;
    const id = idParam(request);
    if (!id.success || !(await plannerReady())) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Task not found" } });
    const current = await plannerStore.task(principal.organisation.id, id.data);
    const team = plansForTeam(principal);
    if (!current || (!team && current.assigneeId !== principal.id && current.createdById !== principal.id)) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Task not found" } });
    if (!team && current.createdById !== principal.id) return forbidden(reply, "Only the person who set this task, or a manager, can delete it");
    await plannerStore.removeTask(principal.organisation.id, id.data);
    await audit(request, "task.removed", "task", id.data);
    return reply.code(204).send();
  });

  // ── Appointments ──────────────────────────────────────────────────────────
  app.post("/dashboard/appointments", { config: { rateLimit: { max: 120, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!plansForTeam(principal)) return forbidden(reply, "Only managers can book appointments");
    const parsed = z.object(appointmentFields).strict().refine(endsAfterStart, { message: "The end is before the start", path: ["endsAt"] }).safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Add a title and a start time", parsed.error);
    if (await plannerUnavailable(reply)) return reply;
    const problem = await checkLinks(principal, parsed.data);
    if (problem) return invalid(reply, problem);
    const created = await plannerStore.addAppointment(principal.organisation.id, parsed.data, { id: principal.id, name: fullName(principal) });
    await audit(request, "appointment.booked", "appointment", created.id, { kind: created.kind });
    return reply.code(201).send({ data: created });
  });

  app.patch("/dashboard/appointments/:id", { config: { rateLimit: { max: 300, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    const id = idParam(request);
    const fields = Object.fromEntries(Object.entries(appointmentFields).map(([key, schema]) => [key, (schema as z.ZodTypeAny).optional()])) as { [K in keyof typeof appointmentFields]: z.ZodOptional<(typeof appointmentFields)[K]> };
    const parsed = z.object({ ...fields, kind: z.enum(appointmentKinds).optional(), status: z.enum(["scheduled", "done", "cancelled"]).optional() }).strict().safeParse(request.body);
    if (!id.success) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Appointment not found" } });
    if (!parsed.success) return invalid(reply, "Check the appointment details", parsed.error);
    if (await plannerUnavailable(reply)) return reply;
    const current = await plannerStore.appointment(principal.organisation.id, id.data);
    const team = plansForTeam(principal);
    if (!current || (!seesWholeCalendar(principal) && current.attendeeId !== principal.id)) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Appointment not found" } });
    // The person going can mark it done (or undo that); everything else is for managers.
    const { status, ...rest } = parsed.data;
    const editing = Object.values(rest).some((value) => value !== undefined);
    if (!team && (editing || status === "cancelled" || current.attendeeId !== principal.id)) return forbidden(reply, "Only managers can change appointments");
    const startsAt = rest.startsAt ?? current.startsAt;
    const endsAt = rest.endsAt === undefined ? current.endsAt : rest.endsAt;
    if (endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) return invalid(reply, "The end is before the start");
    const problem = await checkLinks(principal, { attendeeId: rest.attendeeId, participantId: rest.participantId });
    if (problem) return invalid(reply, problem);
    const updated = await plannerStore.updateAppointment(principal.organisation.id, id.data, parsed.data);
    if (!updated) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Appointment not found" } });
    if (status && status !== current.status) await audit(request, `appointment.${status === "scheduled" ? "reopened" : status}`, "appointment", updated.id);
    if (editing) await audit(request, "appointment.updated", "appointment", updated.id);
    return { data: updated };
  });

  app.delete("/dashboard/appointments/:id", async (request, reply) => {
    const principal = request.principal!;
    if (!plansForTeam(principal)) return forbidden(reply, "Only managers can delete appointments");
    const id = idParam(request);
    if (!id.success || !(await plannerReady()) || !(await plannerStore.removeAppointment(principal.organisation.id, id.data))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Appointment not found" } });
    await audit(request, "appointment.removed", "appointment", id.data);
    return reply.code(204).send();
  });

  // ── Worker credentials and dates (feed the compliance, expiry, birthday and review widgets) ──
  const readWorkforce = requirePermission("workforce", "read");
  const manageWorkforce = requirePermission("workforce", "manage");
  const employeeId = (request: { params: unknown }) => z.string().uuid().safeParse((request.params as { employeeId?: string }).employeeId);
  const notFound = (reply: import("fastify").FastifyReply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "Team member not found" } });

  app.get("/employees/:employeeId/credentials", { preHandler: readWorkforce }, async (request, reply) => {
    const id = employeeId(request);
    if (!id.success) return notFound(reply);
    if (!(await storeReady())) return reply.code(503).send(unavailable);
    const dates = await store.workerDates(request.principal!.organisation.id, id.data);
    if (!dates) return notFound(reply);
    return { data: { credentials: await store.credentials(request.principal!.organisation.id, id.data), dates, kinds: credentialKinds } };
  });
  app.post("/employees/:employeeId/credentials", { preHandler: manageWorkforce }, async (request, reply) => {
    const id = employeeId(request);
    const parsed = z.object(credentialFields).strict().refine(datesInOrder, { message: "The expiry date is before the issue date", path: ["expiresOn"] }).safeParse(request.body);
    if (!id.success) return notFound(reply);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the credential details", fields: parsed.error.flatten().fieldErrors } });
    if (!(await storeReady())) return reply.code(503).send(unavailable);
    const created = await store.addCredential(request.principal!.organisation.id, id.data, parsed.data, request.principal!.id);
    if (!created) return notFound(reply);
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "credential.added", entityType: "employee", entityId: id.data, requestId: request.id, ipAddress: request.ip, metadata: { kind: created.kind } });
    return reply.code(201).send({ data: created });
  });
  app.patch("/credentials/:credentialId", { preHandler: manageWorkforce }, async (request, reply) => {
    const id = z.string().uuid().safeParse((request.params as { credentialId?: string }).credentialId);
    const parsed = z.object({ ...credentialFields, kind: credentialFields.kind.optional() }).strict().refine(datesInOrder, { message: "The expiry date is before the issue date", path: ["expiresOn"] }).safeParse(request.body);
    if (!id.success) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Credential not found" } });
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the credential details", fields: parsed.error.flatten().fieldErrors } });
    if (!(await storeReady())) return reply.code(503).send(unavailable);
    const updated = await store.updateCredential(request.principal!.organisation.id, id.data, parsed.data);
    if (!updated) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Credential not found" } });
    if (updated.issuedOn && updated.expiresOn && updated.expiresOn < updated.issuedOn) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "The expiry date is before the issue date" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "credential.updated", entityType: "employee", entityId: updated.employeeId, requestId: request.id, ipAddress: request.ip, metadata: { kind: updated.kind } });
    return { data: updated };
  });
  app.delete("/credentials/:credentialId", { preHandler: manageWorkforce }, async (request, reply) => {
    const id = z.string().uuid().safeParse((request.params as { credentialId?: string }).credentialId);
    if (!id.success || !(await storeReady()) || !(await store.removeCredential(request.principal!.organisation.id, id.data))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Credential not found" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "credential.removed", entityType: "credential", entityId: id.data, requestId: request.id, ipAddress: request.ip });
    return reply.code(204).send();
  });
  app.put("/employees/:employeeId/dates", { preHandler: manageWorkforce }, async (request, reply) => {
    const id = employeeId(request);
    const parsed = z.object({ dateOfBirth: isoDay.nullable().optional(), nextReviewOn: isoDay.nullable().optional() }).strict().safeParse(request.body);
    if (!id.success) return notFound(reply);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the dates", fields: parsed.error.flatten().fieldErrors } });
    if (parsed.data.dateOfBirth && parsed.data.dateOfBirth > new Date().toISOString().slice(0, 10)) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "A date of birth can’t be in the future" } });
    if (!(await storeReady())) return reply.code(503).send(unavailable);
    if (!(await store.setWorkerDates(request.principal!.organisation.id, id.data, parsed.data))) return notFound(reply);
    return { data: await store.workerDates(request.principal!.organisation.id, id.data) };
  });
};
