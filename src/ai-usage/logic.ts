/**
 * The arithmetic behind AI credits, kept free of I/O so it can be tested on its own: turning a call's usage into
 * credits, the month a business is in (in its own time zone), which credits pay for a call, whether a call may go
 * ahead, which alerts are due and what the month is likely to come to.
 */
import {
  aiFeatures, audPerCredit, defaultCreditsPerRun, fallbackPrice, markup, measuredAfterRuns, modelPrices, plans, providerPremium, runsPerMonth, usdToAud, webSearchUsd,
  type AiFeature, type ModelPrice, type PlanKey,
} from "./config.js";

export interface TokenUsage { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; webSearches: number }
export const emptyUsage = (): TokenUsage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, webSearches: 0 });

export const priceFor = (model: string): ModelPrice => modelPrices.find((entry) => entry.match.test(model))?.price ?? fallbackPrice;
const round2 = (value: number) => Math.round(value * 100) / 100;

/** What a call cost us, in Australian dollars (never shown to customers). */
export function costAud(usage: TokenUsage, model: string): number {
  const price = priceFor(model);
  const usd = (usage.inputTokens * price.input + usage.outputTokens * price.output + usage.cacheReadTokens * price.cacheRead + usage.cacheWriteTokens * price.cacheWrite) / 1_000_000
    + usage.webSearches * webSearchUsd;
  return usd * providerPremium() * usdToAud;
}
/** Credits a call uses: our price for it, in credits, to two decimal places. A call that used anything costs at least 0.01. */
export function creditsFor(usage: TokenUsage, model: string): number {
  const cost = costAud(usage, model);
  if (cost <= 0) return 0;
  return Math.max(0.01, round2((cost * markup) / audPerCredit));
}

// ---- Months in the business's own time zone

/** Minutes the zone is ahead of UTC at that instant (Sydney: +600 or +660). */
export function zoneOffsetMinutes(at: Date, timeZone: string): number {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(at).filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
  const asUtc = Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!, parts.second!);
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}
/** The instant a local date's midnight happens in that zone. */
export function zonedMidnight(year: number, month: number, day: number, timeZone: string): Date {
  const guess = Date.UTC(year, month - 1, day);
  let at = guess - zoneOffsetMinutes(new Date(guess), timeZone) * 60_000;
  // Once more with the offset at the answer itself, for a change of offset between the guess and midnight.
  at = guess - zoneOffsetMinutes(new Date(at), timeZone) * 60_000;
  return new Date(at);
}
/** The local calendar date of an instant, as YYYY-MM-DD. */
export function localDate(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}
export interface UsageMonth { key: string; start: Date; end: Date; days: number; elapsedDays: number; remainingDays: number; dayStart: Date }
/** The month an instant falls in, by the business's clock: from midnight on the 1st to midnight on the next 1st. */
export function monthOf(at: Date, timeZone: string): UsageMonth {
  const [year, month, day] = localDate(at, timeZone).split("-").map(Number) as [number, number, number];
  const start = zonedMidnight(year, month, 1, timeZone);
  const end = month === 12 ? zonedMidnight(year + 1, 1, 1, timeZone) : zonedMidnight(year, month + 1, 1, timeZone);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const span = end.getTime() - start.getTime();
  const elapsed = Math.min(1, Math.max(0, (at.getTime() - start.getTime()) / span));
  return { key: `${year}-${String(month).padStart(2, "0")}`, start, end, days, elapsedDays: elapsed * days, remainingDays: (1 - elapsed) * days, dayStart: zonedMidnight(year, month, day, timeZone) };
}

// ---- Which credits pay for a call

export interface TopUp { id: string; credits: number; used: number; expiresAt: string }
export const topUpLeft = (topUp: TopUp, now: Date) => (new Date(topUp.expiresAt).getTime() > now.getTime() ? Math.max(0, round2(topUp.credits - topUp.used)) : 0);
export const topUpsLeft = (topUps: TopUp[], now: Date) => round2(topUps.reduce((sum, topUp) => sum + topUpLeft(topUp, now), 0));

