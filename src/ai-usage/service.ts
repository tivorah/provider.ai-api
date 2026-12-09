/**
 * AI credits for each business: the checks before an AI call, recording what it used, alerts as the month's credits
 * run down, automatic top-ups, buying packs, and the overview the settings screen, dashboard and phone show.
 */
import { randomUUID } from "node:crypto";
import type { OrganisationMember, OrganisationRole, PermissionMap } from "../domain.js";
import { builtInRolePermissions } from "../auth/permissions.js";
import { webUrl, type EmailMessage, type EmailOutcome } from "../email/send.js";
import { aiFeatures, alertThresholds, autoTopUpBelow, packs, plans, topUpMonths, type AiFeature, type PackId } from "./config.js";
import {
  allocate, allowanceFor, botMonthly, costAud, creditsFor, crossedThresholds, decide, forecast, localDate, monthOf, perRun, topUpsLeft,
  type AiSettings, type BotForEstimate, type BotHistory, type GateResult, type TokenUsage,
} from "./logic.js";
import { withAi, type AiScope, type Metering } from "./meter.js";
import { chargeSavedCard, createCheckout, retrievePaymentIntent, stripeConfigured } from "./stripe.js";
import type { UsageStore } from "./store.js";

export interface UsageDependencies {
  store: UsageStore;
  members(organisationId: string): Promise<OrganisationMember[]>;
  roles(organisationId: string): Promise<OrganisationRole[]>;
  bots(organisationId: string): Promise<BotForEstimate[]>;
  send(message: EmailMessage): Promise<EmailOutcome>;
  audit(entry: { organisationId: string; actorUserId?: string; action: string; metadata: Record<string, unknown> }): Promise<void>;
  log: { warn(details: object, text: string): void; error(details: object, text: string): void };
  /** The subscription's AI credits this month (per staff member on the plan); without it, the AI settings' plan decides. */
  plan?(organisationId: string): Promise<{ credits: number; name: string } | undefined>;
  now?: () => Date;
}

export type BuyingMode = "stripe" | "test" | "off";
export const buyingMode = (): BuyingMode => (stripeConfigured() ? "stripe" : process.env.NODE_ENV === "production" ? "off" : "test");
const round2 = (value: number) => Math.round(value * 100) / 100;
const fullName = (member: { firstName: string; lastName: string }) => `${member.firstName} ${member.lastName}`.trim();
const expiry = (from: Date) => { const at = new Date(from); at.setUTCMonth(at.getUTCMonth() + topUpMonths); return at; };
export const packById = (id: string) => packs.find((pack) => pack.id === id);
const creditsWord = (value: number) => Math.round(value).toLocaleString("en-AU");

/** Whether a member's role lets them manage AI credits (owners and administrators, and roles given the permission). */
function holds(member: OrganisationMember, roles: OrganisationRole[], action: "read" | "manage") {
  const map: PermissionMap = member.customRole ? roles.find((role) => role.id === member.customRole!.id)?.permissions ?? {} : builtInRolePermissions[member.role];
  return (map.ai_usage as readonly string[] | undefined)?.includes(action) ?? false;
}

