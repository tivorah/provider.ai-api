import assert from "node:assert/strict";
import test from "node:test";
import type { LightMyRequestResponse } from "fastify";
import { buildApp } from "../app.js";
import { can } from "../auth/permissions.js";
import { MemoryRepository } from "../repositories/index.js";
import type { OrganisationMember } from "../domain.js";
import { alertThresholds, providerPremium } from "./config.js";
import { allocate, creditsFor, crossedThresholds, decide, defaultSettings, emptyUsage, forecast, monthOf, topUpsLeft, type TokenUsage } from "./logic.js";
import { aiClient, bedrockModel, isCreditsRefusal, meteredFetch, refusalMessage, settleUsage, withAi, type Metering } from "./meter.js";
import { createUsageService } from "./service.js";
import { usageFor } from "./shared.js";
import { createMemoryUsageStore } from "./store.js";
import { signStripePayload, verifyStripeSignature } from "./stripe.js";

const usage = (overrides: Partial<TokenUsage>): TokenUsage => ({ ...emptyUsage(), ...overrides });
const cookieFrom = (response: LightMyRequestResponse) => response.headers["set-cookie"]?.toString().split(";")[0] ?? "";
const ORG = "11111111-1111-4111-8111-111111111111";

test("credits: a call's tokens become credits at our price, per model, with web searches counted", () => {
  // Haiku: a million input tokens is US$0.10 → A$0.155 → ×2.5 = A$0.3875 → 38.75 credits.
  assert.equal(creditsFor(usage({ inputTokens: 1_000_000 }), "claude-haiku-5-5"), 38.75);
  // Sonnet: 1,000 in and 1,000 out is US$0.012 → 4.65 credits.
  assert.equal(creditsFor(usage({ inputTokens: 1000, outputTokens: 1000 }), "claude-sonnet-5-5"), 4.65);
  // One web search is US$0.01 → 3.88 credits (rounded to the cent).
  assert.equal(creditsFor(usage({ webSearches: 1 }), "claude-haiku-5-5"), 3.88);
  // Cache reads are much cheaper than fresh input.
  assert.ok(creditsFor(usage({ cacheReadTokens: 100_000 }), "claude-sonnet-5-5") < creditsFor(usage({ inputTokens: 100_000 }), "claude-sonnet-5-5") / 5);
  // A tiny call still costs something, an empty one nothing, and an unknown model is never free.
  assert.equal(creditsFor(usage({ inputTokens: 1 }), "claude-haiku-5-5"), 0.01);
  assert.equal(creditsFor(emptyUsage(), "claude-haiku-5-5"), 0);
  assert.ok(creditsFor(usage({ inputTokens: 1000, outputTokens: 1000 }), "some-new-model") >= creditsFor(usage({ inputTokens: 1000, outputTokens: 1000 }), "claude-opus-5-5"));
});

test("credits: the month resets at midnight on the 1st in Sydney, through daylight saving changes", () => {
  // April 2026: the month starts in daylight time (+11) and ends in standard time (+10).
  const april = monthOf(new Date("2026-04-15T00:00:00Z"), "Australia/Sydney");
  assert.equal(april.key, "2026-04");
  assert.equal(april.start.toISOString(), "2026-03-31T13:00:00.000Z");
  assert.equal(april.end.toISOString(), "2026-04-30T14:00:00.000Z");
  assert.equal(april.days, 30);
  // October 2026: starts in standard time, ends in daylight time.
  const october = monthOf(new Date("2026-10-10T00:00:00Z"), "Australia/Sydney");
  assert.equal(october.start.toISOString(), "2026-09-30T14:00:00.000Z");
  assert.equal(october.end.toISOString(), "2026-10-31T13:00:00.000Z");
  // Half past midnight on 1 November in Sydney is already November, though it is still 31 October in UTC.
  assert.equal(monthOf(new Date("2026-10-31T13:30:00Z"), "Australia/Sydney").key, "2026-11");
  assert.equal(monthOf(new Date("2026-10-31T12:30:00Z"), "Australia/Sydney").key, "2026-10");
  // Perth has no daylight saving.
  assert.equal(monthOf(new Date("2026-04-15T00:00:00Z"), "Australia/Perth").start.toISOString(), "2026-03-31T16:00:00.000Z");
  // The day boundary is local too (for the per-person daily Sage limit).
  assert.equal(monthOf(new Date("2026-11-20T15:00:00Z"), "Australia/Sydney").dayStart.toISOString(), "2026-11-20T13:00:00.000Z");
});

