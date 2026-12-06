/**
 * App access for team members, from the business's side (Workforce → a person → App access):
 * create an access code (and email it), see whether they have signed in, cancel a code, switch access off and on.
 *
 * Who: anyone who manages the workforce or team access. Owners, administrators and the person's own sign-in are left to
 * Team & access, which has its own safeguards.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import type { SessionPrincipal } from "../domain.js";
import { appAccessFor } from "../app-access/shared.js";
import { ACCESS_CODE_DAYS, WORKER_BUSINESS_LIMIT } from "../app-access/store.js";
import { appAccessEmail } from "../email/messages.js";
import { emailConfigured, sendEmail } from "../email/send.js";

const params = z.object({ id: z.string().uuid() });
const mayManage = (principal: SessionPrincipal) => can(principal, "workforce", "manage") || can(principal, "access", "manage");

export const appAccessRoutes: FastifyPluginAsync = async (app) => {
  const store = appAccessFor(app);
  app.addHook("preHandler", app.requireAuth);
  const forbidden = (reply: FastifyReply) => reply.code(403).send({ error: { code: "FORBIDDEN", message: "You need permission to manage the workforce to change app access." } });
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "Team member not found" } });
  const unavailable = async (reply: FastifyReply) => (!store ? reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "App access needs the database to be set up." } })
    : !(await store.ready()) ? reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "App access needs a database update first. Ask whoever runs your VivaWorkbench to apply it." } }) : undefined);
  const audit = (request: FastifyRequest, action: string, entityId: string, metadata?: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType: "employee", entityId, requestId: request.id, ipAddress: request.ip, metadata });

  /** The badge for everyone on the Workforce list: signed in, code sent, switched off, or not set up. */
  app.get("/app-access", async (request, reply) => {
    if (!can(request.principal!, "workforce", "read")) return forbidden(reply);
    const blocked = await unavailable(reply); if (blocked) return blocked;
    return { data: { states: await store!.states(request.principal!.organisation.id), codeDays: ACCESS_CODE_DAYS, businessLimit: WORKER_BUSINESS_LIMIT, emailReady: emailConfigured() } };
  });

  app.get("/employees/:id/app-access", async (request, reply) => {
    if (!can(request.principal!, "workforce", "read")) return forbidden(reply);
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const parsed = params.safeParse(request.params);
    const status = parsed.success ? await store!.status(request.principal!.organisation.id, parsed.data.id, request.principal!.id) : undefined;
    if (!status) return notFound(reply);
    return { data: { ...status, canManage: mayManage(request.principal!), emailReady: emailConfigured(), codeDays: ACCESS_CODE_DAYS } };
  });

  /** A new access code. It is shown once here (to read out or copy) and, unless asked not to, emailed to the person. */
  app.post("/employees/:id/app-access", { config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!mayManage(principal)) return forbidden(reply);
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const parsed = params.safeParse(request.params);
    const body = z.object({ sendEmail: z.boolean().default(true) }).strict().safeParse(request.body ?? {});
    if (!parsed.success || !body.success) return notFound(reply);
    const before = await store!.status(principal.organisation.id, parsed.data.id, principal.id);
    if (!before) return notFound(reply);
    if (before.employee.status === "terminated") return reply.code(409).send({ error: { code: "HAS_LEFT", message: `${before.employee.name} is marked as left. Bring them back on Workforce first.` } });
    if (before.account?.protected) return reply.code(409).send({ error: { code: "PROTECTED", message: before.account.protected } });
    if (before.state === "active") return reply.code(409).send({ error: { code: "ALREADY_ACTIVE", message: `${before.employee.name} already signs in. If they forgot their password, they can reset it from the sign-in screen.` } });
    const issued = await store!.issue(principal.organisation.id, parsed.data.id, principal.id);
    if (!issued) return notFound(reply);
    let emailed: "sent" | "failed" | "not_set_up" | "skipped" = "skipped";
    if (body.data.sendEmail) {
      const { timeZone, contactEmail } = await store!.organisation(principal.organisation.id);
      const outcome = await sendEmail(appAccessEmail({ to: before.employee.email, firstName: before.employee.firstName, organisation: principal.organisation.name, code: issued.code, expiresAt: issued.expiresAt, timeZone, replyTo: contactEmail }), app.log);
      emailed = outcome.status === "sent" ? "sent" : outcome.status === "not_set_up" ? "not_set_up" : "failed";
    }
    await audit(request, "app_access.code_created", parsed.data.id, { emailed, replacedEarlier: before.state === "invited" });
    return reply.code(201).send({ data: { code: issued.code, expiresAt: issued.expiresAt, emailed, sentTo: emailed === "sent" ? before.employee.email : undefined } });
  });

  /** Cancel a code that has not been used. */
  app.delete("/employees/:id/app-access/code", async (request, reply) => {
    const principal = request.principal!;
    if (!mayManage(principal)) return forbidden(reply);
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const parsed = params.safeParse(request.params);
    if (!parsed.success) return notFound(reply);
    const cancelled = await store!.revokeCodes(principal.organisation.id, parsed.data.id);
    if (cancelled) await audit(request, "app_access.code_cancelled", parsed.data.id, { cancelled });
    return { data: { cancelled } };
  });

  /** Switch their sign-in off for this business (other businesses they work for are not affected), or back on. */
  app.post("/employees/:id/app-access/:switch", async (request, reply) => {
    const principal = request.principal!;
    if (!mayManage(principal)) return forbidden(reply);
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const parsed = z.object({ id: z.string().uuid(), switch: z.enum(["off", "on"]) }).safeParse(request.params);
    if (!parsed.success) return notFound(reply);
    const status = await store!.status(principal.organisation.id, parsed.data.id, principal.id);
    if (!status) return notFound(reply);
    if (!status.account) return reply.code(409).send({ error: { code: "NO_SIGN_IN", message: `${status.employee.name} has not set up their sign-in yet.` } });
    if (status.account.protected) return reply.code(409).send({ error: { code: "PROTECTED", message: status.account.protected } });
    const off = parsed.data.switch === "off";
    if (off) await store!.revokeCodes(principal.organisation.id, parsed.data.id);
    const member = await app.repository.setMemberStatus(principal.organisation.id, status.account.userId, off ? "suspended" : "active");
    if (!member) return notFound(reply);
    await audit(request, off ? "app_access.switched_off" : "app_access.switched_on", parsed.data.id);
    return { data: await store!.status(principal.organisation.id, parsed.data.id, principal.id) };
  });
};
