import { hash, verify } from "@node-rs/argon2";
import { fromNodeHeaders } from "better-auth/node";
import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import type { Role } from "../domain.js";
import { isUniqueViolation } from "../http/errors.js";
import { can, effectivePermissions } from "../auth/permissions.js";
import { buildPrincipal } from "../auth/principal.js";
import { firstUsable, workspaceCookie } from "../auth/plugin.js";
import { appAccessFor } from "../app-access/shared.js";
import { AccessRefusal, looksLikeCode, maskEmail, WORKER_BUSINESS_LIMIT, type Redeemed } from "../app-access/store.js";
import { invitationTokenHash } from "./access.js";
import { emailConfigured, sendEmail } from "../email/send.js";
import { CODE_MINUTES, MAX_ATTEMPTS, MAX_SENDS, RESEND_SECONDS, codeMatches, newCode, seal, twoStepFor, unseal, type Challenge } from "../security/two-step.js";

const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(12).max(128);

// Unknown and deactivated accounts still pay for one password verification, so response time does not reveal which emails are registered.
let decoyHash: Promise<string> | undefined;
async function spendVerification(candidate: string) {
  decoyHash ??= hash("provider-ai-decoy-password", { memoryCost: 19456, timeCost: 2, parallelism: 1 });
  await verify(await decoyHash, candidate).catch(() => false);
}

function authUrl(path: string) {
  return new URL(`/api/auth/${path}`, process.env.BETTER_AUTH_URL ?? `http://localhost:${process.env.PORT ?? 4000}`).toString();
}

async function callAuth(app: { providerAuth: { handler: (request: Request) => Promise<Response> } }, path: string, body: unknown, request: FastifyRequest, bearerToken?: string, withoutSession = false) {
  const headers = fromNodeHeaders(request.headers);
  headers.delete("content-length");
  // A fresh password check must not ride on the browser's existing session cookie.
  if (withoutSession) headers.delete("cookie");
  headers.set("content-type", "application/json");
  if (bearerToken) headers.set("authorization", `Bearer ${bearerToken}`);
  return app.providerAuth.handler(new Request(authUrl(path), { method: "POST", headers, body: JSON.stringify(body) }));
}

function forwardCookies(response: Response, reply: FastifyReply) {
  const cookies = response.headers.getSetCookie();
  if (cookies.length) reply.header("set-cookie", cookies);
}



