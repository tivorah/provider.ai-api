/**
 * Billing for each business: where it stands (trial, paid, payment failed or lapsed), choosing or changing a plan,
 * Stripe's pages for cards and invoices, Stripe's webhooks, keeping the number of staff billed for up to date, and
 * reminders before the trial ends.
 */
import { randomUUID } from "node:crypto";
import { paymentFailedEmail, trialEndingEmail } from "../email/messages.js";
import { webUrl, type EmailMessage, type EmailOutcome } from "../email/send.js";
import { stripeConfigured } from "../ai-usage/stripe.js";
import type { OrganisationMember } from "../domain.js";
import { billingPlans, minimumStaff, planKeys, trialCredits, trialDays, trialReminderDays, unitPrice, yearlyMonths, type BillingInterval, type PlanKey } from "./config.js";
import { billableStaff, planCredits, standing, type Standing, type Subscription } from "./logic.js";
import type { BillingStore } from "./store.js";
import { changeSubscription, createSubscriptionCheckout, portalSession, priceId, readSubscription, retrieveSubscription, setQuantity, type StripeSubscription } from "./stripe.js";

export interface BillingDependencies {
  store: BillingStore;
  members(organisationId: string): Promise<OrganisationMember[]>;
  send(message: EmailMessage): Promise<EmailOutcome>;
  audit(entry: { organisationId: string; actorUserId?: string; action: string; metadata: Record<string, unknown> }): Promise<void>;
  log: { info(details: object, text: string): void; warn(details: object, text: string): void; error(details: object, text: string): void };
  now?: () => Date;
}
export class BillingRefusal extends Error { constructor(readonly code: string, message: string, readonly status = 409) { super(message); } }
/** Without Stripe keys, outside production, choosing a plan takes effect at once so the flow can be tried. */
export const billingMode = () => (stripeConfigured() ? "stripe" as const : process.env.NODE_ENV === "production" ? "off" as const : "test" as const);
const isTest = (subscription?: Subscription) => Boolean(subscription?.stripeSubscriptionId?.startsWith("test_"));
const CACHE_MS = 30_000;

