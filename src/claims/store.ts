/**
 * Travel and expense claims on PostgreSQL. Workers add them at clock-out (or later, until they are approved); a
 * coordinator approves or rejects each one; approved claims go once onto the participant's invoice and once into
 * the worker's pay. Every statement is scoped to one organisation.
 *
 * The query helpers at the top are shared with the finance store, so invoices, timesheets and pay runs read
 * claims the same way. When the update that adds claims has not been applied, they answer "no claims".
 */
import type postgres from "postgres";
import { createDatabaseClient } from "../db/connection.js";
import { autoApprovable, billableByDefault, defaultCategories, defaultClaimSettings, expenseCategories, needsReceipt, type ClaimKind, type ClaimSettings, type ClaimStatus, type ExpenseCategory } from "./rules.js";

type Sql = postgres.Sql<Record<string, never>> | postgres.TransactionSql<Record<string, never>>;
export const missingTable = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
/**
 * Whether the claims tables exist. Asked rather than caught, because a failed query inside a transaction would
 * abort the whole transaction (an invoice run or a pay run) before the update is applied.
 */
export const claimsInstalled = async (sql: Sql) => Boolean((await sql`select to_regclass('public.shift_claim_receipts') is not null as ok`)[0]?.ok);
/** Raised when the claims tables are not in the database yet; the routes answer 503 DATABASE_UPDATE_NEEDED. */
export class ClaimsUpdateNeeded extends Error { constructor() { super("Travel and expenses need a database update"); } }
export class ClaimRefusal extends Error { constructor(readonly code: string, message: string, readonly status = 409) { super(message); } }

export interface Claim {
  id: string; shiftId: string; employeeId?: string; kind: ClaimKind; quantity: number; amount: number; category?: ExpenseCategory; note: string; billable: boolean;
  status: ClaimStatus; reason?: string; autoApproved: boolean; decidedBy?: string; decidedAt?: string; hasReceipt: boolean; receiptName?: string; needsReceipt: boolean;
  invoiced: boolean; paid: boolean; createdAt: string;
  /** The day of the shift in the business's own time zone. */
  date: string; employeeName?: string; participantName?: string;
}
export interface ClaimInput { kind: ClaimKind; quantity?: number; amount?: number; category?: ExpenseCategory; note?: string }

const stamp = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
const day = (value: unknown) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
const round2 = (value: number) => Math.round(value * 100) / 100;

function readCategories(value: unknown): ClaimSettings["expenseCategories"] {
  const stored = (value && typeof value === "object" ? value : {}) as Record<string, Partial<{ on: boolean; bill: boolean }>>;
  return Object.fromEntries(expenseCategories.map((key) => [key, { on: stored[key]?.on ?? defaultCategories[key].on, bill: stored[key]?.bill ?? defaultCategories[key].bill }])) as ClaimSettings["expenseCategories"];
}
export function claimSettingsRow(row: Record<string, unknown> | undefined): ClaimSettings {
  if (!row || !("receipt_required_over" in row)) return defaultClaimSettings;
  return {
    kmReimbursementRate: row.km_reimbursement_rate === null || row.km_reimbursement_rate === undefined ? null : Number(row.km_reimbursement_rate),
    claimBetweenTravel: Boolean(row.claim_between_travel),
    participantKmRateId: (row.participant_km_rate_id as string) ?? null, travelKmRateId: (row.travel_km_rate_id as string) ?? null,
    travelTimeRateId: (row.travel_time_rate_id as string) ?? null, expenseRateId: (row.expense_rate_id as string) ?? null,
    expenseCategories: readCategories(row.expense_categories), receiptRequiredOver: Number(row.receipt_required_over ?? 10), autoApproveLimit: Number(row.claim_auto_approve_limit ?? 0),
  };
}
/** The business's travel and expense settings; the defaults when none are saved or the update is not applied. */
export async function loadClaimSettings(sql: Sql, organisationId: string): Promise<ClaimSettings> {
  const [row] = await sql`select * from finance_settings where organisation_id = ${organisationId}`;
  return claimSettingsRow(row as Record<string, unknown> | undefined);
}

