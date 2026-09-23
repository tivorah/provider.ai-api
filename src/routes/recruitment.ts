import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { candidateStages, roles, type Role } from "../domain.js";
import { requireAnyRole, roleGroups } from "../auth/permissions.js";

const canManageRecruitment = new Set<Role>(["owner", "administrator", "hr_manager"]);
async function requireRecruitmentAccess(request: FastifyRequest, reply: FastifyReply) {
  if (!request.principal || !canManageRecruitment.has(request.principal.role)) await reply.code(403).send({ error: { code: "FORBIDDEN", message: "You do not have permission to manage recruitment" } });
}

export const recruitmentRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);
  app.addHook("preHandler", requireAnyRole(roleGroups.workforce));

  app.get("/jobs", async (request) => ({ data: await app.repository.listJobs(request.principal!.organisation.id) }));
  app.post("/jobs", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const parsed = z.object({ title: z.string().trim().min(2).max(120), location: z.string().trim().min(2).max(160), employmentType: z.string().trim().min(2).max(40), description: z.string().trim().min(10).max(10_000), status: z.enum(["draft", "open"]).default("draft"), channels: z.array(z.string().trim().min(2).max(80)).max(12).default([]) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the job details", fields: parsed.error.flatten().fieldErrors } });
    const job = await app.repository.createJob(request.principal!.organisation.id, request.principal!.id, parsed.data);
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "job.created", entityType: "job", entityId: job.id, requestId: request.id, ipAddress: request.ip });
    return reply.code(201).send({ data: job });
  });
  app.patch("/jobs/:jobId", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const params = z.object({ jobId: z.string().uuid() }).safeParse(request.params);
    const body = z.object({ title: z.string().trim().min(2).max(120), location: z.string().trim().min(2).max(160), employmentType: z.string().trim().min(2).max(40), description: z.string().trim().min(10).max(10_000), status: z.enum(["draft", "open", "paused", "closed"]), channels: z.array(z.string().trim().min(2).max(80)).max(12).optional() }).safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the job details" } });
    const job = await app.repository.updateJob(request.principal!.organisation.id, params.data.jobId, body.data);
    if (!job) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Job not found" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "job.updated", entityType: "job", entityId: job.id, requestId: request.id, ipAddress: request.ip, metadata: { status: job.status } });
    return { data: job };
  });

  app.get("/candidates", async (request, reply) => {
    const parsed = z.object({ stage: z.enum(candidateStages).optional() }).safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: "Invalid candidate stage" } });
    return { data: await app.repository.listCandidates(request.principal!.organisation.id, parsed.data.stage) };
  });
  app.post("/candidates", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const parsed = z.object({ jobId: z.string().uuid().optional(), firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80), email: z.string().trim().toLowerCase().email().max(254), phone: z.string().trim().max(30).optional(), location: z.string().trim().min(2).max(160), score: z.number().int().min(0).max(100).default(0), source: z.string().trim().min(2).max(80).default("direct"), notes: z.string().trim().max(5000).optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the candidate details", fields: parsed.error.flatten().fieldErrors } });
    const candidate = await app.repository.createCandidate(request.principal!.organisation.id, parsed.data);
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "candidate.created", entityType: "candidate", entityId: candidate.id, requestId: request.id, ipAddress: request.ip });
    return reply.code(201).send({ data: candidate });
  });
  app.patch("/candidates/:candidateId/stage", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const params = z.object({ candidateId: z.string().uuid() }).safeParse(request.params);
    const body = z.object({ stage: z.enum(candidateStages) }).safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Invalid candidate update" } });
    const candidate = await app.repository.moveCandidate(request.principal!.organisation.id, params.data.candidateId, body.data.stage);
    if (!candidate) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Candidate not found" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "candidate.stage_changed", entityType: "candidate", entityId: candidate.id, requestId: request.id, ipAddress: request.ip, metadata: { stage: body.data.stage } });
    return { data: candidate };
  });
  app.post("/candidates/:candidateId/convert", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const params = z.object({ candidateId: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Invalid candidate" } });
    const result = await app.repository.convertCandidate(request.principal!.organisation.id, params.data.candidateId, request.principal!.id);
    if (!result) return reply.code(409).send({ error: { code: "CONVERSION_UNAVAILABLE", message: "Candidate was not found or has already been hired" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "candidate.converted", entityType: "employee", entityId: result.employee.id, requestId: request.id, ipAddress: request.ip, metadata: { candidateId: result.candidate.id } });
    return reply.code(201).send({ data: result });
  });

  app.get("/employees", async (request) => ({ data: await app.repository.listEmployees(request.principal!.organisation.id) }));
  app.post("/invitations", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const parsed = z.object({ email: z.string().trim().toLowerCase().email(), role: z.enum(roles).refine((role) => role !== "owner", "Owner cannot be assigned by invitation") }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the invitation details" } });
    const token = randomBytes(32).toString("base64url");
    const invitation = await app.repository.createInvitation(request.principal!.organisation.id, request.principal!.id, parsed.data.email, parsed.data.role, createHash("sha256").update(token).digest("hex"), new Date(Date.now() + 7 * 86400000));
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "invitation.created", entityType: "invitation", entityId: invitation.id, requestId: request.id, ipAddress: request.ip, metadata: { role: parsed.data.role } });
    return reply.code(201).send({ data: { ...invitation, token: process.env.NODE_ENV === "production" ? undefined : token } });
  });
};
