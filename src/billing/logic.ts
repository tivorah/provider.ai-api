/** The rules behind plans, free of I/O: where a business stands, its AI allowance, and what a plan lets it change. */
import { billingPlans, customBotLimit, minimumStaff, starterBots, trialCredits, type BillingInterval, type PlanKey } from "./config.js";

export type StripeStatus = "none" | "trialing" | "active" | "past_due" | "canceled" | "incomplete" | "unpaid" | "paused";
export interface Subscription {
  organisationId: string; plan: PlanKey; interval: BillingInterval; status: StripeStatus; trialEndsAt: string;
  currentPeriodEnd?: string; cancelAtPeriodEnd: boolean; stripeCustomerId?: string; stripeSubscriptionId?: string; stripeItemId?: string;
  seats: number; reminded: number[];
}
/**
 * trial: the free 30 days, with everything on. active: a plan is paid for (Stripe may still be in its own trial until
 * our trial date, when the first charge happens). past_due: a payment failed; everything keeps working while Stripe
 * retries. lapsed: the trial is over and there is no plan: records stay readable, new work can't be added.
 */
export type StandingState = "trial" | "active" | "past_due" | "lapsed";
export interface Standing { state: StandingState; plan?: PlanKey; trialEndsAt: string; trialDaysLeft: number }

const DAY = 86_400_000;
export function standing(subscription: Subscription, now = new Date()): Standing {
  const trialLeftMs = new Date(subscription.trialEndsAt).getTime() - now.getTime();
  const trialDaysLeft = Math.max(0, Math.ceil(trialLeftMs / DAY));
  const base = { trialEndsAt: subscription.trialEndsAt, trialDaysLeft };
  if (subscription.stripeSubscriptionId && (subscription.status === "active" || subscription.status === "trialing")) return { ...base, state: "active", plan: subscription.plan };
  if (subscription.stripeSubscriptionId && subscription.status === "past_due") return { ...base, state: "past_due", plan: subscription.plan };
  if (trialLeftMs > 0) return { ...base, state: "trial" };
  return { ...base, state: "lapsed" };
}
/** The plan whose features apply: everything during the trial, nothing extra once lapsed. */
export const featurePlan = (current: Standing): PlanKey | undefined => (current.state === "trial" ? "scale" : current.state === "lapsed" ? undefined : current.plan);
export const billableStaff = (seats: number) => Math.max(seats, minimumStaff);

/** AI credits the plan gives this month. */
export function planCredits(current: Standing, seats: number): number {
  if (current.state === "trial") return trialCredits;
  if (current.state === "lapsed" || !current.plan) return 0;
  return billableStaff(seats) * billingPlans[current.plan].creditsPerStaff;
}

export interface Refusal { status: 402; code: "SUBSCRIPTION_REQUIRED" | "PLAN_UPGRADE_NEEDED"; message: string; needs?: PlanKey }
const needs = (plan: PlanKey, what: string): Refusal => ({ status: 402, code: "PLAN_UPGRADE_NEEDED", needs: plan, message: `To ${what}, move to the ${billingPlans[plan].name} plan. An owner can change plans in Settings › Billing.` });
const rank = (plan?: PlanKey) => (plan ? billingPlans[plan].rank : 0);

/**
 * Writes a lapsed business can still make: signing in, its own account, billing, and finishing care already booked
 * (clocking in and out, shift notes, incidents), plus switching people off so the bill shrinks.
 */
const lapsedAllowed = [
  /^\/auth\//, /^\/me\//, /^\/billing\//, /^\/public\//, /^\/client-errors$/, /^\/notifications\//, /^\/workers\//,
  /^\/incidents/, /^\/shift-notes\//, /^\/shifts\/:shiftId\/(notes|draft-note|transcribe|clock-in|clock-out|:action)$/,
  /^\/access\/members\//, /^\/access\/invitations\/:id$/, /^\/employees\/:id\/app-access/, /^\/dashboard\/layout$/, /^\/security/, /^\/access-code\//,
];
/** Features above Starter, by route, for changes (reading what is already there is never blocked). */
const writeRules: Array<[RegExp, PlanKey, string]> = [
  [/^\/schedules/, "growth", "use repeating schedules"],
  [/^\/(jobs|candidates)/, "growth", "use recruitment"],
  [/^\/mail\//, "growth", "use email inside the workspace"],
  [/^\/integrations\/(?!requests$)/, "growth", "connect Xero or import spreadsheets"],
  [/^\/shifts\/:shiftId\/claims$/, "growth", "claim travel and expenses"],
  [/^\/access\/roles/, "scale", "make custom roles"],
  [/^\/auth\/workspaces$/, "scale", "run several businesses under one sign-in"],
];
const readRules: Array<[RegExp, PlanKey, string]> = [[/^\/analytics/, "scale", "see analytics"]];

/** Whether a request may go ahead under the business's plan. `route` is the route pattern, without /v1. */
export function gate(method: string, route: string, current: Standing): Refusal | undefined {
  const write = !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase());
  if (route === "/auth/workspaces/switch") return undefined;
  if (write && current.state === "lapsed") {
    if (lapsedAllowed.some((pattern) => pattern.test(route))) return undefined;
    return { status: 402, code: "SUBSCRIPTION_REQUIRED", message: "Your free trial has ended. Your records are all still here, but new work can't be added until an owner chooses a plan in Settings › Billing." };
  }
  const plan = featurePlan(current);
  if (!plan) return undefined; // lapsed and allowed above: finishing booked care is never held back by plan features
  for (const [pattern, required, what] of write ? writeRules : readRules) if (pattern.test(route) && rank(plan) < rank(required)) return needs(required, what);
  return undefined;
}

/** Whether a bot may be switched on (or run) under the plan. `customCount` counts custom bots other than this one. */
export function botAllowed(current: Standing, bot: { kind: string }, customCount = 0): Refusal | undefined {
  const plan = featurePlan(current);
  if (!plan) return { status: 402, code: "SUBSCRIPTION_REQUIRED", message: "Your free trial has ended, so bots are paused until an owner chooses a plan in Settings › Billing." };
  if (bot.kind === "custom") {
    const limit = customBotLimit[plan];
    if (customCount >= limit) return limit === 0 ? needs("growth", "make bots of your own") : needs("scale", `have more than ${limit} bots of your own`);
    return undefined;
  }
  if (plan === "starter" && !starterBots.includes(bot.kind)) return needs("growth", "switch on this bot");
  return undefined;
}
