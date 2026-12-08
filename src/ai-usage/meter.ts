/**
 * The one place every AI call passes through. Each AI client is made with `aiClient()`, which sends its requests
 * through a fetch that:
 *  - before the call, asks the business's AI credits whether it may go ahead (switched-off feature, a limit reached,
 *    credits used up). If not, the call never leaves: it gets a 402 answer, which the caller's usual fallback handles;
 *  - after the call, reads what it used from the answer (plain or streamed) and records it against the business.
 *
 * Which business, feature, person and bot a call belongs to comes from `withAi(...)`, wrapped around the work at the
 * route, bot or engine that starts it. Every retry, tool-runner turn and web search is counted, because each is its
 * own request. Nothing about the content is read or kept: only the usage numbers and the model.
 */
import Anthropic, { type ClientOptions, type Middleware } from "@anthropic-ai/sdk";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { AsyncLocalStorage } from "node:async_hooks";
import type { AiFeature } from "./config.js";
import { emptyUsage, type GateResult, type TokenUsage } from "./logic.js";

export interface AiScope { organisationId: string; feature: AiFeature; userId?: string; botId?: string; runId?: string }
/** What the meter needs from the AI credits service. */
export interface Metering {
  check(scope: AiScope): Promise<GateResult>;
  record(scope: AiScope, usage: TokenUsage, model: string): Promise<void>;
  warn?(details: object, text: string): void;
}
interface Context { scope: AiScope; metering: Metering; pending: Array<Promise<unknown>> }
const storage = new AsyncLocalStorage<Context>();

/** Runs AI work on behalf of a business: every AI call inside is checked against its credits and recorded. */
export function withAi<T>(metering: Metering | undefined, scope: AiScope, work: () => Promise<T>): Promise<T> {
  if (!metering) return work();
  return storage.run({ scope, metering, pending: [] }, work);
}
/** The scope of the AI work running now, if any. */
export const currentAiScope = () => storage.getStore()?.scope;
/** Waits until every usage record started in this scope is written (tests, and before reporting a run). */
export async function settleUsage() { const context = storage.getStore(); if (context) await Promise.allSettled(context.pending); }

/** The error type a refused call comes back with. */
export const CREDITS_ERROR = "ai_credits_unavailable";
/** True when an AI call was refused because of the business's AI credit settings (not an outage). */
export function isCreditsRefusal(error: unknown): boolean {
  return error instanceof Anthropic.APIError && error.status === 402;
}
/** The plain-words reason a call was refused, for showing to the person. */
export function refusalMessage(error: unknown): string {
  const body = (error as { error?: { error?: { message?: string }; message?: string } })?.error;
  return body?.error?.message || body?.message || "Your AI credits are used up for now.";
}

const isMessagesCall = (url: string) => /\/v1\/messages(\?|$)/.test(url);
const toNumber = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
function readUsageBlock(target: TokenUsage, usage: Record<string, unknown> | undefined) {
  if (!usage) return;
  // Streamed counts are running totals, so the largest seen is the call's total.
  target.inputTokens = Math.max(target.inputTokens, toNumber(usage.input_tokens));
  target.outputTokens = Math.max(target.outputTokens, toNumber(usage.output_tokens));
  target.cacheReadTokens = Math.max(target.cacheReadTokens, toNumber(usage.cache_read_input_tokens));
  target.cacheWriteTokens = Math.max(target.cacheWriteTokens, toNumber(usage.cache_creation_input_tokens));
  const server = usage.server_tool_use as Record<string, unknown> | undefined;
  target.webSearches = Math.max(target.webSearches, toNumber(server?.web_search_requests));
}
/** Reads the usage (and the model that answered) from a response the caller is also reading. Never throws. */
export async function usageFromResponse(response: Response, requestedModel: string): Promise<{ usage: TokenUsage; model: string } | undefined> {
  const usage = emptyUsage();
  let model = requestedModel;
  try {
    if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const reader = response.body?.getReader();
      if (!reader) return undefined;
      const decoder = new TextDecoder();
      let buffer = "";
      const take = (line: string) => {
        if (!line.startsWith("data:")) return;
        try {
          const data = JSON.parse(line.slice(5).trim()) as { type?: string; message?: { model?: string; usage?: Record<string, unknown> }; usage?: Record<string, unknown> };
          if (data.type === "message_start") { if (data.message?.model) model = data.message.model; readUsageBlock(usage, data.message?.usage); }
          else if (data.type === "message_delta") readUsageBlock(usage, data.usage);
        } catch { /* a line that is not JSON */ }
      };
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) take(line.trim());
        }
        take(buffer.trim());
      } catch { /* the caller stopped reading (cancelled): what arrived so far was still used */ }
    } else {
      const body = await response.json() as { model?: string; usage?: Record<string, unknown> };
      if (body.model) model = body.model;
      readUsageBlock(usage, body.usage);
    }
  } catch { return undefined; }
  const used = usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.webSearches;
  return used > 0 ? { usage, model } : undefined;
}

