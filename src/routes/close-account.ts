/**
 * Delete my account (see app-access/close-sign-in.ts). For anyone signed in, about their own sign-in:
 *   GET  /me/close-account   whether it can be closed now (and if not, which businesses they solely own)
 *   POST /me/close-account   { password } closes it
 */
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { appAccessFor } from "../app-access/shared.js";
import { AccessRefusal } from "../app-access/store.js";
import { memberClosedSignInEmail, signInClosedEmail } from "../email/messages.js";
import { sendEmail } from "../email/send.js";

export const closeAccountRoutes: FastifyPluginAsync = async (app) => {
  const store = appAccessFor(app);
  app.addHook("preHandler", app.requireAuth);
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Closing a sign-in needs the database to be set up." } });

  app.get("/me/close-account", async (request, reply) => {
    if (!store) return unavailable(reply);
    const soleOwnerOf = await store.soleOwnerOf(request.principal!.id);
    return { data: { canClose: soleOwnerOf.length === 0, soleOwnerOf } };
  });

  app.post("/me/close-account", { config: { rateLimit: { max: 5, timeWindow: "15 minutes" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const parsed = z.object({ password: z.string().min(1).max(128) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Enter your password to confirm." } });
    const principal = request.principal!;
    if (!(await store.passwordMatches(principal.id, parsed.data.password))) return reply.code(401).send({ error: { code: "WRONG_PASSWORD", message: "That password isn't right." } });
    let closed: Awaited<ReturnType<typeof store.closeSignIn>>;
    try { closed = await store.closeSignIn(principal.id); }
    catch (error) { if (error instanceof AccessRefusal) return reply.code(error.status).send({ error: { code: error.code, message: error.message } }); throw error; }

    const names: string[] = [];
    for (const business of closed.businesses) {
      await app.repository.appendAudit({ organisationId: business.organisationId, actorUserId: principal.id, action: "member.closed_sign_in", entityType: business.employeeId ? "employee" : "user", entityId: business.employeeId ?? principal.id,
        requestId: request.id, ipAddress: request.ip, metadata: { name: closed.name, userId: principal.id, role: business.role, upcoming: business.upcoming, withdrawn: business.withdrawn } });
      const contacts = await store.businessContacts(business.organisationId);
      names.push(contacts.name);
      if (contacts.owners.length) await sendEmail(memberClosedSignInEmail({ to: contacts.owners, organisation: contacts.name, name: closed.name, upcoming: business.upcoming, withdrawn: business.withdrawn }), request.log);
    }
    await sendEmail(signInClosedEmail({ to: closed.email, firstName: closed.firstName, businesses: names }), request.log);
    // The browser's session cookie is now worthless; clear it so the web app returns to its public pages.
    reply.header("set-cookie", ["better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict", "__Secure-better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict"]);
    return { data: { closed: true } };
  });
};
