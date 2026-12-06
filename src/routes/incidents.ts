/**
 * Incident reports: report one (and get its number), see them, and take each one through review to closed.
 *
 * Who can do what:
 * - anyone who works or runs shifts can report, and sees the reports they made;
 * - people who can view compliance (and administrators) see every report;
 * - people who manage compliance review them: the reportable decision, telling the NDIS Commission, what was found,
 *   what will change, and closing.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import { engineFor } from "../bots/engine.js";
import type { SessionPrincipal } from "../domain.js";
import { incidentReportedEmail } from "../email/messages.js";
import { sendEmail } from "../email/send.js";
import { incidentsFor } from "../incidents/shared.js";
import {
  categoryLabel, incidentCategories, incidentSeverities, incidentStatuses, IncidentsUpdateNeeded, reportableDecisions, reportableKinds, reportableLabel, severityLabel,
  type IncidentView,
} from "../incidents/store.js";

const idParams = z.object({ id: z.uuid() });
const shiftParams = z.object({ shiftId: z.uuid() });
const optionalText = (max: number) => z.string().trim().max(max).optional().transform((value) => value || undefined);
const createSchema = z.object({
  category: z.enum(incidentCategories), severity: z.enum(incidentSeverities),
  occurredAt: z.iso.datetime({ offset: true }),
  location: optionalText(200),
  participantId: z.uuid().optional(), shiftId: z.uuid().optional(), noteId: z.uuid().optional(),
  summary: z.string().trim().min(5, "Give it a short title (at least 5 characters)").max(160),
  description: z.string().trim().min(20, "Describe what happened (at least 20 characters)").max(5000),
  immediateActions: z.string().trim().min(5, "Say what was done straight away (at least 5 characters)").max(3000),
  othersInvolved: optionalText(1000),
  injury: z.boolean().default(false), medicalAttention: z.boolean().default(false), policeNotified: z.boolean().default(false), familyNotified: z.boolean().default(false),
  reportableKind: z.enum(reportableKinds).optional(),
  policeReference: optionalText(60),
}).strict();
const nullableText = (max: number) => z.string().trim().max(max).nullable().optional().transform((value) => (value === undefined ? undefined : value || null));
const changeSchema = z.object({
  status: z.enum(incidentStatuses).optional(), category: z.enum(incidentCategories).optional(), severity: z.enum(incidentSeverities).optional(),
  reportable: z.enum(reportableDecisions).optional(), reportableKind: z.enum(reportableKinds).nullable().optional(),
  commissionNotifiedAt: z.iso.datetime({ offset: true }).nullable().optional(), commissionReference: nullableText(60),
  investigation: nullableText(5000), correctiveActions: nullableText(5000), outcome: nullableText(5000),
  policeNotified: z.boolean().optional(), policeReference: nullableText(60),
}).strict().refine((value) => Object.values(value).some((field) => field !== undefined), { message: "Nothing to change" });
const commentSchema = z.object({ body: z.string().trim().min(2, "Write a little more").max(3000) }).strict();
const listSchema = z.object({
  view: z.enum(["open", "reportable", "closed", "all"]).default("open"), mine: z.enum(["true", "false"]).optional(), q: z.string().trim().max(80).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20), offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

/** Who may see every report. */
export const readsAllIncidents = (principal: SessionPrincipal) => can(principal, "compliance", "read") || can(principal, "organisation", "admin");
const manages = (principal: SessionPrincipal) => can(principal, "compliance", "manage");
/** Anyone who works shifts or looks after participants and their shifts can report. */
export const mayReport = (principal: SessionPrincipal) => can(principal, "roster", "perform") || can(principal, "roster", "manage") || can(principal, "shift_notes", "review") || can(principal, "participants", "manage") || manages(principal);
/** A frontline worker only reports about their own shifts and the people on them. */
const ownShiftsOnly = (principal: SessionPrincipal) => can(principal, "roster", "perform") && !can(principal, "roster", "manage") && !can(principal, "participants", "read");
const fullName = (principal: SessionPrincipal) => `${principal.firstName} ${principal.lastName}`.trim() || principal.email;

