import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { authPlugin } from "./auth/plugin.js";
import { createProviderAuth } from "./auth/better-auth.js";
import type { Repository } from "./repositories/index.js";
import { createRepository } from "./repositories/index.js";
import { authRoutes } from "./routes/auth.js";
import { billingRoutes } from "./routes/billing.js";
import { addPlanCheck } from "./billing/shared.js";
import { aiUsageRoutes } from "./routes/ai-usage.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { recruitmentRoutes } from "./routes/recruitment.js";
import { participantRoutes } from "./routes/participants.js";
import { participantRecordRoutes } from "./routes/participant-record.js";
import { integrationRoutes } from "./routes/integrations.js";
import { trashRoutes } from "./routes/trash.js";
import { incidentRoutes } from "./routes/incidents.js";
import { appAccessRoutes } from "./routes/app-access.js";
import { workerLinkRoutes } from "./routes/worker-links.js";
import { signInMergeRoutes } from "./routes/sign-in-merge.js";
import { clientErrorRoutes } from "./routes/client-errors.js";
import { alertOnErrorLogs } from "./ops/alerts.js";
import { closeAccountRoutes } from "./routes/close-account.js";
import { myWorkRoutes } from "./routes/my-work.js";
import { shiftClaimRoutes } from "./routes/shift-claims.js";
import { candidateEmailRoutes } from "./routes/candidate-emails.js";
import { scheduleRoutes } from "./routes/schedules.js";
import { availabilityRoutes } from "./routes/availability.js";
import { peopleRemovalRoutes } from "./routes/people-removal.js";
import { analyticsRoutes } from "./routes/analytics.js";
import { mailRoutes } from "./routes/mail.js";
import { financeRoutes } from "./routes/finance.js";
import { shiftRoutes } from "./routes/shifts.js";
import { shiftNoteRoutes } from "./routes/shift-notes.js";
import { shiftOfferRoutes } from "./routes/shift-offers.js";
import { financeWorkRoutes } from "./routes/finance-work.js";
import { botRoutes } from "./routes/bots.js";
import { accessRoutes } from "./routes/access.js";
import { assistantRoutes } from "./routes/assistant.js";
import { careersRoutes } from "./routes/careers.js";
import { jobFeedRoutes } from "./routes/job-feeds.js";
import { notificationRoutes } from "./routes/notifications.js";
import { homeRoutes } from "./routes/homes.js";
import { budgetRoutes } from "./routes/budgets.js";
import { documentRoutes } from "./routes/documents.js";
import { leadConnectionRoutes } from "./routes/lead-connections.js";
import { leadRoutes, publicLeadRoutes } from "./routes/leads.js";
import { eventRoutes } from "./routes/events.js";
import { createChangeHub } from "./realtime/hub.js";
import { errorHandler, notFoundHandler } from "./http/errors.js";
import { createRateLimitStore } from "./security/rate-limit-store.js";

interface BuildOptions { repository?: Repository; authSecret?: string; logger?: boolean; }