const requestedModel = (body: unknown) => {
  if (typeof body !== "string") return "unknown";
  try { return (JSON.parse(body) as { model?: string }).model ?? "unknown"; } catch { return "unknown"; }
};

/** Checks one AI request against the business's credits, sends it, and records what the answer says it used. */
async function meter(url: string, body: unknown, send: () => Promise<Response>): Promise<Response> {
  const context = storage.getStore();
  if (!context || !isMessagesCall(url)) return send();
  let verdict: GateResult = { ok: true };
  // If the credits store cannot answer (database briefly away), the call goes ahead and is recorded when it can be.
  try { verdict = await context.metering.check(context.scope); } catch (error) { context.metering.warn?.({ reason: (error as Error).message?.slice(0, 160) }, "AI credits check failed; the call went ahead"); }
  if (!verdict.ok) {
    return new Response(JSON.stringify({ type: "error", error: { type: CREDITS_ERROR, message: verdict.message, reason: verdict.reason } }), { status: 402, headers: { "content-type": "application/json" } });
  }
  const model = requestedModel(body);
  const response = await send();
  if (!response.ok) return response;
  const copy = response.clone();
  const scope = context.scope;
  const job = usageFromResponse(copy, model)
    .then((read) => (read ? context.metering.record(scope, read.usage, read.model) : undefined))
    .catch((error) => context.metering.warn?.({ reason: (error as Error).message?.slice(0, 160) }, "AI usage could not be recorded"));
  context.pending.push(job);
  return response;
}

/** The fetch every Anthropic API client uses. Outside a `withAi` scope it is plain fetch (connection checks, scripts). */
export const meteredFetch = (base: typeof fetch = fetch): typeof fetch => async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return meter(url, init?.body, () => base(input, init));
};

// ---- Which provider answers: the Anthropic API (development), or Claude on Amazon Bedrock (production, in Australia)

/** True when AI calls go to Claude on Amazon Bedrock (AI_PROVIDER=bedrock) instead of the Anthropic API. */
export const onBedrock = () => process.env.AI_PROVIDER?.trim().toLowerCase() === "bedrock";
/**
 * The Bedrock name for a model. The code names models the Anthropic way (claude-haiku-5-5); on Bedrock each is called
 * through an inference profile, "au." by default so requests are only processed in Australia. A name that already
 * carries a prefix (au.anthropic…, global.anthropic…) is used as it is.
 */
export function bedrockModel(model: string): string {
  if (model.includes(".")) return model;
  const prefix = (process.env.BEDROCK_MODEL_PREFIX ?? "au.").trim();
  return `${prefix}${prefix.endsWith("anthropic.") ? "" : "anthropic."}${model}`;
}
/** True when there is a way to reach Claude: AWS access on Bedrock (the server's role), or an API key otherwise. */
export function aiCredentialsPresent(): boolean {
  if (onBedrock()) return Boolean(process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION);
  const key = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN;
  return Boolean(key?.trim()) && !/^(your|change|replace|example|todo|xxx|<|\.\.\.)/i.test(key!.trim()) && key!.trim().length >= 12;
}

/**
 * On Bedrock the meter sits in the client's middleware: it sees each request in the Anthropic shape (with the model
 * named) and each answer after the client has turned Bedrock's event stream back into the usual one, so reading usage
 * works the same for both providers. It also gives the model its Bedrock name.
 */
const bedrockMiddleware: Middleware = async (request, next) => {
  let body = request.body;
  if (typeof body === "string" && isMessagesCall(request.url)) {
    try {
      const parsed = JSON.parse(body) as { model?: string };
      if (parsed.model) { parsed.model = bedrockModel(parsed.model); body = JSON.stringify(parsed); }
    } catch { /* not JSON: sent as it is */ }
  }
  const outgoing = { ...request, body };
  return meter(request.url, body, () => next(outgoing));
};

/** An AI client whose every request is checked and counted against the business it is working for. */
export function aiClient(options: ClientOptions = {}): Anthropic {
  if (onBedrock()) {
    const { apiKey: _apiKey, authToken: _authToken, ...rest } = options;
    const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "ap-southeast-2";
    // The same messages API: callers use it exactly as they would the Anthropic client.
    return new AnthropicBedrock({ ...rest, awsRegion: region, middleware: [bedrockMiddleware] }) as unknown as Anthropic;
  }
  return new Anthropic({ ...options, fetch: meteredFetch(options.fetch as typeof fetch | undefined) });
}
