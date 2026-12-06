/**
 * Email: each person connects their own mailbox and reads and sends from inside VivaWorkbench.
 *
 * These routes are the same for every mail service. What differs lives in one file per service under
 * `src/mail/providers/`, listed in `src/mail/registry.ts`.
 *
 * Three rules hold everywhere below. A mailbox is only ever looked up with the signed-in person's own ID, so nobody
 * can reach a colleague's mail. Nothing an email says is stored, logged or put in the audit trail. And nothing the
 * browser sends is ever used as an address to fetch.
 */
import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { encryptSecret, signOAuthState, verifyOAuthState } from "../integrations/crypto.js";
import { holdSignIn, takeSignIn } from "../integrations/sign-in-hold.js";
import { createMailSessions } from "../mail/session.js";
import { findMailProvider, mailProviders } from "../mail/registry.js";
import { createMailStore, MAX_MAILBOXES, type Mailbox, type MailStore } from "../mail/store.js";
import { escapeHtml, htmlToText, isAddress, mailFolders, MailError, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, type MailAddress, type MailGrant, type MailProvider, type MailSession, type MessageDetail, type Outgoing } from "../mail/types.js";
import { MemoryRepository } from "../repositories/index.js";

const uuid = z.string().uuid();
/** IDs come from the mail services: letters, digits and a few marks. Never a slash, so one can never change the path it is placed in. */
const opaqueId = z.string().min(1).max(1024).regex(/^[A-Za-z0-9_\-=:.]+$/);
const address = z.string().trim().toLowerCase().max(254).refine(isAddress);
const sendBody = z.object({
  to: z.array(address).min(1).max(50), cc: z.array(address).max(50).default([]), bcc: z.array(address).max(50).default([]),
  subject: z.string().trim().max(400).default(""), text: z.string().max(100_000).default(""),
  quote: z.object({ id: opaqueId, mode: z.enum(["reply", "forward"]) }).strict().optional(),
  attachments: z.array(z.object({ name: z.string().trim().min(1).max(200), type: z.string().trim().max(120).default("application/octet-stream"), data: z.string().max(Math.ceil(MAX_ATTACHMENT_BYTES * 1.4)).regex(/^[A-Za-z0-9+/]*={0,2}$/) }).strict()).max(MAX_ATTACHMENTS).default([]),
}).strict();
const listQuery = z.object({ folder: z.enum(mailFolders).default("inbox"), q: z.string().trim().max(200).optional(), cursor: z.string().min(1).max(4000).optional() }).strict();
const changeBody = z.object({ read: z.boolean().optional(), starred: z.boolean().optional(), folder: z.enum(["inbox", "archive", "trash"]).optional() }).strict().refine((value) => Object.keys(value).length > 0);

/** Where the browser is sent after signing in at the mail service: the first configured web origin (never a value from the request). */
const webOrigin = () => (process.env.WEB_APP_URL || (process.env.WEB_ORIGINS ?? process.env.WEB_ORIGIN ?? "http://localhost:5173").split(",")[0] || "http://localhost:5173").trim().replace(/\/$/, "");
/** Connecting needs somewhere safe to keep the token and a key to sign the round trip with. */
const canKeepSecrets = () => { try { encryptSecret("check"); return (process.env.AUTH_SECRET ?? "").length >= 32; } catch { return false; } };
const available = (provider: MailProvider) => provider.configured() && canKeepSecrets();
const named = (person: MailAddress) => (person.name ? `${person.name} <${person.address}>` : person.address);
const lines = (text: string) => escapeHtml(text).replace(/\r?\n/g, "<br>");

