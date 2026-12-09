/**
 * Bots: routine work done on a schedule or when something happens. Each organisation gets ready-made bots
 * (paused until switched on) and can add its own, written as a prompt. Managing bots is for people who
 * administer the organisation; everyone signed in can see which bots are working and read the news read-up.
 */
import { billingFor } from "../billing/shared.js";
import { botAllowed } from "../billing/logic.js";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { can, requirePermission } from "../auth/permissions.js";
import { botRoles, engineFor } from "../bots/engine.js";
import { answerHourChoices, botEventKeys, botEvents, botNotify, botSchedules, BotUpdateNeeded, eventsFor, isPersona } from "../bots/store.js";
import { emailConfigured, sendEmail, webUrl } from "../email/send.js";
import { trashFor, trashReady } from "../trash/shared.js";

const id = z.string().uuid();
const name = z.string().trim().min(2).max(40);
const persona = z.string().max(40).refine(isPersona);
const events = z.array(z.enum(botEventKeys)).max(botEventKeys.length);
const settings = { name, persona, schedule: z.enum(botSchedules), runHour: z.coerce.number().int().min(0).max(23) };
/** An address with most of it hidden: enough to recognise your own, not enough to copy. */
const masked = (email: string) => email.replace(/^(.).*(@.*)$/, "$1•••$2");

