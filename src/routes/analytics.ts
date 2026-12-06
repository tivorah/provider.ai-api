/** Analytics for the business. Open to anyone who may read reports; each section also needs that area's own read permission. */
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { can, requirePermission } from "../auth/permissions.js";
import { analyticsPeriods, createAnalyticsStore, type AnalyticsStore } from "../analytics/store.js";
import { MemoryRepository } from "../repositories/index.js";

export const analyticsRoutes: FastifyPluginAsync = async (app) => {
  const store: AnalyticsStore | undefined = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createAnalyticsStore(process.env.DATABASE_URL) : undefined;
  app.addHook("onClose", async () => { await store?.close(); });

  app.get("/analytics", { preHandler: [app.requireAuth, requirePermission("reports", "read")] }, async (request, reply) => {
    const query = z.object({ weeks: z.coerce.number().refine((value) => (analyticsPeriods as readonly number[]).includes(value)).default(12) }).safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: "Choose 4, 12 or 26 weeks" } });
    if (!store) return reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Analytics needs the database to be set up." } });
    const principal = request.principal!;
    const data = await store.read(principal.organisation.id, query.data.weeks, { workers: can(principal, "workforce", "read"), participants: can(principal, "participants", "read"), recruitment: can(principal, "recruitment", "read"), finance: can(principal, "finance", "read") });
    return { data };
  });
};
