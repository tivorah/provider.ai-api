import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { engineFor } from "../bots/engine.js";
import { can, requirePermission } from "../auth/permissions.js";
import { SHIFT_WINDOW_AHEAD_DAYS, SHIFT_WINDOW_BACK_DAYS, SHIFT_WINDOW_MAX_DAYS } from "../repositories/repository.js";
import { draftShiftNote, shiftNoteConfigured } from "../ai/shift-note.js";
import { externalAiAllowed } from "../ai/policy.js";
import { isMissingRelation } from "../http/errors.js";
import { rosterFor } from "../roster/shared.js";
import { usageFor } from "../ai-usage/shared.js";
import { isCreditsRefusal, refusalMessage } from "../ai-usage/meter.js";

const createSchema = z.object({
  participantId: z.string().uuid(), employeeId: z.string().uuid().optional(),
  startsAt: z.iso.datetime({ offset: true }), endsAt: z.iso.datetime({ offset: true }),
  location: z.string().trim().max(200).default(""), notes: z.string().trim().max(1000).default(""),
  status: z.enum(["draft", "published"]).default("draft"),
}).refine((item) => new Date(item.endsAt).getTime() > new Date(item.startsAt).getTime(), { message: "End must follow start", path: ["endsAt"] });

const updateSchema = z.object({
  startsAt: z.iso.datetime({ offset: true }).optional(), endsAt: z.iso.datetime({ offset: true }).optional(),
  employeeId: z.string().uuid().nullable().optional(),
  status: z.enum(["draft", "published"]).optional(),
  location: z.string().trim().max(200).optional(), notes: z.string().trim().max(1000).optional(),
}).strict()
  .refine((item) => Boolean(item.startsAt) === Boolean(item.endsAt), { message: "Send start and end together", path: ["endsAt"] })
  .refine((item) => !item.startsAt || !item.endsAt || new Date(item.endsAt).getTime() > new Date(item.startsAt).getTime(), { message: "End must follow start", path: ["endsAt"] });

const DAY_MS = 86_400_000;
const windowSchema = z.object({ from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() });
/**
 * The `starts_at` window for a roster read. With no parameters: 60 days back to 120 days ahead.
 * With one bound, the other is placed 180 days away. Never wider than 400 days.
 */
function shiftWindow(query: unknown, now = new Date()): { from: Date; to: Date } | undefined {
  const parsed = windowSchema.safeParse(query);
  if (!parsed.success) return undefined;
  const span = (SHIFT_WINDOW_BACK_DAYS + SHIFT_WINDOW_AHEAD_DAYS) * DAY_MS;
  const from = parsed.data.from ? new Date(parsed.data.from) : parsed.data.to ? new Date(new Date(parsed.data.to).getTime() - span) : new Date(now.getTime() - SHIFT_WINDOW_BACK_DAYS * DAY_MS);
  const to = parsed.data.to ? new Date(parsed.data.to) : new Date(from.getTime() + span);
  if (to.getTime() <= from.getTime() || to.getTime() - from.getTime() > SHIFT_WINDOW_MAX_DAYS * DAY_MS) return undefined;
  return { from, to };
}

const requireManager = requirePermission("roster", "manage");

