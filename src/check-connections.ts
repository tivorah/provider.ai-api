/**
 * `npm run check` — confirms that each outside service this API depends on is reachable with the
 * credentials in `.env`. Read-only: it never writes to the database and never prints a secret.
 */
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { createDatabaseClient } from "./db/connection.js";
import { looksLikePlaceholder } from "./ai/assistant.js";
import { aiClient, bedrockModel, onBedrock } from "./ai-usage/meter.js";
import { SESv2Client, GetAccountCommand, GetEmailIdentityCommand } from "@aws-sdk/client-sesv2";
import { onSes } from "./email/send.js";

type Result = { name: string; state: "ok" | "off" | "fail"; detail: string };
const results: Result[] = [];
const report = (name: string, state: Result["state"], detail: string) => { results.push({ name, state, detail }); };

async function database() {
  if (!process.env.DATABASE_URL) return report("Database", "fail", "DATABASE_URL is not set");
  const sql = createDatabaseClient(process.env.DATABASE_URL, 1);
  try {
    const [row] = await sql`select version()`;
    const version = String(row?.version ?? "PostgreSQL");
    const files = (await readdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../drizzle"))).filter((file) => file.endsWith(".sql")).sort();
    const applied = new Set((await sql`select name from provider_ai_migrations`.catch(() => [])).map((row) => row.name as string));
    const pending = files.filter((file) => !applied.has(file));
    report("Database", pending.length ? "fail" : "ok", pending.length
      ? `connected, but ${pending.length} migration${pending.length === 1 ? "" : "s"} not applied (${pending.join(", ")}) — run: npm run db:migrate`
      : `connected (${version.split(" ").slice(0, 2).join(" ")}), all ${files.length} migrations applied`);
  } catch (error) {
    report("Database", "fail", `could not connect — ${error instanceof Error ? error.message : "unknown error"}`);
  } finally { await sql.end({ timeout: 2 }).catch(() => {}); }
}

async function assistant() {
  const key = process.env.ANTHROPIC_API_KEY ?? process.env.ANTHROPIC_AUTH_TOKEN;
  if (process.env.AI_ASSISTANT_ENABLED !== "true") return report("Sage assistant", "off", "AI_ASSISTANT_ENABLED is not \"true\"");
  if (onBedrock()) return bedrockAssistant();
  if (!key) return report("Sage assistant", "fail", "ANTHROPIC_API_KEY is not set");
  if (looksLikePlaceholder(key)) return report("Sage assistant", "fail", "ANTHROPIC_API_KEY still holds the placeholder from .env.example — paste the real key");
  const model = process.env.ANTHROPIC_MODEL ?? "claude-opus-5-5";
  try {
    // One tiny request: proves the key is accepted, the model exists and the account can use it.
    const reply = await new Anthropic({ timeout: 30_000, maxRetries: 1 }).messages.create({ model, max_tokens: 16, messages: [{ role: "user", content: "Reply with the single word: ready" }] });
    report("Sage assistant", "ok", `key accepted, model ${reply.model} answered (${reply.usage.input_tokens} in / ${reply.usage.output_tokens} out tokens)`);
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) report("Sage assistant", "fail", "the key was rejected (401) — check it was copied in full and is still active");
    else if (error instanceof Anthropic.PermissionDeniedError) report("Sage assistant", "fail", `the key is valid but may not use ${model} (403)`);
    else if (error instanceof Anthropic.NotFoundError) report("Sage assistant", "fail", `model "${model}" was not found — check ANTHROPIC_MODEL`);
    else if (error instanceof Anthropic.RateLimitError) report("Sage assistant", "ok", "key accepted (the account is rate limited right now)");
    else if (error instanceof Anthropic.APIError) report("Sage assistant", "fail", `request failed (${error.status ?? "no status"}) — ${error.message.slice(0, 160)}`);
    else report("Sage assistant", "fail", `could not reach the service — ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

/** On Bedrock there is no key: the server's AWS role is used. One tiny request proves the role may call the model. */
async function bedrockAssistant() {
  const model = bedrockModel(process.env.ANTHROPIC_MODEL ?? "claude-haiku-5-5");
  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
  if (!region) return report("Sage assistant", "fail", "AI_PROVIDER=bedrock but AWS_REGION is not set");
  try {
    const reply = await aiClient({ timeout: 30_000, maxRetries: 1 }).messages.create({ model, max_tokens: 16, messages: [{ role: "user", content: "Reply with the single word: ready" }] });
    report("Sage assistant", "ok", `Bedrock (${region}) accepted the server's AWS role, ${model} answered (${reply.usage.input_tokens} in / ${reply.usage.output_tokens} out tokens)`);
  } catch (error) {
    if (error instanceof Anthropic.PermissionDeniedError) report("Sage assistant", "fail", `the server's AWS role may not use ${model} (403), or model access is not enabled in Bedrock`);
    else if (error instanceof Anthropic.NotFoundError) report("Sage assistant", "fail", `model "${model}" was not found in ${region} — check ANTHROPIC_MODEL and BEDROCK_MODEL_PREFIX`);
    else if (error instanceof Anthropic.APIError) report("Sage assistant", "fail", `Bedrock request failed (${error.status ?? "no status"}) — ${error.message.slice(0, 160)}`);
    else report("Sage assistant", "fail", `could not reach Bedrock — ${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}`);
  }
}

async function cache() {
  const url = process.env.REDIS_URL?.trim();
  if (!url) return report("Cache (Redis)", "off", "REDIS_URL is not set, so every read goes to the database (optional)");
  const { RedisCache } = await import("./cache/cache.js");
  const redis = new RedisCache(url);
  try {
    await new Promise((resolve) => setTimeout(resolve, 600));
    const started = Date.now();
    if (!(await redis.ping())) return report("Cache (Redis)", "fail", "could not reach Redis at REDIS_URL — the app still works, but reads are not cached");
    await redis.set("check", "check:probe", "1", 5);
    const stored = await redis.get("check:probe");
    await redis.invalidate("check");
    report("Cache (Redis)", stored === "1" ? "ok" : "fail", stored === "1" ? `connected, read and write working (${Date.now() - started} ms round trip)${url.startsWith("rediss://") || /localhost|127\.0\.0\.1/.test(url) ? "" : " — use rediss:// so data is encrypted in transit"}` : "connected, but a test value could not be read back");
  } finally { await redis.close(); }
}

function xero() {
  const names = ["XERO_CLIENT_ID", "XERO_CLIENT_SECRET", "XERO_REDIRECT_URI", "INTEGRATION_ENCRYPTION_KEY"];
  const missing = names.filter((name) => !process.env[name] || looksLikePlaceholder(process.env[name]!));
  if (missing.length === names.length) return report("Xero", "off", "not configured (optional) — set " + names.join(", "));
  if (missing.length) return report("Xero", "fail", `partly configured — still missing ${missing.join(", ")}`);
  try {
    const redirect = new URL(process.env.XERO_REDIRECT_URI!);
    if (!redirect.pathname.endsWith("/callback")) return report("Xero", "fail", `XERO_REDIRECT_URI should end in /v1/integrations/xero/callback (got ${redirect.pathname})`);
    report("Xero", "ok", `configured; redirect ${redirect.origin}${redirect.pathname} must match the Xero app exactly. Finish by pressing Connect on the Integrations screen`);
  } catch { report("Xero", "fail", "XERO_REDIRECT_URI is not a valid URL"); }
}

/** Email: confirms the sending domain is verified, without sending anything. */
async function email() {
  const from = process.env.EMAIL_FROM?.trim() ?? "";
  const address = /<([^>]+)>/.exec(from)?.[1] ?? from;
  if (!address) return report("Email", "off", "EMAIL_FROM is not set, so nothing is emailed (optional)");
  const domain = address.split("@")[1] ?? "";
  if (!onSes()) return report("Email", process.env.RESEND_API_KEY?.trim() ? "ok" : "fail", process.env.RESEND_API_KEY?.trim() ? `Resend, sending as ${address}` : "EMAIL_FROM is set but RESEND_API_KEY is not (or set EMAIL_PROVIDER=ses)");
  const region = process.env.SES_REGION || process.env.AWS_REGION || "ap-southeast-2";
  try {
    const client = new SESv2Client({ region, maxAttempts: 2 });
    const [identity, account] = await Promise.all([client.send(new GetEmailIdentityCommand({ EmailIdentity: domain })), client.send(new GetAccountCommand({}))]);
    if (!identity.VerifiedForSendingStatus) return report("Email", "fail", `Amazon SES (${region}): ${domain} is not verified yet — check its DNS records`);
    if (!account.SendingEnabled) return report("Email", "fail", `Amazon SES (${region}): sending is paused for this AWS account`);
    report("Email", "ok", `Amazon SES (${region}), sending as ${address}${account.ProductionAccessEnabled ? "" : " — still in the SES sandbox, so only verified addresses receive mail"}`);
  } catch (error) {
    report("Email", "fail", `could not ask Amazon SES (${region}) — ${error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 160) : "unknown error"}`);
  }
}

function session() {
  const secret = process.env.AUTH_SECRET ?? "";
  if (secret.length < 32 || looksLikePlaceholder(secret)) return report("Sign-in", "fail", "AUTH_SECRET must be a random value of at least 32 characters");
  const origins = (process.env.WEB_ORIGINS ?? process.env.WEB_ORIGIN ?? "").split(",").map((origin) => origin.trim()).filter(Boolean);
  report("Sign-in", origins.length ? "ok" : "fail", origins.length ? `secret set; web app allowed from ${origins.join(", ")}` : "WEB_ORIGINS is not set, so the web app cannot call this API");
}

await Promise.all([database(), assistant(), cache(), email()]);
xero();
session();
const mark = { ok: "✔", off: "–", fail: "✘" } as const;
for (const name of ["Database", "Sign-in", "Sage assistant", "Email", "Cache (Redis)", "Xero"]) {
  const result = results.find((item) => item.name === name)!;
  console.log(`${mark[result.state]} ${result.name.padEnd(15)} ${result.detail}`);
}
const failed = results.filter((item) => item.state === "fail").length;
console.log(failed ? `\n${failed} to fix.` : "\nEverything that is switched on is working.");
process.exit(failed ? 1 : 0);
