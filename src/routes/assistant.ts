import Anthropic from "@anthropic-ai/sdk";
import { dashboardStoreFor } from "../dashboard/store.js";
import { screeningStoreFor } from "../recruitment/screening-store.js";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { assistantConfigured, runAssistant } from "../ai/assistant.js";
import { externalAiAllowed } from "../ai/policy.js";
import { tidyKinds, tidyText } from "../ai/tidy.js";
import { budgetsFor } from "../budgets/shared.js";
import { documentsFor } from "../documents/shared.js";
import { rosterFor } from "../roster/shared.js";
import { usageFor } from "../ai-usage/shared.js";
import { isCreditsRefusal, refusalMessage } from "../ai-usage/meter.js";

const askSchema = z.object({
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().trim().min(1).max(4000) })).min(1).max(40)
    .refine((turns) => turns[0]?.role === "user" && turns.at(-1)?.role === "user", "The conversation must start and end with a user message"),
});

export const assistantRoutes: FastifyPluginAsync = async (app) => {
  const dashboard = dashboardStoreFor(app);
  const screening = screeningStoreFor(app);
  const usage = usageFor(app);
  app.addHook("preHandler", app.requireAuth);
  /** AI credits: a friendly answer when the business has paused AI or used its credits, instead of an error. */
  const creditsBlocked = (message: string) => ({ error: { code: "AI_CREDITS_UNAVAILABLE", message } });

  // Support workers use the mobile app's shift tools; the workspace assistant is for office roles.
  const allowed = (role: string) => role !== "support_worker";

  app.get("/assistant/status", async (request) => ({ data: {
    enabled: assistantConfigured() && allowed(request.principal!.role),
    // "Tidy with AI" on description boxes. Notes about participants need the organisation's approval for external processing.
    tidy: { general: assistantConfigured(), notes: assistantConfigured() && externalAiAllowed(request.principal!.organisation.id) },
  } }));

  /** Clean up typed or dictated text before it is saved. Returns the tidied text; nothing is stored. */
  app.post("/assistant/tidy", { config: { rateLimit: { max: 120, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!assistantConfigured()) return reply.code(503).send({ error: { code: "AI_NOT_CONFIGURED", message: "Writing help is not switched on for this workspace yet." } });
    const parsed = z.object({ text: z.string().trim().min(3).max(6000), kind: z.enum(tidyKinds).default("general") }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Write a little more first (up to 6,000 characters)." } });
    if (parsed.data.kind === "note" && !externalAiAllowed(principal.organisation.id)) return reply.code(403).send({ error: { code: "AI_NOT_APPROVED", message: "Writing help for notes about participants is not approved for your organisation." } });
    const scope = { organisationId: principal.organisation.id, feature: "writing" as const, userId: principal.id };
    const gate = await usage.check(scope).catch(() => ({ ok: true as const }));
    if (!gate.ok) return reply.code(402).send(creditsBlocked(gate.message));
    try {
      const result = await usage.run(scope, () => tidyText(parsed.data.text, parsed.data.kind));
      // Record that it was used, never what was written.
      await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "assistant.tidied", entityType: "organisation", entityId: principal.organisation.id, requestId: request.id, ipAddress: request.ip, metadata: { kind: parsed.data.kind, characters: parsed.data.text.length, changed: result.changed } });
      return { data: result };
    } catch (error) {
      if (isCreditsRefusal(error)) return reply.code(402).send(creditsBlocked(refusalMessage(error)));
      if (error instanceof Anthropic.RateLimitError) return reply.code(429).send({ error: { code: "AI_BUSY", message: "Writing help is busy right now. Try again in a minute." } });
      if (error instanceof Anthropic.APIError) {
        request.log.error({ status: error.status, message: error.message.slice(0, 200) }, "tidy request failed");
        return reply.code(error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError ? 503 : 502).send({ error: { code: "AI_UNAVAILABLE", message: "Writing help is not available right now. Your text has not been changed." } });
      }
      throw error;
    }
  });

  /**
   * The same question, answered as a stream (server-sent events): each lookup and each piece of the
   * answer is sent as soon as it exists, so the person is never left looking at a spinner.
   * Events: step, text, restart, proposal, then exactly one of done or error.
   */
  app.post("/assistant/stream", { config: { rateLimit: { max: 40, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!allowed(principal.role)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Sage is not available for your role" } });
    if (!assistantConfigured()) return reply.code(503).send({ error: { code: "AI_NOT_CONFIGURED", message: "Sage is not switched on for this workspace yet. Ask your administrator to enable it." } });
    const parsed = askSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check your message and try again", fields: parsed.error.flatten().fieldErrors } });
    const scope = { organisationId: principal.organisation.id, feature: "sage" as const, userId: principal.id };
    const gate = await usage.check(scope).catch(() => ({ ok: true as const }));
    if (!gate.ok) return reply.code(402).send(creditsBlocked(gate.message));

    // From here the response is written by hand; headers already set for this request (CORS, security) are kept.
    reply.hijack();
    const raw = reply.raw;
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) raw.setHeader(name, value);
    raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    const send = (event: object) => { if (!raw.writableEnded && !raw.destroyed) raw.write(`data: ${JSON.stringify(event)}\n\n`); };
    // Stop paying for an answer nobody is waiting for: closing the panel or the tab cancels the request upstream.
    const cancel = new AbortController();
    raw.on("close", () => { if (!raw.writableEnded) cancel.abort(); });
    const heartbeat = setInterval(() => { if (!raw.writableEnded && !raw.destroyed) raw.write(": keep-alive\n\n"); }, 15_000);
    try {
      const result = await usage.run(scope, () => runAssistant(app.repository, principal, parsed.data.messages, { onEvent: send, signal: cancel.signal, roster: rosterFor(app), dashboard, screening, budgets: budgetsFor(app), documents: documentsFor(app) }));
      await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "assistant.asked", entityType: "organisation", entityId: principal.organisation.id, requestId: request.id, ipAddress: request.ip, metadata: { proposals: result.proposals.map((proposal) => proposal.kind), streamed: true } });
      send({ type: "done", reply: result.reply, proposals: result.proposals });
    } catch (error) {
      if (cancel.signal.aborted) return;
      const failure = isCreditsRefusal(error) ? { code: "AI_CREDITS_UNAVAILABLE", message: refusalMessage(error) }
        : error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError ? { code: "AI_NOT_CONFIGURED", message: "Sage is not available right now. Ask your administrator to check its configuration." }
        : error instanceof Anthropic.RateLimitError ? { code: "AI_BUSY", message: "Sage is busy right now. Try again in a minute." }
        : { code: "AI_UNAVAILABLE", message: "Sage could not finish that answer. Try again shortly." };
      request.log.error({ code: failure.code, status: error instanceof Anthropic.APIError ? error.status : undefined, message: error instanceof Error ? error.message.slice(0, 300) : undefined }, "assistant stream failed");
      send({ type: "error", ...failure });
    } finally {
      clearInterval(heartbeat);
      if (!raw.writableEnded) raw.end();
    }
  });

  app.post("/assistant", { config: { rateLimit: { max: 40, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!allowed(principal.role)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Sage is not available for your role" } });
    if (!assistantConfigured()) return reply.code(503).send({ error: { code: "AI_NOT_CONFIGURED", message: "Sage is not switched on for this workspace yet. Ask your administrator to enable it." } });
    const parsed = askSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check your message and try again", fields: parsed.error.flatten().fieldErrors } });
    const scope = { organisationId: principal.organisation.id, feature: "sage" as const, userId: principal.id };
    const gate = await usage.check(scope).catch(() => ({ ok: true as const }));
    if (!gate.ok) return reply.code(402).send(creditsBlocked(gate.message));
    try {
      const result = await usage.run(scope, () => runAssistant(app.repository, principal, parsed.data.messages, { roster: rosterFor(app), dashboard, screening, budgets: budgetsFor(app), documents: documentsFor(app) }));
      // Audit that the assistant was used and what it proposed — never the conversation text.
      await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "assistant.asked", entityType: "organisation", entityId: principal.organisation.id, requestId: request.id, ipAddress: request.ip, metadata: { proposals: result.proposals.map((proposal) => proposal.kind) } });
      return { data: result };
    } catch (error) {
      if (isCreditsRefusal(error)) return reply.code(402).send(creditsBlocked(refusalMessage(error)));
      if (error instanceof Anthropic.AuthenticationError || error instanceof Anthropic.PermissionDeniedError) {
        request.log.error({ status: error.status }, "assistant credentials rejected");
        return reply.code(503).send({ error: { code: "AI_NOT_CONFIGURED", message: "Sage is not available right now. Ask your administrator to check its configuration." } });
      }
      if (error instanceof Anthropic.RateLimitError) return reply.code(429).send({ error: { code: "AI_BUSY", message: "Sage is busy right now. Try again in a minute." } });
      if (error instanceof Anthropic.APIError) {
        request.log.error({ status: error.status, message: error.message }, "assistant request failed");
        return reply.code(502).send({ error: { code: "AI_UNAVAILABLE", message: "Sage could not be reached. Try again shortly." } });
      }
      throw error;
    }
  });
};