/** The outgoing email in both forms, with the email being answered or forwarded quoted underneath. The quote is built here from the original, never from what the browser sent. */
export function compose(text: string, original: MessageDetail | undefined, mode: "reply" | "forward" | undefined, timeZone = "Australia/Sydney") {
  const body = text.replace(/\r\n/g, "\n").trimEnd();
  if (!original || !mode) return { text: body, html: `<div>${lines(body)}</div>` };
  const when = new Intl.DateTimeFormat("en-AU", { dateStyle: "medium", timeStyle: "short", timeZone }).format(new Date(original.date));
  const words = (original.text ?? htmlToText(original.html ?? "")).slice(0, 20_000);
  const intro = mode === "reply" ? `On ${when}, ${named(original.from)} wrote:` : ["---------- Forwarded message ----------", `From: ${named(original.from)}`, `Date: ${when}`, `Subject: ${original.subject}`, original.to.length ? `To: ${original.to.map(named).join(", ")}` : ""].filter(Boolean).join("\n");
  return {
    text: `${body}\n\n${intro}\n${words.split("\n").map((line) => `> ${line}`).join("\n")}`,
    html: `<div>${lines(body)}</div><br><div>${lines(intro)}</div><blockquote style="margin:0 0 0 .8ex;border-left:2px solid #ccc;padding-left:1ex">${lines(words)}</blockquote>`,
  };
}

