/**
 * Leads: enquiries from people who may become participants, and the conversation with each.
 *
 * Signed-in routes need leads.read to look and leads.manage to change anything or send. Nothing is sent to a lead
 * until a person presses Send on a draft.
 *
 * Public routes (/public/leads/…) are how leads arrive from outside: the organisation's website form (or Zapier), a
 * hosted form page, Google Ads lead forms and Meta lead ads. Each is reached by a source's secret token; Meta signs
 * its calls with the app secret. They never say whether a token exists beyond "not found".
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { parse as parseQuery } from "node:querystring";
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { triageEnquiry } from "../ai/leads.js";
import { leadsAiAvailable } from "../ai/leads.js";
import { can, requirePermission } from "../auth/permissions.js";
import { emailConfigured } from "../email/send.js";
import { decryptSecret, encryptSecret } from "../integrations/crypto.js";
import { fromAnswers, fromGoogle, flatten } from "../leads/intake.js";
import { fundings, leadChannels, leadStages, lostReasons, relationships, respondBy, scoreLead, serviceCatalogue, sourceKinds, startTimings, temperature, type LeadFacts } from "../leads/rules.js";
import { liveMeta, MetaError, metaMode, readSignedRequest } from "../leads/meta.js";
import { apiOrigin, publicSource } from "../leads/present.js";
import { leadsFor } from "../leads/shared.js";
import { LEAD_SOURCES_MAX, LeadsUpdateNeeded, newToken, type LeadSource } from "../leads/store.js";
import { createMailStore } from "../mail/store.js";
import { MemoryRepository } from "../repositories/index.js";
import { usageFor } from "../ai-usage/shared.js";

const id = z.string().uuid();
const optionalText = (max: number) => z.string().trim().max(max).optional().transform((value) => value || undefined);
const facts = z.object({
  contactName: z.string().trim().max(120), contactEmail: z.string().trim().toLowerCase().email().max(254).or(z.literal("")).transform((value) => value || undefined),
  contactPhone: optionalText(30), relationship: z.enum(relationships), participantName: z.string().trim().max(120), ndisNumber: z.string().trim().regex(/^(43\d{7})?$/, "An NDIS number is nine digits starting 43").transform((value) => value || undefined),
  funding: z.enum(fundings), planManager: optionalText(160), services: z.array(z.enum(serviceCatalogue.map((service) => service.id) as [string, ...string[]])).max(14),
  suburb: optionalText(80), postcode: z.string().trim().regex(/^(\d{4})?$/).transform((value) => value || undefined), state: z.enum(["", "NSW", "VIC", "QLD", "SA", "WA", "TAS", "ACT", "NT"]).transform((value) => value || undefined),
  hoursPerWeek: z.number().min(0).max(168).nullable().transform((value) => value || undefined), startTiming: z.enum(startTimings), needs: z.string().trim().max(2000),
}).partial();
const factKeys = Object.keys(facts.shape) as Array<keyof LeadFacts>;
const changeBody = facts.extend({
  stage: z.enum(leadStages).optional(), ownerUserId: id.nullable().optional(), nextAction: z.string().trim().max(200).nullable().optional(), nextActionOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  lostReason: z.string().trim().max(200).nullable().optional(), summary: z.string().trim().max(2000).optional(),
}).strict();
const createBody = facts.extend({ channel: z.enum(leadChannels).default("phone"), notes: z.string().trim().max(8000).default(""), receivedAt: z.string().datetime().optional() }).strict();
const messageBody = z.object({ kind: z.enum(["note", "call", "sms", "email"]), direction: z.enum(["in", "out"]).default("out"), subject: z.string().trim().max(200).default(""), body: z.string().trim().min(1).max(10_000) }).strict();
const draftEdit = z.object({ subject: z.string().trim().max(200), body: z.string().trim().min(1).max(10_000), toAddress: z.string().trim().toLowerCase().email().max(254).optional() }).strict();
const settingsBody = z.object({
  services: z.array(z.enum(serviceCatalogue.map((service) => service.id) as [string, ...string[]])).max(14), serviceArea: z.array(z.string().trim().min(2).max(60)).max(200),
  respondWithinHours: z.number().int().min(1).max(72), followUpAfterDays: z.number().int().min(1).max(30), maxFollowUps: z.number().int().min(0).max(6),
  signature: z.string().max(600), replyGuidance: z.string().max(2000), aiMonthlyLimit: z.number().int().min(0).max(100_000).optional(),
}).strict();
const sourceBody = z.object({ kind: z.enum(sourceKinds), name: z.string().trim().min(2).max(80), mailboxId: id.optional(), pageId: z.string().trim().regex(/^\d{5,30}$/).optional(), pageToken: z.string().trim().min(20).max(1000).optional(), intro: z.string().trim().max(400).optional() }).strict();
const sourceChange = z.object({ name: z.string().trim().min(2).max(80).optional(), enabled: z.boolean().optional(), rotateToken: z.boolean().optional(), pageId: z.string().trim().regex(/^\d{5,30}$/).optional(), pageToken: z.string().trim().min(20).max(1000).optional(), intro: z.string().trim().max(400).optional() }).strict();

const splitName = (name: string) => { const parts = name.trim().split(/\s+/).filter(Boolean); return { firstName: parts[0] ?? "", lastName: parts.slice(1).join(" ") || "-" }; };

export const leadRoutes: FastifyPluginAsync = async (app) => {
  const engine = leadsFor(app);
  engine?.start();
  const store = engine?.store;
  const mail = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createMailStore(process.env.DATABASE_URL) : undefined;
  app.addHook("onClose", async () => { await mail?.close(); });
  const read = { preHandler: [app.requireAuth, requirePermission("leads", "read")] };
  const manage = { preHandler: [app.requireAuth, requirePermission("leads", "manage")] };
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Leads need the database to be set up." } });
  const notFound = (reply: FastifyReply, what = "Lead") => reply.code(404).send({ error: { code: "NOT_FOUND", message: `${what} not found` } });
  const invalid = (reply: FastifyReply, message: string) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message } });
  const org = (request: FastifyRequest) => request.principal!.organisation.id;
  const audit = (request: FastifyRequest, action: string, entityId: string, metadata: Record<string, unknown> = {}) =>
    app.repository.appendAudit({ organisationId: org(request), actorUserId: request.principal!.id, action, entityType: "lead", entityId, requestId: request.id, ipAddress: request.ip, metadata }).catch(() => undefined);
  const leadId = (request: FastifyRequest) => id.safeParse((request.params as { id?: string }).id);

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof LeadsUpdateNeeded) return reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Leads need a database update first. Ask whoever runs your VivaWorkbench to apply it." } });
    throw error;
  });

  const rescored = async (organisationId: string, merged: LeadFacts) => scoreLead(merged, await store!.settings(organisationId));

  app.get("/leads/access", { preHandler: app.requireAuth }, async (request) => {
    const principal = request.principal!;
    return { data: { read: can(principal, "leads", "read"), manage: can(principal, "leads", "manage"), link: can(principal, "leads", "manage") && can(principal, "integrations", "manage"), ready: store ? await store.ready() : false, ai: leadsAiAvailable(), emailReady: emailConfigured() } };
  });

  app.get("/leads", read, async (request, reply) => {
    if (!store) return unavailable(reply);
    const query = z.object({ stage: z.enum([...leadStages, "open", "all"]).default("all") }).safeParse(request.query);
    if (!query.success) return invalid(reply, "Choose a stage");
    const [items, organisation, settings] = await Promise.all([store.list(org(request), { stage: query.data.stage }), store.organisation(org(request)), store.settings(org(request))]);
    return { data: { items: items.map((lead) => ({ ...lead, temperature: temperature(lead.score), respondBy: lead.firstResponseAt ? undefined : respondBy(new Date(lead.receivedAt), settings.respondWithinHours, organisation.timeZone).toISOString() })), settings: { respondWithinHours: settings.respondWithinHours } } };
  });

  app.get("/leads/options", read, async (request, reply) => {
    if (!store) return unavailable(reply);
    return { data: { owners: await store.owners(org(request)), services: serviceCatalogue.map(({ id: value, label }) => ({ value, label })), lostReasons } };
  });

  app.get("/leads/report", read, async (request, reply) => {
    if (!store) return unavailable(reply);
    const query = z.object({ days: z.coerce.number().int().min(7).max(730).default(90) }).safeParse(request.query);
    if (!query.success) return invalid(reply, "Choose a period");
    return { data: { days: query.data.days, ...(await store.report(org(request), new Date(Date.now() - query.data.days * 86_400_000).toISOString())) } };
  });

  app.get("/leads/settings", read, async (request, reply) => (store ? { data: await store.settings(org(request)) } : unavailable(reply)));
  app.put("/leads/settings", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const body = settingsBody.safeParse(request.body);
    if (!body.success) return invalid(reply, "Check the lead settings");
    const saved = await store.saveSettings(org(request), { ...body.data, aiMonthlyLimit: body.data.aiMonthlyLimit ?? (await store.settings(org(request))).aiMonthlyLimit, serviceArea: [...new Set(body.data.serviceArea)] });
    await audit(request, "lead.settings_changed", org(request));
    return { data: saved };
  });

  // ---- Sources
  app.get("/leads/sources", read, async (request, reply) => {
    if (!store) return unavailable(reply);
    const [sources, mine] = await Promise.all([store.listSources(org(request)), mail ? mail.list(org(request), request.principal!.id) : []]);
    return { data: {
      sources: sources.map(publicSource),
      // The signed-in person's own mailboxes that could be watched for leads.
      mailboxes: mine.map((mailbox) => ({ id: mailbox.id, address: mailbox.address, provider: mailbox.provider, status: mailbox.status, used: sources.some((source) => source.mailboxId === mailbox.id) })),
      meta: { configured: Boolean(process.env.META_APP_SECRET && process.env.META_VERIFY_TOKEN), mode: metaMode() }, ai: leadsAiAvailable(), emailReady: emailConfigured(),
    } };
  });
  app.post("/leads/sources", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const body = sourceBody.safeParse(request.body);
    if (!body.success) return invalid(reply, "Check the source details");
    const input = body.data;
    if ((await store.countSources(org(request))) >= LEAD_SOURCES_MAX) return reply.code(409).send({ error: { code: "LIMIT_REACHED", message: `You can have up to ${LEAD_SOURCES_MAX} lead sources.` } });
    if (input.kind === "mailbox") {
      // Only your own mailbox can be watched: the bot reads it with your connection.
      const mailbox = input.mailboxId && mail ? await mail.get(org(request), request.principal!.id, input.mailboxId) : undefined;
      if (!mailbox) return invalid(reply, "Choose one of your connected mailboxes");
    }
    const settings: Record<string, unknown> = {};
    if (input.kind === "meta") {
      if (!input.pageId || !input.pageToken) return invalid(reply, "Add the Facebook page id and its page access token");
      if (!can(request.principal!, "integrations", "manage")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Linking a Facebook page needs permission to manage integrations." } });
      if (await store.metaPageTaken(input.pageId, org(request))) return reply.code(409).send({ error: { code: "PAGE_TAKEN", message: "This Facebook page already sends its leads to another business on VivaWorkbench." } });
      const proof = await pageProof(input.pageId, input.pageToken);
      if (proof) return reply.code(400).send({ error: { code: "PAGE_TOKEN_INVALID", message: proof } });
      try { settings.pageId = input.pageId; settings.pageToken = encryptSecret(input.pageToken); } catch { return reply.code(503).send({ error: { code: "SECRETS_NOT_CONFIGURED", message: "VivaWorkbench cannot store the page token safely yet. Ask whoever runs it to set INTEGRATION_ENCRYPTION_KEY." } }); }
    }
    if (input.kind === "google_ads") settings.googleKey = newToken().slice(0, 24);
    if (input.intro) settings.intro = input.intro;
    try {
      const sourceId = await store.createSource(org(request), { kind: input.kind, name: input.name, mailboxId: input.kind === "mailbox" ? input.mailboxId : undefined, settings, createdBy: request.principal!.id });
      await audit(request, "lead_source.created", sourceId, { kind: input.kind });
      return reply.code(201).send({ data: publicSource((await store.getSource(org(request), sourceId))!) });
    } catch (error) {
      if ((error as { code?: string }).code === "23505") return reply.code(409).send({ error: { code: "ALREADY_ADDED", message: "That mailbox is already a lead source." } });
      throw error;
    }
  });
  app.patch("/leads/sources/:id", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const sourceId = leadId(request);
    const body = sourceChange.safeParse(request.body);
    if (!sourceId.success) return notFound(reply, "Source");
    if (!body.success) return invalid(reply, "Check the source details");
    const current = await store.getSource(org(request), sourceId.data);
    if (!current) return notFound(reply, "Source");
    let settings: Record<string, unknown> | undefined;
    if (body.data.pageId || body.data.pageToken || body.data.intro !== undefined) {
      settings = { ...current.settings };
      if (body.data.pageId) settings.pageId = body.data.pageId;
      if (body.data.pageToken) settings.pageToken = encryptSecret(body.data.pageToken);
      if (body.data.intro !== undefined) settings.intro = body.data.intro;
    }
    const pageId = String(body.data.pageId ?? current.settings.pageId ?? "");
    if (current.kind === "meta" && (body.data.pageId || body.data.pageToken)) {
      if (!can(request.principal!, "integrations", "manage")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Changing a linked Facebook page needs permission to manage integrations." } });
      // A new page or token is only accepted with a token proven to be that page's.
      if (!body.data.pageToken) return invalid(reply, "Add the page access token for that page");
      const proof = await pageProof(pageId, body.data.pageToken);
      if (proof) return reply.code(400).send({ error: { code: "PAGE_TOKEN_INVALID", message: proof } });
    }
    if (current.kind === "meta" && pageId && !current.settings.demo && (body.data.enabled ?? current.enabled) && (await store.metaPageTaken(pageId, org(request)))) return reply.code(409).send({ error: { code: "PAGE_TAKEN", message: "This Facebook page already sends its leads to another business on VivaWorkbench." } });
    if (body.data.rotateToken && current.kind === "google_ads") settings = { ...(settings ?? current.settings), googleKey: newToken().slice(0, 24) };
    await store.changeSource(org(request), current.id, { name: body.data.name, enabled: body.data.enabled, rotateToken: body.data.rotateToken, settings });
    await audit(request, "lead_source.changed", current.id, { enabled: body.data.enabled, rotated: body.data.rotateToken ?? false });
    return { data: publicSource((await store.getSource(org(request), current.id))!) };
  });
  app.delete("/leads/sources/:id", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const sourceId = leadId(request);
    if (!sourceId.success || !(await store.removeSource(org(request), sourceId.data))) return notFound(reply, "Source");
    await audit(request, "lead_source.removed", sourceId.data);
    return reply.code(204).send();
  });
  // Look in a lead mailbox now instead of waiting for the next round.
  app.post("/leads/sources/:id/check", { ...manage, config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!engine || !store) return unavailable(reply);
    const sourceId = leadId(request);
    const source = sourceId.success ? await store.getSource(org(request), sourceId.data) : undefined;
    if (!source || source.kind !== "mailbox" || !source.mailboxId) return notFound(reply, "Mailbox source");
    await engine.readMailbox({ id: source.id, organisationId: org(request), mailboxId: source.mailboxId, checkedUntil: source.checkedUntil });
    return { data: publicSource((await store.getSource(org(request), source.id))!) };
  });

  // ---- Leads
  app.post("/leads", manage, async (request, reply) => {
    if (!engine || !store) return unavailable(reply);
    const body = createBody.safeParse(request.body);
    if (!body.success) return invalid(reply, body.error.issues[0]?.message ?? "Check the lead details");
    const { channel, notes, receivedAt, ...given } = body.data;
    if (!given.contactName && !given.participantName && !given.contactEmail && !given.contactPhone) return invalid(reply, "Add at least a name, email or phone number");
    const outcome = await engine.arrive({ organisationId: org(request), channel, fromName: given.contactName, fromAddress: given.contactEmail, phone: given.contactPhone, subject: "", body: notes || "(added by hand)", fields: given, receivedAt, known: true });
    if (!("leadId" in outcome)) return reply.code(409).send({ error: { code: "NOT_ADDED", message: "That lead could not be added." } });
    // A lead typed in by hand is yours until you hand it on.
    if (outcome.status === "created") await store.change(org(request), outcome.leadId, { ownerUserId: request.principal!.id }, request.principal!.id);
    await audit(request, outcome.status === "created" ? "lead.created" : "lead.message_added", outcome.leadId, { channel });
    return reply.code(201).send({ data: await store.get(org(request), outcome.leadId) });
  });

  app.get("/leads/:id", read, async (request, reply) => {
    if (!store) return unavailable(reply);
    const lead = leadId(request).success ? await store.get(org(request), leadId(request).data!) : undefined;
    if (!lead) return notFound(reply);
    const [organisation, settings] = await Promise.all([store.organisation(org(request)), store.settings(org(request))]);
    return { data: { ...lead, temperature: temperature(lead.score), respondBy: lead.firstResponseAt ? undefined : respondBy(new Date(lead.receivedAt), settings.respondWithinHours, organisation.timeZone).toISOString(), canSendFromMailbox: Boolean(lead.mailboxId) } };
  });

  app.patch("/leads/:id", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const target = leadId(request);
    const body = changeBody.safeParse(request.body);
    if (!target.success) return notFound(reply);
    if (!body.success) return invalid(reply, body.error.issues[0]?.message ?? "Check the lead details");
    const current = await store.get(org(request), target.data);
    if (!current) return notFound(reply);
    if (body.data.ownerUserId && !(await store.managerExists(org(request), body.data.ownerUserId))) return invalid(reply, "Choose someone in your organisation");
    if (body.data.stage === "lost" && !body.data.lostReason && !current.lostReason) return invalid(reply, "Say why the lead was lost");
    const change: Record<string, unknown> = { ...body.data };
    if (body.data.stage && body.data.stage !== "lost") change.lostReason = null;
    // Details a person corrected change the score; the reasons say why.
    if (factKeys.some((key) => key in body.data)) {
      const merged = { ...current, ...Object.fromEntries(Object.entries(body.data).filter(([key]) => (factKeys as string[]).includes(key))) } as LeadFacts;
      const { score, reasons } = await rescored(org(request), merged);
      Object.assign(change, { score, scoreReasons: reasons });
    }
    await store.change(org(request), current.id, change, request.principal!.id);
    if (body.data.stage && body.data.stage !== current.stage) await audit(request, "lead.stage_changed", current.id, { from: current.stage, to: body.data.stage });
    else await audit(request, "lead.changed", current.id, { fields: Object.keys(body.data) });
    return { data: await store.get(org(request), current.id) };
  });

  app.delete("/leads/:id", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const target = leadId(request);
    if (!target.success || !(await store.remove(org(request), target.data))) return notFound(reply);
    await audit(request, "lead.deleted", target.data);
    return reply.code(204).send();
  });

  // Read the first message again (with Sage when it is on), refreshing the details, write-up and score.
  app.post("/leads/:id/reread", { ...manage, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const lead = leadId(request).success ? await store.get(org(request), leadId(request).data!) : undefined;
    if (!lead) return notFound(reply);
    const first = lead.messages.find((message) => message.direction === "in");
    if (!first) return invalid(reply, "There is no message from them to read");
    const [organisation, settings] = await Promise.all([store.organisation(org(request)), store.settings(org(request))]);
    const everything = lead.messages.filter((message) => message.direction === "in").map((message) => message.body).join("\n\n---\n\n");
    const triage = await usageFor(app).run({ organisationId: org(request), feature: "leads", userId: request.principal!.id }, () => triageEnquiry({ fromName: lead.contactName, fromAddress: lead.contactEmail, subject: first.subject, body: everything, organisation: organisation.name, settings, known: true }, app.log, store.aiBudget(org(request))));
    // Keep what a person typed when the reading found nothing for it.
    const merged: LeadFacts = { ...lead, ...Object.fromEntries(Object.entries(triage.facts).filter(([, value]) => value !== undefined && value !== "" && value !== "unknown" && !(Array.isArray(value) && !value.length))) } as LeadFacts;
    const { score, reasons } = scoreLead(merged, settings);
    const { contactEmail: _email, ...rest } = merged;
    await store.change(org(request), lead.id, { ...Object.fromEntries(factKeys.filter((key) => key !== "contactEmail").map((key) => [key, (rest as Record<string, unknown>)[key] ?? null])), summary: triage.summary, triagedBy: triage.source, score, scoreReasons: reasons }, request.principal!.id);
    await audit(request, "lead.reread", lead.id, { source: triage.source });
    return { data: await store.get(org(request), lead.id) };
  });

  // Turn a lead into a participant: a new record in intake, with the enquiry's write-up as its first note.
  app.post("/leads/:id/convert", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const lead = leadId(request).success ? await store.get(org(request), leadId(request).data!) : undefined;
    if (!lead) return notFound(reply);
    if (lead.participantId) return reply.code(409).send({ error: { code: "ALREADY_CONVERTED", message: "This lead is already a participant." } });
    if (!can(request.principal!, "participants", "manage")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Adding participants needs permission to manage participants." } });
    const self = lead.relationship === "self" || !lead.participantName;
    const name = splitName(lead.participantName || lead.contactName);
    if (!name.firstName) return invalid(reply, "Add the participant's name first");
    const participant = await app.repository.createParticipant(org(request), {
      firstName: name.firstName, lastName: name.lastName, ndisNumber: lead.ndisNumber, email: self ? lead.contactEmail : undefined, phone: self ? lead.contactPhone : undefined,
      status: "intake", communicationPreferences: {}, criticalAlerts: [],
    });
    if (!participant) return invalid(reply, "The participant could not be added");
    const note = [lead.summary, lead.needs ? `Support needs: ${lead.needs}` : "", !self ? `Enquiry made by ${lead.contactName || "a contact"} (${lead.relationship.replace(/_/g, " ")})${lead.contactEmail ? `, ${lead.contactEmail}` : ""}${lead.contactPhone ? `, ${lead.contactPhone}` : ""}.` : "", lead.planManager ? `Plan manager: ${lead.planManager}.` : ""].filter(Boolean).join("\n\n");
    await app.repository.createParticipantNote(org(request), participant.id, request.principal!.id, { body: note.slice(0, 5000), category: "general" }).catch(() => undefined);
    await store.change(org(request), lead.id, { participantId: participant.id, stage: "won", lostReason: null }, request.principal!.id);
    await audit(request, "lead.converted", lead.id, { participantId: participant.id });
    return { data: { participantId: participant.id, lead: await store.get(org(request), lead.id) } };
  });

  // ---- The conversation
  app.post("/leads/:id/messages", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const lead = leadId(request).success ? await store.get(org(request), leadId(request).data!) : undefined;
    const body = messageBody.safeParse(request.body);
    if (!lead) return notFound(reply);
    if (!body.success) return invalid(reply, "Write something first");
    const input = body.data;
    if (input.kind === "email" && !lead.contactEmail) return invalid(reply, "Add an email address to the lead first");
    const message = input.kind === "note" ? { direction: "internal" as const, kind: "note" as const, status: "logged" as const, body: input.body }
      : input.kind === "email" ? { direction: "out" as const, kind: "email" as const, status: "draft" as const, subject: input.subject || "Your enquiry", body: input.body, toAddress: lead.contactEmail }
      : { direction: input.direction, kind: input.kind, status: input.direction === "in" ? "received" as const : "logged" as const, body: input.body };
    const messageId = await store.addMessage(org(request), lead.id, { ...message, authorUserId: request.principal!.id });
    await audit(request, `lead.${input.kind}_added`, lead.id);
    return reply.code(201).send({ data: { id: messageId, lead: await store.get(org(request), lead.id) } });
  });

  // Ask Sage for the next reply or a follow-up (optionally with an instruction). It waits as a draft.
  app.post("/leads/:id/draft", { ...manage, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!engine || !store) return unavailable(reply);
    const target = leadId(request);
    const body = z.object({ purpose: z.enum(["reply", "follow_up"]).default("reply"), instruction: z.string().trim().max(600).optional() }).strict().safeParse(request.body ?? {});
    if (!target.success) return notFound(reply);
    if (!body.success) return invalid(reply, "Say what to write");
    const draftId = await engine.draft(org(request), target.data, body.data.purpose, request.principal!.id, body.data.instruction);
    if (!draftId) return invalid(reply, "Add an email address to the lead first");
    return reply.code(201).send({ data: { id: draftId, lead: await store.get(org(request), target.data) } });
  });

  const messageParams = (request: FastifyRequest) => z.object({ id, messageId: id }).safeParse(request.params);
  app.patch("/leads/:id/messages/:messageId", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = messageParams(request);
    const body = draftEdit.safeParse(request.body);
    if (!params.success) return notFound(reply, "Message");
    if (!body.success) return invalid(reply, "Write the message first");
    if (!(await store.editDraft(org(request), params.data.messageId, body.data))) return notFound(reply, "Draft");
    return { data: await store.get(org(request), params.data.id) };
  });
  // Approve and send. This is the only way anything reaches a lead.
  app.post("/leads/:id/messages/:messageId/send", { ...manage, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (request, reply) => {
    if (!engine || !store) return unavailable(reply);
    const params = messageParams(request);
    if (!params.success) return notFound(reply, "Message");
    const message = await store.getMessage(org(request), params.data.messageId);
    if (!message || message.leadId !== params.data.id) return notFound(reply, "Draft");
    const outcome = await engine.send(org(request), message.id, request.principal!.id, request.principal!.email);
    if (!outcome.ok) return reply.code(409).send({ error: { code: "NOT_SENT", message: outcome.reason }, data: { lead: await store.get(org(request), params.data.id) } });
    await audit(request, "lead.reply_sent", params.data.id, { via: outcome.via, aiDrafted: message.aiDrafted, purpose: message.purpose });
    return { data: { via: outcome.via, lead: await store.get(org(request), params.data.id) } };
  });
  app.delete("/leads/:id/messages/:messageId", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = messageParams(request);
    if (!params.success) return notFound(reply, "Message");
    const message = await store.getMessage(org(request), params.data.messageId);
    if (!message || message.leadId !== params.data.id) return notFound(reply, "Message");
    const done = message.direction === "internal" ? await store.removeNote(org(request), message.id) : await store.discard(org(request), message.id);
    if (!done) return reply.code(409).send({ error: { code: "NOT_REMOVABLE", message: "Only drafts and team notes can be removed. Sent and received messages stay on the record." } });
    return { data: await store.get(org(request), params.data.id) };
  });
};

/** Escape for the hosted form page. */
const html = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${html(title)}</title>
<style>*{box-sizing:border-box}body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1d211f;background:#f6f7f6}main{max-width:560px;margin:0 auto;padding:28px 18px}
h1{font-size:22px;margin:0 0 6px}p{color:#4b524e;line-height:1.55;margin:0 0 18px}label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px}input,select,textarea{width:100%;font:inherit;padding:10px 12px;border:1px solid #cfd5d1;border-radius:9px;background:#fff}
textarea{min-height:120px;resize:vertical}.row{display:grid;grid-template-columns:1fr 1fr;gap:12px}button{margin-top:20px;width:100%;padding:12px;border:0;border-radius:10px;background:#2d3441;color:#fff;font:inherit;font-weight:700;cursor:pointer}
.hide{position:absolute;left:-5000px}.small{font-size:12px;color:#6d746f;margin-top:14px}</style></head><body><main>${body}</main></body></html>`;

/**
 * A pasted page token is only accepted when Facebook says it belongs to that page. Without this, a business could
 * claim another provider's page id and block it (one business per page), or point its leads somewhere they shouldn't go.
 * Undefined when proven; otherwise what to tell the person.
 */
async function pageProof(pageId: string, pageToken: string) {
  try { return (await liveMeta.pageOf(pageToken)) === pageId ? undefined : "That token belongs to a different Facebook page. Copy the page access token for this page."; }
  catch (error) { return error instanceof MetaError ? `Facebook didn't accept that token: ${error.message}` : "Facebook couldn't be reached to check the token. Try again in a moment."; }
}

/** Public: where leads arrive from outside. Registered under /v1 like the careers page, with no session. */
export const publicLeadRoutes: FastifyPluginAsync = async (app) => {
  const engine = leadsFor(app);
  const store = engine?.store;
  // Plain HTML forms post url-encoded; the hosted page and most website builders do.
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 64 * 1024 }, (_request, body, done) => {
    try { done(null, parseQuery(body as string)); } catch (error) { done(error as Error, undefined); }
  });
  const limited = (max: number, timeWindow = "1 hour") => ({ config: { rateLimit: { max, timeWindow } } });
  const wantsPage = (request: FastifyRequest) => /x-www-form-urlencoded/.test(request.headers["content-type"] ?? "") && !/json/.test(request.headers.accept ?? "");
  const pageHeaders = (reply: FastifyReply) => reply.type("text/html; charset=utf-8").header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors *; base-uri 'none'").removeHeader("x-frame-options");

  const receive = async (app: FastifyInstance, request: FastifyRequest, reply: FastifyReply, token: string, parse: () => ReturnType<typeof fromAnswers> | undefined, channel: "web_form" | "google_ads", externalId?: string) => {
    if (!engine || !store) return reply.code(503).send({ error: { code: "UNAVAILABLE", message: "Not available" } });
    const source = await store.sourceByToken(token);
    if (!source) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Not found" } });
    const parsed = parse();
    if (!parsed) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "The form was empty" } });
    if (!parsed.fromAddress && !parsed.phone) return wantsPage(request) ? pageHeaders(reply).code(400).send(page("Almost there", `<h1>Almost there</h1><p>Please add an email address or phone number so we can get back to you.</p><p><a href="javascript:history.back()">Go back</a></p>`)) : reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Add an email or phone number" } });
    // The person is thanked straight away; reading the enquiry and drafting the reply carry on after.
    void engine.arrive({ organisationId: source.organisationId, channel, sourceId: source.id, fromName: parsed.fromName, fromAddress: parsed.fromAddress, phone: parsed.phone, subject: parsed.subject, body: parsed.body, fields: parsed.fields, campaign: parsed.campaign, externalId, receivedAt: new Date().toISOString(), known: true })
      .then((outcome) => app.log.info({ sourceId: source.id, status: outcome.status }, "lead arrived"))
      .catch((error) => app.log.error({ sourceId: source.id, reason: (error as Error).message.slice(0, 160) }, "lead could not be saved"));
    if (wantsPage(request)) return pageHeaders(reply).send(page("Thank you", `<h1>Thank you</h1><p>We have your enquiry and someone from our team will be in touch soon.</p>`));
    return reply.code(202).send({ data: { received: true } });
  };

  // Website forms and Zapier: JSON or a normal form post. A filled-in "website" field is a bot: accepted, and dropped.
  app.post("/public/leads/:token", { ...limited(30), bodyLimit: 64 * 1024 }, async (request, reply) => {
    const { token } = request.params as { token: string };
    const answers = flatten(request.body);
    if (answers.website || answers._gotcha) return wantsPage(request) ? pageHeaders(reply).send(page("Thank you", "<h1>Thank you</h1>")) : reply.code(202).send({ data: { received: true } });
    return receive(app, request, reply, token.slice(0, 64), () => (Object.keys(answers).length ? fromAnswers(answers, "your website form") : undefined), "web_form");
  });

  // A ready-made enquiry form, for organisations without one: link to it, or put it on a page in an iframe.
  app.get("/public/leads/:token/form", limited(120, "1 minute"), async (request, reply) => {
    if (!store) return reply.code(404).send();
    const source = await store.sourceByToken((request.params as { token: string }).token.slice(0, 64));
    if (!source) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Not found" } });
    const [organisation, details, settings] = await Promise.all([store.organisation(source.organisationId), store.getSource(source.organisationId, source.id), store.settings(source.organisationId)]);
    const intro = (details?.settings.intro as string | undefined) || `Tell us a little about the support you're looking for and someone from ${organisation.name} will get back to you.`;
    const offered = settings.services.length ? serviceCatalogue.filter((service) => settings.services.includes(service.id)) : serviceCatalogue;
    const action = `${(request.params as { token: string }).token}`;
    return pageHeaders(reply).send(page(`Enquire with ${organisation.name}`, `<h1>Enquire with ${html(organisation.name)}</h1><p>${html(intro)}</p>
<form method="post" action="${html(action)}">
<label for="name">Your name</label><input id="name" name="name" required maxlength="120" autocomplete="name">
<label for="relationship">You are</label><select id="relationship" name="relationship"><option value="self">The person needing support</option><option value="family">Family or carer</option><option value="support_coordinator">A support coordinator</option><option value="plan_manager">A plan manager</option><option value="health_professional">A health professional</option><option value="other">Someone else</option></select>
<label for="participant">Name of the person needing support (if not you)</label><input id="participant" name="participant_name" maxlength="120">
<div class="row"><div><label for="email">Email</label><input id="email" name="email" type="email" maxlength="254" autocomplete="email"></div><div><label for="phone">Phone</label><input id="phone" name="phone" type="tel" maxlength="30" autocomplete="tel"></div></div>
<div class="row"><div><label for="suburb">Suburb</label><input id="suburb" name="suburb" maxlength="80"></div><div><label for="postcode">Postcode</label><input id="postcode" name="postcode" inputmode="numeric" pattern="\\d{4}" maxlength="4"></div></div>
<label for="services">Support you're looking for</label><select id="services" name="services"><option value="">Choose one</option>${offered.map((service) => `<option>${html(service.label)}</option>`).join("")}<option value="Something else">Something else</option></select>
<label for="funding">How is the NDIS plan managed?</label><select id="funding" name="funding"><option value="unknown">Not sure</option><option value="ndia">NDIA-managed</option><option value="plan">Plan-managed</option><option value="self">Self-managed</option><option value="private">No NDIS plan</option></select>
<label for="start">When would you like to start?</label><select id="start" name="start"><option value="unknown">Not sure yet</option><option value="now">As soon as possible</option><option value="month">In the next few weeks</option><option value="later">Later on</option></select>
<label for="message">Anything else we should know</label><textarea id="message" name="message" maxlength="4000"></textarea>
<div class="hide" aria-hidden="true"><label for="website">Leave this empty</label><input id="website" name="website" tabindex="-1" autocomplete="off"></div>
<button type="submit">Send enquiry</button><p class="small">We use these details only to answer your enquiry.</p></form>`));
  });

  // Google Ads lead form webhook. Google sends the key set on the form; it must match the source's.
  app.post("/public/leads/:token/google", { ...limited(120), bodyLimit: 64 * 1024 }, async (request, reply) => {
    const { token } = request.params as { token: string };
    const body = (request.body ?? {}) as { google_key?: string; lead_id?: string; is_test?: boolean; user_column_data?: never[]; campaign_id?: string };
    if (!store) return reply.code(503).send();
    const source = await store.sourceByToken(token.slice(0, 64));
    const expected = source ? ((await store.getSource(source.organisationId, source.id))?.settings.googleKey as string | undefined) : undefined;
    if (!source || !expected || typeof body.google_key !== "string" || body.google_key.length !== expected.length || !timingSafeEqual(Buffer.from(body.google_key), Buffer.from(expected))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Not found" } });
    return receive(app, request, reply, token.slice(0, 64), () => fromGoogle(body), "google_ads", body.lead_id ? `google:${body.is_test ? "test:" : ""}${String(body.lead_id).slice(0, 120)}` : undefined);
  });

  // Meta's callbacks for a Facebook account holder who removes VivaWorkbench, or asks for their data to be deleted. Both
  // arrive as a signed_request, checked against the app secret. Deauthorising marks that person's connections as
  // needing a reconnect; deleting removes their tokens and account details from every business they connected. The
  // leads themselves are the business's records of enquiries from other people and are not the account holder's data.
  app.post("/public/leads/meta/deauthorize", limited(120, "1 minute"), async (request, reply) => {
    const signed = readSignedRequest((request.body as Record<string, unknown> | undefined)?.signed_request);
    if (!signed?.user_id || !store) return reply.code(400).send();
    for (const organisationId of await store.metaConnectionsFor(signed.user_id)) await store.markMeta(organisationId, { status: "expired", error: "VivaWorkbench was removed in Facebook settings. Connect Facebook again to receive leads." });
    return reply.code(200).send({ received: true });
  });
  app.post("/public/leads/meta/data-deletion", limited(120, "1 minute"), async (request, reply) => {
    const signed = readSignedRequest((request.body as Record<string, unknown> | undefined)?.signed_request);
    if (!signed?.user_id || !store) return reply.code(400).send();
    const organisations = await store.metaConnectionsFor(signed.user_id);
    for (const organisationId of organisations) {
      for (const source of await store.metaSources(organisationId)) {
        if (source.settings.pageToken && !source.settings.demo) await Promise.resolve().then(() => liveMeta.unsubscribe(String(source.settings.pageId), decryptSecret(String(source.settings.pageToken)))).catch(() => undefined);
      }
      await store.removeMetaConnection(organisationId, "Facebook was disconnected at the Facebook account holder's request, and its data deleted. Connect it again to receive these leads.");
    }
    const code = randomBytes(12).toString("hex");
    await store.recordDeletion(code, signed.user_id, organisations.length);
    return reply.send({ url: `${apiOrigin()}/v1/public/leads/meta/data-deletion/${code}`, confirmation_code: code });
  });
  app.get("/public/leads/meta/data-deletion/:code", limited(60, "1 minute"), async (request, reply) => {
    const code = String((request.params as { code: string }).code).slice(0, 40);
    const found = /^[0-9a-f]{24}$/.test(code) && store ? await store.deletion(code) : undefined;
    const when = (value: string) => new Date(value).toLocaleString("en-AU", { dateStyle: "long", timeStyle: "short", timeZone: "Australia/Sydney" });
    return pageHeaders(reply).code(found ? 200 : 404).send(found
      ? page("Deletion request", `<h1>Deletion request ${code}</h1><p>Received ${when(found.requestedAt)}.</p><p>${found.completedAt ? `Completed ${when(found.completedAt)}. VivaWorkbench no longer holds your Facebook sign-in, page access or account name.` : "In progress."}</p>`)
      : page("Not found", "<h1>Not found</h1><p>There is no deletion request with that code.</p>"));
  });

  // Meta lead ads. One webhook for the whole VivaWorkbench app; each page is matched to the source that holds its token.
  app.register(async (meta) => {
    meta.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 256 * 1024 }, (_request, body, done) => done(null, body));
    meta.get("/public/leads/meta", limited(60, "1 minute"), async (request, reply) => {
      const query = request.query as Record<string, string>;
      const expected = process.env.META_VERIFY_TOKEN;
      if (!expected || query["hub.mode"] !== "subscribe" || query["hub.verify_token"] !== expected) return reply.code(403).send();
      return reply.type("text/plain").send(String(query["hub.challenge"] ?? "").slice(0, 200));
    });
    meta.post("/public/leads/meta", limited(600, "1 minute"), async (request, reply) => {
      const secret = process.env.META_APP_SECRET;
      const raw = typeof request.body === "string" ? request.body : "";
      const signature = String(request.headers["x-hub-signature-256"] ?? "");
      const expected = secret ? `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}` : "";
      if (!secret || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return reply.code(401).send();
      let payload: { entry?: Array<{ changes?: Array<{ field?: string; value?: { leadgen_id?: string; page_id?: string } }> }> };
      try { payload = JSON.parse(raw); } catch { return reply.code(400).send(); }
      // Meta wants a fast answer; the leads are fetched after replying.
      void reply.code(200).send({ received: true });
      for (const change of (payload.entry ?? []).flatMap((entry) => entry.changes ?? [])) {
        const value = change.value;
        if (change.field !== "leadgen" || !value?.leadgen_id || !value.page_id || !engine) continue;
        await engine.facebookPushed(String(value.page_id).slice(0, 40), String(value.leadgen_id).slice(0, 40)).catch((error) => app.log.warn({ reason: (error as Error).message.slice(0, 160) }, "meta lead failed"));
      }
      return reply;
    });
  });
};