export const authRoutes: FastifyPluginAsync = async (app) => {
  // ── Two-step sign-in (see security/two-step.ts) ─────────────────────────────
  const twoStep = twoStepFor(app);
  const production = process.env.NODE_ENV === "production";
  /** Whether this person must enter an emailed code after their password: their own choice, or a business they belong to. */
  const secondStepDue = async (userId: string) => {
    if (!(await twoStep.ready().catch(() => false))) return false;
    return (await twoStep.userSetting(userId)) || (await twoStep.anyOrganisationRequires(userId));
  };
  /** Close the session a challenge was holding. */
  const releaseHeld = async (challenge: Challenge, request: FastifyRequest) => {
    try {
      const held = unseal(challenge.sealed);
      if (held.token) await callAuth(app, "sign-out", {}, request, held.token, true);
    } catch (error) { request.log.warn({ challengeId: challenge.id, reason: error instanceof Error ? error.message : "unknown" }, "Could not close a held sign-in session"); }
  };
  const sendCode = async (request: FastifyRequest, to: string, code: string, organisation?: string) => {
    const outcome = await sendEmail({
      to: [to], subject: `${code} is your VivaWorkbench sign-in code`, eyebrow: "Sign-in code", heading: `${code.slice(0, 3)} ${code.slice(3)}`,
      paragraphs: ["Enter this code to finish signing in to VivaWorkbench.", `It works once, for ${CODE_MINUTES} minutes.`],
      footnote: "If you did not just try to sign in, someone may know your password. Sign in and change it, and tell your administrator.", organisation,
    }, request.log);
    if (outcome.status === "sent") return true;
    // Without an email service, a local or staging server writes the code to its own log so sign-in can still be tested.
    if (outcome.status === "not_set_up" && !production) { request.log.warn({ code, to: maskEmail(to) }, "Email is not set up: two-step sign-in code written to the server log instead"); return true; }
    return false;
  };
  const challengeGone = (reply: FastifyReply) => reply.code(410).send({ error: { code: "CODE_EXPIRED", message: "This sign-in has timed out. Enter your email and password again." } });
  const liveChallenge = (challenge: Challenge | undefined) => Boolean(challenge && !challenge.usedAt && Date.parse(challenge.expiresAt) > Date.now() && challenge.attempts < MAX_ATTEMPTS);

  app.post("/register", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ organisationName: z.string().trim().min(2).max(120), firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80), email, password }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the workspace and account details", fields: parsed.error.flatten().fieldErrors } });
    if (await app.repository.findUserByEmail(parsed.data.email)) return reply.code(409).send({ error: { code: "EMAIL_EXISTS", message: "An account already exists for this email" } });
    const authResponse = await callAuth(app, "sign-up/email", { name: `${parsed.data.firstName} ${parsed.data.lastName}`, email: parsed.data.email, password: parsed.data.password }, request);
    if (!authResponse.ok) return reply.code(authResponse.status === 422 ? 400 : 409).send({ error: { code: "AUTH_REGISTRATION_FAILED", message: "This account could not be created" } });
    const result = await authResponse.json() as { token?: string; user?: { id?: string; email?: string } };
    if (!result.user?.id || result.user.email?.toLowerCase() !== parsed.data.email) throw new Error("AUTH_REGISTRATION_INCOMPLETE");
    try {
      const registered = await app.repository.registerWorkspace({ authUserId: result.user.id, organisationName: parsed.data.organisationName, firstName: parsed.data.firstName, lastName: parsed.data.lastName, email: parsed.data.email });
      await app.repository.appendAudit({ organisationId: registered.organisation.id, actorUserId: registered.user.id, action: "workspace.created", entityType: "organisation", entityId: registered.organisation.id, requestId: request.id, ipAddress: request.ip });
      forwardCookies(authResponse, reply);
      return reply.code(201).send({ data: buildPrincipal(registered.user, registered.organisation, registered.membership) });
    } catch (error) {
      const token = authResponse.headers.get("set-auth-token") ?? result.token;
      if (token) {
        const cleanup = await callAuth(app, "delete-user", { password: parsed.data.password }, request, token);
        if (!cleanup.ok) request.log.error({ authUserId: result.user.id, status: cleanup.status }, "Could not remove auth identity after workspace registration failed");
      }
      if ((error instanceof Error && error.message === "EMAIL_EXISTS") || isUniqueViolation(error, "users_email_unique")) return reply.code(409).send({ error: { code: "EMAIL_EXISTS", message: "An account already exists for this email" } });
      throw error;
    }
  });

  async function signIn(request: FastifyRequest, reply: FastifyReply, mobile: boolean) {
    const parsed = z.object({ email, password: z.string().min(1).max(128) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Enter a valid email and password" } });
    const user = await app.repository.findUserByEmail(parsed.data.email);
    if (!user || !user.isActive) {
      await spendVerification(parsed.data.password);
      return reply.code(401).send({ error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } });
    }
    const authResponse = await callAuth(app, "sign-in/email", parsed.data, request);
    if (!authResponse.ok) {
      if (authResponse.status === 403) {
        const reason = await authResponse.json().catch(() => ({})) as { code?: string };
        if (reason.code === "MISSING_OR_NULL_ORIGIN" || reason.code === "INVALID_ORIGIN") {
          return reply.code(403).send({ error: { code: "ORIGIN_FORBIDDEN", message: "Open VivaWorkbench from an allowed web address and try again" } });
        }
      }
      return reply.code(401).send({ error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } });
    }
    const result = await authResponse.json() as { token?: string; user?: { id?: string } };
    if (result.user?.id !== user.id) throw new Error("AUTH_IDENTITY_MISMATCH");
    const token = authResponse.headers.get("set-auth-token") ?? result.token;
    // The app opens on the first business this person works shifts for (or any business they can use); the web on the first they can use at all.
    const worksShifts = (context: { membership: Parameters<typeof effectivePermissions>[0] & { role: Role } }) => can({ role: context.membership.role, permissions: effectivePermissions(context.membership) }, "roster", "perform");
    const principal = (mobile ? await firstUsable(app.repository, user.id, worksShifts) : undefined) ?? await firstUsable(app.repository, user.id);
    const suspended = principal?.membership.status === "suspended";
    // Everyone in the business can use the phone app: it shows each person what their role allows (the server still checks every request).
    if (!principal || suspended) {
      if (!token || !(await callAuth(app, "sign-out", {}, request, token)).ok) throw new Error("AUTH_SESSION_REVOKE_FAILED");
      if (suspended) return reply.code(403).send({ error: { code: "ACCESS_SUSPENDED", message: "Your access to this workspace has been suspended. Contact your administrator." } });
      return reply.code(403).send({ error: { code: "NO_WORKSPACE", message: "This account has no active workspace" } });
    }
    if (await secondStepDue(user.id)) {
      // The password was right. Hold the session it opened, and send a code; the session is handed over when the code comes back.
      for (const stale of await twoStep.takeStale(user.id)) await releaseHeld(stale, request);
      if (!token) throw new Error("AUTH_SESSION_MISSING");
      const code = newCode();
      const challenge = await twoStep.create({ userId: user.id, organisationId: principal.organisation.id, mobile, code, sealed: seal({ cookies: authResponse.headers.getSetCookie(), token, organisationId: principal.organisation.id }), expiresAt: new Date(Date.now() + CODE_MINUTES * 60_000).toISOString() });
      if (!(await sendCode(request, user.email, code, principal.organisation.name))) {
        await twoStep.consume(challenge.id);
        await releaseHeld(challenge, request);
        return reply.code(503).send({ error: { code: "CODE_NOT_SENT", message: "We couldn’t email your sign-in code just now. Try again in a few minutes." } });
      }
      await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: user.id, action: "session.code_sent", entityType: "user", entityId: user.id, requestId: request.id, ipAddress: request.ip, metadata: { mobile } });
      return reply.code(202).send({ data: { twoStep: { challengeId: challenge.id, email: maskEmail(user.email), expiresAt: challenge.expiresAt, resendAfter: RESEND_SECONDS } } });
    }
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: user.id, action: mobile ? "mobile.session.created" : "session.created", entityType: "user", entityId: user.id, requestId: request.id, ipAddress: request.ip });
    if (mobile) {
      if (!token) throw new Error("MOBILE_SESSION_MISSING");
      return reply.send({ data: { token, user: buildPrincipal(user, principal.organisation, principal.membership) } });
    }
    forwardCookies(authResponse, reply);
    return reply.send({ data: buildPrincipal(user, principal.organisation, principal.membership) });
  }

  app.post("/login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => signIn(request, reply, false));
  app.post("/mobile-login", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => signIn(request, reply, true));

  const challengeId = z.string().uuid();
  /** Second step: the emailed code. A right code hands over the session the password opened. */
  app.post("/login/verify", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ challengeId, code: z.string().trim().transform((value) => value.replace(/\s+/g, "")) }).strict().safeParse(request.body);
    if (!parsed.success || !/^\d{6}$/.test(parsed.data.code)) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Enter the 6-digit code from the email" } });
    const challenge = await twoStep.get(parsed.data.challengeId);
    if (!challenge || !liveChallenge(challenge)) {
      if (challenge && !challenge.usedAt && await twoStep.consume(challenge.id)) await releaseHeld(challenge, request);
      return challengeGone(reply);
    }
    if (!codeMatches(challenge, parsed.data.code)) {
      const counted = await twoStep.countAttempt(challenge.id);
      const left = MAX_ATTEMPTS - (counted?.attempts ?? MAX_ATTEMPTS);
      if (left <= 0) {
        if (await twoStep.consume(challenge.id)) await releaseHeld(challenge, request);
        if (challenge.organisationId) await app.repository.appendAudit({ organisationId: challenge.organisationId, actorUserId: challenge.userId, action: "session.code_locked", entityType: "user", entityId: challenge.userId, requestId: request.id, ipAddress: request.ip });
        return reply.code(429).send({ error: { code: "CODE_LOCKED", message: "Too many wrong codes. Enter your email and password again to get a new one." } });
      }
      return reply.code(400).send({ error: { code: "CODE_INCORRECT", message: `That code isn’t right. ${left} ${left === 1 ? "try" : "tries"} left.`, attemptsLeft: left } });
    }
    if (!(await twoStep.consume(challenge.id))) return challengeGone(reply);
    const held = unseal(challenge.sealed);
    const context = challenge.organisationId ? await app.repository.getPrincipal(challenge.userId, challenge.organisationId) : undefined;
    // Things may have changed in the ten minutes: the person switched off, or their access suspended.
    if (!context || !context.user.isActive || context.membership.status === "suspended") {
      await releaseHeld(challenge, request);
      return reply.code(403).send({ error: { code: "ACCESS_SUSPENDED", message: "Your access to this workspace has changed. Contact your administrator." } });
    }
    await app.repository.appendAudit({ organisationId: context.organisation.id, actorUserId: context.user.id, action: challenge.mobile ? "mobile.session.created" : "session.created", entityType: "user", entityId: context.user.id, requestId: request.id, ipAddress: request.ip, metadata: { twoStep: true } });
    const user = buildPrincipal(context.user, context.organisation, context.membership);
    if (challenge.mobile) {
      if (!held.token) throw new Error("MOBILE_SESSION_MISSING");
      return reply.send({ data: { token: held.token, user } });
    }
    if (held.cookies.length) reply.header("set-cookie", held.cookies);
    return reply.send({ data: user });
  });

  /** A new code for the same sign-in, at most every 30 seconds and a few times in all. */
  app.post("/login/resend", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ challengeId }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "This sign-in can’t be found" } });
    const challenge = await twoStep.get(parsed.data.challengeId);
    if (!challenge || !liveChallenge(challenge)) return challengeGone(reply);
    const wait = Math.ceil((Date.parse(challenge.lastSentAt) + RESEND_SECONDS * 1000 - Date.now()) / 1000);
    if (wait > 0) return reply.code(429).send({ error: { code: "RESEND_TOO_SOON", message: `You can ask for a new code in ${wait} seconds.`, retryAfter: wait } });
    if (challenge.sends >= MAX_SENDS) return reply.code(429).send({ error: { code: "RESEND_LIMIT", message: "That’s the most codes we can send for one sign-in. Enter your email and password again." } });
    const context = challenge.organisationId ? await app.repository.getPrincipal(challenge.userId, challenge.organisationId) : undefined;
    if (!context) return challengeGone(reply);
    const code = newCode();
    const expiresAt = new Date(Date.now() + CODE_MINUTES * 60_000).toISOString();
    await twoStep.replaceCode(challenge.id, code, expiresAt);
    if (!(await sendCode(request, context.user.email, code, context.organisation.name))) return reply.code(503).send({ error: { code: "CODE_NOT_SENT", message: "We couldn’t email a new code just now. Try again in a few minutes." } });
    return { data: { expiresAt, resendAfter: RESEND_SECONDS, sendsLeft: MAX_SENDS - challenge.sends - 1 } };
  });

  // ── Forgot password ─────────────────────────────────────────────────────────
  /**
   * Emails a one-time reset link (see auth/better-auth.ts). The answer is the same whether or not the email has a
   * sign-in, so this cannot be used to find out who uses VivaWorkbench. Switched-off sign-ins get no link.
   */
  app.post("/password/forgot", { config: { rateLimit: { max: 5, timeWindow: "15 minutes" } } }, async (request, reply) => {
    const parsed = z.object({ email }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Enter the email you sign in with." } });
    const sent = { data: { sent: true, message: "If that email has a VivaWorkbench sign-in, a reset link is on its way. Check your inbox and junk folder." } };
    const user = await app.repository.findUserByEmail(parsed.data.email);
    if (!user || !user.isActive) { await spendVerification(parsed.data.email); return reply.code(202).send(sent); }
    const response = await callAuth(app, "request-password-reset", { email: parsed.data.email }, request, undefined, true);
    if (!response.ok) request.log.error({ status: response.status }, "Password reset request failed");
    else for (const workspace of await app.repository.listUserWorkspaces(user.id)) {
      await app.repository.appendAudit({ organisationId: workspace.organisation.id, actorUserId: user.id, action: "password.reset_requested", entityType: "user", entityId: user.id, requestId: request.id, ipAddress: request.ip });
    }
    return reply.code(202).send(sent);
  });

  /** Sets the new password from a reset link. Signs the person out everywhere; they then sign in as usual (with their code, if two-step is on). */
  app.post("/password/reset", { config: { rateLimit: { max: 10, timeWindow: "15 minutes" } } }, async (request, reply) => {
    const parsed = z.object({ token: z.string().trim().min(10).max(200), password }).strict().safeParse(request.body);
    if (!parsed.success) {
      const tooShort = Boolean(parsed.error.flatten().fieldErrors.password);
      return reply.code(400).send({ error: tooShort ? { code: "PASSWORD_TOO_SHORT", message: "Choose a password of at least 12 characters." } : { code: "RESET_LINK_INVALID", message: "This reset link isn't complete. Open it from the email again." } });
    }
    // Who the link belongs to, read before it is used up, for the audit trail.
    const holder = await appAccessFor(app)?.resetLinkHolder(parsed.data.token).catch(() => undefined);
    const response = await callAuth(app, "reset-password", { newPassword: parsed.data.password, token: parsed.data.token }, request, undefined, true);
    if (!response.ok) return reply.code(410).send({ error: { code: "RESET_LINK_EXPIRED", message: "This reset link has expired or was already used. Ask for a new one." } });
    if (holder) for (const workspace of await app.repository.listUserWorkspaces(holder)) {
      await app.repository.appendAudit({ organisationId: workspace.organisation.id, actorUserId: holder, action: "password.reset", entityType: "user", entityId: holder, requestId: request.id, ipAddress: request.ip });
    }
    return { data: { reset: true } };
  });

  /** Two-step settings: this person's own choice, and (for administrators) whether the business requires it. */
  app.get("/security", { preHandler: app.requireAuth }, async (request) => {
    const principal = request.principal!;
    const ready = await twoStep.ready().catch(() => false);
    return { data: {
      available: ready,
      emailReady: emailConfigured() || !production,
      emailCode: ready ? await twoStep.userSetting(principal.id) : false,
      organisationRequires: ready ? await twoStep.organisationRequires(principal.organisation.id) : false,
      requiredByAnotherBusiness: ready ? (await twoStep.anyOrganisationRequires(principal.id)) && !(await twoStep.organisationRequires(principal.organisation.id)) : false,
      canRequireForOrganisation: can(principal, "organisation", "admin"),
    } };
  });

  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Two-step sign-in needs the latest database update. Ask your administrator to apply it." } });
  const noEmail = (reply: FastifyReply) => reply.code(409).send({ error: { code: "EMAIL_NOT_SET_UP", message: "Sign-in codes are sent by email, and email isn’t set up on this server yet." } });

  app.put("/security", { preHandler: app.requireAuth, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ emailCode: z.boolean(), password: z.string().min(1).max(128).optional() }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose on or off" } });
    if (!(await twoStep.ready().catch(() => false))) return unavailable(reply);
    const principal = request.principal!;
    if (parsed.data.emailCode && !emailConfigured() && production) return noEmail(reply);
    if (!parsed.data.emailCode) {
      // Switching protection off asks for the password again, so an unattended session can't quietly lower it.
      if (!parsed.data.password) return reply.code(400).send({ error: { code: "PASSWORD_REQUIRED", message: "Enter your password to switch this off" } });
      const check = await callAuth(app, "sign-in/email", { email: principal.email, password: parsed.data.password }, request, undefined, true);
      if (!check.ok) return reply.code(401).send({ error: { code: "INVALID_CREDENTIALS", message: "That password isn’t right" } });
      const checkToken = check.headers.get("set-auth-token") ?? ((await check.json().catch(() => ({}))) as { token?: string }).token;
      if (checkToken) await callAuth(app, "sign-out", {}, request, checkToken, true).catch(() => undefined);
    }
    await twoStep.setUserSetting(principal.id, parsed.data.emailCode);
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: parsed.data.emailCode ? "security.two_step_enabled" : "security.two_step_disabled", entityType: "user", entityId: principal.id, requestId: request.id, ipAddress: request.ip });
    return { data: { emailCode: parsed.data.emailCode } };
  });

  app.put("/security/organisation", { preHandler: app.requireAuth, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ requireTwoStep: z.boolean() }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose on or off" } });
    const principal = request.principal!;
    if (!can(principal, "organisation", "admin")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Only an owner or administrator can change this" } });
    if (!(await twoStep.ready().catch(() => false))) return unavailable(reply);
    if (parsed.data.requireTwoStep && !emailConfigured() && production) return noEmail(reply);
    await twoStep.setOrganisationRequires(principal.organisation.id, parsed.data.requireTwoStep);
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: parsed.data.requireTwoStep ? "security.two_step_required" : "security.two_step_optional", entityType: "organisation", entityId: principal.organisation.id, requestId: request.id, ipAddress: request.ip });
    return { data: { requireTwoStep: parsed.data.requireTwoStep } };
  });

  app.post("/logout", { preHandler: app.requireAuth }, async (request, reply) => {
    const authResponse = await callAuth(app, "sign-out", {}, request);
    if (!authResponse.ok) return reply.code(500).send({ error: { code: "LOGOUT_FAILED", message: "Could not end the session" } });
    if (request.principal) await app.repository.appendAudit({ organisationId: request.principal.organisation.id, actorUserId: request.principal.id, action: "session.revoked", entityType: "user", entityId: request.principal.id, requestId: request.id, ipAddress: request.ip });
    // End the session and forget which business was selected on this device.
    reply.header("set-cookie", [...authResponse.headers.getSetCookie(), workspaceCookie(null)]);
    return reply.code(204).send();
  });

  app.get("/me", { preHandler: app.requireAuth }, async (request) => ({ data: request.principal }));

  // ── Business selector ───────────────────────────────────────────────────────
  // The businesses this person belongs to, and which one this session is in.
  app.get("/workspaces", { preHandler: app.requireAuth }, async (request) => {
    const workspaces = (await app.repository.listUserWorkspaces(request.principal!.id)).filter((item) => item.status !== "suspended");
    // Whether each one has shifts for this person: the phone app lists only those, the web lists them all.
    const contexts = await Promise.all(workspaces.map((item) => app.repository.getPrincipal(request.principal!.id, item.organisation.id)));
    const listed = workspaces.map((item, index) => {
      const context = contexts[index];
      const principal = context ? buildPrincipal(context.user, context.organisation, context.membership) : undefined;
      return { id: item.organisation.id, name: item.organisation.name, slug: item.organisation.slug, role: item.role, roleName: principal?.roleName ?? item.role, worksShifts: principal ? can(principal, "roster", "perform") : false, contactEmail: item.contactEmail ?? null };
    });
    // Every business listed here is linked through one person: the sign-in they share.
    return { data: { current: request.principal!.organisation.id, linkedThrough: request.principal!.email, workerLimit: WORKER_BUSINESS_LIMIT, workerCount: listed.filter((item) => item.worksShifts).length, workspaces: listed } };
  });

  app.post("/workspaces/switch", { preHandler: app.requireAuth, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ organisationId: z.string().uuid() }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose a business" } });
    const target = await app.repository.getPrincipal(request.principal!.id, parsed.data.organisationId);
    // Same answer whether the business does not exist or the person is not in it.
    if (!target || target.membership.status === "suspended") return reply.code(404).send({ error: { code: "NOT_FOUND", message: "You do not have access to that business" } });
    await app.repository.appendAudit({ organisationId: target.organisation.id, actorUserId: request.principal!.id, action: "session.workspace_selected", entityType: "organisation", entityId: target.organisation.id, requestId: request.id, ipAddress: request.ip, metadata: { from: request.principal!.organisation.id } });
    reply.header("set-cookie", workspaceCookie(target.organisation.id));
    return { data: buildPrincipal(target.user, target.organisation, target.membership) };
  });

  // An owner can open a further business under the same sign-in. They own it, and it starts empty.
  app.post("/workspaces", { preHandler: app.requireAuth, config: { rateLimit: { max: 5, timeWindow: "1 hour" } } }, async (request, reply) => {
    // contactEmail: leave out to use the owner's sign-in email, or give the business an email of its own.
    const parsed = z.object({ name: z.string().trim().min(2).max(120), contactEmail: z.string().trim().toLowerCase().email().max(254).optional() }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Enter the business name (2 to 120 characters) and, if you are using a different email, a valid one" } });
    const mine = await app.repository.listUserWorkspaces(request.principal!.id);
    if (!mine.some((item) => item.role === "owner" && item.status !== "suspended")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Only a business owner can add another business" } });
    if (mine.length >= 10) return reply.code(409).send({ error: { code: "LIMIT_REACHED", message: "You have reached the number of businesses one account can hold" } });
    const organisation = await app.repository.createWorkspaceForUser(request.principal!.id, parsed.data.name, parsed.data.contactEmail && parsed.data.contactEmail !== request.principal!.email.toLowerCase() ? parsed.data.contactEmail : undefined);
    await app.repository.appendAudit({ organisationId: organisation.id, actorUserId: request.principal!.id, action: "workspace.created", entityType: "organisation", entityId: organisation.id, requestId: request.id, ipAddress: request.ip, metadata: {} });
    const created = await app.repository.getPrincipal(request.principal!.id, organisation.id);
    reply.header("set-cookie", workspaceCookie(organisation.id));
    return reply.code(201).send({ data: buildPrincipal(created!.user, created!.organisation, created!.membership) });
  });

  // ── Invitations (public: the token is the credential) ──────────────────────
  const tokenSchema = z.string().trim().min(20).max(200).regex(/^[A-Za-z0-9_-]+$/);
  const usable = (invitation: { acceptedAt?: string; revokedAt?: string; expiresAt: string }) => !invitation.acceptedAt && !invitation.revokedAt && new Date(invitation.expiresAt).getTime() > Date.now();

  app.get("/invitations/:token", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    const token = tokenSchema.safeParse((request.params as { token?: string }).token);
    const invitation = token.success ? await app.repository.findInvitationByTokenHash(invitationTokenHash(token.data)) : undefined;
    if (!invitation || !usable(invitation)) return reply.code(404).send({ error: { code: "INVITATION_UNAVAILABLE", message: "This invitation has expired, been revoked or already been used. Ask your administrator for a new one." } });
    return { data: { organisationName: invitation.organisationName, email: invitation.email, roleName: invitation.roleName, expiresAt: invitation.expiresAt } };
  });

  app.post("/accept-invitation", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ token: tokenSchema, firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80), password }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check your name and choose a password of at least 12 characters", fields: parsed.error.flatten().fieldErrors } });
    const unavailable = () => reply.code(404).send({ error: { code: "INVITATION_UNAVAILABLE", message: "This invitation has expired, been revoked or already been used. Ask your administrator for a new one." } });
    const invitation = await app.repository.findInvitationByTokenHash(invitationTokenHash(parsed.data.token));
    if (!invitation || !usable(invitation)) return unavailable();
    if (await app.repository.findUserByEmail(invitation.email)) return reply.code(409).send({ error: { code: "EMAIL_EXISTS", message: "An account already exists for this email. Sign in instead." } });
    const authResponse = await callAuth(app, "sign-up/email", { name: `${parsed.data.firstName} ${parsed.data.lastName}`, email: invitation.email, password: parsed.data.password }, request);
    if (!authResponse.ok) return reply.code(authResponse.status === 422 ? 400 : 409).send({ error: { code: "AUTH_REGISTRATION_FAILED", message: "This account could not be created" } });
    const result = await authResponse.json() as { token?: string; user?: { id?: string; email?: string } };
    if (!result.user?.id || result.user.email?.toLowerCase() !== invitation.email) throw new Error("AUTH_REGISTRATION_INCOMPLETE");
    const removeIdentity = async () => {
      const token = authResponse.headers.get("set-auth-token") ?? result.token;
      if (token && !(await callAuth(app, "delete-user", { password: parsed.data.password }, request, token)).ok) request.log.error({ authUserId: result.user?.id }, "Could not remove auth identity after invitation acceptance failed");
    };
    let accepted: Awaited<ReturnType<typeof app.repository.acceptInvitation>>;
    try {
      accepted = await app.repository.acceptInvitation({ invitationId: invitation.id, authUserId: result.user.id, email: invitation.email, firstName: parsed.data.firstName, lastName: parsed.data.lastName });
    } catch (error) {
      await removeIdentity();
      throw error;
    }
    if (!accepted.ok) {
      await removeIdentity();
      return accepted.reason === "email_exists" ? reply.code(409).send({ error: { code: "EMAIL_EXISTS", message: "An account already exists for this email. Sign in instead." } }) : unavailable();
    }
    await app.repository.appendAudit({ organisationId: accepted.organisation.id, actorUserId: accepted.user.id, action: "invitation.accepted", entityType: "invitation", entityId: invitation.id, requestId: request.id, ipAddress: request.ip, metadata: { role: invitation.roleName } });
    forwardCookies(authResponse, reply);
    return reply.code(201).send({ data: buildPrincipal(accepted.user, accepted.organisation, accepted.membership) });
  });

  // ── Access codes: a business gives a worker a code that opens the shift app (see app-access/store.ts) ──
  const accessCode = z.string().trim().min(10).max(24);
  const codeUnavailable = (reply: FastifyReply) => reply.code(404).send({ error: { code: "CODE_UNAVAILABLE", message: "That code is not right, or it has expired or already been used. Check it, or ask the business for a new one." } });
  const accessUnavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Access codes need the latest database update. Ask the business to apply it." } });
  const refused = (reply: FastifyReply, error: unknown) => { if (error instanceof AccessRefusal) return reply.code(error.status).send({ error: { code: error.code, message: error.message } }); throw error; };
  /** Someone typed a worker's own link code where business codes go: say where it belongs. */
  const ownLinkCode = (reply: FastifyReply) => reply.code(409).send({ error: { code: "WORKER_LINK_CODE", message: "That is a worker's link code. Give it to the business: they enter it in Workforce → Add a worker by code, and the business is added to your sign-in once they confirm." } });
  /** A worker code is recorded against their Workforce record; a link code against the code itself (it names no one on Workforce). */
  const auditJoined = (request: FastifyRequest, joined: Redeemed, actorUserId: string, metadata: Record<string, unknown>) => app.repository.appendAudit(joined.kind === "member"
    ? { organisationId: joined.organisationId, actorUserId, action: "business_link.joined", entityType: "access_code", entityId: joined.codeId, requestId: request.id, ipAddress: request.ip, metadata: { ...metadata, joined: joined.joined, reactivated: joined.reactivated } }
    : { organisationId: joined.organisationId, actorUserId, action: "app_access.activated", entityType: "employee", entityId: joined.employeeId!, requestId: request.id, ipAddress: request.ip, metadata });
  /** Reply with the business the code opened: a session token for the app, cookies (and that business selected) for the web. */
  const opened = async (reply: FastifyReply, userId: string, organisationId: string, mobile: boolean, auth: Response, token: string | undefined | null, status = 200) => {
    const context = await app.repository.getPrincipal(userId, organisationId);
    if (!context) throw new Error("ACCESS_MEMBERSHIP_MISSING");
    const principal = buildPrincipal(context.user, context.organisation, context.membership);
    if (mobile) { if (!token) throw new Error("MOBILE_SESSION_MISSING"); return reply.code(status).send({ data: { token, user: principal } }); }
    reply.header("set-cookie", [...auth.headers.getSetCookie(), workspaceCookie(organisationId)]);
    return reply.code(status).send({ data: principal });
  };

  /** What a code is for: the business, the first name on file, and whether that email already has a sign-in. */
  app.post("/access-code/check", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ code: accessCode }).strict().safeParse(request.body);
    const store = appAccessFor(app);
    if (!store) return accessUnavailable(reply);
    if (!parsed.success || !looksLikeCode(parsed.data.code)) return codeUnavailable(reply);
    const found = await store.lookup(parsed.data.code).catch(() => undefined);
    if (!found) return (await store.isWorkerLinkCode(parsed.data.code)) ? ownLinkCode(reply) : codeUnavailable(reply);
    return { data: { kind: found.kind, roleName: found.roleName, organisationName: found.organisationName, firstName: found.firstName, lastName: found.lastName, email: maskEmail(found.email), accountExists: found.accountExists, expiresAt: found.expiresAt } };
  });

  /** First sign-in: choose a password. The sign-in uses the email the business has on file. */
  app.post("/access-code/activate", { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ code: accessCode, firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80), password, mobile: z.boolean().default(false) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check your name and choose a password of at least 12 characters", fields: parsed.error.flatten().fieldErrors } });
    const store = appAccessFor(app);
    if (!store) return accessUnavailable(reply);
    const found = await store.lookup(parsed.data.code);
    if (!found) return codeUnavailable(reply);
    if (found.accountExists || await app.repository.findUserByEmail(found.email)) return reply.code(409).send({ error: { code: "EMAIL_EXISTS", message: `You already have a sign-in for ${maskEmail(found.email)}. Sign in with it to add ${found.organisationName}.` } });
    const authResponse = await callAuth(app, "sign-up/email", { name: `${parsed.data.firstName} ${parsed.data.lastName}`, email: found.email.toLowerCase(), password: parsed.data.password }, request);
    if (!authResponse.ok) return reply.code(authResponse.status === 422 ? 400 : 409).send({ error: { code: "AUTH_REGISTRATION_FAILED", message: "Your sign-in could not be created. Try a different password." } });
    const result = await authResponse.json() as { token?: string; user?: { id?: string; email?: string } };
    if (!result.user?.id || result.user.email?.toLowerCase() !== found.email.toLowerCase()) throw new Error("AUTH_REGISTRATION_INCOMPLETE");
    const token = authResponse.headers.get("set-auth-token") ?? result.token;
    try {
      await store.createUser({ authUserId: result.user.id, email: found.email, firstName: parsed.data.firstName, lastName: parsed.data.lastName });
      const joined = await store.redeem(parsed.data.code, { id: result.user.id, email: found.email });
      await auditJoined(request, joined, result.user.id, { newSignIn: true, app: parsed.data.mobile });
      return await opened(reply, result.user.id, joined.organisationId, parsed.data.mobile, authResponse, token, 201);
    } catch (error) {
      if (token && !(await callAuth(app, "delete-user", { password: parsed.data.password }, request, token)).ok) request.log.error({ authUserId: result.user.id }, "Could not remove auth identity after access code activation failed");
      return refused(reply, error);
    }
  });

  /** Already have a sign-in (another business uses VivaWorkbench too): sign in with it and the business is added. */
  app.post("/access-code/sign-in", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ code: accessCode, email, password: z.string().min(1).max(128), mobile: z.boolean().default(false) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Enter the code, your email and your password" } });
    const store = appAccessFor(app);
    if (!store) return accessUnavailable(reply);
    if (!(await store.lookup(parsed.data.code))) return codeUnavailable(reply);
    const user = await app.repository.findUserByEmail(parsed.data.email);
    if (!user || !user.isActive) { await spendVerification(parsed.data.password); return reply.code(401).send({ error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } }); }
    const authResponse = await callAuth(app, "sign-in/email", { email: parsed.data.email, password: parsed.data.password }, request);
    if (!authResponse.ok) return reply.code(401).send({ error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } });
    const result = await authResponse.json() as { token?: string; user?: { id?: string } };
    if (result.user?.id !== user.id) throw new Error("AUTH_IDENTITY_MISMATCH");
    const token = authResponse.headers.get("set-auth-token") ?? result.token;
    if (await secondStepDue(user.id)) {
      // This shortcut skips the emailed code, so it is closed to people who use one: sign in first, then add the business.
      if (token) await callAuth(app, "sign-out", {}, request, token).catch(() => undefined);
      return reply.code(403).send({ error: { code: "TWO_STEP_REQUIRED", message: "Your sign-in uses a code sent by email. Sign in on the usual page first, then add the business with this code." } });
    }
    try {
      const joined = await store.redeem(parsed.data.code, { id: user.id, email: user.email });
      await auditJoined(request, joined, user.id, { newSignIn: false, joined: joined.joined, signInEmailDiffers: joined.relinked, app: parsed.data.mobile });
      return await opened(reply, user.id, joined.organisationId, parsed.data.mobile, authResponse, token);
    } catch (error) {
      // Nothing changed, so the session that was just opened is closed again.
      if (token) await callAuth(app, "sign-out", {}, request, token).catch(() => undefined);
      return refused(reply, error);
    }
  });

  /** Signed in already: add a business with its code, and switch to it. */
  app.post("/access-code/redeem", { preHandler: app.requireAuth, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = z.object({ code: accessCode }).strict().safeParse(request.body);
    const store = appAccessFor(app);
    if (!store) return accessUnavailable(reply);
    if (!parsed.success || !looksLikeCode(parsed.data.code)) return codeUnavailable(reply);
    const principal = request.principal!;
    try {
      const joined = await store.redeem(parsed.data.code, { id: principal.id, email: principal.email });
      await auditJoined(request, joined, principal.id, { newSignIn: false, joined: joined.joined, signInEmailDiffers: joined.relinked });
      const context = await app.repository.getPrincipal(principal.id, joined.organisationId);
      reply.header("set-cookie", workspaceCookie(joined.organisationId));
      return { data: { ...buildPrincipal(context!.user, context!.organisation, context!.membership), alreadyMember: !joined.joined && !joined.reactivated } };
    } catch (error) {
      if (error instanceof AccessRefusal && error.code === "CODE_UNAVAILABLE" && (await store.isWorkerLinkCode(parsed.data.code))) return ownLinkCode(reply);
      return refused(reply, error);
    }
  });
};