export const mailRoutes: FastifyPluginAsync = async (app) => {
  const store: MailStore | undefined = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createMailStore(process.env.DATABASE_URL) : undefined;
  app.addHook("onClose", async () => { await store?.close(); });
  const signedIn = { preHandler: app.requireAuth };
  const limited = (max: number, timeWindow = "1 minute") => ({ rateLimit: { max, timeWindow } });
  // Reading email is chatty (a list per mailbox, then each email opened), so these routes get their own, roomier
  // allowances instead of sharing the general one with the rest of the app.
  const browsing = { ...signedIn, config: limited(300) };

  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Email needs the database to be set up." } });
  const updateNeeded = (reply: FastifyReply) => reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Email needs a database update first. Ask whoever runs your VivaWorkbench to apply it." } });
  const notFound = (reply: FastifyReply, what = "Mailbox") => reply.code(404).send({ error: { code: "NOT_FOUND", message: `${what} not found` } });
  const invalid = (reply: FastifyReply, message: string) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message } });
  const publicMailbox = (mailbox: Mailbox) => ({ id: mailbox.id, provider: mailbox.provider, address: mailbox.address, name: mailbox.displayName, status: mailbox.status, lastError: mailbox.lastError, folders: findMailProvider(mailbox.provider)?.folders ?? [] });
  const audit = (request: FastifyRequest, action: string, mailboxId: string, provider: string, metadata: Record<string, unknown> = {}) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType: "mailbox", entityId: mailboxId, requestId: request.id, ipAddress: request.ip, metadata: { provider, ...metadata } }).catch(() => undefined);

  const sessions = store ? createMailSessions(store) : undefined;
  const sessionFor = (provider: MailProvider, mailbox: Mailbox) => sessions!.sessionFor(provider, mailbox);
  const reconnect = (provider: MailProvider, mailbox: Mailbox) => sessions!.reconnect(provider, mailbox);

  /** Find the signed-in person's own mailbox, get a working token, run the request, and turn any failure into words they can act on. */
  const withMailbox = async (request: FastifyRequest, reply: FastifyReply, work: (context: { mailbox: Mailbox; provider: MailProvider; session: MailSession }) => Promise<unknown>) => {
    if (!store) return unavailable(reply);
    const params = z.object({ mailboxId: uuid }).passthrough().safeParse(request.params);
    if (!params.success) return notFound(reply);
    const principal = request.principal!;
    let mailbox: Mailbox | undefined;
    try { mailbox = await store.get(principal.organisation.id, principal.id, params.data.mailboxId); }
    catch (error) { if ((error as { code?: string }).code === "42P01") return updateNeeded(reply); throw error; }
    const provider = mailbox ? findMailProvider(mailbox.provider) : undefined;
    if (!mailbox || !provider) return notFound(reply);
    try { return await work({ mailbox, provider, session: await sessionFor(provider, mailbox) }); }
    catch (error) {
      if (error instanceof MailError) {
        // The service turned a current token away: access was withdrawn at their end.
        const refused = error.code === "ACCESS_REFUSED" ? await reconnect(provider, mailbox) : error;
        return reply.code(refused.status).send({ error: { code: refused.code, message: refused.message } });
      }
      // The reason only: never the request, which could hold an email.
      request.log.error({ provider: provider.id, reason: error instanceof Error ? error.message.slice(0, 200) : "unknown" }, "mail request failed");
      return reply.code(502).send({ error: { code: "MAIL_FAILED", message: `${provider.name} could not be reached. Try again in a minute.` } });
    }
  };

  // The services on offer and this person's own mailboxes.
  app.get("/mail", browsing, async (request, reply) => {
    if (!store) return unavailable(reply);
    const ready = await store.ready();
    const mailboxes = ready ? await store.list(request.principal!.organisation.id, request.principal!.id) : [];
    return { data: {
      ready,
      providers: mailProviders.map((provider) => ({ id: provider.id, name: provider.name, mark: provider.mark, colour: provider.colour, hint: provider.hint, available: ready && available(provider) })),
      mailboxes: mailboxes.map(publicMailbox),
      limits: { mailboxes: MAX_MAILBOXES, attachments: MAX_ATTACHMENTS, attachmentBytes: MAX_ATTACHMENT_BYTES },
    } };
  });

  // Step one of connecting: where to send the browser to sign in.
  app.post("/mail/:provider/authorize", { ...signedIn, config: limited(10) }, async (request, reply) => {
    const provider = findMailProvider((request.params as { provider: string }).provider);
    if (!provider) return notFound(reply, "Mail service");
    if (!store) return unavailable(reply);
    if (!(await store.ready())) return updateNeeded(reply);
    if (!available(provider)) return reply.code(503).send({ error: { code: "MAIL_NOT_CONFIGURED", message: `${provider.name} mail is not switched on for this VivaWorkbench yet` } });
    const principal = request.principal!;
    if ((await store.list(principal.organisation.id, principal.id)).length >= MAX_MAILBOXES) return reply.code(409).send({ error: { code: "LIMIT_REACHED", message: `You can connect up to ${MAX_MAILBOXES} mailboxes. Disconnect one first.` } });
    const state = signOAuthState({ purpose: "mail", provider: provider.id, organisationId: principal.organisation.id, userId: principal.id, nonce: randomUUID(), expiresAt: String(Date.now() + 10 * 60_000) });
    return { data: { authorizeUrl: provider.authorizeUrl(state) } };
  });

  // Reached by the browser coming back from the mail service, so there is no session to check: the signed, 10-minute
  // state says who started it, and that person must still be an active member of that organisation when it lands.
  // Nothing is saved here: the tokens are held until the same person confirms from the app (see sign-in-hold.ts).
  app.get("/mail/:provider/callback", { config: limited(10) }, async (request, reply) => {
    const provider = findMailProvider((request.params as { provider: string }).provider);
    if (!provider) return notFound(reply, "Mail service");
    const back = (status: string) => reply.redirect(`${webOrigin()}/#/inbox?mailbox=${status}&provider=${provider.id}`);
    try {
      if (!store) throw new Error("MAIL_UNAVAILABLE");
      const query = Object.fromEntries(Object.entries(request.query as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length <= 2048));
      // The person pressed "Cancel" at the mail service.
      if (query.error && !query.code) return back("cancelled");
      if (!query.code || !query.state) throw new Error("OAUTH_CALLBACK_INVALID");
      const state = verifyOAuthState(query.state);
      if (state.purpose !== "mail" || state.provider !== provider.id || !(Number(state.expiresAt) >= Date.now()) || !state.organisationId || !state.userId) throw new Error("OAUTH_STATE_EXPIRED");
      const member = await app.repository.getPrincipal(state.userId, state.organisationId);
      if (!member || member.membership.status === "suspended" || member.user.isActive === false) throw new Error("OAUTH_STATE_FORBIDDEN");
      const granted = await provider.exchange(query.code, query);
      const hold = await holdSignIn(app.repository, `mail:${provider.id}`, { organisationId: state.organisationId, userId: state.userId }, granted);
      return reply.redirect(`${webOrigin()}/#/inbox?mailbox=confirm&provider=${provider.id}&hold=${hold}`);
    } catch (error) {
      // Only the reason is logged: the request carries a one-time code and the service's replies carry tokens.
      request.log.error({ provider: provider.id, reason: error instanceof Error ? error.message.slice(0, 200) : "unknown" }, "mail callback failed");
      return back("error");
    }
  });

  // Step three, from the app with the person's own session: save the mailbox, if they are the one who started it.
  app.post("/mail/:provider/complete", { ...signedIn, config: limited(10) }, async (request, reply) => {
    const provider = findMailProvider((request.params as { provider: string }).provider);
    if (!provider) return notFound(reply, "Mail service");
    if (!store) return unavailable(reply);
    const principal = request.principal!;
    const taken = await takeSignIn<MailGrant>(app.repository, `mail:${provider.id}`, (request.body as { hold?: unknown } | undefined)?.hold, principal);
    if (!taken.ok) {
      if (taken.code === "SIGN_IN_NOT_YOURS") request.log.warn({ provider: provider.id }, "a mailbox sign-in was brought back by someone other than who started it");
      return reply.code(taken.status).send({ error: { code: taken.code, message: taken.message } });
    }
    const granted = taken.payload;
    const existing = await store.list(principal.organisation.id, principal.id);
    const same = existing.find((mailbox) => mailbox.provider === provider.id && mailbox.address.toLowerCase() === granted.address.toLowerCase());
    if (!same && existing.length >= MAX_MAILBOXES) return reply.code(409).send({ error: { code: "LIMIT_REACHED", message: `You can connect up to ${MAX_MAILBOXES} mailboxes. Disconnect one first.` } });
    // Without a renewal token the mailbox would stop working within the hour, so it is not saved half-connected.
    if (!granted.refreshToken && !same?.refreshTokenEncrypted) return reply.code(409).send({ error: { code: "NO_RENEWAL_TOKEN", message: "The mail service didn't allow VivaWorkbench to stay connected. Try again and approve every permission it asks for." } });
    const mailbox = await store.save({ organisationId: principal.organisation.id, userId: principal.id, provider: provider.id, address: granted.address, displayName: granted.name ?? "", settings: granted.settings ?? {}, accessTokenEncrypted: encryptSecret(granted.accessToken), refreshTokenEncrypted: granted.refreshToken ? encryptSecret(granted.refreshToken) : "", accessTokenExpiresAt: granted.expiresAt });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "mailbox.connected", entityType: "mailbox", entityId: mailbox.id, requestId: request.id, ipAddress: request.ip, metadata: { provider: provider.id } }).catch(() => undefined);
    return { data: { mailboxId: mailbox.id, address: mailbox.address } };
  });

  // Disconnect: the stored tokens are deleted. Nothing changes in the mailbox itself.
  app.delete("/mail/mailboxes/:mailboxId", signedIn, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ mailboxId: uuid }).safeParse(request.params);
    if (!params.success) return notFound(reply);
    const principal = request.principal!;
    const mailbox = await store.get(principal.organisation.id, principal.id, params.data.mailboxId);
    if (!mailbox || !(await store.remove(principal.organisation.id, principal.id, mailbox.id))) return notFound(reply);
    await audit(request, "mailbox.disconnected", mailbox.id, mailbox.provider);
    return reply.code(204).send();
  });

  app.get("/mail/mailboxes/:mailboxId/messages", browsing, (request, reply) => withMailbox(request, reply, async ({ provider, session }) => {
    const query = listQuery.safeParse(request.query);
    if (!query.success) return invalid(reply, "Check the folder and search");
    if (!provider.folders.includes(query.data.folder)) return invalid(reply, `${provider.name} mailboxes do not have that folder here`);
    const page = await provider.list(session, { folder: query.data.folder, query: query.data.q || undefined, cursor: query.data.cursor });
    return { data: page };
  }));

  app.get("/mail/mailboxes/:mailboxId/messages/:messageId", browsing, (request, reply) => withMailbox(request, reply, async ({ provider, session }) => {
    const id = opaqueId.safeParse((request.params as { messageId: string }).messageId);
    if (!id.success) return notFound(reply, "Email");
    const { thread: _thread, ...message } = await provider.read(session, id.data);
    return { data: message };
  }));

  // Mark read or unread, star, or move to the inbox, archive or bin. Nothing here deletes an email for good.
  app.patch("/mail/mailboxes/:mailboxId/messages/:messageId", browsing, (request, reply) => withMailbox(request, reply, async ({ provider, session }) => {
    const id = opaqueId.safeParse((request.params as { messageId: string }).messageId);
    const body = changeBody.safeParse(request.body);
    if (!id.success) return notFound(reply, "Email");
    if (!body.success) return invalid(reply, "Say what to change");
    if (body.data.folder === "archive" && !provider.folders.includes("archive")) return invalid(reply, `Archiving is not available for ${provider.name} mailboxes here`);
    if (body.data.read !== undefined || body.data.starred !== undefined) await provider.update(session, id.data, { read: body.data.read, starred: body.data.starred });
    if (body.data.folder) await provider.move(session, id.data, body.data.folder);
    return reply.code(204).send();
  }));

  app.post("/mail/mailboxes/:mailboxId/send", { ...signedIn, bodyLimit: 5 * 1024 * 1024, config: limited(30, "1 hour") }, (request, reply) => withMailbox(request, reply, async ({ mailbox, provider, session }) => {
    const parsed = sendBody.safeParse(request.body);
    if (!parsed.success) return invalid(reply, parsed.error.issues.some((issue) => ["to", "cc", "bcc"].includes(String(issue.path[0]))) ? "Check the email addresses. Each one needs to look like name@example.com." : "Check the email and try again. Attachments can total up to 3 MB.");
    const input = parsed.data;
    const attachments = input.attachments.map((file) => ({ name: file.name, type: file.type || "application/octet-stream", data: Buffer.from(file.data, "base64") }));
    if (attachments.reduce((total, file) => total + file.data.length, 0) > MAX_ATTACHMENT_BYTES) return invalid(reply, "Attachments can total up to 3 MB. Remove one, or share a link instead.");
    if (!input.text.trim() && !attachments.length && !input.quote) return invalid(reply, "Write a message before sending");
    const original = input.quote ? await provider.read(session, input.quote.id) : undefined;
    const body = compose(input.text, original, input.quote?.mode, (request.principal!.organisation as { timezone?: string }).timezone);
    const outgoing: Outgoing = { to: input.to, cc: input.cc, bcc: input.bcc, subject: input.subject || "(no subject)", ...body, attachments, replyTo: input.quote?.mode === "reply" ? original : undefined };
    await provider.send(session, outgoing);
    // That an email went out, and how many files with it. Never who to, the subject or what it said.
    await audit(request, "mail.sent", mailbox.id, mailbox.provider, { recipients: input.to.length + input.cc.length + input.bcc.length, attachments: attachments.length, kind: input.quote?.mode ?? "new" });
    return reply.code(202).send({ data: { sent: true } });
  }));

  // A file from an email. Always handed over as a download, never as something the browser might open and run.
  app.get("/mail/mailboxes/:mailboxId/messages/:messageId/attachments/:attachmentId", { ...signedIn, config: limited(60) }, (request, reply) => withMailbox(request, reply, async ({ provider, session }) => {
    const params = z.object({ messageId: opaqueId, attachmentId: opaqueId }).passthrough().safeParse(request.params);
    if (!params.success) return notFound(reply, "Attachment");
    const file = await provider.attachment(session, params.data.messageId, params.data.attachmentId);
    const ascii = file.name.replace(/[^\x20-\x7e]|["\\]/g, "_").slice(0, 180) || "attachment";
    return reply.header("content-type", "application/octet-stream").header("content-disposition", `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name.slice(0, 180))}`).header("x-content-type-options", "nosniff").send(file.bytes);
  }));
};