test("credits: plan credits go first, then bought credits soonest-to-expire first; expired ones are never used", () => {
  const now = new Date("2026-11-20T00:00:00Z");
  const topUps = [
    { id: "later", credits: 20, used: 0, expiresAt: "2027-10-01T00:00:00Z" },
    { id: "sooner", credits: 5, used: 0, expiresAt: "2027-01-01T00:00:00Z" },
    { id: "expired", credits: 100, used: 0, expiresAt: "2026-11-01T00:00:00Z" },
  ];
  assert.deepEqual(allocate(4, 50, 100, topUps, now), { fromPlan: 4, fromTopUps: [], over: 0 });
  assert.deepEqual(allocate(10, 95, 100, topUps, now), { fromPlan: 5, fromTopUps: [{ id: "sooner", credits: 5 }], over: 0 });
  assert.deepEqual(allocate(12, 100, 100, topUps, now), { fromPlan: 0, fromTopUps: [{ id: "sooner", credits: 5 }, { id: "later", credits: 7 }], over: 0 });
  assert.deepEqual(allocate(30, 100, 100, topUps, now), { fromPlan: 0, fromTopUps: [{ id: "sooner", credits: 5 }, { id: "later", credits: 20 }], over: 5 });
  assert.equal(topUpsLeft(topUps, now), 25, "the expired pack counts for nothing");
  assert.equal(topUpsLeft([{ ...topUps[0]!, used: 18 }], now), 2);
});

test("credits: the gate follows switches, limits, the monthly cap and the hard stop", () => {
  const settings = defaultSettings(); // trial: 3,000 credits
  const facts = { monthUsed: 100, featureUsed: 10, personToday: 0, botMonth: 0, topUpsLeft: 0 };
  assert.deepEqual(decide(settings, "sage", facts), { ok: true });
  assert.equal(decide({ ...settings, features: { ...settings.features, sage: { on: false, limit: null } } }, "sage", facts).ok, false);
  const limited = decide({ ...settings, features: { ...settings.features, leads: { on: true, limit: 10 } } }, "leads", facts);
  assert.equal(limited.ok || limited.reason, "feature_limit");
  const person = decide({ ...settings, sageDailyPerPerson: 5 }, "sage", { ...facts, personToday: 5 }, { person: true });
  assert.equal(person.ok || person.reason, "person_limit");
  const bot = decide({ ...settings, botLimits: { b1: 50 } }, "bots", { ...facts, botMonth: 50 }, { botId: "b1" });
  assert.equal(bot.ok || bot.reason, "bot_limit");
  const cap = decide({ ...settings, monthlyCap: 100 }, "sage", facts);
  assert.equal(cap.ok || cap.reason, "monthly_cap");
  const usedUp = decide(settings, "sage", { ...facts, monthUsed: 3000 });
  assert.equal(usedUp.ok || usedUp.reason, "used_up");
  assert.deepEqual(decide(settings, "sage", { ...facts, monthUsed: 3000, topUpsLeft: 10 }), { ok: true }, "bought credits keep AI going");
  assert.deepEqual(decide({ ...settings, hardStop: false }, "sage", { ...facts, monthUsed: 5000 }), { ok: true }, "with the hard stop off, AI keeps going");
});

test("credits: each alert threshold is crossed once", () => {
  assert.deepEqual(crossedThresholds(70, 80, 100, alertThresholds), [75]);
  assert.deepEqual(crossedThresholds(80, 95, 100, alertThresholds), [90]);
  assert.deepEqual(crossedThresholds(70, 101, 100, alertThresholds), [75, 90, 100]);
  assert.deepEqual(crossedThresholds(76, 80, 100, alertThresholds), []);
});

