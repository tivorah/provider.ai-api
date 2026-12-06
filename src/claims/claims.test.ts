import assert from "node:assert/strict";
import test from "node:test";
import { invoiceTotals } from "../finance/money.js";
import { describeClaim } from "../routes/shift-claims.js";
import { autoApprovable, billableByDefault, claimInvoiceLines, claimValue, defaultClaimSettings, needsReceipt, reimbursement, type BillableClaim, type ClaimSettings, type RateForBilling } from "./rules.js";

const rate = (id: string, unit: RateForBilling["unit"], amount: number, gstFree = true): RateForBilling => ({ id, code: `CODE-${id}`, name: id, unit, rate: amount, gstFree, active: true });
const rates = new Map([rate("abt", "km", 0.99), rate("travel", "km", 0.99), rate("time", "hour", 67.56), rate("exp", "each", 0, false)].map((item) => [item.id, item]));
const settings: ClaimSettings = { ...defaultClaimSettings, kmReimbursementRate: 0.88, participantKmRateId: "abt", travelKmRateId: "travel", travelTimeRateId: "time", expenseRateId: "exp", receiptRequiredOver: 10, autoApproveLimit: 40 };
const claim = (overrides: Partial<BillableClaim>): BillableClaim => ({ id: "c1", kind: "participant_km", quantity: 10, amount: 0, status: "approved", invoiced: false, serviceDate: "2026-11-20", billable: true, ...overrides });

test("claims: kilometres are rounded to the cent once, not per kilometre", () => {
  // 17.3 km at $0.99 is $17.127, which rounds to $17.13; adding up rounded single kilometres would give $17.10 + 0.30 × 0.99.
  assert.equal(claimValue({ kind: "participant_km", quantity: 17.3, amount: 0 }, { kmRate: 0.99 }), 17.13);
  assert.equal(claimValue({ kind: "travel_km", quantity: 0.5, amount: 0 }, { kmRate: 0.85 }), 0.43);
  assert.equal(claimValue({ kind: "travel_time", quantity: 25, amount: 0 }, { kmRate: null, hourlyRate: 36 }), 15.12); // 25 min is 0.42 h
  assert.equal(claimValue({ kind: "participant_km", quantity: 10, amount: 0 }, { kmRate: null }), undefined, "no per-km rate set: the value is unknown, not zero");
  assert.equal(claimValue({ kind: "expense", quantity: 1, amount: 12.5, category: "parking" }, { kmRate: null }), 12.5);
});

test("claims: a receipt is needed above the business's amount, and only for expenses", () => {
  assert.equal(needsReceipt({ kind: "expense", quantity: 1, amount: 10, category: "parking" }, settings), false, "exactly the limit needs none");
  assert.equal(needsReceipt({ kind: "expense", quantity: 1, amount: 10.01, category: "parking" }, settings), true);
  assert.equal(needsReceipt({ kind: "expense", quantity: 1, amount: 45, category: "activity", hasReceipt: true }, settings), false);
  assert.equal(needsReceipt({ kind: "participant_km", quantity: 400, amount: 0 }, settings), false);
});

test("claims: Tick never approves above the limit, without a limit, or without a needed receipt", () => {
  assert.deepEqual(autoApprovable({ kind: "expense", quantity: 1, amount: 8, category: "parking" }, settings), { ok: true });
  assert.equal(autoApprovable({ kind: "expense", quantity: 1, amount: 40.01, category: "activity", hasReceipt: true }, settings).ok, false);
  assert.match((autoApprovable({ kind: "expense", quantity: 1, amount: 40.01, category: "activity", hasReceipt: true }, settings) as { reason: string }).reason, /over \$40\.00/);
  assert.match((autoApprovable({ kind: "expense", quantity: 1, amount: 22, category: "meal" }, settings) as { reason: string }).reason, /receipt/);
  assert.equal(autoApprovable({ kind: "expense", quantity: 1, amount: 2, category: "parking" }, { ...settings, autoApproveLimit: 0 }).ok, false, "a limit of zero means always a person");
  assert.equal(autoApprovable({ kind: "participant_km", quantity: 20, amount: 0 }, settings).ok, true, "20 km × $0.88 = $17.60, within $40");
  assert.equal(autoApprovable({ kind: "participant_km", quantity: 60, amount: 0 }, settings).ok, false, "60 km × $0.88 = $52.80, over $40");
  assert.equal(autoApprovable({ kind: "participant_km", quantity: 5, amount: 0 }, { ...settings, kmReimbursementRate: null }).ok, false, "no per-km rate: needs a person");
  assert.equal(autoApprovable({ kind: "travel_time", quantity: 20, amount: 0 }, settings).ok, false, "no hourly rate known: needs a person");
});