export const botRoutes: FastifyPluginAsync = async (app) => {
  /** Whether the business's plan lets this bot be switched on or run (none of this applies without billing). */
  const botPlanRefusal = async (organisationId: string, bot: { kind: string }, customCount: number) => {
    const found = await billingFor(app)?.current(organisationId).catch(() => undefined);
    return found ? botAllowed(found.standing, bot, customCount) : undefined;
  };
  const engine = engineFor(app);
  const bots = engine?.bots;
  engine?.start();
  const admin = requirePermission("organisation", "admin");
  app.addHook("preHandler", app.requireAuth);
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Bots need the database to be set up." } });
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "Bot not found" } });
  const needsUpdate = (reply: FastifyReply) => reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "This setting needs a database update first. Ask whoever runs your VivaWorkbench to apply it." } });

  app.get("/bots", { preHandler: admin }, async (request, reply) => (bots ? { data: await bots.list(request.principal!.organisation.id, request.principal!.id) } : unavailable(reply)));

  // What the settings screen offers: the triggers each kind of bot can use, and where alert emails go.
  app.get("/bots/options", { preHandler: admin }, async (request, reply) => {
    if (!bots) return unavailable(reply);
    const owners = await bots.owners(request.principal!.organisation.id);
    return { data: {
      ready: await bots.ready(), emailReady: emailConfigured(), recipients: owners.map((owner) => ({ firstName: owner.firstName, email: owner.email === request.principal!.email ? owner.email : masked(owner.email) })),
      answerHours: answerHourChoices, events: botEvents.map(({ key, area, label }) => ({ key, area, label })),
      eventsFor: Object.fromEntries(Object.entries(eventsFor).map(([kind, rule]) => [kind, rule.allowed])),
    } };
  });

  // The bots that are switched on, for the faces on Home and in the side menu, and the latest news read-up.
  // Open to everyone signed in; what a bot found is only included for people who can manage bots.
  app.get("/bots/presence", async (request) => {
    if (!bots) return { data: { bots: [], briefing: null } };
    const principal = request.principal!;
    const manager = can(principal, "organisation", "admin");
    try {
      const [working, briefing] = await Promise.all([bots.presence(principal.organisation.id), bots.briefing(principal.organisation.id)]);
      return { data: { manager, briefing: briefing ?? null, bots: working.map((bot) => ({ id: bot.id, name: bot.name, persona: bot.persona, kind: bot.kind, role: botRoles[bot.kind], mode: bot.mode, nextRunAt: bot.nextRunAt,
        ...(manager && bot.lastRun ? { lastRunAt: bot.lastRun.startedAt, lastSummary: bot.kind === "custom" ? "Its latest report is ready." : bot.lastRun.summary, needsYou: bot.lastRun.findings.filter((finding) => finding.tone === "warning").length + (bot.lastRun.status === "failed" ? 1 : 0) } : {}) })) } };
    } catch (error) { if ((error as { code?: string }).code === "42P01") return { data: { manager, bots: [], briefing: null } }; throw error; }
  });

  // Prove that alert emails reach you, before relying on them.
  app.post("/bots/test-email", { preHandler: admin, config: { rateLimit: { max: 5, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!emailConfigured()) return reply.code(409).send({ error: { code: "EMAIL_NOT_SET_UP", message: "Email is not set up for this VivaWorkbench yet, so nothing could be sent." } });
    const principal = request.principal!;
    const outcome = await sendEmail({ to: [principal.email], organisation: principal.organisation.name, subject: `Test email from your bots · ${principal.organisation.name}`, eyebrow: "Bots", heading: "Email alerts are working", paragraphs: ["This is a test. When a bot does something, or needs a person to step in, an email like this goes to the owners of your organisation."], button: { label: "Open Bots", url: webUrl("/#/bots") } }, request.log);
    if (outcome.status !== "sent") return reply.code(502).send({ error: { code: "EMAIL_FAILED", message: "The test email could not be sent. Check the email settings for this VivaWorkbench." } });
    return { data: { sentTo: principal.email } };
  });

  app.post("/bots", { preHandler: admin, config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!bots) return unavailable(reply);
    const parsed = z.object({ ...settings, prompt: z.string().trim().min(10, "Describe what the bot should do, in a sentence or two").max(2000), events: events.optional() }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the bot’s name and what it should do", fields: parsed.error.flatten().fieldErrors } });
    const organisationId = request.principal!.organisation.id;
    const customCount = (await bots.list(organisationId)).filter((bot) => bot.kind === "custom").length;
    if (customCount >= 20) return reply.code(409).send({ error: { code: "LIMIT_REACHED", message: "An organisation can have up to 20 custom bots" } });
    const planRefusal = await botPlanRefusal(organisationId, { kind: "custom" }, customCount);
    if (planRefusal) return reply.code(planRefusal.status).send({ error: { code: planRefusal.code, message: planRefusal.message, needs: planRefusal.needs } });
    const { events: chosen, ...input } = parsed.data;
    try {
      let bot = await bots.create(organisationId, request.principal!.id, input);
      if (chosen?.length) bot = (await bots.update(organisationId, bot.id, { events: chosen })) ?? bot;
      await app.repository.appendAudit({ organisationId, actorUserId: request.principal!.id, action: "bot.created", entityType: "bot", entityId: bot.id, requestId: request.id, ipAddress: request.ip, metadata: { schedule: bot.schedule, events: bot.events } });
      return reply.code(201).send({ data: bot });
    } catch (error) { if (error instanceof BotUpdateNeeded) return needsUpdate(reply); throw error; }
  });

  app.patch("/bots/:botId", { preHandler: admin }, async (request, reply) => {
    if (!bots) return unavailable(reply);
    const params = z.object({ botId: id }).safeParse(request.params);
    const body = z.object({ ...settings, prompt: z.string().trim().min(10).max(2000), mode: z.enum(["suggest", "act"]), enabled: z.boolean(), notify: z.enum(botNotify), answerHours: z.coerce.number().int().refine((value) => (answerHourChoices as readonly number[]).includes(value)), events }).partial().strict().safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the bot’s settings" } });
    const organisationId = request.principal!.organisation.id;
    const current = await bots.get(organisationId, params.data.botId);
    if (!current) return notFound(reply);
    // The news bot and custom bots only report; every other ready-made bot has a safe part it can do by itself.
    if (body.data.mode === "act" && ["news_watch", "custom"].includes(current.kind)) return reply.code(409).send({ error: { code: "MODE_NOT_AVAILABLE", message: "This bot reports what it finds; it has nothing to do on its own" } });
    if (body.data.events?.some((key) => !eventsFor[current.kind].allowed.includes(key))) return reply.code(409).send({ error: { code: "TRIGGER_NOT_AVAILABLE", message: "This bot cannot be started by that" } });
    if (body.data.enabled && !current.enabled) {
      const others = (await bots.list(organisationId)).filter((bot) => bot.kind === "custom" && bot.enabled && bot.id !== current.id).length;
      const planRefusal = await botPlanRefusal(organisationId, current, others);
      if (planRefusal) return reply.code(planRefusal.status).send({ error: { code: planRefusal.code, message: planRefusal.message, needs: planRefusal.needs } });
    }
    try {
      // Acting needs someone to act as: whoever switches it on stands behind the bot if nobody active does.
      if (body.data.mode === "act" || body.data.enabled) await bots.sponsor(organisationId, params.data.botId, request.principal!.id);
      const bot = await bots.update(organisationId, params.data.botId, body.data);
      await app.repository.appendAudit({ organisationId, actorUserId: request.principal!.id, action: "bot.updated", entityType: "bot", entityId: params.data.botId, requestId: request.id, ipAddress: request.ip, metadata: { fields: Object.keys(body.data) } });
      return { data: bot };
    } catch (error) { if (error instanceof BotUpdateNeeded) return needsUpdate(reply); throw error; }
  });

  app.delete("/bots/:botId", { preHandler: admin }, async (request, reply) => {
    if (!bots) return unavailable(reply);
    const params = z.object({ botId: id }).safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Only bots you created can be deleted" } });
    const trash = trashFor(app);
    if (trash && !(await trashReady(trash, reply))) return reply;
    // The bot and its run history go to Trash together; the ready-made bots cannot be deleted at all.
    const removed = trash ? Boolean(await trash.moveToTrash(request.principal!.organisation.id, "bot", params.data.botId, request.principal!.id)) : await bots.remove(request.principal!.organisation.id, params.data.botId);
    if (!removed) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Only bots you created can be deleted" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "bot.deleted", entityType: "bot", entityId: params.data.botId, requestId: request.id, ipAddress: request.ip, metadata: {} });
    return reply.code(204).send();
  });

  app.post("/bots/:botId/run", { preHandler: admin, config: { rateLimit: { max: 60, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!bots || !engine) return unavailable(reply);
    const params = z.object({ botId: id }).safeParse(request.params);
    const bot = params.success ? await bots.get(request.principal!.organisation.id, params.data.botId) : undefined;
    if (!bot) return notFound(reply);
    const others = (await bots.list(bot.organisationId)).filter((item) => item.kind === "custom" && item.enabled && item.id !== bot.id).length;
    const planRefusal = await botPlanRefusal(bot.organisationId, bot, others);
    if (planRefusal) return reply.code(planRefusal.status).send({ error: { code: planRefusal.code, message: planRefusal.message, needs: planRefusal.needs } });
    return { data: await engine.execute(bot, "manual") };
  });

  app.get("/bots/:botId/runs", { preHandler: admin }, async (request, reply) => {
    if (!bots) return unavailable(reply);
    const params = z.object({ botId: id }).safeParse(request.params);
    if (!params.success || !(await bots.get(request.principal!.organisation.id, params.data.botId))) return notFound(reply);
    return { data: await bots.runs(request.principal!.organisation.id, params.data.botId) };
  });
};
