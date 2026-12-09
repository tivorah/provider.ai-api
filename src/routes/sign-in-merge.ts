/**
 * Combining two sign-ins (see app-access/sign-in-merge.ts). For anyone signed in, about their own sign-in:
 *   POST /me/merge           the other sign-in's email and password; a code goes to that email
 *   POST /me/merge/:id/resend
 *   POST /me/merge/:id/verify the code; answers with what will move and anything that stops it
 *   POST /me/merge/:id/confirm
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { appAccessFor } from "../app-access/shared.js";
import { AccessRefusal } from "../app-access/store.js";
import { MERGE_CODE_MINUTES } from "../app-access/sign-in-merge.js";
import { mergeCodeEmail, mergeDoneEmail } from "../email/messages.js";
import { sendEmail } from "../email/send.js";

const production = () => process.env.NODE_ENV === "production";

export const signInMergeRoutes: FastifyPluginAsync = async (app) => {
  const store = appAccessFor(app);
  app.addHook("preHandler", app.requireAuth);
  const unavailable = async (reply: FastifyReply) => (!store ? reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Combining sign-ins needs the database to be set up." } })
    : !(await store.signInMergeReady()) ? reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Combining sign-ins needs a database update first. Ask whoever runs your VivaWorkbench to apply it." } }) : undefined);
  const refused = (reply: FastifyReply, error: unknown) => { if (error instanceof AccessRefusal) return reply.code(error.status).send({ error: { code: error.code, message: error.message } }); throw error; };
  const mergeId = z.object({ id: z.string().uuid() });
  const notFound = (reply: FastifyReply) => reply.code(410).send({ error: { code: "MERGE_EXPIRED", message: "This has timed out. Enter the other sign-in's email and password again." } });

  /** Email the code; without an email service a local server writes it to its log so this can still be tried. */
  const sendCode = async (request: FastifyRequest, to: string, firstName: string, code: string) => {
    const outcome = await sendEmail(mergeCodeEmail({ to, firstName, code, keepEmail: request.principal!.email, minutes: MERGE_CODE_MINUTES }), request.log);
    if (outcome.status === "sent") return true;
    if (outcome.status === "not_set_up" && !production()) { request.log.warn({ code }, "Email is not set up: sign-in merge code written to the server log instead"); return true; }
    return false;
  };

  app.post("/me/merge", { config: { rateLimit: { max: 5, timeWindow: "15 minutes" } } }, async (request, reply) => {
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const parsed = z.object({ email: z.string().trim().toLowerCase().email().max(254), password: z.string().min(1).max(128) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Enter the other sign-in's email and password." } });
    const principal = request.principal!;
    const started = await store!.startMerge(principal.id, parsed.data.email, parsed.data.password);
    if (started === "same") return reply.code(400).send({ error: { code: "SAME_SIGN_IN", message: "That is the sign-in you are using now. Enter the other one." } });
    if (!started) {
      await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "sign_in.merge_refused", entityType: "user", entityId: principal.id, requestId: request.id, ipAddress: request.ip, metadata: {} });
      return reply.code(401).send({ error: { code: "INVALID_CREDENTIALS", message: "That email and password don't match a sign-in." } });
    }
    if (!(await sendCode(request, started.to, started.otherFirstName, started.code))) return reply.code(503).send({ error: { code: "CODE_NOT_SENT", message: "We couldn't email the code just now. Try again in a few minutes." } });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "sign_in.merge_started", entityType: "user", entityId: principal.id, requestId: request.id, ipAddress: request.ip, metadata: { other: started.started.email } });
    return reply.code(202).send({ data: started.started });
  });

  app.post("/me/merge/:id/resend", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const params = mergeId.safeParse(request.params); if (!params.success) return notFound(reply);
    try {
      const next = await store!.resendMerge(request.principal!.id, params.data.id);
      if (!(await sendCode(request, next.to, next.firstName, next.code))) return reply.code(503).send({ error: { code: "CODE_NOT_SENT", message: "We couldn't email a new code just now. Try again in a few minutes." } });
      return { data: { expiresAt: next.expiresAt, resendAfter: next.resendAfter, sendsLeft: next.sendsLeft } };
    } catch (error) { return refused(reply, error); }
  });

  app.post("/me/merge/:id/verify", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const params = mergeId.safeParse(request.params); if (!params.success) return notFound(reply);
    const body = z.object({ code: z.string().trim().transform((value) => value.replace(/\s+/g, "")) }).strict().safeParse(request.body);
    if (!body.success || !/^\d{6}$/.test(body.data.code)) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Enter the 6-digit code from the email." } });
    try { return { data: await store!.verifyMerge(request.principal!.id, params.data.id, body.data.code) }; } catch (error) { return refused(reply, error); }
  });

  app.post("/me/merge/:id/confirm", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const blocked = await unavailable(reply); if (blocked) return blocked;
    const params = mergeId.safeParse(request.params); if (!params.success) return notFound(reply);
    const principal = request.principal!;
    let done: Awaited<ReturnType<NonNullable<typeof store>["confirmMerge"]>>;
    try { done = await store!.confirmMerge(principal.id, params.data.id); } catch (error) { return refused(reply, error); }
    for (const organisationId of done.organisationIds) {
      const business = done.businesses.find((item) => item.id === organisationId);
      await app.repository.appendAudit({ organisationId, actorUserId: principal.id, action: "sign_in.merged", entityType: "user", entityId: principal.id, requestId: request.id, ipAddress: request.ip,
        metadata: { otherEmail: done.otherEmail, otherName: done.otherName, outcome: business?.outcome ?? "unchanged", role: business?.role, records: done.records } });
    }
    await sendEmail(mergeDoneEmail({ to: [principal.email, done.otherEmail], keepEmail: principal.email, otherEmail: done.otherEmail, businesses: done.businesses.filter((item) => item.outcome === "moves").map((item) => item.name) }), request.log);
    return { data: { otherEmail: done.otherEmail, businesses: done.businesses, records: done.records } };
  });
};
