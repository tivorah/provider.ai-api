/**
 * POST /client-errors: the web and phone apps report their own crashes here, so they reach the same alert email as
 * the API's errors (ops/alerts.ts). Open without a session, because the sign-in screen can crash too; rate limited,
 * size limited, and scrubbed of emails and long numbers before it is logged or sent anywhere.
 */
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { recordAlert, scrub } from "../ops/alerts.js";

const report = z.object({
  source: z.enum(["web", "mobile"]),
  message: z.string().trim().min(1).max(1000),
  stack: z.string().max(4000).optional(),
  page: z.string().max(200).optional(),
  version: z.string().max(40).optional(),
}).strict();

export const clientErrorRoutes: FastifyPluginAsync = async (app) => {
  app.post("/client-errors", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = report.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Not a crash report" } });
    const { source, version } = parsed.data;
    const message = scrub(parsed.data.message);
    // Only the screen's name: never a query string, which can carry search terms or tokens.
    const page = parsed.data.page ? scrub(parsed.data.page.split("?")[0]!, 80) : undefined;
    const stack = parsed.data.stack ? scrub(parsed.data.stack, 1200) : undefined;
    request.log.warn({ client: { source, page, version, message, stack: stack?.split("\n").slice(0, 6).join("\n") }, userId: request.principal?.id }, "app crash reported");
    recordAlert({ source, message, where: [page, version && `v${version}`].filter(Boolean).join(" · ") || undefined, detail: stack });
    return reply.code(202).send({ data: { received: true } });
  });
};
