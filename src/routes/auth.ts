import { hash, verify } from "@node-rs/argon2";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";

const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(12).max(128);
const cookieOptions = { path: "/", httpOnly: true, sameSite: "strict" as const, secure: process.env.AUTH_COOKIE_SECURE === "true", maxAge: 60 * 60 * 8 };

export const authRoutes: FastifyPluginAsync = async (app) => {
  app.post("/register", async (request, reply) => {
    const parsed = z.object({ organisationName: z.string().trim().min(2).max(120), firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80), email, password }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the workspace and account details", fields: parsed.error.flatten().fieldErrors } });
    try {
      const passwordHash = await hash(parsed.data.password, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
      const result = await app.repository.registerWorkspace({ ...parsed.data, passwordHash });
      const token = await app.tokens.sign({ userId: result.user.id, organisationId: result.organisation.id });
      await app.repository.appendAudit({ organisationId: result.organisation.id, actorUserId: result.user.id, action: "workspace.created", entityType: "organisation", entityId: result.organisation.id, requestId: request.id, ipAddress: request.ip });
      return reply.code(201).setCookie("provider_ai_session", token, cookieOptions).send({ data: { id: result.user.id, email: result.user.email, firstName: result.user.firstName, lastName: result.user.lastName, organisation: result.organisation, role: result.membership.role } });
    } catch (error) {
      if (error instanceof Error && (error.message === "EMAIL_EXISTS" || error.message.includes("users_email_unique"))) return reply.code(409).send({ error: { code: "EMAIL_EXISTS", message: "An account already exists for this email" } });
      throw error;
    }
  });

  app.post("/login", async (request, reply) => {
    const parsed = z.object({ email, password: z.string().min(1).max(128) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Enter a valid email and password" } });
    const user = await app.repository.findUserByEmail(parsed.data.email);
    if (!user || !user.isActive || !(await verify(user.passwordHash, parsed.data.password))) return reply.code(401).send({ error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } });
    const principal = await app.repository.getFirstPrincipal(user.id);
    if (!principal) return reply.code(403).send({ error: { code: "NO_WORKSPACE", message: "This account has no active workspace" } });
    const token = await app.tokens.sign({ userId: user.id, organisationId: principal.organisation.id });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: user.id, action: "session.created", entityType: "user", entityId: user.id, requestId: request.id, ipAddress: request.ip });
    return reply.setCookie("provider_ai_session", token, cookieOptions).send({ data: { id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName, organisation: principal.organisation, role: principal.membership.role } });
  });

  app.post("/logout", { preHandler: app.requireAuth }, async (request, reply) => {
    if (request.principal) await app.repository.appendAudit({ organisationId: request.principal.organisation.id, actorUserId: request.principal.id, action: "session.revoked", entityType: "user", entityId: request.principal.id, requestId: request.id, ipAddress: request.ip });
    return reply.clearCookie("provider_ai_session", { path: "/" }).code(204).send();
  });

  app.get("/me", { preHandler: app.requireAuth }, async (request) => ({ data: request.principal }));
};
