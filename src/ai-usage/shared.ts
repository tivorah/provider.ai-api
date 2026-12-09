/** One AI credits service per running app, shared by every route, bot and engine that uses AI. */
import type { FastifyInstance } from "fastify";
import { sendEmail } from "../email/send.js";
import { MemoryRepository } from "../repositories/index.js";
import { createUsageService, type UsageService } from "./service.js";
import { createMemoryUsageStore, createPostgresUsageStore } from "./store.js";

const services = new WeakMap<object, UsageService>();

/** The AI credits service: on PostgreSQL in a running app, in memory for tests and the database-free setup. */
export function usageFor(app: FastifyInstance): UsageService {
  const key = app.repository as object;
  let service = services.get(key);
  if (!service) {
    const live = Boolean(process.env.DATABASE_URL) && !(app.repository instanceof MemoryRepository);
    const store = live ? createPostgresUsageStore(process.env.DATABASE_URL!) : createMemoryUsageStore();
    service = createUsageService({
      store,
      members: (organisationId) => app.repository.listMembers(organisationId),
      roles: (organisationId) => app.repository.listRoles(organisationId),
      async bots(organisationId) {
        const { engineFor } = await import("../bots/engine.js");
        const engine = engineFor(app);
        if (!engine) return [];
        return (await engine.bots.list(organisationId)).map((bot) => ({ id: bot.id, kind: bot.kind, schedule: bot.schedule, enabled: bot.enabled, name: bot.name }));
      },
      send: (message) => sendEmail(message, app.log),
      audit: (entry) => app.repository.appendAudit({ organisationId: entry.organisationId, actorUserId: entry.actorUserId, action: entry.action, entityType: "organisation", entityId: entry.organisationId, metadata: entry.metadata }),
      log: app.log,
      plan: async (organisationId) => (await import("../billing/shared.js")).billingFor(app)?.credits(organisationId),
    });
    services.set(key, service);
    if (live) {
      // Made while routes register; if anything asks later, the server is already running and cannot take new hooks.
      try { app.addHook("onClose", async () => { await store.close(); }); } catch { /* closed with the process */ }
    }
  }
  return service;
}