// Request logs keep the path but never the query string (search terms can be participant names or NDIS numbers, and the
// OAuth callback carries a one-time code), and never headers or bodies (session cookies, bearer tokens, passwords).
const loggerOptions = {
  serializers: {
    req(request: { method?: string; url?: string; ip?: string }) { return { method: request.method, url: request.url?.split("?")[0], remoteAddress: request.ip }; },
  },
  redact: { paths: ["req.headers", "headers.authorization", "headers.cookie", "*.password", "*.token", "*.accessToken", "*.refreshToken"], censor: "[redacted]" },
  // Errors are also counted for the alert email (ops/alerts.ts). The line is written as usual.
  hooks: { logMethod(this: unknown, args: unknown[], method: (...args: unknown[]) => void, level: number) { alertOnErrorLogs(args, level); return method.apply(this, args); } },
};
export function buildApp(options: BuildOptions = {}) {
  const trustedProxyCidrs = (process.env.TRUST_PROXY_CIDRS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  if (process.env.TRUST_PROXY === "true" && trustedProxyCidrs.length === 0) throw new Error("TRUST_PROXY_CIDRS is required when TRUST_PROXY is enabled");
  const app = Fastify({ logger: (options.logger ?? true) ? loggerOptions : false, requestIdHeader: false, bodyLimit: 1024 * 1024, trustProxy: process.env.TRUST_PROXY === "true" ? trustedProxyCidrs : false });
  const repository = options.repository ?? createRepository();
  const authSecret = options.authSecret ?? process.env.AUTH_SECRET ?? "local-development-secret-change-before-production";
  if (process.env.NODE_ENV === "production" && (authSecret === "local-development-secret-change-before-production" || authSecret.length < 32)) throw new Error("AUTH_SECRET must be at least 32 characters in production");
  if (process.env.NODE_ENV === "production" && !process.env.BETTER_AUTH_URL) throw new Error("BETTER_AUTH_URL is required in production");

  if (authSecret === "local-development-secret-change-before-production") app.log.warn("AUTH_SECRET is not set: using the built-in development secret. Set a random AUTH_SECRET of at least 32 characters before exposing this API.");

  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler(notFoundHandler);
  // The API only ever returns JSON (and one redirect), so nothing it serves may load, run or be framed.
  app.register(helmet, { contentSecurityPolicy: { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"] } } });
  // Responses hold personal and health-related records: no browser or intermediary may cache them.
  app.addHook("onSend", async (_request, reply) => { if (!reply.hasHeader("cache-control")) reply.header("cache-control", "no-store"); });
  const webOrigins = (process.env.WEB_ORIGINS ?? process.env.WEB_ORIGIN ?? "http://localhost:5173").split(",").map((origin) => origin.trim()).filter(Boolean);
  const providerAuth = createProviderAuth({ secret: authSecret, databaseUrl: options.repository ? undefined : process.env.DATABASE_URL, origins: webOrigins });
  // The workspace API is limited to our own web origins and carries the session cookie.
  // The public job endpoints (/v1/public/…) carry no cookie and may be called from any website, e.g. a provider's own careers page.
  app.register(cors, () => (request: { url?: string }, callback: (error: Error | null, options: Record<string, unknown>) => void) => {
    const isPublic = (request.url ?? "").startsWith("/v1/public/");
    callback(null, isPublic
      ? { origin: true, credentials: false, methods: ["GET", "HEAD", "POST"], maxAge: 600 }
      : { origin: webOrigins, credentials: true, methods: ["GET", "HEAD", "POST", "PATCH", "DELETE"] });
  });
  const rateLimitStore = !options.repository && process.env.DATABASE_URL ? createRateLimitStore(process.env.DATABASE_URL) : undefined;
  app.register(rateLimit, { max: 120, timeWindow: "1 minute", ...(rateLimitStore ? { store: rateLimitStore.Store } : {}) });
  app.addHook("onRequest", async (request, reply) => {
    if (["GET", "HEAD", "OPTIONS"].includes(request.method) || !request.headers.cookie) return;
    const origin = request.headers.origin;
    if (origin && !webOrigins.includes(origin)) return reply.code(403).send({ error: { code: "ORIGIN_FORBIDDEN", message: "Request origin is not allowed" } });
  });
  app.register(authPlugin, { repository, auth: providerAuth.auth });
  // Live updates: listens for database change announcements (migration 0038). Tests and the in-memory store run without it.
  app.decorate("changes", createChangeHub({ databaseUrl: options.repository ? undefined : process.env.DATABASE_URL, log: app.log }));

  app.get("/health", async () => ({ status: "ok", service: "vivaworkbench-api" }));
  app.register(async (api) => {
    addPlanCheck(api);
    api.register(authRoutes, { prefix: "/auth" });
    api.register(dashboardRoutes);
    api.register(recruitmentRoutes);
    api.register(participantRoutes);
    api.register(participantRecordRoutes);
    api.register(integrationRoutes);
    api.register(trashRoutes);
    api.register(peopleRemovalRoutes);
    api.register(incidentRoutes);
    api.register(appAccessRoutes);
    api.register(workerLinkRoutes);
    api.register(signInMergeRoutes);
    api.register(closeAccountRoutes);
    api.register(clientErrorRoutes);
    api.register(myWorkRoutes);
    api.register(shiftClaimRoutes);
    api.register(candidateEmailRoutes);
    api.register(scheduleRoutes);
    api.register(availabilityRoutes);
    api.register(analyticsRoutes);
    api.register(mailRoutes);
    api.register(financeRoutes);
    api.register(shiftRoutes);
    api.register(shiftNoteRoutes);
    api.register(shiftOfferRoutes);
    api.register(financeWorkRoutes);
    api.register(botRoutes);
    api.register(accessRoutes);
    api.register(assistantRoutes);
    api.register(careersRoutes);
    api.register(jobFeedRoutes);
    api.register(notificationRoutes);
    api.register(aiUsageRoutes);
    api.register(billingRoutes);
    api.register(homeRoutes);
    api.register(budgetRoutes);
    api.register(documentRoutes);
    api.register(leadRoutes);
    api.register(leadConnectionRoutes);
    api.register(publicLeadRoutes);
    api.register(eventRoutes);
  }, { prefix: "/v1" });

  app.addHook("onClose", async () => { await app.changes.close(); await repository.close(); await rateLimitStore?.close(); await providerAuth.close(); });

  return app;
}
