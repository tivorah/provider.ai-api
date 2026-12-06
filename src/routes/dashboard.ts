import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { can, requirePermission } from "../auth/permissions.js";
import { buildInsights, credentialKinds, dashboardStoreFor, type Insights } from "../dashboard/store.js";
import { readsAllIncidents } from "./incidents.js";
import type { Shift } from "../domain.js";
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

export const dashboardRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);
  const store = dashboardStoreFor(app);
  const storeReady = () => store.ready().catch(() => false);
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

    return { data: {
      insights,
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
