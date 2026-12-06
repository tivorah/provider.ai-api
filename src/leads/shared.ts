/** One lead engine per running app, shared by the lead routes, the lead bot and notifications. */
import type { FastifyInstance } from "fastify";
import { createMailStore } from "../mail/store.js";
import { MemoryRepository } from "../repositories/index.js";
import { createLeadEngine, type LeadEngine } from "./engine.js";
import { createLeadStore } from "./store.js";
import { usageFor } from "../ai-usage/shared.js";

const engines = new WeakMap<object, LeadEngine | null>();

/** The lead engine, or undefined when there is no database (the in-memory test setup). Created when the routes register. */
export function leadsFor(app: FastifyInstance): LeadEngine | undefined {
  const key = app.repository as object;
  if (!engines.has(key)) {
    const live = Boolean(process.env.DATABASE_URL) && !(app.repository instanceof MemoryRepository);
    if (!live) { engines.set(key, null); return undefined; }
    const mail = createMailStore(process.env.DATABASE_URL!);
    const engine = createLeadEngine(createLeadStore(process.env.DATABASE_URL!), mail, app.log, (entry) => app.repository.appendAudit({ organisationId: entry.organisationId, actorUserId: entry.actorUserId, action: entry.action, entityType: "lead", entityId: entry.entityId, metadata: entry.metadata ?? {} }).catch(() => undefined), usageFor(app));
    engines.set(key, engine);
    // Normally made while the routes register; if anything asks later, the server is already running and cannot take new hooks.
    try { app.addHook("onClose", async () => { await engine.close(); await mail.close(); }); } catch { /* closed with the process */ }
  }
  return engines.get(key) ?? undefined;
}
