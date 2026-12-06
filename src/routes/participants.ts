import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { participantStatuses } from "../domain.js";
import { can, requirePermission } from "../auth/permissions.js";
import { pageQuery } from "../http/pagination.js";

const requireParticipantRead = requirePermission("participants", "read");
const requireParticipantWrite = requirePermission("participants", "manage");
// Free-form preferences are stored as JSON: flat, short keys and scalar values only, so the column cannot be used as a dumping ground.
const preferenceValue = z.union([z.string().max(500), z.number(), z.boolean(), z.null(), z.array(z.string().max(120)).max(20)]);
const communicationPreferences = z.record(z.string().min(1).max(60), preferenceValue).refine((value) => Object.keys(value).length <= 30, "Too many preferences");
const criticalAlerts = z.array(z.string().trim().min(1).max(200)).max(20);

const participantInput = z.object({
  referralId: z.string().uuid().optional(),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  preferredName: z.string().trim().max(80).optional(),
  dateOfBirth: z.iso.date().optional(),
  ndisNumber: z.string().trim().regex(/^\d{9}$/i, "Use a 9 digit NDIS number").optional(),
  email: z.string().trim().toLowerCase().email().max(254).optional(),
  phone: z.string().trim().max(30).optional(),
  status: z.enum(participantStatuses).default("intake"),
  communicationPreferences: communicationPreferences.default({}),
  criticalAlerts: criticalAlerts.default([]),
});

/** An empty string from a cleared form field means "remove it". */
const clearable = (max: number) => z.string().trim().max(max).nullable().transform((value) => value || null);
/** The latest calendar date it can be anywhere on Earth right now. */
const latestToday = () => new Date(Date.now() + 14 * 3_600_000).toISOString().slice(0, 10);

// Only these fields can be changed here. Name and NDIS number identify the person and are not editable through this route.
const participantUpdate = z.object({
  preferredName: clearable(80),
  dateOfBirth: z.iso.date().refine((value) => value >= "1900-01-01" && value <= latestToday(), "Use a date of birth that is not in the future").nullable(),
  email: z.union([z.literal("").transform(() => null), z.string().trim().toLowerCase().email().max(254)]).nullable(),
  phone: clearable(30),
  status: z.enum(participantStatuses),
  criticalAlerts,
  communicationPreferences,
}).partial().strict().refine((value) => Object.keys(value).length > 0, "Send at least one field to change");

export const participantRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);

  app.get("/participants", { preHandler: requireParticipantRead }, async (request, reply) => {
    const parsed = z.object({ status: z.enum(participantStatuses).optional(), query: z.string().trim().max(120).optional(), include: z.enum(["summary"]).optional(), ...pageQuery }).safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: "Check participant filters" } });
    const principal = request.principal!;
    const list = await app.repository.listParticipants(principal.organisation.id, parsed.data.status, parsed.data.query || undefined, parsed.data);
    if (parsed.data.include !== "summary" || list.length === 0) return { data: list };
    // `include=summary` adds each participant's current plan and next shift (two more queries for the whole page, never one per row).
    // The directory still loads if that enrichment cannot be read: the extra fields are simply absent.
    try {
      const summaries = new Map((await app.repository.getParticipantSummaries(principal.organisation.id, list.map((participant) => participant.id), { includeShifts: can(principal, "roster", "read") })).map((summary) => [summary.participantId, summary]));
      return { data: list.map((participant) => { const summary = summaries.get(participant.id); return summary ? { ...participant, currentPlan: summary.currentPlan, nextShiftAt: summary.nextShiftAt } : participant; }) };
    } catch (error) {
      request.log.warn({ reason: error instanceof Error ? error.message.split("\nparams:")[0]?.slice(0, 200) : "unknown" }, "participant summaries unavailable; returning the plain directory");
      return { data: list };
    }
  });

  app.get("/participants/:participantId", { preHandler: requireParticipantRead }, async (request, reply) => {
    const parsed = z.object({ participantId: z.string().uuid() }).safeParse(request.params);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Invalid participant identifier" } });
    const participant = await app.repository.getParticipant(request.principal!.organisation.id, parsed.data.participantId);
    if (!participant) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Participant not found" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "participant.viewed", entityType: "participant", entityId: participant.id, requestId: request.id, ipAddress: request.ip });
    return { data: participant };
  });

  app.post("/participants", { preHandler: requireParticipantWrite }, async (request, reply) => {
    const parsed = participantInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the participant details", fields: parsed.error.flatten().fieldErrors } });
    const participant = await app.repository.createParticipant(request.principal!.organisation.id, parsed.data);
    if (!participant) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Referral was not found in this workspace" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "participant.created", entityType: "participant", entityId: participant.id, requestId: request.id, ipAddress: request.ip });
    return reply.code(201).send({ data: participant });
  });

  app.patch("/participants/:participantId", { preHandler: requireParticipantWrite }, async (request, reply) => {
    const params = z.object({ participantId: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Invalid participant identifier" } });
    const parsed = participantUpdate.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the participant details", fields: parsed.error.flatten().fieldErrors } });
    const principal = request.principal!;
    const participant = await app.repository.updateParticipant(principal.organisation.id, params.data.participantId, parsed.data);
    if (!participant) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Participant not found" } });
    // The audit entry records which fields changed, never their values.
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "participant.updated", entityType: "participant", entityId: participant.id, requestId: request.id, ipAddress: request.ip, metadata: { fields: Object.keys(parsed.data) } });
    return { data: participant };
  });
};
