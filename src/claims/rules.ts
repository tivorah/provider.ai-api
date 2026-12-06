/**
 * The rules for travel and expense claims, kept free of the database so they can be tested on their own:
 * what each claim is worth, when a receipt is needed, when Tick may approve one by itself, what goes on the
 * participant's invoice and what is paid back to the worker. All money is worked in whole cents.
 */
import { hoursFromMinutes, lineTotal } from "../finance/money.js";

export const claimKinds = ["participant_km", "travel_km", "travel_time", "expense"] as const;
export type ClaimKind = (typeof claimKinds)[number];
export const expenseCategories = ["parking", "tolls", "activity", "meal", "public_transport", "other"] as const;
export type ExpenseCategory = (typeof expenseCategories)[number];
export type ClaimStatus = "pending" | "approved" | "rejected";

export const categoryLabel: Record<ExpenseCategory, string> = { parking: "Parking", tolls: "Tolls", activity: "Activity entry or cost", meal: "Meal with the participant", public_transport: "Public transport", other: "Other" };
export const kindLabel: Record<ClaimKind, string> = { participant_km: "Kilometres with the participant", travel_km: "Kilometres between shifts", travel_time: "Travel time between shifts", expense: "Expense" };

export interface CategorySetting { on: boolean; bill: boolean }
export interface ClaimSettings {
  /** Dollars per km paid back to the worker. Not set until the business chooses one. */
  kmReimbursementRate: number | null;
  /** Whether workers are asked about travel between shifts (kilometres and time). */
  claimBetweenTravel: boolean;
  participantKmRateId: string | null; travelKmRateId: string | null; travelTimeRateId: string | null; expenseRateId: string | null;
  expenseCategories: Record<ExpenseCategory, CategorySetting>;
  /** A receipt is needed for an expense above this many dollars. */
  receiptRequiredOver: number;
  /** Tick may approve a claim worth this much or less by itself. Zero means it never does. */
  autoApproveLimit: number;
}
export const defaultCategories: Record<ExpenseCategory, CategorySetting> = { parking: { on: true, bill: false }, tolls: { on: true, bill: false }, activity: { on: true, bill: true }, meal: { on: true, bill: false }, public_transport: { on: true, bill: false }, other: { on: true, bill: false } };
export const defaultClaimSettings: ClaimSettings = { kmReimbursementRate: null, claimBetweenTravel: false, participantKmRateId: null, travelKmRateId: null, travelTimeRateId: null, expenseRateId: null, expenseCategories: defaultCategories, receiptRequiredOver: 10, autoApproveLimit: 0 };

export interface ClaimLike { kind: ClaimKind; quantity: number; amount: number; category?: ExpenseCategory | null; hasReceipt?: boolean; billable?: boolean }

const cents = (dollars: number) => Math.round(dollars * 100);
const toDollars = (amountInCents: number) => Math.round(amountInCents) / 100;
const round2 = (value: number) => Math.round(value * 100) / 100;

/** Whether this expense needs a receipt before it can be approved. */
export const needsReceipt = (claim: ClaimLike, settings: Pick<ClaimSettings, "receiptRequiredOver">) => claim.kind === "expense" && cents(claim.amount) > cents(settings.receiptRequiredOver) && !claim.hasReceipt;

/**
 * What a claim is worth to the worker in dollars, or undefined when it cannot be worked out yet (no per-km rate,
 * or no hourly rate for travel time).
 */
export function claimValue(claim: ClaimLike, rates: { kmRate: number | null; hourlyRate?: number | null }): number | undefined {
  if (claim.kind === "expense") return round2(claim.amount);
  if (claim.kind === "travel_time") return rates.hourlyRate && rates.hourlyRate > 0 ? lineTotal(hoursFromMinutes(claim.quantity), rates.hourlyRate) : undefined;
  return rates.kmRate !== null && rates.kmRate !== undefined ? lineTotal(claim.quantity, rates.kmRate) : undefined;
}

/**
 * Whether Tick may approve this claim without a person. Never when the business has not set a limit, never above
 * it, never without a receipt that is needed, and never when its value cannot be worked out.
 */
export function autoApprovable(claim: ClaimLike, settings: ClaimSettings, hourlyRate?: number | null): { ok: true } | { ok: false; reason: string } {
  if (!(settings.autoApproveLimit > 0)) return { ok: false, reason: "claims always need a person" };
  if (needsReceipt(claim, settings)) return { ok: false, reason: "a receipt is missing" };
  const value = claimValue(claim, { kmRate: settings.kmReimbursementRate, hourlyRate });
  if (value === undefined) return { ok: false, reason: claim.kind === "travel_time" ? "no hourly rate for travel time" : "no per-km rate set" };
  if (cents(value) > cents(settings.autoApproveLimit)) return { ok: false, reason: `a claim over $${settings.autoApproveLimit.toFixed(2)}` };
  return { ok: true };
}

/** Whether a new claim of this kind is billed to the participant by default. */
export const billableByDefault = (claim: Pick<ClaimLike, "kind" | "category">, settings: Pick<ClaimSettings, "expenseCategories">) =>
  claim.kind === "expense" ? Boolean(claim.category && settings.expenseCategories[claim.category]?.bill) : true;

