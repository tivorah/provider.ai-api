/** One billing service per running app, and the check every signed-in request passes through. */
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteOptions } from "fastify";
import { sendEmail } from "../email/send.js";
import { MemoryRepository } from "../repositories/index.js";
import { gate } from "./logic.js";
import { createBillingService, type BillingService } from "./service.js";
import { createBillingStore } from "./store.js";

const services = new WeakMap<object, BillingService | null>();

/** The billing service, or undefined without a database (tests and the database-free setup bill nothing). */
export function billingFor(app: FastifyInstance): BillingService | undefined {
  const key = app.repository as object;
  if (services.has(key)) return services.get(key) ?? undefined;
  const live = Boolean(process.env.DATABASE_URL) && !(app.repository instanceof MemoryRepository);
  if (!live) { services.set(key, null); return undefined; }
  const store = createBillingStore(process.env.DATABASE_URL!);
  const service = createBillingService({
    store,
    members: (organisationId) => app.repository.listMembers(organisationId),
    send: (message) => sendEmail(message, app.log),
    audit: (entry) => app.repository.appendAudit({ organisationId: entry.organisationId, actorUserId: entry.actorUserId, action: entry.action, entityType: "organisation", entityId: entry.organisationId, metadata: entry.metadata }),
    log: app.log,
  });
  services.set(key, service);
  let timer: NodeJS.Timeout | undefined;
  if (process.env.BILLING_SCHEDULER !== "off") {
    timer = setInterval(() => void service.tick().catch((error) => app.log.error({ reason: (error as Error).message?.slice(0, 160) }, "billing tick failed")), 60 * 60_000);
    timer.unref();
    setTimeout(() => void service.tick().catch(() => undefined), 30_000).unref();
  }
  try { app.addHook("onClose", async () => { if (timer) clearInterval(timer); await store.close(); }); } catch { /* closed with the process */ }
  return service;
}

/**
 * Adds the plan check after a route's own checks (so the person is known by then). A lapsed business can read
 * everything but add nothing new; features above the business's plan answer 402 with the plan they need.
 */
export function addPlanCheck(app: FastifyInstance) {
  const check = async (request: FastifyRequest, reply: FastifyReply) => {
    const principal = request.principal;
    if (!principal) return;
    const billing = billingFor(app);
    const found = billing ? await billing.current(principal.organisation.id).catch(() => undefined) : undefined;
    if (!found) return;
    const route = (request.routeOptions.url ?? "").replace(/^\/v1/, "");
    const refusal = gate(request.method, route, found.standing);
    if (refusal) return reply.code(refusal.status).send({ error: { code: refusal.code, message: refusal.message, ...(refusal.needs ? { needs: refusal.needs } : {}) } });
  };
  app.addHook("onRoute", (route: RouteOptions) => {
    const existing = route.preHandler ? (Array.isArray(route.preHandler) ? route.preHandler : [route.preHandler]) : [];
    route.preHandler = [...existing, check] as RouteOptions["preHandler"];
  });
}
