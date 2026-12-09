import assert from "node:assert/strict";
import test from "node:test";
import { unitPrice } from "./config.js";
import { botAllowed, featurePlan, gate, planCredits, standing, type Subscription } from "./logic.js";
import { readSubscription, type StripeSubscription } from "./stripe.js";

const now = new Date("2026-12-09T00:00:00Z");
const day = 86_400_000;
const subscription = (patch: Partial<Subscription> = {}): Subscription => ({
  organisationId: "org", plan: "growth", interval: "month", status: "none", trialEndsAt: new Date(now.getTime() + 10 * day).toISOString(),
  cancelAtPeriodEnd: false, seats: 0, reminded: [], ...patch,
});
const ended = { trialEndsAt: new Date(now.getTime() - day).toISOString() };
const paid = (plan: Subscription["plan"], status: Subscription["status"] = "active") => standing(subscription({ ...ended, plan, status, stripeSubscriptionId: "sub_1" }), now);

test("billing: trial, paid, failed payment and lapsed", () => {
  const trial = standing(subscription(), now);
  assert.equal(trial.state, "trial");
  assert.equal(trial.trialDaysLeft, 10);
  assert.equal(featurePlan(trial), "scale");
  assert.equal(standing(subscription(ended), now).state, "lapsed");
  assert.equal(paid("starter").state, "active");
  assert.equal(paid("starter", "trialing").plan, "starter");
  assert.equal(paid("growth", "past_due").state, "past_due");
  // A cancelled subscription after the trial leaves the business lapsed.
  assert.equal(paid("growth", "canceled").state, "lapsed");
});

test("billing: prices and AI credits per staff member, with a minimum of three", () => {
  assert.equal(unitPrice("growth", "month"), 15);
  assert.equal(unitPrice("growth", "year"), 150);
  assert.equal(unitPrice("scale", "year"), 240);
  assert.equal(planCredits(paid("growth"), 12), 1200);
  assert.equal(planCredits(paid("starter"), 1), 75);
  assert.equal(planCredits(standing(subscription(), now), 50), 3000);
  assert.equal(planCredits(standing(subscription(ended), now), 50), 0);
});

test("billing: a lapsed business can read and finish booked care, but not add work", () => {
  const lapsed = standing(subscription(ended), now);
  assert.equal(gate("GET", "/participants", lapsed), undefined);
  assert.equal(gate("POST", "/participants", lapsed)?.code, "SUBSCRIPTION_REQUIRED");
  assert.equal(gate("POST", "/shifts", lapsed)?.code, "SUBSCRIPTION_REQUIRED");
  for (const route of ["/shifts/:shiftId/:action", "/shifts/:shiftId/notes", "/incidents", "/incidents/:id/updates", "/shift-notes/:noteId", "/billing/choose", "/auth/logout", "/me/close-account", "/access/members/:userId/:action"]) {
    assert.equal(gate("POST", route, lapsed), undefined, route);
  }
});

test("billing: features above the plan answer with the plan they need", () => {
  assert.equal(gate("POST", "/schedules", paid("starter"))?.needs, "growth");
  assert.equal(gate("GET", "/schedules", paid("starter")), undefined);
  assert.equal(gate("POST", "/schedules", paid("growth")), undefined);
  assert.equal(gate("POST", "/jobs", paid("starter"))?.needs, "growth");
  assert.equal(gate("POST", "/integrations/requests", paid("starter")), undefined);
  assert.equal(gate("POST", "/integrations/:id/import", paid("starter"))?.needs, "growth");
  assert.equal(gate("POST", "/access/roles", paid("growth"))?.needs, "scale");
  assert.equal(gate("GET", "/analytics", paid("growth"))?.needs, "scale");
  assert.equal(gate("GET", "/analytics", paid("scale")), undefined);
  assert.equal(gate("POST", "/auth/workspaces", paid("growth"))?.needs, "scale");
  assert.equal(gate("POST", "/auth/workspaces/switch", paid("starter")), undefined);
  // The trial has everything.
  assert.equal(gate("POST", "/access/roles", standing(subscription(), now)), undefined);
});

test("billing: bots by plan", () => {
  assert.equal(botAllowed(paid("starter"), { kind: "shift_filler" }), undefined);
  assert.equal(botAllowed(paid("starter"), { kind: "invoice_run" })?.needs, "growth");
  assert.equal(botAllowed(paid("starter"), { kind: "custom" }, 0)?.needs, "growth");
  assert.equal(botAllowed(paid("growth"), { kind: "invoice_run" }), undefined);
  assert.equal(botAllowed(paid("growth"), { kind: "custom" }, 2), undefined);
  assert.equal(botAllowed(paid("growth"), { kind: "custom" }, 3)?.needs, "scale");
  assert.equal(botAllowed(paid("scale"), { kind: "custom" }, 10), undefined);
  assert.equal(botAllowed(standing(subscription(ended), now), { kind: "shift_filler" })?.code, "SUBSCRIPTION_REQUIRED");
});

test("billing: reads a Stripe subscription", () => {
  const stripe: StripeSubscription = {
    id: "sub_1", status: "trialing", customer: "cus_1", cancel_at_period_end: false, metadata: { organisation_id: "org" },
    items: { data: [{ id: "si_1", quantity: 7, current_period_end: 1_800_000_000, price: { id: "price_1", lookup_key: "vivaworkbench_scale_year_v1", recurring: { interval: "year" } } }] },
  };
  const read = readSubscription(stripe);
  assert.equal(read.plan, "scale");
  assert.equal(read.interval, "year");
  assert.equal(read.quantity, 7);
  assert.equal(read.itemId, "si_1");
  assert.equal(read.organisationId, "org");
  assert.equal(read.currentPeriodEnd, new Date(1_800_000_000_000).toISOString());
});