const claimRow = (row: Record<string, unknown>, settings: ClaimSettings): Claim => {
  const base = { kind: row.kind as ClaimKind, quantity: Number(row.quantity), amount: Number(row.amount), category: (row.category as ExpenseCategory) ?? undefined, hasReceipt: Boolean(row.receipt_name) };
  return {
    id: row.id as string, shiftId: row.shift_id as string, employeeId: (row.employee_id as string) ?? undefined, ...base, note: (row.note as string) ?? "", billable: Boolean(row.billable),
    status: row.status as ClaimStatus, reason: (row.reason as string) ?? undefined, autoApproved: Boolean(row.auto_approved), decidedBy: (row.decided_by_name as string) || undefined, decidedAt: stamp(row.decided_at),
    receiptName: (row.receipt_name as string) ?? undefined, needsReceipt: row.status === "pending" && needsReceipt(base, settings), invoiced: Boolean(row.invoice_id), paid: Boolean(row.pay_period_id), createdAt: stamp(row.created_at)!,
    date: day(row.local_date), employeeName: (row.employee_name as string) || undefined, participantName: (row.participant_name as string) || undefined,
  };
};

/** Claims on the given shifts (or matching the filters), newest shift first. Empty when the update is not applied. */
export async function selectClaims(sql: Sql, organisationId: string, filter: { shiftIds?: string[]; ids?: string[]; status?: ClaimStatus; from?: string; to?: string; employeeId?: string }, settings?: ClaimSettings): Promise<Claim[]> {
  if ((filter.shiftIds && !filter.shiftIds.length) || (filter.ids && !filter.ids.length)) return [];
  if (!(await claimsInstalled(sql))) return [];
  try {
    const known = settings ?? (await loadClaimSettings(sql, organisationId));
    const rows = await sql`select c.*, (s.starts_at at time zone o.timezone)::date as local_date, r.file_name as receipt_name,
        trim(coalesce(e.first_name, '') || ' ' || coalesce(e.last_name, '')) as employee_name, trim(coalesce(nullif(p.preferred_name, ''), p.first_name) || ' ' || p.last_name) as participant_name,
        nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') as decided_by_name
      from shift_claims c join shifts s on s.id = c.shift_id join organisations o on o.id = c.organisation_id left join employees e on e.id = c.employee_id
        left join participants p on p.id = s.participant_id left join shift_claim_receipts r on r.claim_id = c.id left join users u on u.id = c.decided_by
      where c.organisation_id = ${organisationId}
        ${filter.shiftIds ? sql`and c.shift_id in ${sql(filter.shiftIds)}` : sql``}
        ${filter.ids ? sql`and c.id in ${sql(filter.ids)}` : sql``}
        ${filter.status ? sql`and c.status = ${filter.status}` : sql``}
        ${filter.employeeId ? sql`and c.employee_id = ${filter.employeeId}` : sql``}
        ${filter.from ? sql`and (s.starts_at at time zone o.timezone)::date >= ${filter.from}::date` : sql``}
        ${filter.to ? sql`and (s.starts_at at time zone o.timezone)::date <= ${filter.to}::date` : sql``}
      order by s.starts_at desc, c.kind, c.created_at limit 3000`;
    return rows.map((row) => claimRow(row as Record<string, unknown>, known));
  } catch (error) { if (missingTable(error)) return []; throw error; }
}

/**
 * Approve or reject claims. Only pending claims change (and approved ones can be put back to pending while they are
 * on no invoice or pay run). Returns the claims that changed, with who made them, so the worker can be told.
 */
export async function decideClaims(sql: Sql, organisationId: string, claimIds: string[], decision: "approve" | "reject" | "reopen", actorUserId: string | null, options: { reason?: string; auto?: boolean } = {}) {
  if (!claimIds.length) return [] as Array<{ id: string; employeeId?: string; kind: ClaimKind; category?: ExpenseCategory; quantity: number; amount: number; shiftId: string }>;
  const rows = decision === "reopen"
    ? await sql`update shift_claims set status = 'pending', reason = null, auto_approved = false, decided_by = null, decided_at = null, updated_at = now()
        where organisation_id = ${organisationId} and id in ${sql(claimIds)} and status <> 'pending' and invoice_id is null and pay_period_id is null returning *`
    : await sql`update shift_claims set status = ${decision === "approve" ? "approved" : "rejected"}, reason = ${decision === "reject" ? options.reason ?? null : null}, auto_approved = ${Boolean(options.auto)},
          decided_by = ${actorUserId}, decided_at = now(), updated_at = now()
        where organisation_id = ${organisationId} and id in ${sql(claimIds)} and status = 'pending' returning *`;
  return rows.map((row) => ({ id: row.id as string, employeeId: (row.employee_id as string) ?? undefined, kind: row.kind as ClaimKind, category: (row.category as ExpenseCategory) ?? undefined, quantity: Number(row.quantity), amount: Number(row.amount), shiftId: row.shift_id as string }));
}