export const shiftRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);

  app.get("/workers", { preHandler: requireManager }, async (request) => ({ data: await app.repository.listEmployees(request.principal!.organisation.id) }));

  app.get("/shifts", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "read")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "You do not have permission to view shifts" } });
    const window = shiftWindow(request.query);
    if (!window) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: `Use ISO 8601 date-times with an offset for from and to, at most ${SHIFT_WINDOW_MAX_DAYS} days apart` } });
    // Support workers only ever see their own shifts. Anyone else can ask for just theirs with mine=true (the phone's "My shifts").
    const mine = principal.role === "support_worker" || (request.query as { mine?: unknown } | undefined)?.mine === "true";
    const shifts = await app.repository.listShifts(principal.organisation.id, { ...window, workerEmail: mine ? principal.email : undefined });
    // Shifts made from a repeating schedule say which one, so the roster can show it and offer "skip this one".
    const tags = mine ? new Map() : await rosterFor(app)?.tags(principal.organisation.id, shifts.map((shift) => shift.id)) ?? new Map();
    return { data: tags.size ? shifts.map((shift) => ({ ...shift, ...tags.get(shift.id) })) : shifts };
  });

  app.post("/shifts", { preHandler: requireManager }, async (request, reply) => {
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the shift details", fields: parsed.error.flatten().fieldErrors } });
    const principal = request.principal!;
    const shift = await app.repository.createShift(principal.organisation.id, principal.id, parsed.data);
    if (!shift) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Participant or worker was not found in this workspace" } });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "shift.created", entityType: "shift", entityId: shift.id, requestId: request.id, ipAddress: request.ip });
    if (!shift.employeeId) engineFor(app)?.emit(principal.organisation.id, "shift.opened");
    return reply.code(201).send({ data: shift });
  });

  app.patch("/shifts/:shiftId", { preHandler: requireManager }, async (request, reply) => {
    const params = z.object({ shiftId: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Shift was not found in this workspace" } });
    const parsed = updateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the shift details", fields: parsed.error.flatten().fieldErrors } });
    const principal = request.principal!;
    const result = await app.repository.updateShift(principal.organisation.id, params.data.shiftId, parsed.data);
    if (!result.ok) {
      if (result.reason === "not_editable") return reply.code(409).send({ error: { code: "SHIFT_NOT_EDITABLE", message: "Cancelled or completed shifts cannot be changed" } });
      return reply.code(404).send({ error: { code: "NOT_FOUND", message: result.reason === "worker_not_found" ? "Worker was not found in this workspace" : "Shift was not found in this workspace" } });
    }
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "shift.updated", entityType: "shift", entityId: result.shift.id, requestId: request.id, ipAddress: request.ip });
    if (!result.shift.employeeId && ["draft", "published"].includes(result.shift.status)) engineFor(app)?.emit(principal.organisation.id, "shift.opened");
    return { data: result.shift };
  });

  app.post("/shifts/:shiftId/draft-note", { config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, async (request, reply) => {
    const params = z.object({ shiftId: z.string().uuid() }).safeParse(request.params);
    const body = z.object({ observations: z.string().trim().min(20).max(2000) }).safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Add at least 20 characters of observations" } });
    const principal = request.principal!;
    if (!can(principal, "roster", "perform")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Only the assigned worker can draft this note" } });
    const shift = await app.repository.getWorkerShift(principal.organisation.id, params.data.shiftId, principal.email);
    if (!shift || (shift.status !== "in_progress" && shift.status !== "completed")) return reply.code(409).send({ error: { code: "SHIFT_NOT_ACTIONABLE", message: "Clock in to this shift before drafting a note" } });
    if (!externalAiAllowed(principal.organisation.id) || !shiftNoteConfigured()) return reply.code(503).send({ error: { code: "AI_NOT_CONFIGURED", message: "AI drafting is unavailable. You can write and submit the note manually." } });
    const scope = { organisationId: principal.organisation.id, feature: "notes" as const, userId: principal.id };
    const gate = await usageFor(app).check(scope).catch(() => ({ ok: true as const }));
    if (!gate.ok) return reply.code(402).send({ error: { code: "AI_CREDITS_UNAVAILABLE", message: `${gate.message} You can still write and submit the note yourself.` } });
    try {
      const note = await usageFor(app).run(scope, () => draftShiftNote(body.data.observations));
      await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "shift.note_drafted", entityType: "shift", entityId: shift.id, requestId: request.id, ipAddress: request.ip });
      return { data: { note } };
    } catch (error) {
      if (isCreditsRefusal(error)) return reply.code(402).send({ error: { code: "AI_CREDITS_UNAVAILABLE", message: `${refusalMessage(error)} You can still write and submit the note yourself.` } });
      return reply.code(502).send({ error: { code: "AI_DRAFT_FAILED", message: "AI drafting is unavailable. Your observations have not been submitted." } });
    }
  });

  app.post("/shifts/:shiftId/:action", async (request, reply) => {
    const parsed = z.object({ shiftId: z.string().uuid(), action: z.enum(["clock-in", "clock-out"]) }).safeParse(request.params);
    const body = z.object({ completionNote: z.string().trim().min(10).max(2500).optional(), noteSource: z.enum(["manual", "ai_assisted"]).optional() }).safeParse(request.body ?? {});
    if (!parsed.success || !body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the shift action" } });
    if (parsed.data.action === "clock-out" && !body.data.completionNote) return reply.code(400).send({ error: { code: "NOTE_REQUIRED", message: "Add a short completion note before clocking out" } });
    const principal = request.principal!;
    if (!can(principal, "roster", "perform")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Only the assigned worker can record attendance" } });
    const shift = await app.repository.transitionShift(principal.organisation.id, parsed.data.shiftId, parsed.data.action, principal.email, body.data.completionNote, body.data.noteSource);
    if (!shift) return reply.code(409).send({ error: { code: "SHIFT_NOT_ACTIONABLE", message: "This shift is unavailable or has already changed" } });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: `shift.${parsed.data.action}`, entityType: "shift", entityId: shift.id, requestId: request.id, ipAddress: request.ip });
    if (parsed.data.action === "clock-out" && body.data.completionNote) {
      // The completion note also enters the shift-note review queue, so supervisors approve it like any other note.
      try {
        const note = await app.repository.createShiftNote(principal.organisation.id, { shiftId: shift.id, participantId: shift.participantId, authorUserId: principal.id, kind: "completion", body: body.data.completionNote, incidentOccurred: false, source: body.data.noteSource ?? "manual" });
        await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "shift_note.submitted", entityType: "shift_note", entityId: note.id, requestId: request.id, ipAddress: request.ip, metadata: { shiftId: shift.id, kind: "completion" } });
        engineFor(app)?.emit(principal.organisation.id, "note.submitted", { noteId: note.id });
      } catch (error) {
        if (!isMissingRelation(error)) throw error;
        request.log.warn("shift_notes table missing: apply migration 0011 to queue completion notes for review");
      }
    }
    if (parsed.data.action === "clock-out") { engineFor(app)?.emit(principal.organisation.id, "shift.completed"); engineFor(app)?.emit(principal.organisation.id, "timesheet.ready"); }
    return { data: shift };
  });
};
