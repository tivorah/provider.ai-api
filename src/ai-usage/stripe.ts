/**
 * Payments for AI credits through Stripe, over its plain HTTPS API (no extra package). Switched on by
 * STRIPE_SECRET_KEY; credits are only ever added from a webhook whose signature checks out with STRIPE_WEBHOOK_SECRET.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const stripeConfigured = () => Boolean(process.env.STRIPE_SECRET_KEY?.trim() && process.env.STRIPE_WEBHOOK_SECRET?.trim());

/** Stripe's form encoding, including nested keys: { a: { b: 1 } } becomes a[b]=1. */
export function formEncode(value: Record<string, unknown>, prefix = ""): string {
  const parts: string[] = [];
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined || entry === null) continue;
    const name = prefix ? `${prefix}[${key}]` : key;
    if (typeof entry === "object") parts.push(formEncode(entry as Record<string, unknown>, name));
    else parts.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(entry))}`);
  }
  return parts.filter(Boolean).join("&");
}

export class StripeError extends Error { constructor(readonly status: number, message: string, readonly code?: string) { super(message); } }

/** Pinned so a change to the account's default API version in the dashboard can never change what these calls do. */
export const STRIPE_API_VERSION = "2026-09-30.endive";
/** Tags our Checkout pages in the Stripe dashboard so this flow can be told apart from others later. */
const CHECKOUT_TAG = "provider-ai-credits-qhzwmtbk";

export async function stripeCall<T>(method: "GET" | "POST", path: string, body?: Record<string, unknown>, idempotencyKey?: string): Promise<T> {
  const response = await fetch(`https://api.stripe.com/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${process.env.STRIPE_SECRET_KEY!.trim()}`, "stripe-version": STRIPE_API_VERSION, ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}), ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
    body: body ? formEncode(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const json = await response.json().catch(() => ({})) as { error?: { message?: string; code?: string } } & T;
  if (!response.ok) throw new StripeError(response.status, json.error?.message ?? `Stripe answered ${response.status}`, json.error?.code);
  return json;
}

export interface CheckoutInput { organisationId: string; pack: string; credits: number; priceAud: number; userId: string; email?: string; customerId?: string; successUrl: string; cancelUrl: string }
/** A Stripe Checkout page for one pack. The card is saved for automatic top-ups when the buyer agrees on that page. */
export function createCheckout(input: CheckoutInput) {
  return stripeCall<{ id: string; url: string }>("POST", "/checkout/sessions", {
    mode: "payment", integration_identifier: CHECKOUT_TAG, success_url: input.successUrl, cancel_url: input.cancelUrl, client_reference_id: input.organisationId,
    ...(input.customerId ? { customer: input.customerId } : { customer_creation: "always", customer_email: input.email }),
    line_items: { 0: { quantity: 1, price_data: { currency: "aud", unit_amount: Math.round(input.priceAud * 100), tax_behavior: "inclusive", product_data: { name: `${input.credits.toLocaleString("en-AU")} AI credits`, description: "Used after your plan's monthly credits. Valid for 12 months." } } } },
    metadata: { organisation_id: input.organisationId, pack: input.pack, purchased_by: input.userId, kind: "ai_credits" },
    payment_intent_data: { setup_future_usage: "off_session", metadata: { organisation_id: input.organisationId, pack: input.pack, kind: "ai_credits", source: "checkout" } },
  });
}
/** Charges the saved card for an automatic top-up. Credits arrive with the payment_intent.succeeded webhook. */
export function chargeSavedCard(input: { organisationId: string; pack: string; priceAud: number; customerId: string; paymentMethodId: string; key: string }) {
  return stripeCall<{ id: string; status: string }>("POST", "/payment_intents", {
    amount: Math.round(input.priceAud * 100), currency: "aud", customer: input.customerId, payment_method: input.paymentMethodId, off_session: "true", confirm: "true",
    description: "Automatic AI credits top-up", metadata: { organisation_id: input.organisationId, pack: input.pack, kind: "ai_credits", source: "auto" },
  }, input.key);
}
export const retrievePaymentIntent = (id: string) => stripeCall<{ id: string; payment_method?: string; customer?: string }>("GET", `/payment_intents/${encodeURIComponent(id)}`);

/**
 * Checks a webhook's Stripe-Signature header: "t=<time>,v1=<hex>" where v1 is HMAC-SHA256 of "<time>.<raw body>".
 * Rejects anything older than `toleranceSeconds`, so a captured webhook cannot be replayed later.
 */
export function verifyStripeSignature(rawBody: string, header: string | undefined, secret: string, now = Date.now(), toleranceSeconds = 300): boolean {
  if (!header || !secret) return false;
  const pieces = header.split(",").map((piece) => piece.trim().split("=") as [string, string]);
  const timestamp = Number(pieces.find(([key]) => key === "t")?.[1]);
  const signatures = pieces.filter(([key]) => key === "v1").map(([, value]) => value);
  if (!Number.isFinite(timestamp) || !signatures.length) return false;
  if (Math.abs(now / 1000 - timestamp) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest();
  return signatures.some((signature) => {
    if (!/^[0-9a-f]+$/i.test(signature)) return false;
    const given = Buffer.from(signature, "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
/** A valid header for a body, as Stripe would send it (tests and local webhook trials). */
export const signStripePayload = (rawBody: string, secret: string, at = Math.floor(Date.now() / 1000)) => `t=${at},v1=${createHmac("sha256", secret).update(`${at}.${rawBody}`).digest("hex")}`;