/**
 * A call's credits come from the month's plan allowance first, then from bought credits (the soonest to expire
 * first). Whatever neither covers is "over": only possible when the hard stop is off.
 */
export function allocate(credits: number, usedBeforeThisMonth: number, allowance: number, topUps: TopUp[], now: Date) {
  const fromPlan = round2(Math.min(credits, Math.max(0, allowance - usedBeforeThisMonth)));
  let rest = round2(credits - fromPlan);
  const fromTopUps: Array<{ id: string; credits: number }> = [];
  for (const topUp of [...topUps].sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))) {
    if (rest <= 0) break;
    const take = round2(Math.min(rest, topUpLeft(topUp, now)));
    if (take > 0) { fromTopUps.push({ id: topUp.id, credits: take }); rest = round2(rest - take); }
  }
  return { fromPlan, fromTopUps, over: Math.max(0, rest) };
}

// ---- Whether a call may go ahead

export interface FeatureRule { on: boolean; limit: number | null }
export interface AiSettings {
  plan: PlanKey;
  /** Stop AI when the plan's credits and any bought credits are used up. */
  hardStop: boolean;
  /** Never use more than this many credits in a month, whatever is left. */
  monthlyCap: number | null;
  features: Record<AiFeature, FeatureRule>;
  /** Most credits one person may use on Sage in a day. */
  sageDailyPerPerson: number | null;
  /** Most credits each bot may use in a month, by bot id. */
  botLimits: Record<string, number>;
  autoTopUp: boolean;
  autoTopUpPack: string;
  alertEmails: boolean;
  /** A saved card for automatic top-ups, when payments are switched on. Never sent to the browser. */
  stripeCustomerId?: string; stripePaymentMethodId?: string;
  updatedAt?: string;
  lastAutoTopUpAt?: string;
}
export const defaultFeatures = (): Record<AiFeature, FeatureRule> => Object.fromEntries(Object.keys(aiFeatures).map((key) => [key, { on: true, limit: null }])) as Record<AiFeature, FeatureRule>;
export const defaultSettings = (): AiSettings => ({ plan: "trial", hardStop: true, monthlyCap: null, features: defaultFeatures(), sageDailyPerPerson: null, botLimits: {}, autoTopUp: false, autoTopUpPack: "small", alertEmails: true });
export const allowanceFor = (plan: PlanKey) => plans[plan]?.credits ?? plans.trial.credits;

export interface GateFacts { monthUsed: number; featureUsed: number; personToday?: number; botMonth?: number; topUpsLeft: number; /** The plan's credits this month, when billing sets it. */ allowance?: number }
export type GateReason = "feature_off" | "feature_limit" | "person_limit" | "bot_limit" | "monthly_cap" | "used_up";
export type GateResult = { ok: true } | { ok: false; reason: GateReason; message: string };
const label = (feature: AiFeature) => aiFeatures[feature].label;

export function decide(settings: AiSettings, feature: AiFeature, facts: GateFacts, who: { person?: boolean; botId?: string } = {}): GateResult {
  const rule = settings.features[feature] ?? { on: true, limit: null };
  if (!rule.on) return { ok: false, reason: "feature_off", message: `AI for ${label(feature).toLowerCase()} is switched off in Settings › AI credits.` };
  if (rule.limit !== null && facts.featureUsed >= rule.limit) return { ok: false, reason: "feature_limit", message: `${label(feature)} has used its ${rule.limit.toLocaleString("en-AU")} AI credits for this month.` };
  if (who.person && feature === "sage" && settings.sageDailyPerPerson !== null && (facts.personToday ?? 0) >= settings.sageDailyPerPerson) return { ok: false, reason: "person_limit", message: "You have used today's AI credits for Sage. It will be back tomorrow." };
  const botLimit = who.botId ? settings.botLimits[who.botId] : undefined;
  if (botLimit !== undefined && (facts.botMonth ?? 0) >= botLimit) return { ok: false, reason: "bot_limit", message: `This bot has used its ${botLimit.toLocaleString("en-AU")} AI credits for this month.` };
  if (settings.monthlyCap !== null && facts.monthUsed >= settings.monthlyCap) return { ok: false, reason: "monthly_cap", message: "Your business has reached the monthly limit it set for AI credits." };
  const left = Math.max(0, (facts.allowance ?? allowanceFor(settings.plan)) - facts.monthUsed) + facts.topUpsLeft;
  if (settings.hardStop && left <= 0) return { ok: false, reason: "used_up", message: "Your AI credits for this month are used up. AI features are paused until they reset, or until more credits are added." };
  return { ok: true };
}