export const incidentRoutes: FastifyPluginAsync = async (app) => {
  const store = incidentsFor(app);
  app.addHook("preHandler", app.requireAuth);

  const invalid = (reply: FastifyReply, message: string, error?: z.ZodError) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message, ...(error ? { fields: z.flattenError(error).fieldErrors } : {}) } });
  const forbidden = (reply: FastifyReply, message = "Your role does not include incident reports") => reply.code(403).send({ error: { code: "FORBIDDEN", message } });
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "Incident report not found" } });
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Incident reports need the database to be set up." } });
  const updateNeeded = (reply: FastifyReply) => reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Incident reports need a database update first. Ask whoever runs your VivaWorkbench to apply it." } });
  const audit = (request: FastifyRequest, action: string, entityId: string, metadata?: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType: "incident", entityId, requestId: request.id, ipAddress: request.ip, metadata });
  /** Run a store call, turning "the database has no incidents yet" into a clear answer. */
  const attempt = async <T>(reply: FastifyReply, work: () => Promise<T>): Promise<T | FastifyReply> => {
    try { return await work(); } catch (error) { if (error instanceof IncidentsUpdateNeeded) return updateNeeded(reply); throw error; }
  };
  const replied = (value: unknown): value is FastifyReply => value === undefined ? false : (value as FastifyReply)?.sent === true;

  /** What this person may do, for the screen to show the right buttons. */
  app.get("/incidents/access", async (request) => {
    const principal = request.principal!;
    return { data: { report: mayReport(principal), readAll: readsAllIncidents(principal), manage: manages(principal), ready: store ? await store.ready() : false } };
  });

  app.get("/incidents", async (request, reply) => {
    const principal = request.principal!;
    const all = readsAllIncidents(principal);
    if (!all && !mayReport(principal)) return forbidden(reply);
    if (!store) return unavailable(reply);
    const parsed = listSchema.safeParse(request.query);
    if (!parsed.success) return invalid(reply, "Check the filters", parsed.error);
    const reporterId = !all || parsed.data.mine === "true" ? principal.id : undefined;
    const result = await attempt(reply, () => store.list(principal.organisation.id, { view: parsed.data.view as IncidentView, reporterId, search: parsed.data.q, limit: parsed.data.limit, offset: parsed.data.offset }));
    if (replied(result)) return result;
    return { data: result.items, meta: { total: result.total, limit: parsed.data.limit, offset: parsed.data.offset, counts: result.counts, scope: reporterId ? "mine" : "all" } };
  });

  /** The shifts and participants the report form can offer this person. */
  app.get("/incidents/options", async (request, reply) => {
    const principal = request.principal!;
    if (!mayReport(principal)) return forbidden(reply);
    if (!store) return unavailable(reply);
    const own = ownShiftsOnly(principal);
    return { data: await store.options(principal.organisation.id, { workerEmail: own || !can(principal, "roster", "read") ? principal.email : undefined, allParticipants: can(principal, "participants", "read") }) };
  });

  /** Reports already filed for one shift, so a worker writing the shift note can pick the number instead of typing it. */
  app.get("/shifts/:shiftId/incidents", async (request, reply) => {
    const principal = request.principal!;
    if (!mayReport(principal) && !readsAllIncidents(principal)) return forbidden(reply);
    if (!store) return { data: [] };
    const params = shiftParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const shift = await store.shiftFor(principal.organisation.id, params.data.shiftId, ownShiftsOnly(principal) ? principal.email : undefined);
    if (!shift) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Shift not found" } });
    return { data: await store.forShift(principal.organisation.id, shift.id) };
  });

  app.get("/incidents/:id", async (request, reply) => {
    const principal = request.principal!;
    if (!store) return unavailable(reply);
    const params = idParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const incident = await attempt(reply, () => store.get(principal.organisation.id, params.data.id));
    if (replied(incident)) return incident;
    if (!incident || (!readsAllIncidents(principal) && incident.reportedBy !== principal.id)) return notFound(reply);
    return { data: incident };
  });

  app.post("/incidents", { config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!mayReport(principal)) return forbidden(reply, "Your role cannot report incidents. Tell your supervisor instead.");
    if (!store) return unavailable(reply);
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the incident report", parsed.error);
    const input = { ...parsed.data };
    const organisationId = principal.organisation.id;
    const occurred = new Date(input.occurredAt).getTime();
    if (occurred > Date.now() + 5 * 60_000) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "The time it happened cannot be in the future", fields: { occurredAt: ["The time it happened cannot be in the future"] } } });
    if (occurred < Date.now() - 366 * 86_400_000) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Incidents more than a year old are recorded by a manager", fields: { occurredAt: ["Pick a time in the last year"] } } });
    const own = ownShiftsOnly(principal);
    // The shift decides the participant; a worker can only name a shift that was theirs.
    if (input.shiftId) {
      const shift = await store.shiftFor(organisationId, input.shiftId, own ? principal.email : undefined);
      if (!shift) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "That shift could not be found", fields: { shiftId: ["Choose one of your shifts"] } } });
      input.participantId = shift.participantId;
    } else if (input.participantId) {
      const allowed = can(principal, "participants", "read")
        ? await store.participantExists(organisationId, input.participantId)
        : (await store.options(organisationId, { workerEmail: principal.email, allParticipants: false })).participants.some((person) => person.id === input.participantId);
      if (!allowed) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "That participant could not be found", fields: { participantId: ["Choose someone you support"] } } });
    }
    const author = { id: principal.id, name: fullName(principal) };
    const incident = await attempt(reply, () => store.create(organisationId, author, input));
    if (replied(incident)) return incident;
    await audit(request, "incident.reported", incident.id, { number: incident.number, category: incident.category, severity: incident.severity, possiblyReportable: Boolean(incident.reportableKind), fromShift: Boolean(incident.shiftId), linkedNote: Boolean(input.noteId) });
    engineFor(app)?.emit(organisationId, "incident.reported", { incidentId: incident.id });
    // Tell the people who review incidents. In the background: the reporter is not kept waiting for email.
    void (async () => {
      const reviewers = (await store.reviewers(organisationId)).filter((person) => person.userId !== principal.id);
      if (!reviewers.length) return;
      const timeZone = await store.timeZone(organisationId);
      const commission = incident.reportableKind && incident.commissionDueAt ? { what: reportableLabel[incident.reportableKind], dueAt: incident.commissionDueAt } : undefined;
      await sendEmail(incidentReportedEmail({ to: reviewers.map((person) => person.email), organisation: principal.organisation.name, number: incident.number, kind: categoryLabel[incident.category], severity: severityLabel[incident.severity], reporter: author.name, occurredAt: incident.occurredAt, timeZone, commission, id: incident.id }), app.log);
    })().catch((error) => app.log.error({ message: (error as Error).message }, "incident email failed"));
    return reply.code(201).send({ data: incident });
  });

  app.patch("/incidents/:id", async (request, reply) => {
    const principal = request.principal!;
    if (!manages(principal)) return forbidden(reply, "Only people who manage compliance can review incidents");
    if (!store) return unavailable(reply);
    const params = idParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = changeSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the changes", parsed.error);
    const current = await attempt(reply, () => store.get(principal.organisation.id, params.data.id));
    if (replied(current)) return current;
    if (!current) return notFound(reply);
    const change = parsed.data;
    const next = { reportable: change.reportable ?? current.reportable, kind: change.reportableKind === undefined ? current.reportableKind : change.reportableKind, notified: change.commissionNotifiedAt === undefined ? current.commissionNotifiedAt : change.commissionNotifiedAt, outcome: change.outcome === undefined ? current.outcome : change.outcome };
    if (change.commissionNotifiedAt && new Date(change.commissionNotifiedAt).getTime() > Date.now() + 5 * 60_000) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "The time the Commission was told cannot be in the future", fields: { commissionNotifiedAt: ["Cannot be in the future"] } } });
    if (change.reportable === "yes" && !next.kind) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose which kind of reportable incident it is", fields: { reportableKind: ["Choose which kind"] } } });
    // Closing is the end of the record: it needs an outcome, a reportable decision, and the Commission told when it was reportable.
    if (change.status === "closed" && current.status !== "closed") {
      const missing = [
        !next.outcome && "write the outcome",
        next.kind && next.reportable === "not_assessed" && "decide whether it is reportable",
        next.reportable === "yes" && !next.notified && "record when the NDIS Commission was told",
      ].filter(Boolean) as string[];
      if (missing.length) return reply.code(409).send({ error: { code: "NOT_READY_TO_CLOSE", message: `Before closing, ${missing.join(", and ")}.` } });
    }
    const updated = await attempt(reply, () => store.change(principal.organisation.id, current.id, { id: principal.id, name: fullName(principal) }, change));
    if (replied(updated)) return updated;
    if (!updated) return notFound(reply);
    await audit(request, change.status === "closed" ? "incident.closed" : "incident.reviewed", current.id, { number: current.number, fields: Object.keys(change).filter((key) => change[key as keyof typeof change] !== undefined) });
    return { data: updated };
  });

  /** Add to the report's timeline: a reviewer's comment, or more detail from the person who reported it. */
  app.post("/incidents/:id/updates", { config: { rateLimit: { max: 60, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!store) return unavailable(reply);
    const params = idParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = commentSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check your update", parsed.error);
    const current = await attempt(reply, () => store.get(principal.organisation.id, params.data.id));
    if (replied(current)) return current;
    if (!current || (!readsAllIncidents(principal) && current.reportedBy !== principal.id)) return notFound(reply);
    if (!manages(principal) && current.reportedBy !== principal.id) return forbidden(reply, "Only the person who reported it, or a reviewer, can add to this report");
    const updated = await store.comment(principal.organisation.id, current.id, { id: principal.id, name: fullName(principal) }, parsed.data.body);
    if (!updated) return notFound(reply);
    await audit(request, "incident.updated", current.id, { number: current.number, characters: parsed.data.body.length });
    return reply.code(201).send({ data: updated });
  });
};

