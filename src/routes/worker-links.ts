/**
 * Worker link codes and leaving a business (see app-access/worker-links.ts).
 *
 * The worker's side, for anyone signed in: GET/POST/DELETE /me/link-code, and POST /me/businesses/:id/leave.
 * The business's side, for people who manage the workforce or team access: POST /workers/link-code/check (who is it,
 * and which record is probably them) and POST /workers/link-code/accept (confirm, against a record or a new one).
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import { buildPrincipal } from "../auth/principal.js";
import { workspaceCookie } from "../auth/plugin.js";
import type { SessionPrincipal } from "../domain.js";
import { appAccessFor } from "../app-access/shared.js";
import { AccessRefusal, looksLikeCode } from "../app-access/store.js";
import { WORKER_LINK_DAYS } from "../app-access/worker-links.js";
import { workerAddedEmail, workerLeftEmail } from "../email/messages.js";
import { sendEmail } from "../email/send.js";

const mayManage = (principal: SessionPrincipal) => can(principal, "workforce", "manage") || can(principal, "access", "manage");
const codeField = z.string().trim().min(10).max(24);
const choiceSchema = z.union([
  z.object({ code: codeField, employeeId: z.string().uuid() }).strict(),
  z.object({ code: codeField, newWorker: z.object({ jobTitle: z.string().trim().min(2).max(120), employmentType: z.string().trim().min(2).max(40), status: z.enum(["active", "onboarding"]).default("onboarding") }).strict() }).strict(),
]);

export const workerLinkRoutes: FastifyPluginAsync = async (app) => {
  const store = appAccessFor(app);
  app.addHook("preHandler", app.requireAuth);
  const unavailable = async (reply: FastifyReply) => (!store ? reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Link codes need the database to be set up." } })
    : !(await store.workerLinksReady()) ? reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Link codes need a database update first. Ask whoever runs your VivaWorkbench to apply it." } }) : undefined);
  const refused = (reply: FastifyReply, error: unknown) => { if (error instanceof AccessRefusal) return reply.code(error.status).send({ error: { code: error.code, message: error.message } }); throw error; };
  const forbidden = (reply: FastifyReply) => reply.code(403).send({ error: { code: "FORBIDDEN", message: "You need permission to manage the workforce to add someone by code." } });
  const badCode = (reply: FastifyReply) => reply.code(404).send({ error: { code: "CODE_UNAVAILABLE", message: "Codes have 10 letters and numbers, like 7KQ4-M9XP-2H. Check it and try again." } });
  const audit = (request: FastifyRequest, organisationId: string, action: string, entityType: string, entityId: string, metadata: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId, actorUserId: request.principal!.id, action, entityType, entityId, requestId: request.id, ipAddress: request.ip, metadata });

  // ── The worker ──────────────────────────────────────────────────────────────
  app.get("/me/link-code", async (request, reply) => {
    const blocked = await unavailable(reply); if (blocked) return blocked;
    return { data: { waiting: await store!.myLinkCode(request.principal!.id), days: WORKER_LINK_DAYS } };
  });

  /** A new code to give another business. Shown once; any waiting code stops working. */
  app.post("/me/link-code", { config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, async (request, reply) => {
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const made = await store!.makeLinkCode(request.principal!.id);
    await audit(request, request.principal!.organisation.id, "worker_link.code_created", "user", request.principal!.id, {});
    return reply.code(201).send({ data: made });
  });

  app.delete("/me/link-code", async (request, reply) => {
    const blocked = await unavailable(reply); if (blocked) return blocked;
    return { data: { cancelled: await store!.cancelLinkCode(request.principal!.id) } };
  });

  /** Leave a business. If it is the one open now, the next business on the sign-in is opened instead. */
  app.post("/me/businesses/:organisationId/leave", { config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, async (request, reply) => {
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const parsed = z.object({ organisationId: z.string().uuid() }).safeParse(request.params);
    if (!parsed.success) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "You are not in that business." } });
    const principal = request.principal!;
    const organisationId = parsed.data.organisationId;
    let left: Awaited<ReturnType<NonNullable<typeof store>["leaveBusiness"]>>;
    try { left = await store!.leaveBusiness(organisationId, principal.id); } catch (error) { return refused(reply, error); }
    const name = `${principal.firstName} ${principal.lastName}`.trim() || principal.email;
    await audit(request, organisationId, "member.left", left.employeeId ? "employee" : "user", left.employeeId ?? principal.id, { name, userId: principal.id, role: left.role, upcoming: left.upcoming, withdrawn: left.withdrawn });
    const business = await store!.businessContacts(organisationId);
    const owners = business.owners.filter((email) => email.toLowerCase() !== principal.email.toLowerCase());
    if (owners.length) await sendEmail(workerLeftEmail({ to: owners, organisation: business.name, name, upcoming: left.upcoming, withdrawn: left.withdrawn }), request.log);

    let next: SessionPrincipal | undefined;
    if (organisationId === principal.organisation.id) {
      const others = (await app.repository.listUserWorkspaces(principal.id)).filter((item) => item.status !== "suspended" && item.organisation.id !== organisationId);
      const target = others[0] ? await app.repository.getPrincipal(principal.id, others[0].organisation.id) : undefined;
      if (target) { next = buildPrincipal(target.user, target.organisation, target.membership); reply.header("set-cookie", workspaceCookie(target.organisation.id)); }
    }
    return { data: { left: business.name, upcoming: left.upcoming, next } };
  });

  // ── The business ────────────────────────────────────────────────────────────
  app.post("/workers/link-code/check", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!mayManage(request.principal!)) return forbidden(reply);
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const parsed = z.object({ code: codeField }).strict().safeParse(request.body);
    if (!parsed.success || !looksLikeCode(parsed.data.code)) return badCode(reply);
    try { return { data: await store!.previewLinkCode(request.principal!.organisation.id, parsed.data.code) }; }
    catch (error) {
      // An access code a business made is used by the worker, not entered here.
      if (error instanceof AccessRefusal && error.code === "CODE_UNAVAILABLE" && (await store!.lookup(parsed.data.code).catch(() => undefined))) return reply.code(409).send({ error: { code: "ACCESS_CODE", message: "That is an access code made by a business. The person it was made for enters it themselves, in the shift app or at the join page." } });
      return refused(reply, error);
    }
  });

  app.post("/workers/link-code/accept", { config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!mayManage(principal)) return forbidden(reply);
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const parsed = choiceSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose who they are on your list, or add them as new with a job title and employment type." } });
    if (!looksLikeCode(parsed.data.code)) return badCode(reply);
    const { code, ...rest } = parsed.data;
    let accepted: Awaited<ReturnType<NonNullable<typeof store>["acceptLinkCode"]>>;
    try { accepted = await store!.acceptLinkCode(principal.organisation.id, principal.id, code, "employeeId" in rest ? { employeeId: rest.employeeId } : { newWorker: rest.newWorker }); }
    catch (error) { return refused(reply, error); }
    await audit(request, principal.organisation.id, "worker_link.accepted", "employee", accepted.employeeId, { name: accepted.name, userId: accepted.userId, created: accepted.created, joined: accepted.joined, reactivated: accepted.reactivated });
    const business = await store!.businessContacts(principal.organisation.id);
    const by = `${principal.firstName} ${principal.lastName}`.trim() || "Someone";
    const emailed = await sendEmail(workerAddedEmail({ to: accepted.email, firstName: accepted.firstName, organisation: business.name, by, replyTo: business.contactEmail }), request.log);
    return reply.code(201).send({ data: { employeeId: accepted.employeeId, name: accepted.name, created: accepted.created, joined: accepted.joined, reactivated: accepted.reactivated, emailed: emailed.status === "sent" } });
  });
};
