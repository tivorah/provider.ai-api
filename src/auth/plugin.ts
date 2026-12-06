import { fromNodeHeaders } from "better-auth/node";
import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import type { Repository } from "../repositories/index.js";
import type { ProviderAuth } from "./better-auth.js";
import { buildPrincipal } from "./principal.js";
import { isDatabaseUnavailable } from "../db/connection.js";

interface Options { repository: Repository; auth: ProviderAuth; }

export const WORKSPACE_COOKIE = "provider_ai_workspace";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The business id held in the workspace cookie, if it is well formed. */
export function chosenWorkspace(cookieHeader: string | undefined) {
  const value = cookieHeader?.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${WORKSPACE_COOKIE}=`))?.slice(WORKSPACE_COOKIE.length + 1);
  return value && uuid.test(value) ? value : undefined;
}
export function workspaceCookie(organisationId: string | null) {
  const secure = process.env.NODE_ENV === "production" || process.env.AUTH_COOKIE_SECURE === "true";
  return `${WORKSPACE_COOKIE}=${organisationId ?? ""}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${organisationId ? 60 * 60 * 24 * 180 : 0}${secure ? "; Secure" : ""}`;
}

/** The header the phone app sends to say which business it is working in. */
export const WORKSPACE_HEADER = "x-provider-workspace";

/**
 * The first business this person can still use, oldest first. A business that switched them off is skipped, so being
 * suspended in one business never locks them out of the others. Optionally only businesses that pass `accept`.
 */
export async function firstUsable(repository: Repository, userId: string, accept?: (context: NonNullable<Awaited<ReturnType<Repository["getPrincipal"]>>>) => boolean) {
  const first = await repository.getFirstPrincipal(userId);
  if (first && first.membership.status !== "suspended" && (!accept || accept(first))) return first;
  for (const workspace of await repository.listUserWorkspaces(userId)) {
    if (workspace.status === "suspended") continue;
    const context = await repository.getPrincipal(userId, workspace.organisation.id);
    if (context && context.membership.status !== "suspended" && (!accept || accept(context))) return context;
  }
  return accept ? undefined : first;
}

const plugin: FastifyPluginAsync<Options> = async (app, options) => {
  app.decorate("repository", options.repository);
  app.decorate("providerAuth", options.auth);
  app.decorateRequest("principal", undefined);
  app.decorate("requireAuth", async (request, reply) => {
    try {
      const session = await options.auth.api.getSession({ headers: fromNodeHeaders(request.headers) });
      if (!session) return reply.code(401).send({ error: { code: "AUTH_REQUIRED", message: "Sign in to continue" } });
      // Which business: the one this person last chose, if they still belong to it; otherwise their first.
      // The cookie only expresses a preference. getPrincipal looks the membership up, so it cannot grant access to anything.
      // The phone app has no cookies: it names the business in a header instead. Either way it is only a preference.
      const header = request.headers[WORKSPACE_HEADER];
      const chosen = (typeof header === "string" && uuid.test(header) ? header : undefined) ?? chosenWorkspace(request.headers.cookie);
      const preferred = chosen ? await options.repository.getPrincipal(session.user.id, chosen) : undefined;
      const context = preferred && preferred.membership.status !== "suspended" ? preferred : await firstUsable(options.repository, session.user.id);
      if (!context || !context.user.isActive || context.user.email.toLowerCase() !== session.user.email.toLowerCase()) return reply.code(401).send({ error: { code: "SESSION_INVALID", message: "Your session is no longer valid" } });
      if (context.membership.status === "suspended") return reply.code(403).send({ error: { code: "ACCESS_SUSPENDED", message: "Your access to this workspace has been suspended. Contact your administrator." } });
      request.principal = buildPrincipal(context.user, context.organisation, context.membership);
    } catch (error) {
      // The database could not be reached (too many connections, a network blip). That says nothing about the session:
      // answering 401 would sign people out, so ask them to try again instead.
      if (isDatabaseUnavailable(error)) {
        request.log.error({ message: (error as Error).message }, "database unavailable while checking the session");
        return reply.code(503).header("retry-after", "2").send({ error: { code: "DATABASE_BUSY", message: "We couldn’t reach the database just now. Please try again in a moment." } });
      }
      return reply.code(401).send({ error: { code: "SESSION_INVALID", message: "Your session has expired" } });
    }
  });
};

declare module "fastify" { interface FastifyInstance { providerAuth: ProviderAuth; } }
export const authPlugin = fp(plugin, { name: "provider-ai-auth" });