export function createUsageService(deps: UsageDependencies) {
  const { store } = deps;
  const now = () => deps.now?.() ?? new Date();

  async function facts(organisationId: string, at = now()) {
    const [settings, organisation, purchases, billed] = await Promise.all([store.settings(organisationId), store.organisation(organisationId), store.topUps(organisationId), deps.plan?.(organisationId).catch(() => undefined)]);
    const month = monthOf(at, organisation.timeZone);
    return { settings, organisation, purchases, month, allowance: billed?.credits ?? allowanceFor(settings.plan), planName: billed?.name ?? plans[settings.plan].name, topUpsLeft: topUpsLeft(purchases, at) };
  }

  /** Whether an AI call for this business, feature, person and bot may go ahead now. */
  async function check(scope: AiScope): Promise<GateResult> {
    if (!(await store.ready())) return { ok: true };
    const at = now();
    const { settings, month, allowance, topUpsLeft: left } = await facts(scope.organisationId, at);
    const totals = await store.totals(scope.organisationId, { monthStart: month.start, dayStart: month.dayStart, feature: scope.feature, userId: scope.userId, botId: scope.botId });
    return decide(settings, scope.feature, { ...totals, topUpsLeft: left, allowance }, { person: Boolean(scope.userId), botId: scope.botId });
  }

  async function record(scope: AiScope, usage: TokenUsage, model: string) {
    if (!(await store.ready())) return;
    const at = now();
    const { settings, organisation, month, allowance } = await facts(scope.organisationId, at);
    const credits = creditsFor(usage, model);
    if (credits <= 0) return;
    const result = await store.record(
      { ...usage, organisationId: scope.organisationId, feature: scope.feature, botId: scope.botId, runId: scope.runId, userId: scope.userId, model, credits, costAud: round2(costAud(usage, model) * 1000) / 1000, over: 0, at },
      (usedBefore, topUps) => allocate(credits, usedBefore, allowance, topUps, at),
      month.start,
    );
    await afterSpend(scope.organisationId, organisation.name, settings, month.key, allowance, result.usedBefore, result.usedAfter).catch((error) => deps.log.error({ reason: (error as Error).message?.slice(0, 160) }, "AI credits follow-up failed"));
  }

  /** Alerts at 75, 90 and 100 per cent (once each a month), and an automatic top-up when one is switched on. */
  async function afterSpend(organisationId: string, organisationName: string, settings: AiSettings, monthKey: string, allowance: number, before: number, after: number) {
    for (const threshold of crossedThresholds(before, after, allowance, alertThresholds)) {
      if (!(await store.claimAlert(organisationId, monthKey, threshold))) continue;
      if (!settings.alertEmails) continue;
      const left = topUpsLeft(await store.topUps(organisationId), now());
      const managers = await recipients(organisationId);
      const heading = threshold >= 100 ? (left > 0 ? "You're now using your extra AI credits" : settings.hardStop ? "Your AI credits for this month are used up" : "You've gone past this month's AI credits") : `${threshold}% of this month's AI credits are used`;
      const paragraphs = threshold >= 100
        ? left > 0 ? [`${organisationName} has used this month's ${creditsWord(allowance)} plan credits. AI features keep working from the ${creditsWord(left)} extra credits you bought.`]
          : settings.hardStop ? [`${organisationName} has used this month's ${creditsWord(allowance)} AI credits, so AI features have paused. Everything else keeps working: bots and emails use their standard wording instead.`, "They start again when your credits reset on the 1st, or as soon as you add more credits."]
            : [`${organisationName} has used this month's ${creditsWord(allowance)} AI credits. AI features are still on because the hard stop is switched off.`]
        : [`${organisationName} has used ${creditsWord(after)} of this month's ${creditsWord(allowance)} AI credits.`, "You can see what is using them, set limits, or add more credits in Settings."];
      await deps.send({ to: managers, subject: heading, eyebrow: "AI credits", heading, paragraphs, button: { label: "See AI credits", url: webUrl("/#/settings") }, organisation: organisationName,
        footnote: "You get these because you can manage AI credits for this business. Turn these emails off in Settings › AI credits." }).catch(() => undefined);
    }
    if (settings.autoTopUp && allowance > 0) {
      const left = Math.max(0, allowance - after) + topUpsLeft(await store.topUps(organisationId), now());
      if (left < allowance * autoTopUpBelow) await autoTopUp(organisationId, settings).catch((error) => deps.log.warn({ reason: (error as Error).message?.slice(0, 160) }, "Automatic AI credits top-up failed"));
    }
  }

  async function recipients(organisationId: string) {
    const [members, roles] = await Promise.all([deps.members(organisationId), deps.roles(organisationId)]);
    return members.filter((member) => member.status === "active" && holds(member, roles, "manage")).map((member) => member.email);
  }

  async function autoTopUp(organisationId: string, settings: AiSettings) {
    const pack = packById(settings.autoTopUpPack) ?? packs[0];
    const mode = buyingMode();
    if (mode === "off") return;
    if (mode === "stripe" && !(settings.stripeCustomerId && settings.stripePaymentMethodId)) return;
    if (!(await store.markAutoTopUp(organisationId, now()))) return;
    if (mode === "test") {
      await store.addPurchase({ organisationId, pack: pack.id, credits: pack.credits, priceAud: pack.priceAud, source: "auto", paymentRef: `test-auto:${randomUUID()}`, expiresAt: expiry(now()) });
      await deps.audit({ organisationId, action: "ai_credits.auto_top_up", metadata: { pack: pack.id, credits: pack.credits, test: true } });
      return;
    }
    // Paid by the saved card; the credits are added when Stripe confirms the payment (webhook).
    await chargeSavedCard({ organisationId, pack: pack.id, priceAud: pack.priceAud, customerId: settings.stripeCustomerId!, paymentMethodId: settings.stripePaymentMethodId!, key: `auto-${organisationId}-${now().toISOString().slice(0, 13)}` });
  }

  const metering: Metering = { check, record, warn: (details, text) => deps.log.warn(details, text) };

  /** Everything the AI credits screen shows. People's and bots' names are resolved here; nothing about content is. */
  async function overview(organisationId: string, options: { canManage: boolean }) {
    const at = now();
    const { settings, organisation, purchases, month, allowance, planName, topUpsLeft: left } = await facts(organisationId, at);
    const since = new Date(Math.min(month.start.getTime(), at.getTime() - 60 * 86_400_000));
    const [events, bots, members] = await Promise.all([store.events(organisationId, since), deps.bots(organisationId).catch(() => []), deps.members(organisationId).catch(() => [])]);
    const thisMonth = events.filter((event) => new Date(event.at) >= month.start);
    const used = round2(thisMonth.reduce((sum, event) => sum + event.credits, 0));
    const over = round2(thisMonth.reduce((sum, event) => sum + event.over, 0));

    const byFeature = (Object.keys(aiFeatures) as AiFeature[]).map((feature) => {
      const list = thisMonth.filter((event) => event.feature === feature);
      return { feature, label: aiFeatures[feature].label, detail: aiFeatures[feature].detail, credits: round2(list.reduce((sum, event) => sum + event.credits, 0)), uses: list.length, rule: settings.features[feature] };
    });
    // Bot history over the last 60 days: credits and runs that used AI, for each bot's measured average.
    const history: Record<string, BotHistory> = {};
    for (const event of events) {
      if (!event.botId) continue;
      const entry = (history[event.botId] ??= { credits: 0, runs: 0 });
      entry.credits += event.credits;
    }
    for (const [botId, entry] of Object.entries(history)) entry.runs = new Set(events.filter((event) => event.botId === botId).map((event) => event.runId ?? event.id)).size;
    const botNames = new Map(bots.map((bot) => [bot.id, bot.name ?? "A bot"]));
    const byBot = bots.map((bot) => {
      const list = thisMonth.filter((event) => event.botId === bot.id);
      const estimate = perRun(bot, history[bot.id]);
      return { id: bot.id, name: bot.name ?? "Bot", kind: bot.kind, enabled: bot.enabled, schedule: bot.schedule, credits: round2(list.reduce((sum, event) => sum + event.credits, 0)), runs: new Set(list.map((event) => event.runId ?? event.id)).size,
        perRun: estimate.credits, measured: estimate.measured, perMonth: botMonthly(bot, history[bot.id]), limit: settings.botLimits[bot.id] ?? null };
    }).filter((bot) => bot.credits > 0 || bot.perRun > 0);

    const memberNames = new Map(members.map((member) => [member.userId, fullName(member)]));
    const people = new Map<string, { credits: number; uses: number; today: number }>();
    const today = localDate(at, organisation.timeZone);
    for (const event of thisMonth.filter((item) => item.feature === "sage" && item.userId)) {
      const entry = people.get(event.userId!) ?? { credits: 0, uses: 0, today: 0 };
      entry.credits += event.credits; entry.uses += 1;
      if (localDate(new Date(event.at), organisation.timeZone) === today) entry.today += event.credits;
      people.set(event.userId!, entry);
    }
    const byPerson = [...people.entries()].map(([userId, entry]) => ({ userId, name: memberNames.get(userId) ?? "A former team member", credits: round2(entry.credits), uses: entry.uses, today: round2(entry.today) }))
      .sort((a, b) => b.credits - a.credits);

    const daily: Array<{ date: string; credits: number }> = [];
    for (let day = 0; day < month.days; day += 1) {
      const date = `${month.key}-${String(day + 1).padStart(2, "0")}`;
      if (date > today) break;
      daily.push({ date, credits: 0 });
    }
    const dayIndex = new Map(daily.map((entry, index) => [entry.date, index]));
    for (const event of thisMonth) { const index = dayIndex.get(localDate(new Date(event.at), organisation.timeZone)); if (index !== undefined) daily[index]!.credits = round2(daily[index]!.credits + event.credits); }

    const windowStart = at.getTime() - 30 * 86_400_000;
    const recentNonBot = events.filter((event) => !event.botId && new Date(event.at).getTime() >= windowStart).reduce((sum, event) => sum + event.credits, 0);
    const oldest = events.length ? new Date(events.at(-1)!.at).getTime() : at.getTime();
    const windowDays = Math.min(30, Math.max(1, (at.getTime() - Math.max(oldest, windowStart)) / 86_400_000));
    const projection = forecast({ now: at, month, monthUsed: used, allowance, topUpsLeft: left, recentNonBot, windowDays, bots, history });

    const recent = events.slice(0, 30).map((event) => ({ id: event.id, at: event.at, feature: event.feature, label: aiFeatures[event.feature]?.label ?? event.feature, credits: event.credits,
      who: event.botId ? botNames.get(event.botId) ?? "A bot" : event.userId ? memberNames.get(event.userId) ?? "A team member" : undefined }));
    const planLeft = Math.max(0, round2(allowance - used));
    const percent = allowance > 0 ? Math.round((used / allowance) * 1000) / 10 : 0;
    const status = planLeft <= 0 && left <= 0 ? "used_up" : percent >= 75 ? "low" : "ok";
    return {
      plan: { key: settings.plan, name: planName, credits: allowance },
      month: { key: month.key, startsAt: month.start.toISOString(), resetsAt: month.end.toISOString(), resetsOn: localDate(month.end, organisation.timeZone), daysLeft: Math.max(0, Math.ceil(month.remainingDays)) },
      used, over, planLeft, topUpsLeft: left, available: round2(planLeft + left), percent, status,
      hardStop: settings.hardStop, monthlyCap: settings.monthlyCap,
      byFeature, byBot, byPerson, daily, recent,
      forecast: { projected: projection.projected, perDay: projection.perDay, botsPerMonth: projection.botsPerMonth, runsOutOn: projection.runsOutOn, withinPlan: projection.withinPlan },
      purchases: purchases.map((purchase) => ({ id: purchase.id, pack: purchase.pack, credits: purchase.credits, used: purchase.used, left: Math.max(0, round2(purchase.credits - purchase.used)), priceAud: purchase.priceAud, source: purchase.source, createdAt: purchase.createdAt, expiresAt: purchase.expiresAt, expired: new Date(purchase.expiresAt) <= at, purchasedBy: purchase.purchasedBy })),
      packs, buying: buyingMode(),
      settings: options.canManage ? publicSettings(settings) : undefined,
      canManage: options.canManage,
    };
  }

  /** The small version, for the dashboard card, the phone and the bell. */
  async function brief(organisationId: string, options: { forecast?: boolean } = { forecast: true }) {
    const at = now();
    const { settings, month, allowance, planName, topUpsLeft: left, organisation: { timeZone } } = await facts(organisationId, at);
    const used = await store.monthUsed(organisationId, month.start);
    const full = options.forecast ? await overview(organisationId, { canManage: false }).catch(() => undefined) : undefined;
    const planLeft = Math.max(0, round2(allowance - used));
    const percent = allowance > 0 ? Math.round((used / allowance) * 1000) / 10 : 0;
    return {
      plan: { key: settings.plan, name: planName, credits: allowance }, used: round2(used), planLeft, topUpsLeft: left, available: round2(planLeft + left), percent,
      status: planLeft <= 0 && left <= 0 ? "used_up" : percent >= 75 ? "low" : "ok", hardStop: settings.hardStop,
      month: { key: month.key, resetsAt: month.end.toISOString(), resetsOn: localDate(month.end, timeZone), daysLeft: Math.max(0, Math.ceil(month.remainingDays)) },
      forecast: full?.forecast,
    };
  }

  const publicSettings = (settings: AiSettings) => ({
    hardStop: settings.hardStop, monthlyCap: settings.monthlyCap, features: settings.features, sageDailyPerPerson: settings.sageDailyPerPerson, botLimits: settings.botLimits,
    autoTopUp: settings.autoTopUp, autoTopUpPack: settings.autoTopUpPack, alertEmails: settings.alertEmails, cardSaved: Boolean(settings.stripePaymentMethodId), updatedAt: settings.updatedAt,
  });

  /** Buy a pack: a Stripe Checkout page, or (development without Stripe) the credits straight away, marked as a test. */
  async function purchase(organisationId: string, packId: PackId, buyer: { userId: string; email: string }): Promise<{ mode: "stripe"; url: string } | { mode: "test"; credits: number }> {
    const pack = packById(packId)!;
    const mode = buyingMode();
    if (mode === "off") throw Object.assign(new Error("Buying credits isn't switched on yet."), { code: "BUYING_OFF" });
    if (mode === "test") {
      await store.addPurchase({ organisationId, pack: pack.id, credits: pack.credits, priceAud: pack.priceAud, source: "test", paymentRef: `test:${randomUUID()}`, purchasedBy: buyer.userId, expiresAt: expiry(now()) });
      await deps.audit({ organisationId, actorUserId: buyer.userId, action: "ai_credits.purchased", metadata: { pack: pack.id, credits: pack.credits, test: true } });
      return { mode: "test", credits: pack.credits };
    }
    const settings = await store.settings(organisationId);
    const session = await createCheckout({ organisationId, pack: pack.id, credits: pack.credits, priceAud: pack.priceAud, userId: buyer.userId, email: buyer.email, customerId: settings.stripeCustomerId,
      successUrl: webUrl("/#/settings?credits=bought"), cancelUrl: webUrl("/#/settings?credits=cancelled") });
    await deps.audit({ organisationId, actorUserId: buyer.userId, action: "ai_credits.checkout_started", metadata: { pack: pack.id, credits: pack.credits } });
    return { mode: "stripe", url: session.url };
  }

  /**
   * A Stripe webhook whose signature has already been checked. Adds the credits once per payment, however many times
   * Stripe sends it. Returns what happened, for the log.
   */
  async function webhook(event: { id?: string; type?: string; data?: { object?: Record<string, unknown> } }): Promise<"granted" | "duplicate" | "ignored"> {
    const object = event.data?.object ?? {};
    const metadata = (object.metadata ?? {}) as Record<string, string>;
    if (metadata.kind !== "ai_credits" || !metadata.organisation_id) return "ignored";
    const pack = packById(metadata.pack ?? "");
    if (!pack) return "ignored";
    const organisationId = metadata.organisation_id;
    let paymentRef: string | undefined;
    let buyer: string | undefined;
    // Card payments are "paid" on completion; bank debits (e.g. BECS) complete as "unpaid" and are confirmed later
    // by async_payment_succeeded. Both land here, and the paymentRef stops the credits being added twice.
    const checkoutPaid = (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") && object.payment_status === "paid";
    if (checkoutPaid) {
      paymentRef = `stripe:${object.payment_intent ?? object.id}`;
      buyer = metadata.purchased_by;
      // The card is kept (by Stripe) for automatic top-ups; we keep only its reference.
      if (typeof object.customer === "string") {
        const intent = typeof object.payment_intent === "string" ? await retrievePaymentIntent(object.payment_intent).catch(() => undefined) : undefined;
        await store.setPaymentMethod(organisationId, object.customer, intent?.payment_method);
      }
    } else if (event.type === "payment_intent.succeeded" && metadata.source === "auto") {
      paymentRef = `stripe:${object.id}`;
    } else return "ignored";
    const added = await store.addPurchase({ organisationId, pack: pack.id, credits: pack.credits, priceAud: pack.priceAud, source: metadata.source === "auto" ? "auto" : "stripe", paymentRef, purchasedBy: buyer && /^[0-9a-f-]{36}$/i.test(buyer) ? buyer : undefined, expiresAt: expiry(now()) });
    if (!added) return "duplicate";
    await deps.audit({ organisationId, actorUserId: buyer, action: metadata.source === "auto" ? "ai_credits.auto_top_up" : "ai_credits.purchased", metadata: { pack: pack.id, credits: pack.credits } });
    return "granted";
  }

  return {
    store, metering, check, record, overview, brief, purchase, webhook, recipients,
    /** Runs AI work for a business: every AI call inside is checked and counted. */
    run: <T>(scope: AiScope, work: () => Promise<T>) => withAi(metering, scope, work),
    newRunId: () => randomUUID(),
  };
}
export type UsageService = ReturnType<typeof createUsageService>;
