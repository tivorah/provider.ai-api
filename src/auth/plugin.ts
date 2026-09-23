import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import type { Repository } from "../repositories/index.js";
import { TokenService } from "./tokens.js";

interface Options { repository: Repository; secret: string; }

const plugin: FastifyPluginAsync<Options> = async (app, options) => {
  const tokens = new TokenService(options.secret);
  app.decorate("repository", options.repository);
  app.decorateRequest("principal", undefined);
  app.decorate("requireAuth", async (request, reply) => {
    const token = request.cookies.provider_ai_session ?? request.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (!token) { await reply.code(401).send({ error: { code: "AUTH_REQUIRED", message: "Sign in to continue" } }); return; }
    try {
      const claims = await tokens.verify(token);
      const context = await options.repository.getPrincipal(claims.userId, claims.organisationId);
      if (!context) throw new Error("MEMBERSHIP_NOT_FOUND");
      request.principal = { id: context.user.id, email: context.user.email, firstName: context.user.firstName, lastName: context.user.lastName, organisation: context.organisation, role: context.membership.role };
    } catch {
      await reply.code(401).clearCookie("provider_ai_session", { path: "/" }).send({ error: { code: "SESSION_INVALID", message: "Your session has expired" } });
    }
  });
  app.decorate("tokens", tokens);
};

declare module "fastify" { interface FastifyInstance { tokens: TokenService; } }
export const authPlugin = fp(plugin, { name: "provider-ai-auth" });
