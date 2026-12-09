/**
 * AI credits: what the business has used this month and on what, its limits, the forecast, buying more credits, and
 * Stripe's webhook that adds bought credits. Viewing needs `ai_usage.read`; changing limits and buying need
 * `ai_usage.manage` (owners and administrators have both; an administrator can give them to other roles).
 */
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { can, requirePermission } from "../auth/permissions.js";
import { aiFeatureKeys, packIds } from "../ai-usage/config.js";
import { usageFor } from "../ai-usage/shared.js";
import { AiUsageUpdateNeeded } from "../ai-usage/store.js";
import { verifyStripeSignature, StripeError } from "../ai-usage/stripe.js";
import { billingFor } from "../billing/shared.js";

const limit = z.number().int().min(0).max(1_000_000).nullable();
const settingsSchema = z.object({
  hardStop: z.boolean().optional(),
  monthlyCap: limit.optional(),
  features: z.partialRecord(z.enum(aiFeatureKeys), z.object({ on: z.boolean(), limit }).strict()).optional(),
  sageDailyPerPerson: limit.optional(),
  botLimits: z.record(z.string().uuid(), limit).optional(),
  autoTopUp: z.boolean().optional(),
  autoTopUpPack: z.enum(packIds).optional(),
  alertEmails: z.boolean().optional(),
}).strict();

const updateNeeded = (reply: FastifyReply) => reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "AI credits need a database update. Ask whoever runs your VivaWorkbench to apply it." } });

export const aiUsageRoutes: FastifyPluginAsync = async (app) => {
  const usage = usageFor(app);
  const canRead = requirePermission("ai_usage", "read");
  const canManage = requirePermission("ai_usage", "manage");
  const guarded = async <T>(reply: FastifyReply, work: () => Promise<T>) => {
    try { return await work(); } catch (error) { if (error instanceof AiUsageUpdateNeeded) return updateNeeded(reply); throw error; }
  };

  app.register(async (signedIn) => {
    signedIn.addHook("preHandler", app.requireAuth);

    signedIn.get("/ai-usage", { preHandler: canRead }, async (request, reply) => guarded(reply, async () => {
      const principal = request.principal!;
      return { data: await usage.overview(principal.organisation.id, { canManage: can(principal, "ai_usage", "manage") }) };
    }));

    signedIn.get("/ai-usage/summary", { preHandler: canRead }, async (request, reply) => guarded(reply, async () => ({ data: await usage.brief(request.principal!.organisation.id) })));

    // The Bots page: each bot's likely monthly credits, and the month's forecast, so switching one on shows its effect.
    signedIn.get("/ai-usage/bots", async (request, reply) => {
      const principal = request.principal!;
      if (!can(principal, "organisation", "admin") && !can(principal, "ai_usage", "read")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Your organisation role does not allow this action" } });
      return guarded(reply, async () => {
        const overview = await usage.overview(principal.organisation.id, { canManage: false });
        const start = new Date(overview.month.startsAt).getTime(); const end = new Date(overview.month.resetsAt).getTime();
        // How much of the month is left, so switching a bot on can show what it adds to this month's forecast.
        const remainingShare = Math.min(1, Math.max(0, (end - Date.now()) / Math.max(1, end - start)));
        return { data: { bots: overview.byBot.map((bot) => ({ id: bot.id, perRun: bot.perRun, perMonth: bot.perMonth, measured: bot.measured, used: bot.credits })), projected: overview.forecast.projected, botsPerMonth: overview.forecast.botsPerMonth, allowance: overview.plan.credits, available: overview.available, used: overview.used, remainingShare: Math.round(remainingShare * 1000) / 1000 } };
      });
    });

    signedIn.patch("/ai-usage/settings", { preHandler: canManage }, async (request, reply) => {
      const parsed = settingsSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the AI credit settings", fields: parsed.error.flatten().fieldErrors } });
      const principal = request.principal!;
      return guarded(reply, async () => {
        const next = { ...parsed.data } as Parameters<typeof usage.store.saveSettings>[1];
        if (parsed.data.botLimits) {
          // A limit of null removes that bot's limit.
          const current = await usage.store.settings(principal.organisation.id);
          next.botLimits = Object.fromEntries(Object.entries({ ...current.botLimits, ...parsed.data.botLimits }).filter(([, value]) => value !== null)) as Record<string, number>;
        }
        if (parsed.data.features) {
          const current = await usage.store.settings(principal.organisation.id);
          next.features = { ...current.features, ...parsed.data.features };
        }
        await usage.store.saveSettings(principal.organisation.id, next, principal.id);
        await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "ai_credits.settings_changed", entityType: "organisation", entityId: principal.organisation.id, requestId: request.id, ipAddress: request.ip,
          metadata: { changed: Object.keys(parsed.data) } });
        return { data: await usage.overview(principal.organisation.id, { canManage: true }) };
      });
    });

    signedIn.post("/ai-usage/purchase", { preHandler: canManage, config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (request, reply) => {
      const parsed = z.object({ pack: z.enum(packIds) }).strict().safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose a pack of credits" } });
      const principal = request.principal!;
      return guarded(reply, async () => {
        try { return { data: await usage.purchase(principal.organisation.id, parsed.data.pack, { userId: principal.id, email: principal.email }) }; }
        catch (error) {
          if ((error as { code?: string }).code === "BUYING_OFF") return reply.code(503).send({ error: { code: "BUYING_OFF", message: "Buying credits isn't switched on yet." } });
          if (error instanceof StripeError) { request.log.error({ status: error.status, code: error.code }, "Stripe checkout could not start"); return reply.code(502).send({ error: { code: "PAYMENT_UNAVAILABLE", message: "Payments are not available right now. Try again shortly." } }); }
          throw error;
        }
      });
    });
  });

  // Stripe tells us a payment went through. Only a correctly signed, recent message is acted on.
  app.register(async (webhook) => {
    webhook.addContentTypeParser("application/json", { parseAs: "string", bodyLimit: 512 * 1024 }, (_request, body, done) => done(null, body));
    webhook.post("/public/billing/stripe", { config: { rateLimit: { max: 600, timeWindow: "1 minute" } } }, async (request, reply) => {
      const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
      const raw = typeof request.body === "string" ? request.body : "";
      if (!secret || !verifyStripeSignature(raw, request.headers["stripe-signature"] as string | undefined, secret)) return reply.code(400).send({ error: { code: "BAD_SIGNATURE", message: "Signature check failed" } });
      let event: Parameters<typeof usage.webhook>[0];
      try { event = JSON.parse(raw); } catch { return reply.code(400).send({ error: { code: "BAD_JSON", message: "Not JSON" } }); }
      try {
        // Subscriptions first; anything that isn't about them is AI credits.
        const billed = await billingFor(app)?.webhook(event as never);
        if (billed) { request.log.info({ type: event.type, outcome: billed }, "Stripe webhook"); return { received: true, outcome: billed }; }
        const outcome = await usage.webhook(event);
        request.log.info({ type: event.type, outcome }, "Stripe webhook");
        return { received: true, outcome };
      } catch (error) {
        if (error instanceof AiUsageUpdateNeeded) return reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Database update needed" } });
        throw error;
      }
    });
  });
};
