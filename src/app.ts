import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { authPlugin } from "./auth/plugin.js";
import type { Repository } from "./repositories/index.js";
import { createRepository } from "./repositories/index.js";
import { authRoutes } from "./routes/auth.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { recruitmentRoutes } from "./routes/recruitment.js";
import { participantRoutes } from "./routes/participants.js";
import { integrationRoutes } from "./routes/integrations.js";
import { financeRoutes } from "./routes/finance.js";

interface BuildOptions { repository?: Repository; authSecret?: string; logger?: boolean; }
export function buildApp(options: BuildOptions = {}) {
  const app = Fastify({ logger: options.logger ?? true, requestIdHeader: "x-request-id" });
  const repository = options.repository ?? createRepository();
  const authSecret = options.authSecret ?? process.env.AUTH_SECRET ?? "local-development-secret-change-before-production";
  if (process.env.NODE_ENV === "production" && authSecret === "local-development-secret-change-before-production") throw new Error("AUTH_SECRET must be configured in production");

  app.register(helmet, { contentSecurityPolicy: false });
  app.register(cors, { origin: process.env.WEB_ORIGIN ?? "http://localhost:5173", credentials: true });
  app.register(rateLimit, { max: 120, timeWindow: "1 minute" });
  app.register(cookie);
  app.register(authPlugin, { repository, secret: authSecret });

  app.get("/health", async () => ({ status: "ok", service: "provider-ai-api" }));
  app.register(async (api) => {
    api.register(authRoutes, { prefix: "/auth" });
    api.register(dashboardRoutes);
    api.register(recruitmentRoutes);
    api.register(participantRoutes);
    api.register(integrationRoutes);
    api.register(financeRoutes);
  }, { prefix: "/v1" });

  app.addHook("onClose", async () => repository.close());

  return app;
}