export function createBillingService(deps: BillingDependencies) {
  const { store } = deps;
  const now = () => deps.now?.() ?? new Date();
  const cache = new Map<string, { at: number; value: { subscription: Subscription; standing: Standing } }>();
  const forget = (organisationId: string) => cache.delete(organisationId);
  const owners = async (organisationId: string) => (await deps.members(organisationId)).filter((member) => member.role === "owner" && member.status === "active").map((member) => member.email);

  /** Where a business stands, cached briefly: every request in the workspace asks. Undefined before the update is applied. */
  async function current(organisationId: string) {
    const hit = cache.get(organisationId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;
    if (!(await store.ready())) return undefined;
    const subscription = await store.get(organisationId);
    if (!subscription) return undefined;
    const value = { subscription, standing: standing(subscription, now()) };
    cache.set(organisationId, { at: Date.now(), value });
    return value;
  }

  /** The AI credits the plan gives this month, or undefined to fall back to the AI settings' own plan. */
  async function credits(organisationId: string): Promise<{ credits: number; name: string } | undefined> {
    const found = await current(organisationId);
    if (!found) return undefined;
    const seats = found.standing.state === "trial" || found.standing.state === "lapsed" ? 0 : await store.seats(organisationId);
    const name = found.standing.state === "trial" ? "Free trial" : found.standing.state === "lapsed" ? "No plan" : billingPlans[found.standing.plan!].name;
    // A plan chosen early still has the trial's credits until the trial ends.
    const inTrial = new Date(found.subscription.trialEndsAt).getTime() > now().getTime();
    return { credits: inTrial ? Math.max(trialCredits, planCredits(found.standing, seats)) : planCredits(found.standing, seats), name };
  }

  async function overview(organisationId: string) {
    const found = await current(organisationId);
    if (!found) return undefined;
    const { subscription, standing: where } = found;
    const seats = await store.seats(organisationId);
    const billed = billableStaff(seats);
    const plan = where.plan ?? subscription.plan;
    return {
      state: where.state, mode: billingMode(),
      trial: { endsAt: where.trialEndsAt, daysLeft: where.trialDaysLeft, days: trialDays },
      plan: where.plan ? { key: where.plan, name: billingPlans[where.plan].name, interval: subscription.interval } : undefined,
      seats, billedSeats: billed, minimumStaff,
      // What the next bill comes to at today's staff count.
      total: where.plan ? billed * unitPrice(plan, subscription.interval) : undefined,
      renewsAt: subscription.currentPeriodEnd, cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
      aiCredits: (await credits(organisationId))?.credits ?? planCredits(where, seats),
      canManageCard: Boolean(subscription.stripeCustomerId) && !isTest(subscription),
      plans: planKeys.map((key) => ({ key, name: billingPlans[key].name, monthly: billingPlans[key].monthly, yearly: unitPrice(key, "year"), creditsPerStaff: billingPlans[key].creditsPerStaff })),
      yearlyMonths,
    };
  }

  /** Saves what Stripe says about a subscription. */
  async function adopt(stripe: StripeSubscription, organisationId?: string) {
    const read = readSubscription(stripe);
    const target = organisationId ?? read.organisationId ?? (await store.bySubscriptionId(read.subscriptionId))?.organisationId;
    if (!target) return "unknown_business";
    const before = await store.get(target);
    // A business has one subscription. An older one Stripe still reports on is not allowed to overwrite a newer one.
    if (before?.stripeSubscriptionId && before.stripeSubscriptionId !== read.subscriptionId && ["active", "trialing", "past_due"].includes(before.status) && read.status === "canceled") return "ignored_old";
    await store.saveStripe(target, { plan: read.plan, interval: read.interval, status: read.status, customerId: read.customerId, subscriptionId: read.subscriptionId, itemId: read.itemId, currentPeriodEnd: read.currentPeriodEnd, cancelAtPeriodEnd: read.cancelAtPeriodEnd, quantity: read.quantity });
    forget(target);
    return `saved_${read.status}`;
  }

  /** Choose a plan (Stripe Checkout) or change it (straight away, the difference charged or credited). */
  async function choose(organisationId: string, plan: PlanKey, interval: BillingInterval, who: { userId: string; email: string }): Promise<{ url?: string; changed?: boolean }> {
    const found = await current(organisationId);
    if (!found) throw new BillingRefusal("BILLING_UNAVAILABLE", "Billing needs a database update.", 503);
    const { subscription } = found;
    const seats = billableStaff(await store.seats(organisationId));
    const mode = billingMode();
    if (mode === "off") throw new BillingRefusal("BILLING_OFF", "Payments aren't switched on yet.", 503);
    const live = subscription.stripeSubscriptionId && ["active", "trialing", "past_due"].includes(subscription.status);
    if (live && subscription.plan === plan && subscription.interval === interval && !subscription.cancelAtPeriodEnd) throw new BillingRefusal("SAME_PLAN", `You're already on ${billingPlans[plan].name}, paid ${interval === "year" ? "yearly" : "monthly"}.`);
    const audit = (action: string) => deps.audit({ organisationId, actorUserId: who.userId, action, metadata: { plan, interval, seats } });

    if (mode === "test" || (live && isTest(subscription))) {
      await store.saveStripe(organisationId, { plan, interval, status: "active", customerId: subscription.stripeCustomerId ?? `test_${randomUUID()}`, subscriptionId: subscription.stripeSubscriptionId ?? `test_${randomUUID()}`, itemId: "test_item", cancelAtPeriodEnd: false, quantity: seats,
        currentPeriodEnd: new Date(Math.max(now().getTime(), new Date(subscription.trialEndsAt).getTime()) + (interval === "year" ? 365 : 30) * 86_400_000).toISOString() });
      forget(organisationId);
      await audit(live ? "billing.plan_changed" : "billing.plan_chosen");
      return { changed: true };
    }
    const price = await priceId(plan, interval);
    if (live) {
      const updated = await changeSubscription({ subscriptionId: subscription.stripeSubscriptionId!, itemId: subscription.stripeItemId!, price, quantity: seats, plan, interval });
      await adopt(updated, organisationId);
      await audit("billing.plan_changed");
      return { changed: true };
    }
    const session = await createSubscriptionCheckout({ organisationId, plan, interval, quantity: seats, price, customerId: subscription.stripeCustomerId, email: who.email, userId: who.userId,
      trialEnd: new Date(subscription.trialEndsAt), successUrl: webUrl("/#/settings?tab=billing&billing=done"), cancelUrl: webUrl("/#/settings?tab=billing") });
    await audit("billing.checkout_started");
    return { url: session.url };
  }

  async function portal(organisationId: string) {
    const found = await current(organisationId);
    if (!found?.subscription.stripeCustomerId || isTest(found.subscription) || billingMode() !== "stripe") throw new BillingRefusal("NO_CUSTOMER", "Choose a plan first. Card and invoice details appear here once you have one.");
    return { url: (await portalSession(found.subscription.stripeCustomerId, webUrl("/#/settings?tab=billing"))).url };
  }

  /** Stripe's webhook. Returns undefined for anything that isn't about subscriptions, so the AI credits handler can take it. */
  async function webhook(event: { type: string; data: { object: Record<string, unknown> } }): Promise<string | undefined> {
    if (!(await store.ready())) return undefined;
    const object = event.data.object;
    if (event.type === "checkout.session.completed") {
      if ((object.metadata as Record<string, string> | undefined)?.kind !== "subscription" || typeof object.subscription !== "string") return undefined;
      const outcome = await adopt(await retrieveSubscription(object.subscription), (object.metadata as Record<string, string>).organisation_id);
      await deps.audit({ organisationId: (object.metadata as Record<string, string>).organisation_id!, actorUserId: (object.metadata as Record<string, string>).chosen_by, action: "billing.plan_chosen", metadata: { subscription: object.subscription } }).catch(() => undefined);
      return outcome;
    }
    if (event.type.startsWith("customer.subscription.")) {
      // Fetched again rather than trusted from the event, so events arriving out of order still leave the latest state.
      const id = object.id as string;
      return adopt(event.type === "customer.subscription.deleted" ? object as unknown as StripeSubscription : await retrieveSubscription(id));
    }
    if (event.type === "invoice.payment_failed") {
      const parent = object.parent as { subscription_details?: { subscription?: string } } | undefined;
      const subscriptionId = (parent?.subscription_details?.subscription ?? object.subscription) as string | undefined;
      const found = subscriptionId ? await store.bySubscriptionId(subscriptionId) : undefined;
      if (!found) return undefined;
      const to = await owners(found.organisationId);
      if (to.length) await deps.send(paymentFailedEmail({ to, organisation: await store.organisationName(found.organisationId) }));
      return "payment_failed_emailed";
    }
    return undefined;
  }

  /** Keeps Stripe's quantity at the business's staff count (at least the minimum). Part-periods are charged or credited. */
  async function syncSeats(organisationId: string) {
    const found = await current(organisationId);
    if (!found) return;
    const { subscription } = found;
    const seats = await store.seats(organisationId);
    const billed = billableStaff(seats);
    if (!subscription.stripeSubscriptionId || !["active", "trialing", "past_due"].includes(subscription.status) || subscription.seats === billed) return;
    if (!isTest(subscription) && subscription.stripeItemId && billingMode() === "stripe") await setQuantity(subscription.stripeItemId, billed);
    await store.setSeats(organisationId, billed);
    forget(organisationId);
    deps.log.info({ organisationId, from: subscription.seats, to: billed }, "billing seats updated");
  }

  /** Hourly: staff counts to Stripe, and trial reminders (7 days, 1 day, and the day it ends). */
  async function tick() {
    if (!(await store.ready())) return;
    for (const subscription of await store.paying()) await syncSeats(subscription.organisationId).catch((error) => deps.log.warn({ organisationId: subscription.organisationId, reason: (error as Error).message?.slice(0, 160) }, "billing seat sync failed"));
    for (const subscription of await store.trialsEnding(Math.max(...trialReminderDays) + 1)) {
      const where = standing(subscription, now());
      // The smallest reminder day the trial has reached: 7, then 1, then 0 once it has ended.
      const mark = where.state === "lapsed" ? 0 : [...trialReminderDays].sort((a, b) => a - b).find((days) => where.trialDaysLeft <= days);
      if (mark === undefined || !(await store.claimReminder(subscription.organisationId, mark))) continue;
      const to = await owners(subscription.organisationId);
      if (to.length) await deps.send(trialEndingEmail({ to, organisation: await store.organisationName(subscription.organisationId), daysLeft: mark === 0 ? 0 : where.trialDaysLeft }));
      forget(subscription.organisationId);
    }
  }

  return { current, credits, overview, choose, portal, webhook, syncSeats, tick, forget, store };
}
export type BillingService = ReturnType<typeof createBillingService>;