export interface RateForBilling { id: string; code: string; name: string; unit: "hour" | "each" | "km"; rate: number; gstFree: boolean; active: boolean }
export interface BillableClaim extends ClaimLike { id: string; status: ClaimStatus; invoiced: boolean; serviceDate: string; note?: string }
export interface ClaimLine { claimId: string; code: string; description: string; serviceDate: string; quantity: number; unitAmount: number; lineTotal: number; gstFree: boolean }

/**
 * The invoice lines for a participant's claims. Only approved, billable claims that are not on an invoice yet.
 * Travel time uses the mapped travel rate, or the participant's own hourly rate when none is mapped (NDIS travel is
 * claimed under the support item that was delivered). Claims whose support item is not chosen are held back, with why.
 */
export function claimInvoiceLines(claims: BillableClaim[], settings: ClaimSettings, rates: Map<string, RateForBilling>, participantRate?: RateForBilling | null): { lines: ClaimLine[]; held: Array<{ claimId: string; reason: string }> } {
  const lines: ClaimLine[] = [];
  const held: Array<{ claimId: string; reason: string }> = [];
  const usable = (id: string | null) => { const rate = id ? rates.get(id) : undefined; return rate && rate.active && rate.rate >= 0 ? rate : undefined; };
  for (const claim of claims) {
    if (claim.status !== "approved" || claim.invoiced || claim.billable === false) continue;
    if (claim.kind === "expense") {
      const rate = usable(settings.expenseRateId);
      if (!rate) { held.push({ claimId: claim.id, reason: "Choose the support item that billed expenses go under" }); continue; }
      const label = claim.category ? categoryLabel[claim.category] : "Expense";
      lines.push({ claimId: claim.id, code: rate.code || "-", description: `${label}${claim.note ? ` · ${claim.note.slice(0, 80)}` : ""}`, serviceDate: claim.serviceDate, quantity: 1, unitAmount: round2(claim.amount), lineTotal: round2(claim.amount), gstFree: rate.gstFree });
      continue;
    }
    if (claim.kind === "travel_time") {
      const mapped = usable(settings.travelTimeRateId);
      const rate = mapped ?? (participantRate && participantRate.unit === "hour" && participantRate.active ? participantRate : undefined);
      if (!rate || !(rate.rate > 0)) { held.push({ claimId: claim.id, reason: "Choose the support item for travel time" }); continue; }
      const hours = hoursFromMinutes(claim.quantity);
      lines.push({ claimId: claim.id, code: rate.code || "-", description: `Provider travel time · ${Math.round(claim.quantity)} min`, serviceDate: claim.serviceDate, quantity: hours, unitAmount: rate.rate, lineTotal: lineTotal(hours, rate.rate), gstFree: rate.gstFree });
      continue;
    }
    const rate = usable(claim.kind === "participant_km" ? settings.participantKmRateId : settings.travelKmRateId);
    if (!rate || !(rate.rate > 0)) { held.push({ claimId: claim.id, reason: claim.kind === "participant_km" ? "Choose the support item for kilometres with the participant" : "Choose the support item for travel between shifts" }); continue; }
    const description = claim.kind === "participant_km" ? `Activity-based transport · ${round2(claim.quantity)} km` : `Provider travel · ${round2(claim.quantity)} km`;
    lines.push({ claimId: claim.id, code: rate.code || "-", description, serviceDate: claim.serviceDate, quantity: round2(claim.quantity), unitAmount: rate.rate, lineTotal: lineTotal(claim.quantity, rate.rate), gstFree: rate.gstFree });
  }
  return { lines, held };
}

export interface PayableClaim extends ClaimLike { id: string; status: ClaimStatus; paid: boolean }
/**
 * What a worker is paid back for approved claims not yet in a pay run: kilometres at the business's per-km rate and
 * expenses at what they paid. Travel time is wages, so it is returned as minutes to add to their hours.
 */
export function reimbursement(claims: PayableClaim[], kmRate: number | null) {
  const open = claims.filter((claim) => claim.status === "approved" && !claim.paid);
  const km = round2(open.filter((claim) => claim.kind === "participant_km" || claim.kind === "travel_km").reduce((sum, claim) => sum + claim.quantity, 0));
  const expenses = toDollars(open.filter((claim) => claim.kind === "expense").reduce((sum, claim) => sum + cents(claim.amount), 0));
  const travelMinutes = Math.round(open.filter((claim) => claim.kind === "travel_time").reduce((sum, claim) => sum + claim.quantity, 0));
  if (km > 0 && (kmRate === null || kmRate === undefined)) return { ok: false as const, km, expenses, travelMinutes };
  const kmAmount = km > 0 ? lineTotal(km, kmRate!) : 0;
  return { ok: true as const, km, kmRate: kmRate ?? 0, kmAmount, expenses, travelMinutes, total: toDollars(cents(kmAmount) + cents(expenses)), claimIds: open.map((claim) => claim.id) };
}