// ---- Alerts

/** The thresholds (75, 90, 100) the month has passed, given what was used before and after a call. */
export function crossedThresholds(before: number, after: number, allowance: number, thresholds: readonly number[]): number[] {
  if (allowance <= 0) return [];
  return thresholds.filter((threshold) => (after / allowance) * 100 >= threshold && (before / allowance) * 100 < threshold);
}
export const reachedThresholds = (used: number, allowance: number, thresholds: readonly number[]) => (allowance <= 0 ? [] : thresholds.filter((threshold) => (used / allowance) * 100 >= threshold));

// ---- Forecast

export interface BotForEstimate { id: string; kind: string; schedule: string; enabled: boolean; name?: string }
export interface BotHistory { credits: number; runs: number }
/** A bot's likely credits per run: measured once it has a few runs that used AI, the default for its kind until then. */
export function perRun(bot: BotForEstimate, history?: BotHistory) {
  if (history && history.runs >= measuredAfterRuns) return { credits: round2(history.credits / history.runs), measured: true };
  return { credits: defaultCreditsPerRun[bot.kind] ?? defaultCreditsPerRun.custom!, measured: false };
}
export const botMonthly = (bot: BotForEstimate, history?: BotHistory) => round2(perRun(bot, history).credits * (runsPerMonth[bot.schedule] ?? 0));

export interface ForecastInput {
  now: Date; month: UsageMonth; monthUsed: number; allowance: number; topUpsLeft: number;
  /** Credits used outside bots over the last `windowDays` days. */
  recentNonBot: number; windowDays: number;
  bots: BotForEstimate[]; history: Record<string, BotHistory>;
}
export interface Forecast { projected: number; perDay: number; botsPerMonth: number; runsOutOn?: string; withinPlan: boolean; bots: Array<{ id: string; perRun: number; measured: boolean; perMonth: number }> }
/**
 * What the month will likely come to: what is used so far, plus the recent pace of everything that is not a bot for
 * the days left, plus each switched-on bot's runs still to come. If that passes what is available, the day it runs out.
 */
export function forecast(input: ForecastInput): Forecast {
  const window = Math.max(1, input.windowDays);
  const otherPerDay = input.recentNonBot / window;
  const bots = input.bots.map((bot) => { const estimate = perRun(bot, input.history[bot.id]); return { id: bot.id, perRun: estimate.credits, measured: estimate.measured, perMonth: bot.enabled ? round2(estimate.credits * (runsPerMonth[bot.schedule] ?? 0)) : 0 }; });
  const botsPerMonth = round2(bots.reduce((sum, bot) => sum + bot.perMonth, 0));
  const botsPerDay = botsPerMonth / Math.max(1, input.month.days);
  const perDay = otherPerDay + botsPerDay;
  const projected = round2(input.monthUsed + perDay * input.month.remainingDays);
  const available = Math.max(0, input.allowance - input.monthUsed) + input.topUpsLeft;
  let runsOutOn: string | undefined;
  if (perDay > 0 && projected > input.monthUsed + available) {
    const daysLeft = available / perDay;
    runsOutOn = new Date(input.now.getTime() + daysLeft * 86_400_000).toISOString();
  }
  return { projected, perDay: round2(perDay), botsPerMonth, runsOutOn, withinPlan: projected <= input.allowance, bots };
}
