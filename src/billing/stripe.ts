/**
 * Subscriptions through Stripe, over the same plain HTTPS helper as AI credits. Each plan and billing period is one
 * Stripe price, found by its lookup key and made the first time it is needed, so a new Stripe account needs no setup
 * beyond its keys. The quantity is the number of staff billed for.
 */
import { stripeCall } from "../ai-usage/stripe.js";
import { billingPlans, unitPrice, type BillingInterval, type PlanKey } from "./config.js";

/** Bump the version when a price changes: Stripe prices can't be edited, so a new price is made under the new key. */
export const lookupKey = (plan: PlanKey, interval: BillingInterval) => `vivaworkbench_${plan}_${interval}_v1`;
const known = new Map<string, string>();
/** Stripe's tax code for business software as a service; the account needs one on every product it sells. */
export const SAAS_TAX_CODE = "txcd_10103001";

export async function priceId(plan: PlanKey, interval: BillingInterval): Promise<string> {
  const key = lookupKey(plan, interval);
  const cached = known.get(key);
  if (cached) return cached;
  const found = await stripeCall<{ data: Array<{ id: string; product: { id: string; tax_code?: string | { id: string } | null } }> }>("GET", `/prices?active=true&limit=1&lookup_keys[]=${encodeURIComponent(key)}&expand[]=data.product`);
  let id = found.data[0]?.id;
  const product = found.data[0]?.product;
  if (product && !product.tax_code) await stripeCall("POST", `/products/${encodeURIComponent(product.id)}`, { tax_code: SAAS_TAX_CODE });
  if (!id) {
    const created = await stripeCall<{ id: string }>("POST", "/prices", {
      currency: "aud", unit_amount: Math.round(unitPrice(plan, interval) * 100), tax_behavior: "inclusive", lookup_key: key,
      recurring: { interval }, product_data: { name: `VivaWorkbench ${billingPlans[plan].name}${interval === "year" ? " (yearly)" : ""}`, unit_label: "staff member", tax_code: SAAS_TAX_CODE },
      metadata: { plan, interval },
    }, `price-${key}`);
    id = created.id;
  }
  known.set(key, id);
  return id;
}

export interface StripeSubscription {
  id: string; status: string; customer: string; cancel_at_period_end: boolean; trial_end?: number | null; current_period_end?: number;
  metadata?: Record<string, string>;
  items: { data: Array<{ id: string; quantity?: number; current_period_end?: number; price: { id: string; lookup_key?: string | null; metadata?: Record<string, string>; recurring?: { interval?: string } } }> };
}

export function createSubscriptionCheckout(input: { organisationId: string; plan: PlanKey; interval: BillingInterval; quantity: number; price: string; customerId?: string; email?: string; trialEnd?: Date; successUrl: string; cancelUrl: string; userId: string }) {
  // Stripe wants a trial to end at least two days ahead; closer than that, the first charge is simply today.
  const trialEnd = input.trialEnd && input.trialEnd.getTime() - Date.now() > 2 * 86_400_000 + 60_000 ? Math.floor(input.trialEnd.getTime() / 1000) : undefined;
  return stripeCall<{ id: string; url: string }>("POST", "/checkout/sessions", {
    mode: "subscription", success_url: input.successUrl, cancel_url: input.cancelUrl, client_reference_id: input.organisationId, allow_promotion_codes: "true",
    ...(input.customerId ? { customer: input.customerId } : { customer_email: input.email }),
    line_items: { 0: { price: input.price, quantity: input.quantity } },
    metadata: { kind: "subscription", organisation_id: input.organisationId, chosen_by: input.userId },
    subscription_data: { metadata: { organisation_id: input.organisationId, plan: input.plan, interval: input.interval }, ...(trialEnd ? { trial_end: trialEnd } : {}) },
  });
}
export const retrieveSubscription = (id: string) => stripeCall<StripeSubscription>("GET", `/subscriptions/${encodeURIComponent(id)}`);
/** Changes plan or billing period. Stripe works out the difference for the rest of the period. */
export const changeSubscription = (input: { subscriptionId: string; itemId: string; price: string; quantity: number; plan: PlanKey; interval: BillingInterval }) =>
  stripeCall<StripeSubscription>("POST", `/subscriptions/${encodeURIComponent(input.subscriptionId)}`, {
    items: { 0: { id: input.itemId, price: input.price, quantity: input.quantity } }, proration_behavior: "create_prorations", cancel_at_period_end: "false",
    metadata: { plan: input.plan, interval: input.interval },
  });
/** The number of staff billed for. A change part-way through a period is charged or credited for the days left. */
export const setQuantity = (itemId: string, quantity: number) =>
  stripeCall<{ id: string; quantity: number }>("POST", `/subscription_items/${encodeURIComponent(itemId)}`, { quantity, proration_behavior: "create_prorations" });
/** Stripe's own page for cards, invoices and cancelling. */
export const portalSession = (customerId: string, returnUrl: string) => stripeCall<{ url: string }>("POST", "/billing_portal/sessions", { customer: customerId, return_url: returnUrl });

/** What a Stripe subscription says, in our terms. */
export function readSubscription(subscription: StripeSubscription) {
  const item = subscription.items.data[0];
  const meta = { ...subscription.metadata, ...item?.price.metadata };
  const fromKey = item?.price.lookup_key?.match(/^vivaworkbench_(starter|growth|scale)_(month|year)_/);
  const plan = (fromKey?.[1] ?? meta.plan) as PlanKey | undefined;
  const interval = (fromKey?.[2] ?? item?.price.recurring?.interval ?? meta.interval) as BillingInterval | undefined;
  const periodEnd = item?.current_period_end ?? subscription.current_period_end;
  return {
    subscriptionId: subscription.id, customerId: subscription.customer, status: subscription.status, itemId: item?.id, quantity: item?.quantity ?? 0,
    plan: plan && plan in billingPlans ? plan : undefined, interval: interval === "year" ? "year" as const : "month" as const,
    currentPeriodEnd: periodEnd ? new Date(periodEnd * 1000).toISOString() : undefined, cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
    organisationId: subscription.metadata?.organisation_id,
  };
}
