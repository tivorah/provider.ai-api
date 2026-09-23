import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { participantStatuses, type Role } from "../domain.js";

const canManageParticipants = new Set<Role>(["owner", "administrator", "roster_coordinator", "compliance_manager"]);
async function requireParticipantWrite(request: FastifyRequest, reply: FastifyReply) {
  if (!request.principal || !canManageParticipants.has(request.principal.role)) {
    await reply.code(403).send({ error: { code: "FORBIDDEN", message: "You do not have permission to manage participants" } });
  }
}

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
  communicationPreferences: z.record(z.string(), z.unknown()).default({}),
  criticalAlerts: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
});

export const participantRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);

  app.get("/participants", async (request, reply) => {
    const parsed = z.object({ status: z.enum(participantStatuses).optional(), query: z.string().trim().max(120).optional() }).safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: "Check participant filters" } });
    return { data: await app.repository.listParticipants(request.principal!.organisation.id, parsed.data.status, parsed.data.query) };
  });

  app.get("/participants/:participantId", async (request, reply) => {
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
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "participant.created", entityType: "participant", entityId: participant.id, requestId: request.id, ipAddress: request.ip });
    return reply.code(201).send({ data: participant });
  });
};