/**
 * When a person approves timesheets, the pending claims on them are approved too, except expenses still waiting
 * for a receipt the business needs: those stay pending and are shown as needing a receipt.
 */
export async function approveClaimsWithTimesheets(sql: Sql, organisationId: string, shiftIds: string[], actorUserId: string) {
  const settings = await loadClaimSettings(sql, organisationId);
  const pending = (await selectClaims(sql, organisationId, { shiftIds, status: "pending" }, settings)).filter((claim) => !claim.needsReceipt);
  return decideClaims(sql, organisationId, pending.map((claim) => claim.id), "approve", actorUserId);
}

/**
 * Tick's share: pending claims it may approve by itself (within the business's limit, with any receipt needed),
 * and why the rest need a person. Hourly rates are by employee, for travel time.
 */
export async function sortPendingClaims(sql: Sql, organisationId: string, shiftIds: string[]) {
  const settings = await loadClaimSettings(sql, organisationId);
  const pending = await selectClaims(sql, organisationId, { shiftIds, status: "pending" }, settings);
  if (!pending.length) return { settings, auto: [] as Claim[], held: new Map<string, string[]>() };
  const pay = new Map((await sql`select employee_id, hourly_rate from employee_pay where organisation_id = ${organisationId}`).map((row) => [row.employee_id as string, Number(row.hourly_rate)]));
  const auto: Claim[] = [];
  const held = new Map<string, string[]>();
  for (const claim of pending) {
    const verdict = autoApprovable(claim, settings, claim.employeeId ? pay.get(claim.employeeId) : undefined);
    if (verdict.ok) auto.push(claim); else held.set(claim.shiftId, [...(held.get(claim.shiftId) ?? []), verdict.reason]);
  }
  return { settings, auto, held };
}