test("credits: the forecast adds the recent pace and each switched-on bot's runs to come", () => {
  const now = new Date("2026-11-20T00:00:00Z");
  const month = monthOf(now, "UTC"); // 30 days, 11 left
  assert.equal(month.days, 30);
  assert.equal(Math.round(month.remainingDays), 11);
  const result = forecast({
    now, month, monthUsed: 100, allowance: 200, topUpsLeft: 0, recentNonBot: 300, windowDays: 30,
    bots: [{ id: "custom", kind: "custom", schedule: "daily", enabled: true }, { id: "off", kind: "news_watch", schedule: "weekly", enabled: false }, { id: "rules", kind: "shift_filler", schedule: "daily", enabled: true }],
    history: {},
  });
  // 10 a day from people, plus a daily custom bot at 8 credits a run (243.2 a month, 8.11 a day).
  assert.equal(result.botsPerMonth, 243.2);
  assert.equal(result.perDay, 18.11);
  assert.equal(result.projected, Math.round((100 + (10 + 243.2 / 30) * month.remainingDays) * 100) / 100);
  assert.equal(result.withinPlan, false);
  // 100 credits left at about 18 a day runs out in about five and a half days.
  const days = (new Date(result.runsOutOn!).getTime() - now.getTime()) / 86_400_000;
  assert.ok(days > 5.4 && days < 5.7, `ran out after ${days} days`);
  assert.equal(result.bots.find((bot) => bot.id === "off")!.perMonth, 0, "a switched-off bot adds nothing");
  // Once a bot has history, its measured average replaces the default.
  const measured = forecast({ now, month, monthUsed: 0, allowance: 3000, topUpsLeft: 0, recentNonBot: 0, windowDays: 30, bots: [{ id: "news", kind: "news_watch", schedule: "weekly", enabled: true }], history: { news: { credits: 30, runs: 3 } } });
  assert.equal(measured.bots[0]!.perRun, 10);
  assert.equal(measured.bots[0]!.measured, true);
  assert.equal(measured.runsOutOn, undefined);
});

function harness(members: OrganisationMember[] = []) {
  const store = createMemoryUsageStore({ [ORG]: { name: "Harbour Care", timeZone: "Australia/Sydney" } });
  const sent: Array<{ to: string[]; subject: string }> = [];
  const audits: string[] = [];
  let clock = new Date("2026-11-20T01:00:00Z");
  const service = createUsageService({
    store, members: async () => members, roles: async () => [], bots: async () => [],
    send: async (message) => { sent.push({ to: message.to, subject: message.subject }); return { status: "sent", count: message.to.length }; },
    audit: async (entry) => { audits.push(entry.action); }, log: { warn: () => undefined, error: () => undefined }, now: () => clock,
  });
  return { store, service, sent, audits, setClock: (at: string) => { clock = new Date(at); } };
}
const owner: OrganisationMember = { userId: "u-owner", email: "owner@example.com", firstName: "Olivia", lastName: "Owner", role: "owner", status: "active", joinedAt: "2026-01-01T00:00:00Z" };
const worker: OrganisationMember = { userId: "u-worker", email: "worker@example.com", firstName: "Will", lastName: "Worker", role: "support_worker", status: "active", joinedAt: "2026-01-01T00:00:00Z" };

test("credits: alerts go once per threshold per month, only to people who manage AI credits", async () => {
  const { service, store, sent } = harness([owner, worker]);
  await store.saveSettings(ORG, { plan: "starter" }); // 300 credits
  const scope = { organisationId: ORG, feature: "sage" as const, userId: "u-owner" };
  // ~232.5 credits: 77.5% of 300.
  await service.record(scope, usage({ inputTokens: 6_000_000 }), "claude-haiku-5-5");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0]!.to, ["owner@example.com"], "the support worker is not told");
  assert.match(sent[0]!.subject, /75%/);
  // Still above 75%, below 90%: no second email.
  await service.record(scope, usage({ inputTokens: 100_000 }), "claude-haiku-5-5");
  assert.equal(sent.length, 1);
  // Past 90% and 100% in one go: one email each.
  await service.record(scope, usage({ inputTokens: 2_000_000 }), "claude-haiku-5-5");
  assert.equal(sent.length, 3);
  assert.match(sent[2]!.subject, /used up/);
  // Next month starts fresh.
  const next = harness([owner]);
  await next.store.saveSettings(ORG, { plan: "starter" });
  await next.service.record(scope, usage({ inputTokens: 6_000_000 }), "claude-haiku-5-5");
  next.setClock("2026-12-02T01:00:00Z");
  await next.service.record(scope, usage({ inputTokens: 6_000_000 }), "claude-haiku-5-5");
  assert.equal(next.sent.length, 2, "December's 75% is a new alert");
});