test("claims: only approved, billable claims on no invoice are billed, each once, at the mapped support item", () => {
  const { lines, held } = claimInvoiceLines([
    claim({ id: "a", kind: "participant_km", quantity: 17.3 }),
    claim({ id: "b", kind: "travel_km", quantity: 8 }),
    claim({ id: "c", kind: "travel_time", quantity: 30 }),
    claim({ id: "d", kind: "expense", quantity: 1, amount: 24.5, category: "activity", note: "Cinema entry" }),
    claim({ id: "rejected", kind: "expense", quantity: 1, amount: 9, category: "activity", status: "rejected" }),
    claim({ id: "waiting", kind: "participant_km", quantity: 5, status: "pending" }),
    claim({ id: "already", kind: "participant_km", quantity: 5, invoiced: true }),
    claim({ id: "notbilled", kind: "expense", quantity: 1, amount: 6, category: "parking", billable: false }),
  ], settings, rates);
  assert.deepEqual(held, []);
  assert.deepEqual(lines.map((line) => line.claimId), ["a", "b", "c", "d"], "rejected, waiting, already invoiced and unbillable claims are left off");
  assert.deepEqual(lines.map((line) => line.lineTotal), [17.13, 7.92, 33.78, 24.5]);
  assert.equal(lines[0]!.code, "CODE-abt");
  assert.match(lines[0]!.description, /Activity-based transport · 17\.3 km/);
  assert.match(lines[2]!.description, /travel time · 30 min/);
  assert.equal(lines[3]!.description, "Activity entry or cost · Cinema entry");
});

test("claims: GST is added to a billed expense only when its support item is not GST-free and the business is registered", () => {
  const { lines } = claimInvoiceLines([claim({ id: "d", kind: "expense", quantity: 1, amount: 24.5, category: "activity" }), claim({ id: "a", kind: "participant_km", quantity: 10 })], settings, rates);
  assert.deepEqual(invoiceTotals(lines, true), { subtotal: 34.4, tax: 2.45, total: 36.85 });
  assert.deepEqual(invoiceTotals(lines, false), { subtotal: 34.4, tax: 0, total: 34.4 });
});

test("claims: a claim whose support item is not chosen is held back with the reason, and travel time falls back to the participant's hourly rate", () => {
  const bare: ClaimSettings = { ...settings, participantKmRateId: null, travelTimeRateId: null, expenseRateId: null };
  const { lines, held } = claimInvoiceLines([claim({ id: "a" }), claim({ id: "c", kind: "travel_time", quantity: 45 }), claim({ id: "d", kind: "expense", quantity: 1, amount: 5, category: "activity" })], bare, rates, rate("daily", "hour", 70.23));
  assert.deepEqual(held.map((item) => item.claimId), ["a", "d"]);
  assert.match(held[0]!.reason, /kilometres with the participant/);
  assert.deepEqual(lines.map((line) => [line.claimId, line.code, line.lineTotal]), [["c", "CODE-daily", 52.67]]); // 0.75 h × $70.23
});

test("claims: what the worker is paid back adds kilometres at the per-km rate and expenses at cost; travel time is wages", () => {
  const sum = reimbursement([
    { id: "a", kind: "participant_km", quantity: 17.3, amount: 0, status: "approved", paid: false },
    { id: "b", kind: "travel_km", quantity: 4.2, amount: 0, status: "approved", paid: false },
    { id: "c", kind: "travel_time", quantity: 25, amount: 0, status: "approved", paid: false },
    { id: "d", kind: "expense", quantity: 1, amount: 12.35, status: "approved", paid: false },
    { id: "e", kind: "expense", quantity: 1, amount: 0.1, status: "approved", paid: false },
    { id: "rejected", kind: "expense", quantity: 1, amount: 50, status: "rejected", paid: false },
    { id: "waiting", kind: "participant_km", quantity: 30, amount: 0, status: "pending", paid: false },
    { id: "paid", kind: "expense", quantity: 1, amount: 99, status: "approved", paid: true },
  ], 0.88);
  assert.ok(sum.ok);
  assert.equal(sum.km, 21.5);
  assert.equal(sum.kmAmount, 18.92);
  assert.equal(sum.expenses, 12.45, "cents are added exactly: 12.35 + 0.10");
  assert.equal(sum.total, 31.37);
  assert.equal(sum.travelMinutes, 25);
  assert.deepEqual(sum.claimIds, ["a", "b", "c", "d", "e"]);
  assert.equal(reimbursement([{ id: "a", kind: "participant_km", quantity: 3, amount: 0, status: "approved", paid: false }], null).ok, false, "kilometres cannot be paid before the rate is set");
  assert.equal(reimbursement([{ id: "d", kind: "expense", quantity: 1, amount: 3, status: "approved", paid: false }], null).ok, true, "expenses alone need no per-km rate");
});

test("claims: expenses are billed by default only for categories the business bills; kilometres always are", () => {
  assert.equal(billableByDefault({ kind: "expense", category: "activity" }, settings), true);
  assert.equal(billableByDefault({ kind: "expense", category: "parking" }, settings), false);
  assert.equal(billableByDefault({ kind: "participant_km" }, settings), true);
});

test("claims: the worker's email names what was claimed, never who the shift was with", () => {
  assert.equal(describeClaim({ kind: "expense", quantity: 1, amount: 12.5, category: "parking" }), "Parking, $12.50");
  assert.equal(describeClaim({ kind: "participant_km", quantity: 18, amount: 0 }), "18 km with the participant");
  assert.equal(describeClaim({ kind: "travel_time", quantity: 25, amount: 0 }), "25 minutes travelling between shifts");
});