export function createClaimStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 2);
  let known: boolean | undefined;
  /** Whether the claims tables exist. Checked once, then remembered (rechecked while missing). */
  const ready = async () => {
    if (known) return true;
    const [row] = await sql`select to_regclass('public.shift_claims') is not null as claims, exists (select 1 from information_schema.columns where table_name = 'finance_settings' and column_name = 'claim_auto_approve_limit') as settings`;
    known = Boolean(row?.claims && row?.settings);
    return known;
  };
  const need = async () => { if (!(await ready())) throw new ClaimsUpdateNeeded(); };

  /** The shift with who is on it, for checking who may claim against it. */
  const shiftFor = async (organisationId: string, shiftId: string) => {
    const [row] = await sql`select s.id, s.status, s.employee_id, s.participant_id, employee_sign_in_email(e.user_id, e.email) as employee_email, (s.starts_at at time zone o.timezone)::date as local_date
      from shifts s join organisations o on o.id = s.organisation_id left join employees e on e.id = s.employee_id where s.organisation_id = ${organisationId} and s.id = ${shiftId}`;
    return row ? { id: row.id as string, status: row.status as string, employeeId: (row.employee_id as string) ?? undefined, employeeEmail: (row.employee_email as string) ?? undefined, date: day(row.local_date) } : undefined;
  };
  const claimFor = async (organisationId: string, claimId: string) => {
    const [row] = await sql`select c.id, c.shift_id, c.status, c.kind, c.invoice_id, c.pay_period_id, employee_sign_in_email(e.user_id, e.email) as employee_email from shift_claims c left join employees e on e.id = c.employee_id where c.organisation_id = ${organisationId} and c.id = ${claimId}`;
    return row ? { id: row.id as string, shiftId: row.shift_id as string, status: row.status as ClaimStatus, kind: row.kind as ClaimKind, locked: Boolean(row.invoice_id || row.pay_period_id), employeeEmail: (row.employee_email as string) ?? undefined } : undefined;
  };

  /** Checks a claim against the business's settings and returns what to store. */
  const clean = (input: ClaimInput, settings: ClaimSettings) => {
    if (input.kind === "expense") {
      if (!input.category) throw new ClaimRefusal("VALIDATION_FAILED", "Choose what the expense was for", 400);
      if (!settings.expenseCategories[input.category]?.on) throw new ClaimRefusal("CATEGORY_OFF", "Your business doesn't take claims for that kind of expense", 400);
      if (!(Number(input.amount) > 0)) throw new ClaimRefusal("VALIDATION_FAILED", "Enter what you paid", 400);
      return { kind: input.kind, quantity: 1, amount: round2(Number(input.amount)), category: input.category, note: (input.note ?? "").trim() };
    }
    if ((input.kind === "travel_km" || input.kind === "travel_time") && !settings.claimBetweenTravel) throw new ClaimRefusal("BETWEEN_TRAVEL_OFF", "Your business doesn't claim travel between shifts", 400);
    if (!(Number(input.quantity) > 0)) throw new ClaimRefusal("VALIDATION_FAILED", input.kind === "travel_time" ? "Enter how many minutes" : "Enter how many kilometres", 400);
    const quantity = input.kind === "travel_time" ? Math.round(Number(input.quantity)) : round2(Number(input.quantity));
    return { kind: input.kind, quantity, amount: 0, category: null, note: (input.note ?? "").trim() };
  };

  return {
    close: () => sql.end({ timeout: 2 }),
    ready,
    settings: async (organisationId: string) => { await need(); return loadClaimSettings(sql, organisationId); },
    async saveSettings(organisationId: string, input: Partial<ClaimSettings>) {
      await need();
      const next = { ...(await loadClaimSettings(sql, organisationId)), ...input };
      // A support item chosen for billing must belong to this business.
      const own = async (id: string | null) => (id ? ((await sql`select id from support_rates where id = ${id} and organisation_id = ${organisationId}`)[0]?.id as string | undefined) ?? null : null);
      await sql`insert into finance_settings (organisation_id) values (${organisationId}) on conflict (organisation_id) do nothing`;
      await sql`update finance_settings set km_reimbursement_rate = ${next.kmReimbursementRate}, claim_between_travel = ${next.claimBetweenTravel},
          participant_km_rate_id = ${await own(next.participantKmRateId)}, travel_km_rate_id = ${await own(next.travelKmRateId)}, travel_time_rate_id = ${await own(next.travelTimeRateId)}, expense_rate_id = ${await own(next.expenseRateId)},
          expense_categories = ${sql.json(next.expenseCategories as never)}, receipt_required_over = ${next.receiptRequiredOver}, claim_auto_approve_limit = ${next.autoApproveLimit}, updated_at = now()
        where organisation_id = ${organisationId}`;
      return loadClaimSettings(sql, organisationId);
    },
    shiftFor,
    claimFor,
    /** The signed-in person's worker record in this business, matched the way their shifts are (tied sign-in, else email). */
    async workerFor(organisationId: string, email: string) {
      const [row] = await sql`select id from employees where organisation_id = ${organisationId} and employee_sign_in_email(user_id, email) = lower(${email}) order by user_id is null limit 1`;
      return (row?.id as string) ?? undefined;
    },
    async list(organisationId: string, filter: Parameters<typeof selectClaims>[2]) { await need(); return selectClaims(sql, organisationId, filter); },
    async get(organisationId: string, claimId: string) { await need(); return (await selectClaims(sql, organisationId, { ids: [claimId] }))[0]; },

    /** Add claims to a shift. The shift must be under way or finished. */
    async create(organisationId: string, shiftId: string, actorUserId: string, inputs: ClaimInput[]) {
      await need();
      const shift = await shiftFor(organisationId, shiftId);
      if (!shift) throw new ClaimRefusal("NOT_FOUND", "Shift not found", 404);
      if (!["in_progress", "completed"].includes(shift.status)) throw new ClaimRefusal("SHIFT_NOT_STARTED", "Travel and expenses can be added once the shift has started");
      const settings = await loadClaimSettings(sql, organisationId);
      const rows = inputs.map((input) => clean(input, settings));
      const created = await sql.begin(async (tx) => {
        const ids: string[] = [];
        for (const row of rows) {
          const [saved] = await tx`insert into shift_claims (organisation_id, shift_id, employee_id, kind, quantity, amount, category, note, billable, created_by)
            values (${organisationId}, ${shiftId}, ${shift.employeeId ?? null}, ${row.kind}, ${row.quantity}, ${row.amount}, ${row.category}, ${row.note}, ${billableByDefault(row as never, settings)}, ${actorUserId}) returning id`;
          ids.push(saved!.id as string);
        }
        return ids;
      });
      // Handed back in the order they were sent, so a caller can match each one to its receipt.
      const saved = await selectClaims(sql, organisationId, { ids: created }, settings);
      return created.map((id) => saved.find((claim) => claim.id === id)!).filter(Boolean);
    },
    /** Change a claim that is still waiting. A coordinator may also say whether it is billed to the participant. */
    async update(organisationId: string, claimId: string, input: Partial<Omit<ClaimInput, "kind">> & { billable?: boolean }) {
      await need();
      const current = (await selectClaims(sql, organisationId, { ids: [claimId] }))[0];
      if (!current) throw new ClaimRefusal("NOT_FOUND", "Claim not found", 404);
      if (current.status !== "pending") throw new ClaimRefusal("CLAIM_DECIDED", "This claim has already been decided, so it can't be changed");
      const settings = await loadClaimSettings(sql, organisationId);
      const next = clean({ kind: current.kind, quantity: input.quantity ?? current.quantity, amount: input.amount ?? current.amount, category: input.category ?? current.category, note: input.note ?? current.note }, settings);
      const billable = input.billable ?? (input.category && input.category !== current.category ? billableByDefault(next as never, settings) : current.billable);
      await sql`update shift_claims set quantity = ${next.quantity}, amount = ${next.amount}, category = ${next.category}, note = ${next.note}, billable = ${billable}, updated_at = now() where organisation_id = ${organisationId} and id = ${claimId} and status = 'pending'`;
      return (await selectClaims(sql, organisationId, { ids: [claimId] }, settings))[0]!;
    },
    async remove(organisationId: string, claimId: string) {
      await need();
      const rows = await sql`delete from shift_claims where organisation_id = ${organisationId} and id = ${claimId} and status = 'pending' returning id`;
      return rows.length > 0;
    },
    async saveReceipt(organisationId: string, claimId: string, actorUserId: string, file: { name: string; contentType: string; content: Buffer }) {
      await need();
      const [claim] = await sql`select id, kind, status from shift_claims where organisation_id = ${organisationId} and id = ${claimId}`;
      if (!claim) throw new ClaimRefusal("NOT_FOUND", "Claim not found", 404);
      if (claim.kind !== "expense") throw new ClaimRefusal("NOT_AN_EXPENSE", "Receipts go on expenses", 400);
      if (claim.status !== "pending") throw new ClaimRefusal("CLAIM_DECIDED", "This claim has already been decided, so its receipt can't be changed");
      await sql`insert into shift_claim_receipts (claim_id, organisation_id, file_name, content_type, size_bytes, content, uploaded_by) values (${claimId}, ${organisationId}, ${file.name}, ${file.contentType}, ${file.content.length}, ${file.content}, ${actorUserId})
        on conflict (claim_id) do update set file_name = excluded.file_name, content_type = excluded.content_type, size_bytes = excluded.size_bytes, content = excluded.content, uploaded_by = excluded.uploaded_by, created_at = now()`;
      return (await selectClaims(sql, organisationId, { ids: [claimId] }))[0]!;
    },
    async receipt(organisationId: string, claimId: string) {
      await need();
      const [row] = await sql`select file_name, content_type, content from shift_claim_receipts where organisation_id = ${organisationId} and claim_id = ${claimId}`;
      return row ? { name: row.file_name as string, contentType: row.content_type as string, content: row.content as Buffer } : undefined;
    },
    async decide(organisationId: string, claimIds: string[], decision: "approve" | "reject" | "reopen", actorUserId: string, reason?: string) {
      await need();
      return decideClaims(sql, organisationId, claimIds, decision, actorUserId, { reason });
    },
    /** Who to tell about rejected claims: each worker's email and first name, with the business's details. */
    async recipients(organisationId: string, employeeIds: string[]) {
      if (!employeeIds.length) return new Map<string, { email: string; firstName: string }>();
      const rows = await sql`select id, email, first_name from employees where organisation_id = ${organisationId} and id in ${sql(employeeIds)} and email <> ''`;
      return new Map(rows.map((row) => [row.id as string, { email: row.email as string, firstName: row.first_name as string }]));
    },
    async organisation(organisationId: string) {
      const [row] = await sql`select name, timezone, contact_email from organisations where id = ${organisationId}`;
      return { name: (row?.name as string) ?? "your organisation", timeZone: (row?.timezone as string) ?? "Australia/Sydney", contactEmail: (row?.contact_email as string) || undefined };
    },
  };
}
export type ClaimStore = ReturnType<typeof createClaimStore>;