test("credits: plan credits run out, bought credits take over, and the hard stop then blocks", async () => {
  const { service, store } = harness([owner]);
  await store.saveSettings(ORG, { plan: "starter" });
  const scope = { organisationId: ORG, feature: "sage" as const, userId: "u-owner" };
  await service.record(scope, usage({ inputTokens: 8_000_000 }), "claude-haiku-5-5"); // 310 credits: 10 over the plan
  assert.equal((await service.check(scope)).ok, false, "used up with nothing bought");
  assert.equal((await service.brief(ORG, { forecast: false })).status, "used_up");
  const purchase = await service.purchase(ORG, "small", { userId: "u-owner", email: "owner@example.com" });
  assert.deepEqual(purchase, { mode: "test", credits: 1000 });
  assert.equal((await service.check(scope)).ok, true);
  await service.record(scope, usage({ inputTokens: 1_000_000 }), "claude-haiku-5-5"); // 38.75 more, all from the pack
  const [pack] = await store.topUps(ORG);
  assert.equal(pack!.used, 38.75);
  const overview = await service.overview(ORG, { canManage: true });
  assert.equal(overview.topUpsLeft, 961.25);
  assert.equal(overview.planLeft, 0);
  assert.equal(overview.byPerson[0]!.name, "Olivia Owner");
  assert.equal(overview.byFeature.find((item) => item.feature === "sage")!.uses, 2);
});

test("credits: a refused call never leaves, the caller sees a credits refusal, and a used call is recorded from the answer", async () => {
  const calls: string[] = [];
  const fakeFetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ id: "m1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [{ type: "text", text: "Hi" }], stop_reason: "end_turn", usage: { input_tokens: 1200, output_tokens: 80, cache_read_input_tokens: 300 } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const recorded: Array<{ usage: TokenUsage; model: string }> = [];
  let allow = false;
  const metering: Metering = { check: async () => (allow ? { ok: true } : { ok: false, reason: "used_up", message: "Your AI credits for this month are used up." }), record: async (_scope, used, model) => { recorded.push({ usage: used, model }); } };
  const client = aiClient({ apiKey: "test-key", maxRetries: 2, fetch: fakeFetch });
  const ask = () => client.messages.create({ model: "claude-haiku-5-5", max_tokens: 10, messages: [{ role: "user", content: "Hi" }] });
  await withAi(metering, { organisationId: ORG, feature: "sage" }, async () => {
    await assert.rejects(ask(), (error: unknown) => isCreditsRefusal(error) && /used up/.test(refusalMessage(error)));
  });
  assert.equal(calls.length, 0, "nothing was sent, and a refusal is not retried");
  allow = true;
  await withAi(metering, { organisationId: ORG, feature: "sage" }, async () => { await ask(); await settleUsage(); });
  assert.equal(calls.length, 1);
  assert.deepEqual(recorded[0], { usage: { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 300, cacheWriteTokens: 0, webSearches: 0 }, model: "claude-haiku-5-5" });
  // Outside a business's scope (connection checks), calls go straight through and nothing is recorded.
  await ask();
  assert.equal(calls.length, 2);
  assert.equal(recorded.length, 1);
});

test("credits: a streamed answer's usage is read from its events, including web searches", async () => {
  const events = [
    { type: "message_start", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 5000, output_tokens: 1, cache_creation_input_tokens: 2000 } } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "Hello" } },
    { type: "message_delta", usage: { output_tokens: 640, server_tool_use: { web_search_requests: 2 } } },
    { type: "message_stop" },
  ];
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  const fake = (async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
  const recorded: Array<{ usage: TokenUsage; model: string }> = [];
  const metering: Metering = { check: async () => ({ ok: true }), record: async (_scope, used, model) => { recorded.push({ usage: used, model }); } };
  await withAi(metering, { organisationId: ORG, feature: "news" }, async () => {
    const response = await meteredFetch(fake)("https://api.anthropic.com/v1/messages", { method: "POST", body: JSON.stringify({ model: "claude-sonnet-5-5", stream: true }) });
    assert.equal(await response.text(), body, "the caller still reads the whole stream");
    await settleUsage();
  });
  assert.deepEqual(recorded[0], { usage: { inputTokens: 5000, outputTokens: 640, cacheReadTokens: 0, cacheWriteTokens: 2000, webSearches: 2 }, model: "claude-sonnet-5-5" });
});

