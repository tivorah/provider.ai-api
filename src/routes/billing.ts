/**
 * Billing: where the business stands, choosing or changing its plan, and Stripe's page for cards and invoices.
 * Everyone signed in can see where the business stands (so the app can explain a paused feature); only owners and
 * administrators can choose plans. Stripe's webhook arrives at /public/billing/stripe (see ai-usage routes).
 */
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import { StripeError } from "../ai-usage/stripe.js";
import { planKeys } from "../billing/config.js";
import { BillingRefusal } from "../billing/service.js";
import { billingFor } from "../billing/shared.js";

export const billingRoutes: FastifyPluginAsync = async (app) => {
  billingFor(app); // made now, while the app can still take its close hook
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "BILLING_UNAVAILABLE", message: "Billing isn't available on this VivaWorkbench yet." } });
  const refused = (reply: FastifyReply, error: unknown) => {
    if (error instanceof BillingRefusal) return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    if (error instanceof StripeError) { app.log.error({ status: error.status, code: error.code, reason: error.message.slice(0, 200) }, "Stripe billing call failed"); return reply.code(502).send({ error: { code: "PAYMENT_UNAVAILABLE", message: "Payments are not available right now. Try again shortly." } }); }
    throw error;
  };

  app.register(async (signedIn) => {
    signedIn.addHook("preHandler", app.requireAuth);
    const manager = async (request: Parameters<typeof app.requireAuth>[0], reply: FastifyReply) => {
      if (!can(request.principal!, "organisation", "admin")) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Only owners and administrators can change the plan" } });
    };

    signedIn.get("/billing", async (request, reply) => {
      const billing = billingFor(app);
      const organisationId = request.principal!.organisation.id;
      if (!billing) return unavailable(reply);
      // Opening Billing brings the staff count up to date first, so the page and the next bill agree.
      await billing.syncSeats(organisationId).catch((error) => request.log.warn({ reason: (error as Error).message?.slice(0, 160) }, "billing seat sync failed"));
      const overview = await billing.overview(organisationId);
      if (!overview) return unavailable(reply);
      return { data: { ...overview, canManage: can(request.principal!, "organisation", "admin") } };
    });

    signedIn.post("/billing/choose", { preHandler: manager, config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (request, reply) => {
      const parsed = z.object({ plan: z.enum(planKeys), interval: z.enum(["month", "year"]) }).strict().safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose a plan and how often to pay" } });
      const billing = billingFor(app);
      if (!billing) return unavailable(reply);
      try { return { data: await billing.choose(request.principal!.organisation.id, parsed.data.plan, parsed.data.interval, { userId: request.principal!.id, email: request.principal!.email }) }; }
      catch (error) { return refused(reply, error); }
    });

    signedIn.post("/billing/portal", { preHandler: manager, config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (request, reply) => {
      const billing = billingFor(app);
      if (!billing) return unavailable(reply);
      try { return { data: await billing.portal(request.principal!.organisation.id) }; }
      catch (error) { return refused(reply, error); }
    });
  });
};