test("bedrock: models get their Australian name, and the regional price premium applies only there", () => {
  const saved = { AI_PROVIDER: process.env.AI_PROVIDER, BEDROCK_MODEL_PREFIX: process.env.BEDROCK_MODEL_PREFIX };
  try {
    delete process.env.BEDROCK_MODEL_PREFIX;
    assert.equal(bedrockModel("claude-haiku-5-5"), "au.anthropic.claude-haiku-5-5");
    assert.equal(bedrockModel("global.anthropic.claude-haiku-5-5"), "global.anthropic.claude-haiku-5-5", "a full name is kept");
    process.env.BEDROCK_MODEL_PREFIX = "global.anthropic.";
    assert.equal(bedrockModel("claude-sonnet-5-5"), "global.anthropic.claude-sonnet-5-5");
    assert.equal(providerPremium({ AI_PROVIDER: "anthropic" }), 1);
    assert.equal(providerPremium({ AI_PROVIDER: "bedrock" }), 1.1, "the Australian profile is the default");
    assert.equal(providerPremium({ AI_PROVIDER: "bedrock", BEDROCK_MODEL_PREFIX: "global." }), 1);
    process.env.AI_PROVIDER = "bedrock"; delete process.env.BEDROCK_MODEL_PREFIX;
    // Haiku on Bedrock in Australia: a million input tokens is US$0.10 × 1.1 → A$0.1705 → ×2.5 = 42.63 credits.
    assert.equal(creditsFor(usage({ inputTokens: 1_000_000 }), "claude-haiku-5-5"), 42.63);
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("bedrock: calls go to the Australian model on Bedrock, signed, and are checked and counted like any other", async () => {
  const saved = { AI_PROVIDER: process.env.AI_PROVIDER, AWS_REGION: process.env.AWS_REGION, AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY, BEDROCK_MODEL_PREFIX: process.env.BEDROCK_MODEL_PREFIX };
  Object.assign(process.env, { AI_PROVIDER: "bedrock", AWS_REGION: "ap-southeast-2", AWS_ACCESS_KEY_ID: "AKIDEXAMPLETESTONLY", AWS_SECRET_ACCESS_KEY: "test-secret-for-signing-only" });
  delete process.env.BEDROCK_MODEL_PREFIX;
  try {
    const sent: Array<{ url: string; body: Record<string, unknown>; signed: boolean }> = [];
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      sent.push({ url: request.url, body: JSON.parse(await request.text()) as Record<string, unknown>, signed: (request.headers.get("authorization") ?? "").startsWith("AWS4-HMAC-SHA256") });
      return new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", content: [{ type: "text", text: "ready" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 900, output_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const recorded: Array<{ usage: TokenUsage; model: string }> = [];
    let allow = true;
    const metering: Metering = { check: async () => (allow ? { ok: true } : { ok: false, reason: "used_up", message: "Your AI credits are used up for now." }), record: async (_scope, used, model) => { recorded.push({ usage: used, model }); } };
    const client = aiClient({ fetch: fake, maxRetries: 0 });
    const ask = () => client.messages.create({ model: "claude-haiku-5-5", max_tokens: 16, messages: [{ role: "user", content: "Say ready" }] });
    const reply = await withAi(metering, { organisationId: ORG, feature: "sage" }, async () => { const answer = await ask(); await settleUsage(); return answer; });
    assert.equal(reply.content[0]?.type === "text" ? reply.content[0].text : "", "ready");
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, "https://bedrock-runtime.ap-southeast-2.amazonaws.com/model/au.anthropic.claude-haiku-5-5/invoke");
    assert.equal(sent[0]!.body.model, undefined, "the model travels in the address, not the body");
    assert.ok(sent[0]!.body.anthropic_version, "Bedrock's version field is set");
    assert.equal(sent[0]!.signed, true, "the request is signed with the server's AWS credentials");
    assert.deepEqual(recorded[0]?.usage, { inputTokens: 900, outputTokens: 12, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 0 });
    // Out of credits: nothing goes to Bedrock, and the caller gets the same refusal as on the Anthropic API.
    allow = false;
    await withAi(metering, { organisationId: ORG, feature: "sage" }, async () => {
      await assert.rejects(ask(), (error: unknown) => isCreditsRefusal(error) && refusalMessage(error) === "Your AI credits are used up for now.");
    });
    assert.equal(sent.length, 1);
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test("credits: Stripe signatures are checked, stale ones refused, and a payment adds credits once", async () => {
  const secret = "whsec_test_secret";
  const body = JSON.stringify({ id: "evt_1" });
  assert.equal(verifyStripeSignature(body, signStripePayload(body, secret), secret), true);
  assert.equal(verifyStripeSignature(body, signStripePayload(body, "whsec_other"), secret), false);
  assert.equal(verifyStripeSignature(`${body} `, signStripePayload(body, secret), secret), false, "a changed body fails");
  assert.equal(verifyStripeSignature(body, signStripePayload(body, secret, Math.floor(Date.now() / 1000) - 3600), secret), false, "an hour-old message is refused");
  assert.equal(verifyStripeSignature(body, undefined, secret), false);

  const { service, store } = harness([owner]);
  const event = { id: "evt_1", type: "checkout.session.completed", data: { object: { id: "cs_1", payment_status: "paid", payment_intent: "pi_1", metadata: { kind: "ai_credits", organisation_id: ORG, pack: "medium", purchased_by: "not-a-uuid" } } } };
  assert.equal(await service.webhook(event), "granted");
  assert.equal(await service.webhook(event), "duplicate", "Stripe sending it again adds nothing");
  assert.equal(await service.webhook({ ...event, type: "payment_intent.succeeded", data: { object: { id: "pi_1", metadata: { kind: "ai_credits", organisation_id: ORG, pack: "medium", source: "checkout" } } } }), "ignored", "a checkout's own payment event is not counted twice");
  assert.equal(await service.webhook({ type: "checkout.session.completed", data: { object: { metadata: { kind: "something_else" } } } }), "ignored");
  const packs = await store.topUps(ORG);
  assert.equal(packs.length, 1);
  assert.equal(packs[0]!.credits, 5000);
});

test("credits: who can see and change AI credits, test purchases and the webhook through the API", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234" });
  const saved = { NODE_ENV: process.env.NODE_ENV, STRIPE_SECRET_KEY: process.env.STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET: process.env.STRIPE_WEBHOOK_SECRET, AI_ASSISTANT_ENABLED: process.env.AI_ASSISTANT_ENABLED, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY };
  delete process.env.STRIPE_SECRET_KEY;
  try {
    const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: { organisationName: "Credits Co", firstName: "Test", lastName: "Owner", email: "credits-owner@example.com", password: "SecurePass123!" } });
    const ownerCookie = { cookie: cookieFrom(registration), origin: "http://localhost:5173" };
    const organisationId = registration.json().data.organisation.id as string;
    const member = async (email: string, role: "roster_coordinator" | "support_worker") => {
      const account = await app.providerAuth.api.signUpEmail({ body: { name: "Team Member", email, password: "MemberSecure123!" } });
      repository.users.push({ id: account.user.id, email, firstName: "Team", lastName: "Member", passwordHash: "managed-by-better-auth", isActive: true });
      repository.memberships.push({ organisationId, userId: account.user.id, role });
      const login = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email, password: "MemberSecure123!" } });
      return { cookie: cookieFrom(login), origin: "http://localhost:5173" };
    };
    const coordinator = await member("credits-coordinator@example.com", "roster_coordinator");
    const worker = await member("credits-worker@example.com", "support_worker");

    assert.equal(can("owner", "ai_usage", "manage"), true);
    assert.equal(can("administrator", "ai_usage", "read"), true);
    assert.equal(can("roster_coordinator", "ai_usage", "read"), false);
    assert.equal(can({ role: "auditor", permissions: { ai_usage: ["read"] } }, "ai_usage", "read"), true, "an administrator can give it to another role");

    const view = await app.inject({ method: "GET", url: "/v1/ai-usage", headers: ownerCookie });
    assert.equal(view.statusCode, 200);
    assert.equal(view.json().data.plan.credits, 3000);
    assert.equal(view.json().data.canManage, true);
    assert.equal(view.json().data.buying, "test");
    assert.equal(JSON.stringify(view.json()).includes("stripeCustomerId"), false, "payment references never reach the browser");
    assert.equal((await app.inject({ method: "GET", url: "/v1/ai-usage", headers: coordinator })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: "/v1/ai-usage/summary", headers: worker })).statusCode, 403);
    assert.equal((await app.inject({ method: "PATCH", url: "/v1/ai-usage/settings", headers: coordinator, payload: { hardStop: false } })).statusCode, 403);

    const change = await app.inject({ method: "PATCH", url: "/v1/ai-usage/settings", headers: ownerCookie, payload: { monthlyCap: 2000, features: { writing: { on: false, limit: null } }, sageDailyPerPerson: 40 } });
    assert.equal(change.statusCode, 200);
    assert.equal(change.json().data.settings.monthlyCap, 2000);
    assert.equal(change.json().data.settings.features.writing.on, false);
    assert.equal(change.json().data.settings.features.sage.on, true, "other features keep their settings");
    assert.equal((await app.inject({ method: "PATCH", url: "/v1/ai-usage/settings", headers: ownerCookie, payload: { plan: "scale" } })).statusCode, 400, "a business cannot change its own plan here");

    // Writing help is switched off, so it is refused before anything is sent to the AI service.
    process.env.AI_ASSISTANT_ENABLED = "true";
    process.env.ANTHROPIC_API_KEY = "sk-test-not-a-real-key-123456";
    const tidy = await app.inject({ method: "POST", url: "/v1/assistant/tidy", headers: ownerCookie, payload: { text: "please tidy this text", kind: "general" } });
    assert.equal(tidy.statusCode, 402);
    assert.equal(tidy.json().error.code, "AI_CREDITS_UNAVAILABLE");
    // Credits used up: Sage says so instead of failing, and nothing is sent.
    const usageService = usageFor(app);
    await usageService.store.saveSettings(organisationId, { monthlyCap: null });
    await usageService.record({ organisationId, feature: "sage" }, usage({ inputTokens: 80_000_000 }), "claude-haiku-5-5");
    const sage = await app.inject({ method: "POST", url: "/v1/assistant", headers: ownerCookie, payload: { messages: [{ role: "user", content: "Who is on today?" }] } });
    assert.equal(sage.statusCode, 402);
    assert.match(sage.json().error.message, /used up/);

    // Development without Stripe: a test purchase adds credits straight away, and Sage is back.
    const bought = await app.inject({ method: "POST", url: "/v1/ai-usage/purchase", headers: ownerCookie, payload: { pack: "small" } });
    assert.equal(bought.statusCode, 200);
    assert.deepEqual(bought.json().data, { mode: "test", credits: 1000 });
    assert.equal((await app.inject({ method: "POST", url: "/v1/ai-usage/purchase", headers: coordinator, payload: { pack: "small" } })).statusCode, 403);
    assert.equal((await usageService.check({ organisationId, feature: "sage" })).ok, true);
    // In production without Stripe, buying is switched off: no free credits.
    process.env.NODE_ENV = "production";
    const off = await app.inject({ method: "POST", url: "/v1/ai-usage/purchase", headers: ownerCookie, payload: { pack: "small" } });
    assert.equal(off.statusCode, 503);
    assert.equal(off.json().error.code, "BUYING_OFF");
    process.env.NODE_ENV = saved.NODE_ENV;

    // Stripe's webhook: only a signed message adds credits, and only once.
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_route_test";
    const payload = JSON.stringify({ id: "evt_route", type: "checkout.session.completed", data: { object: { id: "cs_route", payment_status: "paid", payment_intent: "pi_route", metadata: { kind: "ai_credits", organisation_id: organisationId, pack: "large" } } } });
    const unsigned = await app.inject({ method: "POST", url: "/v1/public/billing/stripe", headers: { "content-type": "application/json", "stripe-signature": "t=1,v1=00" }, payload });
    assert.equal(unsigned.statusCode, 400);
    const signed = () => app.inject({ method: "POST", url: "/v1/public/billing/stripe", headers: { "content-type": "application/json", "stripe-signature": signStripePayload(payload, "whsec_route_test") }, payload });
    assert.equal((await signed()).json().outcome, "granted");
    assert.equal((await signed()).json().outcome, "duplicate");
    const after = await app.inject({ method: "GET", url: "/v1/ai-usage", headers: ownerCookie });
    assert.equal(after.json().data.purchases.length, 2);
    assert.equal(after.json().data.purchases.filter((item: { credits: number }) => item.credits === 20000).length, 1);
  } finally {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await app.close();
  }
});
