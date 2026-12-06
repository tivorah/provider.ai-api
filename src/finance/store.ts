/**
 * Finance for a disability provider, on PostgreSQL: rates, who is billed, invoices built from completed
 * shifts, timesheet approval and pay runs. Every statement is scoped to one organisation.
 */
import { createDatabaseClient } from "../db/connection.js";
import { hoursFromMinutes, invoiceReference, invoiceTotals, lineTotal, minutesBetween, paidMinutes } from "./money.js";
import { claimInvoiceLines, reimbursement, type BillableClaim, type ClaimKind, type ExpenseCategory, type RateForBilling } from "../claims/rules.js";
import { approveClaimsWithTimesheets, claimsInstalled, decideClaims, loadClaimSettings, selectClaims, sortPendingClaims, type Claim } from "../claims/store.js";

export type PayerType = "plan_managed" | "self_managed" | "ndia_managed";
export interface FinanceSettings { invoicePrefix: string; nextInvoiceNumber: number; paymentTermsDays: number; gstRegistered: boolean; businessName: string; abn: string; paymentDetails: string; payrollMode: "built_in" | "external"; payrollProvider: string }
export interface SupportRate { id: string; code: string; name: string; unit: "hour" | "each" | "km"; rate: number; gstFree: boolean; active: boolean }
export interface BillingRow { participantId: string; participantName: string; status: string; payerType: PayerType; payerName: string; payerEmail: string; defaultRateId?: string; problem?: string }
export interface UnbilledGroup { participantId: string; participantName: string; payerType: PayerType; payerName: string; rateName?: string; shifts: number; hours: number; amount: number; problem?: string;
  /** Approved travel and expenses that will go on the invoice, and their total. */
  claims: number; claimAmount: number;
  /** Claims that cannot be billed yet, and why (their support item has not been chosen). */
  claimsHeld?: string }
export interface InvoiceSummary { id: string; reference: string; participantName: string; payerName: string; payerType: string; periodStart: string; periodEnd: string; subtotal: number; tax: number; total: number; status: string; dueDate?: string; paidAt?: string; createdAt: string; lineCount: number; overdue: boolean }
export interface InvoiceDetail extends InvoiceSummary { payerEmail: string; lines: Array<{ id: string; code: string; description: string; serviceDate: string; quantity: number; unitAmount: number; lineTotal: number }>; issuer: { name: string; abn: string; paymentDetails: string } }
export interface TimesheetRow { shiftId: string; employeeId: string; employeeName: string; participantName: string; /** The day of the shift in the organisation's own time zone. */ date: string; startsAt: string; endsAt: string; hours: number; clocked: boolean; status: "pending" | "approved"; inPayRun: boolean;
  /** Travel and expenses claimed on this shift. */
  claims: Claim[] }
export interface PayRate { employeeId: string; employeeName: string; jobTitle: string; status: string; hourlyRate: number; classification: string }
export interface PayRun { id: string; periodStart: string; periodEnd: string; paymentDate: string; status: string; people: number; hours: number; gross: number; /** Paid back for travel and expenses: not wages. */ reimbursements: number }
export interface PayRunDetail extends PayRun { lines: Array<{ employeeName: string; classification: string; hours: number; gross: number; reimbursements: number; travelMinutes: number; km: number; expenses: number; status: string }> }
export type InvoiceAction = "approve" | "send" | "pay" | "void";
export class FinanceRefusal extends Error { constructor(readonly code: string, message: string) { super(message); } }

/** Support types every provider recognises. Rates start at zero: the provider enters their own, since price limits change. */
const starterRates: Array<[string, SupportRate["unit"]]> = [
  ["Daily living support – weekday daytime", "hour"], ["Daily living support – weekday evening", "hour"], ["Daily living support – Saturday", "hour"], ["Daily living support – Sunday", "hour"], ["Daily living support – public holiday", "hour"],
  ["Community participation – weekday daytime", "hour"], ["Support coordination", "hour"], ["Overnight sleepover", "each"], ["Provider travel", "km"],
];
const defaults: FinanceSettings = { invoicePrefix: "INV-", nextInvoiceNumber: 1001, paymentTermsDays: 14, gstRegistered: false, businessName: "", abn: "", paymentDetails: "", payrollMode: "built_in", payrollProvider: "" };
const day = (value: unknown) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
const stamp = (value: unknown) => new Date(value as string | Date).toISOString();
const payerFromPlan = (management: string | null): PayerType => (management === "self" ? "self_managed" : management === "agency" ? "ndia_managed" : "plan_managed");

/** Who an invoice goes to, and what (if anything) stops one being raised. */
function resolvePayer(row: { payer_type: PayerType | null; payer_name: string | null; management: string | null; participant_name: string; rate_id: string | null; rate: string | null; rate_active: boolean | null }) {
  const payerType = row.payer_type ?? payerFromPlan(row.management);
  const payerName = row.payer_name?.trim() || (payerType === "self_managed" ? row.participant_name : payerType === "ndia_managed" ? "NDIA" : "");
  const problem = !row.rate_id || row.rate_active === false ? "Choose a support rate for this participant" : Number(row.rate) <= 0 ? "Set the amount for this participant’s support rate" : !payerName ? "Add the plan manager’s name" : undefined;
  return { payerType, payerName, problem };
}

export function createFinanceStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 3);
  type Sql = typeof sql;

  const settingsRow = (row: Record<string, unknown> | undefined): FinanceSettings => (row ? { invoicePrefix: row.invoice_prefix as string, nextInvoiceNumber: Number(row.next_invoice_number), paymentTermsDays: Number(row.payment_terms_days), gstRegistered: Boolean(row.gst_registered), businessName: row.business_name as string, abn: row.abn as string, paymentDetails: row.payment_details as string, payrollMode: row.payroll_mode as FinanceSettings["payrollMode"], payrollProvider: row.payroll_provider as string } : defaults);
  const rateRow = (row: Record<string, unknown>): SupportRate => ({ id: row.id as string, code: row.code as string, name: row.name as string, unit: row.unit as SupportRate["unit"], rate: Number(row.rate), gstFree: Boolean(row.gst_free), active: Boolean(row.active) });
  const invoiceRow = (row: Record<string, unknown>): InvoiceSummary => ({
    id: row.id as string, reference: row.reference as string, participantName: (row.participant_name as string) ?? "Unassigned", payerName: row.payer_name as string, payerType: row.payer_type as string,
    periodStart: day(row.service_period_start), periodEnd: day(row.service_period_end), subtotal: Number(row.subtotal), tax: Number(row.tax ?? 0), total: Number(row.total), status: row.status as string,
    dueDate: row.due_date ? day(row.due_date) : undefined, paidAt: row.paid_at ? stamp(row.paid_at) : undefined, createdAt: stamp(row.created_at), lineCount: Number(row.line_count ?? 0),
    overdue: row.status === "sent" && Boolean(row.due_date) && day(row.due_date) < new Date().toISOString().slice(0, 10),
  });

  /** Whether shifts can carry their own support item (made from a repeating schedule). Remembered once it is true. */
  let shiftRatesReady = false;
  const shiftRatesInstalled = async (_db: Sql) => {
    if (shiftRatesReady) return true;
    // Asked on the main connection: a failed check inside a transaction would abort it.
    try { await sql`select support_rate_id from shifts limit 0`; return (shiftRatesReady = true); } catch (error) { if (["42P01", "42703"].includes((error as { code?: string }).code ?? "")) return false; throw error; }
  };
  /** Completed shifts in the range that are not on an invoice yet, with everything needed to price them. A shift's own support item wins over the participant's usual one. */
  const unbilledShifts = async (db: Sql, organisationId: string, from: string, to: string) => db`
    select s.id, s.participant_id, s.starts_at, s.ends_at, (s.starts_at at time zone o.timezone)::date as service_date, o.timezone,
      trim(p.first_name || ' ' || p.last_name) as participant_name, nullif(trim(coalesce(e.first_name, '') || ' ' || coalesce(e.last_name, '')), '') as worker_name,
      b.payer_type, b.payer_name, r.id as rate_id, r.code as rate_code, r.name as rate_name, r.rate, r.gst_free, r.active as rate_active, r.unit,
      (select pl.management from participant_plans pl where pl.participant_id = p.id and pl.organisation_id = s.organisation_id
        order by (pl.starts_on <= s.starts_at::date and pl.ends_on >= s.starts_at::date) desc, pl.starts_on desc limit 1) as management
    from shifts s join organisations o on o.id = s.organisation_id join participants p on p.id = s.participant_id
      left join employees e on e.id = s.employee_id left join participant_billing b on b.participant_id = p.id
      left join support_rates r on r.id = ${(await shiftRatesInstalled(db)) ? db`coalesce(s.support_rate_id, b.default_rate_id)` : db`b.default_rate_id`} left join shift_billing sb on sb.shift_id = s.id
    where s.organisation_id = ${organisationId} and s.status = 'completed' and sb.invoice_id is null
      and (s.starts_at at time zone o.timezone)::date >= ${from}::date and (s.starts_at at time zone o.timezone)::date <= ${to}::date
    order by participant_name, s.starts_at`;

  /** Voiding an invoice frees its travel and expenses to be billed again. Nothing to do before the claims update. */
  const releaseClaims = async (db: Sql, invoiceId: string) => { if (await claimsInstalled(db)) await db`update shift_claims set invoice_id = null, updated_at = now() where invoice_id = ${invoiceId}`; };
  const getSettings = async (organisationId: string, db: Sql = sql) => settingsRow((await db`select * from finance_settings where organisation_id = ${organisationId}`)[0]);

  /**
   * Approved, billable travel and expenses on completed shifts in the range that are on no invoice yet, with what is
   * needed to bill them. None when the claims update is not applied.
   */
  const unbilledClaimRows = async (db: Sql, organisationId: string, from: string, to: string) => {
    if (!(await claimsInstalled(db))) return [];
    {
      return await db`select c.id, c.kind, c.quantity, c.amount, c.category, c.note, c.billable, c.status, s.participant_id, (s.starts_at at time zone o.timezone)::date as service_date,
          trim(p.first_name || ' ' || p.last_name) as participant_name, b.payer_type, b.payer_name, r.id as rate_id, r.code as rate_code, r.name as rate_name, r.rate, r.gst_free, r.active as rate_active, r.unit, o.timezone,
          (select pl.management from participant_plans pl where pl.participant_id = p.id and pl.organisation_id = s.organisation_id
            order by (pl.starts_on <= s.starts_at::date and pl.ends_on >= s.starts_at::date) desc, pl.starts_on desc limit 1) as management
        from shift_claims c join shifts s on s.id = c.shift_id join organisations o on o.id = s.organisation_id join participants p on p.id = s.participant_id
          left join participant_billing b on b.participant_id = p.id left join support_rates r on r.id = b.default_rate_id
        where c.organisation_id = ${organisationId} and c.status = 'approved' and c.billable and c.invoice_id is null and s.status = 'completed'
          and (s.starts_at at time zone o.timezone)::date >= ${from}::date and (s.starts_at at time zone o.timezone)::date <= ${to}::date
        order by participant_name, s.starts_at, c.created_at`;
    }
  };
  const ratesById = async (db: Sql, organisationId: string) => new Map((await db`select * from support_rates where organisation_id = ${organisationId}`).map((row) => { const rate = rateRow(row); return [rate.id, rate as RateForBilling] as const; }));
  /** A participant's claims as invoice lines, and the ones held back with why. */
  const claimLines = (rows: Array<Record<string, unknown>>, settings: Awaited<ReturnType<typeof loadClaimSettings>>, rates: Map<string, RateForBilling>) => {
    if (!rows.length) return { lines: [], held: [] };
    const first = rows[0]!;
    const participantRate = first.rate_id ? { id: first.rate_id as string, code: (first.rate_code as string) ?? "", name: (first.rate_name as string) ?? "", unit: first.unit as RateForBilling["unit"], rate: Number(first.rate), gstFree: Boolean(first.gst_free), active: Boolean(first.rate_active) } : null;
    const claims: BillableClaim[] = rows.map((row) => ({ id: row.id as string, kind: row.kind as ClaimKind, quantity: Number(row.quantity), amount: Number(row.amount), category: (row.category as ExpenseCategory) ?? null, note: (row.note as string) ?? "", billable: Boolean(row.billable), status: "approved", invoiced: false, serviceDate: day(row.service_date) }));
    return claimInvoiceLines(claims, settings, rates, participantRate);
  };

  return {
    close: () => sql.end({ timeout: 2 }),
    getSettings: (organisationId: string) => getSettings(organisationId),
    async updateSettings(organisationId: string, input: Partial<Omit<FinanceSettings, "nextInvoiceNumber">>) {
      const next = { ...(await getSettings(organisationId)), ...input };
      await sql`insert into finance_settings (organisation_id, invoice_prefix, next_invoice_number, payment_terms_days, gst_registered, business_name, abn, payment_details, payroll_mode, payroll_provider)
        values (${organisationId}, ${next.invoicePrefix}, ${next.nextInvoiceNumber}, ${next.paymentTermsDays}, ${next.gstRegistered}, ${next.businessName}, ${next.abn}, ${next.paymentDetails}, ${next.payrollMode}, ${next.payrollProvider})
        on conflict (organisation_id) do update set invoice_prefix = excluded.invoice_prefix, payment_terms_days = excluded.payment_terms_days, gst_registered = excluded.gst_registered, business_name = excluded.business_name,
          abn = excluded.abn, payment_details = excluded.payment_details, payroll_mode = excluded.payroll_mode, payroll_provider = excluded.payroll_provider, updated_at = now()`;
      return getSettings(organisationId);
    },

    async listRates(organisationId: string): Promise<SupportRate[]> {
      let rows = await sql`select * from support_rates where organisation_id = ${organisationId} order by active desc, sort, name`;
      if (!rows.length) {
        // First visit: give the provider the usual support types to put their own amounts against.
        for (const [index, [name, unit]] of starterRates.entries()) await sql`insert into support_rates (organisation_id, name, unit, sort) values (${organisationId}, ${name}, ${unit}, ${index})`;
        rows = await sql`select * from support_rates where organisation_id = ${organisationId} order by active desc, sort, name`;
      }
      return rows.map(rateRow);
    },
    async saveRate(organisationId: string, input: { id?: string; code: string; name: string; unit: SupportRate["unit"]; rate: number; gstFree: boolean; active: boolean }) {
      const rows = input.id
        ? await sql`update support_rates set code = ${input.code}, name = ${input.name}, unit = ${input.unit}, rate = ${input.rate}, gst_free = ${input.gstFree}, active = ${input.active}, updated_at = now() where id = ${input.id} and organisation_id = ${organisationId} returning *`
        : await sql`insert into support_rates (organisation_id, code, name, unit, rate, gst_free, active, sort) values (${organisationId}, ${input.code}, ${input.name}, ${input.unit}, ${input.rate}, ${input.gstFree}, ${input.active}, 100) returning *`;
      return rows[0] ? rateRow(rows[0]) : undefined;
    },

    async listBilling(organisationId: string): Promise<BillingRow[]> {
      const rows = await sql`select p.id, trim(p.first_name || ' ' || p.last_name) as participant_name, p.status, b.payer_type, b.payer_name, b.payer_email, b.default_rate_id as rate_id, r.rate, r.active as rate_active,
          (select pl.management from participant_plans pl where pl.participant_id = p.id and pl.organisation_id = p.organisation_id order by pl.starts_on desc limit 1) as management
        from participants p left join participant_billing b on b.participant_id = p.id left join support_rates r on r.id = b.default_rate_id
        where p.organisation_id = ${organisationId} order by (p.status = 'active') desc, participant_name limit 500`;
      return rows.map((row) => { const payer = resolvePayer(row as never); return { participantId: row.id, participantName: row.participant_name, status: row.status, payerType: payer.payerType, payerName: payer.payerName, payerEmail: row.payer_email ?? "", defaultRateId: row.rate_id ?? undefined, problem: payer.problem }; });
    },
    async saveBilling(organisationId: string, participantId: string, input: { payerType: PayerType; payerName: string; payerEmail: string; defaultRateId: string | null }) {
      const saved = await sql`insert into participant_billing (participant_id, organisation_id, payer_type, payer_name, payer_email, default_rate_id)
        select p.id, p.organisation_id, ${input.payerType}, ${input.payerName}, ${input.payerEmail}, (select r.id from support_rates r where r.id = ${input.defaultRateId} and r.organisation_id = ${organisationId})
        from participants p where p.id = ${participantId} and p.organisation_id = ${organisationId}
        on conflict (participant_id) do update set payer_type = excluded.payer_type, payer_name = excluded.payer_name, payer_email = excluded.payer_email, default_rate_id = excluded.default_rate_id, updated_at = now() returning participant_id`;
      return saved.length > 0;
    },

    /** What could be invoiced for a period, per participant, and what is missing where it cannot be. */
    async unbilled(organisationId: string, from: string, to: string): Promise<UnbilledGroup[]> {
      const groups = new Map<string, UnbilledGroup>();
      const start = (row: Record<string, unknown>): UnbilledGroup => { const payer = resolvePayer(row as never); return { participantId: row.participant_id as string, participantName: row.participant_name as string, payerType: payer.payerType, payerName: payer.payerName, rateName: (row.rate_name as string) ?? undefined, shifts: 0, hours: 0, amount: 0, problem: payer.problem, claims: 0, claimAmount: 0 }; };
      for (const row of await unbilledShifts(sql, organisationId, from, to)) {
        const hours = hoursFromMinutes(minutesBetween(row.starts_at, row.ends_at));
        const group = groups.get(row.participant_id) ?? start(row);
        group.shifts += 1; group.hours = Math.round((group.hours + hours) * 100) / 100;
        if (!group.problem) group.amount = Math.round((group.amount + lineTotal(row.unit === "hour" ? hours : 1, Number(row.rate))) * 100) / 100;
        groups.set(row.participant_id, group);
      }
      const claimRows = await unbilledClaimRows(sql, organisationId, from, to);
      if (claimRows.length) {
        const settings = await loadClaimSettings(sql, organisationId);
        const rates = await ratesById(sql, organisationId);
        const byParticipant = new Map<string, Array<Record<string, unknown>>>();
        for (const row of claimRows) byParticipant.set(row.participant_id, [...(byParticipant.get(row.participant_id) ?? []), row]);
        for (const [participantId, rows] of byParticipant) {
          const group = groups.get(participantId) ?? start(rows[0]!);
          const { lines, held } = claimLines(rows, settings, rates);
          group.claims = lines.length;
          group.claimAmount = Math.round(lines.reduce((sum, line) => sum + line.lineTotal, 0) * 100) / 100;
          if (!group.problem) group.amount = Math.round((group.amount + group.claimAmount) * 100) / 100;
          if (held.length) group.claimsHeld = `${held.length} ${held.length === 1 ? "claim is" : "claims are"} held back: ${[...new Set(held.map((item) => item.reason))].join("; ")}`;
          groups.set(participantId, group);
        }
      }
      return [...groups.values()];
    },

    /** One draft invoice per participant, one line per completed shift. Shifts on an invoice are never invoiced twice. */
    async generateInvoices(organisationId: string, from: string, to: string, participantIds?: string[]) {
      return sql.begin(async (tx) => {
        await tx`insert into finance_settings (organisation_id) values (${organisationId}) on conflict (organisation_id) do nothing`;
        // Locking the settings row makes invoice numbers unique even if two people generate at once.
        const settings = settingsRow((await tx`select * from finance_settings where organisation_id = ${organisationId} for update`)[0]);
        const db = tx as unknown as Sql;
        const byParticipant = new Map<string, Array<Record<string, unknown>>>();
        for (const row of await unbilledShifts(db, organisationId, from, to)) {
          if (participantIds && !participantIds.includes(row.participant_id)) continue;
          byParticipant.set(row.participant_id, [...(byParticipant.get(row.participant_id) ?? []), row]);
        }
        // Approved travel and expenses go on the same participant's invoice, each claim at most once.
        const claimsByParticipant = new Map<string, Array<Record<string, unknown>>>();
        for (const row of await unbilledClaimRows(db, organisationId, from, to)) {
          if (participantIds && !participantIds.includes(row.participant_id)) continue;
          claimsByParticipant.set(row.participant_id, [...(claimsByParticipant.get(row.participant_id) ?? []), row]);
          if (!byParticipant.has(row.participant_id)) byParticipant.set(row.participant_id, []);
        }
        const claimSettings = claimsByParticipant.size ? await loadClaimSettings(db, organisationId) : undefined;
        const rates = claimsByParticipant.size ? await ratesById(db, organisationId) : new Map<string, RateForBilling>();
        let number = settings.nextInvoiceNumber;
        const created: Array<{ id: string; reference: string; participantName: string; total: number }> = [];
        const skipped: Array<{ participantName: string; reason: string }> = [];
        for (const [participantId, rows] of byParticipant) {
          const claimRows = claimsByParticipant.get(participantId) ?? [];
          const first = (rows[0] ?? claimRows[0]) as { participant_id: string; participant_name: string; timezone: string };
          const payer = resolvePayer(first as never);
          if (payer.problem) { skipped.push({ participantName: first.participant_name, reason: payer.problem }); continue; }
          const time = new Intl.DateTimeFormat("en-AU", { hour: "numeric", minute: "2-digit", timeZone: first.timezone });
          const shiftLines = rows.map((row) => {
            const quantity = row.unit === "hour" ? hoursFromMinutes(minutesBetween(row.starts_at as Date, row.ends_at as Date)) : 1;
            return { shiftId: row.id as string, claimId: undefined as string | undefined, code: (row.rate_code as string) || "-", serviceDate: day(row.service_date), quantity, unitAmount: Number(row.rate), lineTotal: lineTotal(quantity, Number(row.rate)), gstFree: Boolean(row.gst_free),
              description: `${row.rate_name} · ${time.format(new Date(row.starts_at as Date))} – ${time.format(new Date(row.ends_at as Date))}${row.worker_name ? ` · ${row.worker_name}` : ""}` };
          });
          const fromClaims = claimSettings ? claimLines(claimRows, claimSettings, rates) : { lines: [], held: [] };
          for (const reason of new Set(fromClaims.held.map((item) => item.reason))) skipped.push({ participantName: first.participant_name, reason: `Travel or expenses held back: ${reason}` });
          const lines = [...shiftLines, ...fromClaims.lines.map((line) => ({ ...line, shiftId: undefined as string | undefined }))];
          if (!lines.length) continue;
          const totals = invoiceTotals(lines, settings.gstRegistered);
          const reference = invoiceReference(settings.invoicePrefix, number++);
          const dates = lines.map((line) => line.serviceDate).sort();
          const [invoice] = await tx`insert into invoices (organisation_id, reference, participant_id, payer_name, payer_type, service_period_start, service_period_end, subtotal, tax, total, status)
            values (${organisationId}, ${reference}, ${first.participant_id}, ${payer.payerName}, ${payer.payerType}, ${dates[0]!}, ${dates.at(-1)!}, ${totals.subtotal}, ${totals.tax}, ${totals.total}, 'draft') returning id`;
          for (const line of lines) {
            await tx`insert into invoice_lines (invoice_id, support_item_number, description, service_date, quantity, unit_amount, line_total, evidence)
              values (${invoice!.id}, ${line.code}, ${line.description}, ${line.serviceDate}, ${line.quantity}, ${line.unitAmount}, ${line.lineTotal}, ${tx.json(line.shiftId ? { shiftId: line.shiftId } : { claimId: line.claimId! })})`;
            if (line.shiftId) await tx`insert into shift_billing (shift_id, organisation_id, invoice_id) values (${line.shiftId}, ${organisationId}, ${invoice!.id}) on conflict (shift_id) do update set invoice_id = excluded.invoice_id`;
            // Only a claim still on no invoice is taken, so the same claim can never be billed twice.
            else await tx`update shift_claims set invoice_id = ${invoice!.id}, updated_at = now() where id = ${line.claimId!} and organisation_id = ${organisationId} and invoice_id is null`;
          }
          created.push({ id: invoice!.id, reference, participantName: first.participant_name, total: totals.total });
        }
        await tx`update finance_settings set next_invoice_number = ${number}, updated_at = now() where organisation_id = ${organisationId}`;
        return { created, skipped };
      });
    },

    async listInvoices(organisationId: string, status?: string): Promise<InvoiceSummary[]> {
      const rows = await sql`select i.*, trim(p.first_name || ' ' || p.last_name) as participant_name, (select count(*) from invoice_lines l where l.invoice_id = i.id) as line_count
        from invoices i left join participants p on p.id = i.participant_id where i.organisation_id = ${organisationId} ${status ? sql`and i.status = ${status}` : sql``} order by i.created_at desc limit 500`;
      return rows.map(invoiceRow);
    },
    async getInvoice(organisationId: string, invoiceId: string): Promise<InvoiceDetail | undefined> {
      const [row] = await sql`select i.*, trim(p.first_name || ' ' || p.last_name) as participant_name, b.payer_email, o.name as organisation_name
        from invoices i join organisations o on o.id = i.organisation_id left join participants p on p.id = i.participant_id left join participant_billing b on b.participant_id = i.participant_id
        where i.organisation_id = ${organisationId} and i.id = ${invoiceId}`;
      if (!row) return undefined;
      const lines = await sql`select * from invoice_lines where invoice_id = ${invoiceId} order by service_date, created_at`;
      const settings = await getSettings(organisationId);
      return { ...invoiceRow({ ...row, line_count: lines.length }), payerEmail: row.payer_email ?? "",
        lines: lines.map((line) => ({ id: line.id, code: line.support_item_number, description: line.description, serviceDate: day(line.service_date), quantity: Number(line.quantity), unitAmount: Number(line.unit_amount), lineTotal: Number(line.line_total) })),
        issuer: { name: settings.businessName || row.organisation_name, abn: settings.abn, paymentDetails: settings.paymentDetails } };
    },
    /** Move an invoice on: draft → approved → sent → paid. Voiding releases its shifts so they can be invoiced again. */
    async actOnInvoice(organisationId: string, invoiceId: string, action: InvoiceAction, paidOn?: string) {
      return sql.begin(async (tx) => {
        const [invoice] = await tx`select id, status from invoices where organisation_id = ${organisationId} and id = ${invoiceId} for update`;
        if (!invoice) throw new FinanceRefusal("NOT_FOUND", "Invoice not found");
        const allowed: Record<InvoiceAction, string[]> = { approve: ["draft"], send: ["approved"], pay: ["sent", "approved"], void: ["draft", "approved", "sent"] };
        if (!allowed[action].includes(invoice.status)) throw new FinanceRefusal("INVALID_STATE", `A ${invoice.status} invoice cannot be ${action === "pay" ? "marked as paid" : action === "send" ? "marked as sent" : `${action}ed`.replace("voided", "voided")}`);
        if (action === "approve") await tx`update invoices set status = 'approved', updated_at = now() where id = ${invoiceId}`;
        if (action === "send") { const settings = await getSettings(organisationId, tx as unknown as Sql); await tx`update invoices set status = 'sent', due_date = current_date + ${settings.paymentTermsDays}::int, updated_at = now() where id = ${invoiceId}`; }
        if (action === "pay") await tx`update invoices set status = 'paid', paid_at = ${paidOn ? `${paidOn}T12:00:00Z` : new Date().toISOString()}::timestamptz, updated_at = now() where id = ${invoiceId}`;
        if (action === "void") { await tx`update invoices set status = 'void', updated_at = now() where id = ${invoiceId}`; await tx`update shift_billing set invoice_id = null where invoice_id = ${invoiceId}`; await releaseClaims(tx as unknown as Sql, invoiceId); }
      });
    },

    /** Completed shifts as timesheet lines: hours are what was clocked when both ends were recorded, otherwise what was rostered. */
    async timesheets(organisationId: string, from: string, to: string): Promise<TimesheetRow[]> {
      const rows = await sql`select s.id, (s.starts_at at time zone o.timezone)::date as local_date, s.starts_at, s.ends_at, s.clocked_in_at, s.clocked_out_at, e.id as employee_id, trim(e.first_name || ' ' || e.last_name) as employee_name,
          trim(p.first_name || ' ' || p.last_name) as participant_name, coalesce(sb.timesheet_status, 'pending') as timesheet_status, sb.pay_period_id
        from shifts s join organisations o on o.id = s.organisation_id join employees e on e.id = s.employee_id join participants p on p.id = s.participant_id left join shift_billing sb on sb.shift_id = s.id
        where s.organisation_id = ${organisationId} and s.status = 'completed'
          and (s.starts_at at time zone o.timezone)::date >= ${from}::date and (s.starts_at at time zone o.timezone)::date <= ${to}::date
        order by employee_name, s.starts_at limit 2000`;
      const claims = await selectClaims(sql, organisationId, { from, to });
      const byShift = new Map<string, Claim[]>();
      for (const claim of claims) byShift.set(claim.shiftId, [...(byShift.get(claim.shiftId) ?? []), claim]);
      return rows.map((row) => ({ shiftId: row.id, employeeId: row.employee_id, employeeName: row.employee_name, participantName: row.participant_name, date: day(row.local_date), startsAt: stamp(row.starts_at), endsAt: stamp(row.ends_at),
        hours: hoursFromMinutes(paidMinutes({ startsAt: row.starts_at, endsAt: row.ends_at, clockedInAt: row.clocked_in_at, clockedOutAt: row.clocked_out_at })), clocked: Boolean(row.clocked_in_at && row.clocked_out_at),
        status: row.timesheet_status, inPayRun: Boolean(row.pay_period_id), claims: byShift.get(row.id) ?? [] }));
    },
    async setTimesheets(organisationId: string, shiftIds: string[], approved: boolean, actorUserId: string) {
      if (!shiftIds.length) return 0;
      // Only completed shifts of this organisation, and never ones already in a pay run.
      const done = await sql`insert into shift_billing (shift_id, organisation_id, timesheet_status, approved_by, approved_at)
        select s.id, s.organisation_id, ${approved ? "approved" : "pending"}, ${approved ? actorUserId : null}, ${approved ? sql`now()` : null}
        from shifts s where s.organisation_id = ${organisationId} and s.status = 'completed' and s.id in ${sql(shiftIds)}
        on conflict (shift_id) do update set timesheet_status = excluded.timesheet_status, approved_by = excluded.approved_by, approved_at = excluded.approved_at where shift_billing.pay_period_id is null returning shift_id`;
      // Approving a timesheet approves the travel and expenses on it too, except any still waiting for a receipt.
      if (approved && done.length) await approveClaimsWithTimesheets(sql, organisationId, done.map((row) => row.shift_id as string), actorUserId);
      return done.length;
    },
    /** For Tick: pending claims on these shifts it may approve by itself, and why the others need a person. */
    sortPendingClaims: (organisationId: string, shiftIds: string[]) => sortPendingClaims(sql, organisationId, shiftIds),
    /** Tick approving claims within the business's limit. Marked as approved automatically. */
    autoApproveClaims: (organisationId: string, claimIds: string[], actorUserId: string) => decideClaims(sql, organisationId, claimIds, "approve", actorUserId, { auto: true }),

    async listPay(organisationId: string): Promise<PayRate[]> {
      const rows = await sql`select e.id, trim(e.first_name || ' ' || e.last_name) as employee_name, e.job_title, e.status, coalesce(ep.hourly_rate, 0) as hourly_rate, coalesce(nullif(ep.classification, ''), e.job_title) as classification
        from employees e left join employee_pay ep on ep.employee_id = e.id where e.organisation_id = ${organisationId} order by employee_name limit 1000`;
      return rows.map((row) => ({ employeeId: row.id, employeeName: row.employee_name, jobTitle: row.job_title, status: row.status, hourlyRate: Number(row.hourly_rate), classification: row.classification }));
    },
    async savePay(organisationId: string, employeeId: string, input: { hourlyRate: number; classification: string }) {
      const saved = await sql`insert into employee_pay (employee_id, organisation_id, hourly_rate, classification) select e.id, e.organisation_id, ${input.hourlyRate}, ${input.classification} from employees e where e.id = ${employeeId} and e.organisation_id = ${organisationId}
        on conflict (employee_id) do update set hourly_rate = excluded.hourly_rate, classification = excluded.classification, updated_at = now() returning employee_id`;
      return saved.length > 0;
    },

    async listPayRuns(organisationId: string): Promise<PayRun[]> {
      const rows = await sql`select pp.*, (select count(*) from payroll_lines l where l.pay_period_id = pp.id) as people, (select coalesce(sum(l.ordinary_hours), 0) from payroll_lines l where l.pay_period_id = pp.id) as hours,
          (select coalesce(sum(l.gross_pay), 0) from payroll_lines l where l.pay_period_id = pp.id) as gross, (select coalesce(sum(l.reimbursements), 0) from payroll_lines l where l.pay_period_id = pp.id) as reimbursements
        from pay_periods pp where pp.organisation_id = ${organisationId} order by pp.period_end desc limit 100`;
      return rows.map((row) => ({ id: row.id, periodStart: day(row.period_start), periodEnd: day(row.period_end), paymentDate: day(row.payment_date), status: row.status, people: Number(row.people), hours: Number(row.hours), gross: Number(row.gross), reimbursements: Number(row.reimbursements) }));
    },
    async getPayRun(organisationId: string, payRunId: string): Promise<PayRunDetail | undefined> {
      const run = (await this.listPayRuns(organisationId)).find((item) => item.id === payRunId);
      if (!run) return undefined;
      const lines = await sql`select trim(e.first_name || ' ' || e.last_name) as employee_name, l.classification, l.ordinary_hours, l.gross_pay, l.reimbursements, l.source, l.status from payroll_lines l join employees e on e.id = l.employee_id
        where l.organisation_id = ${organisationId} and l.pay_period_id = ${payRunId} order by employee_name`;
      return { ...run, lines: lines.map((line) => { const source = (line.source ?? {}) as { travelMinutes?: number; km?: number; expenses?: number }; return { employeeName: line.employee_name, classification: line.classification, hours: Number(line.ordinary_hours), gross: Number(line.gross_pay), reimbursements: Number(line.reimbursements), travelMinutes: Number(source.travelMinutes ?? 0), km: Number(source.km ?? 0), expenses: Number(source.expenses ?? 0), status: line.status }; }) };
    },
    /** Gather approved timesheets for the period into a pay run: hours × each person's hourly rate. Gross only. */
    async createPayRun(organisationId: string, input: { periodStart: string; periodEnd: string; paymentDate: string }) {
      return sql.begin(async (tx) => {
        await tx`insert into finance_settings (organisation_id) values (${organisationId}) on conflict (organisation_id) do nothing`;
        const settings = settingsRow((await tx`select * from finance_settings where organisation_id = ${organisationId} for update`)[0]);
        if (settings.payrollMode === "external") throw new FinanceRefusal("PAYROLL_EXTERNAL", `Pay runs are done in ${settings.payrollProvider || "your payroll system"}. Export the approved hours instead.`);
        const [taken] = await tx`select status from pay_periods where organisation_id = ${organisationId} and period_start = ${input.periodStart}::date and period_end = ${input.periodEnd}::date`;
        if (taken) throw new FinanceRefusal("PAY_RUN_EXISTS", `There is already a pay run for these dates (${taken.status === "review" ? "in review" : String(taken.status)}). Choose different dates, or open that pay run.`);
        const shifts = await tx`select s.id, s.starts_at, s.ends_at, s.clocked_in_at, s.clocked_out_at, e.id as employee_id, trim(e.first_name || ' ' || e.last_name) as employee_name, e.job_title, ep.hourly_rate, ep.classification
          from shifts s join organisations o on o.id = s.organisation_id join shift_billing sb on sb.shift_id = s.id join employees e on e.id = s.employee_id left join employee_pay ep on ep.employee_id = e.id
          where s.organisation_id = ${organisationId} and s.status = 'completed' and sb.timesheet_status = 'approved' and sb.pay_period_id is null
            and (s.starts_at at time zone o.timezone)::date >= ${input.periodStart}::date and (s.starts_at at time zone o.timezone)::date <= ${input.periodEnd}::date for update of sb`;
        // Approved travel and expenses not yet paid, from shifts up to the end of the period (a claim approved late is paid in the next run).
        const db = tx as unknown as Sql;
        const claims = (await claimsInstalled(db)) ? await tx`select c.id, c.kind, c.quantity, c.amount, c.status, e.id as employee_id, trim(e.first_name || ' ' || e.last_name) as employee_name, e.job_title, ep.hourly_rate, ep.classification
            from shift_claims c join shifts s on s.id = c.shift_id join organisations o on o.id = s.organisation_id join employees e on e.id = c.employee_id left join employee_pay ep on ep.employee_id = e.id
            where c.organisation_id = ${organisationId} and c.status = 'approved' and c.pay_period_id is null and s.status = 'completed'
              and (s.starts_at at time zone o.timezone)::date <= ${input.periodEnd}::date for update of c` : [];
        if (!shifts.length && !claims.length) throw new FinanceRefusal("NOTHING_TO_PAY", "There are no approved timesheets or claims in that period that are not already in a pay run");
        const kmRate = claims.length ? (await loadClaimSettings(db, organisationId)).kmReimbursementRate : null;
        type Person = { name: string; minutes: number; rate: number; classification: string; shiftIds: string[]; claims: Array<{ id: string; kind: ClaimKind; quantity: number; amount: number; status: "approved"; paid: false }> };
        const people = new Map<string, Person>();
        const personFor = (row: Record<string, unknown>) => people.get(row.employee_id as string) ?? { name: row.employee_name as string, minutes: 0, rate: Number(row.hourly_rate ?? 0), classification: (row.classification as string) || (row.job_title as string), shiftIds: [], claims: [] };
        for (const row of shifts) {
          const person = personFor(row);
          person.minutes += paidMinutes({ startsAt: row.starts_at, endsAt: row.ends_at, clockedInAt: row.clocked_in_at, clockedOutAt: row.clocked_out_at }); person.shiftIds.push(row.id);
          people.set(row.employee_id, person);
        }
        for (const row of claims) {
          const person = personFor(row);
          person.claims.push({ id: row.id as string, kind: row.kind as ClaimKind, quantity: Number(row.quantity), amount: Number(row.amount), status: "approved", paid: false });
          people.set(row.employee_id, person);
        }
        const sums = new Map([...people].map(([employeeId, person]) => [employeeId, reimbursement(person.claims, kmRate)] as const));
        if ([...sums.values()].some((sum) => !sum.ok)) throw new FinanceRefusal("KM_RATE_MISSING", "Set the per-km rate paid back to workers first (Finance › Set-up › Travel and expenses). Approved kilometres are waiting to be paid.");
        // Travel time between shifts is paid time, so it needs an hourly rate like any other hours.
        const unpriced = [...new Set([...people].filter(([employeeId, person]) => person.minutes + (sums.get(employeeId)?.travelMinutes ?? 0) > 0 && !(person.rate > 0)).map(([, person]) => person.name))];
        if (unpriced.length) throw new FinanceRefusal("PAY_RATE_MISSING", `Set an hourly rate first for: ${unpriced.slice(0, 6).join(", ")}${unpriced.length > 6 ? ` and ${unpriced.length - 6} more` : ""}`);
        const [period] = await tx`insert into pay_periods (organisation_id, period_start, period_end, payment_date, status) values (${organisationId}, ${input.periodStart}, ${input.periodEnd}, ${input.paymentDate}, 'review') returning id`;
        for (const [employeeId, person] of people) {
          const sum = sums.get(employeeId)!;
          if (!sum.ok) continue;
          const hours = hoursFromMinutes(person.minutes + sum.travelMinutes);
          await tx`insert into payroll_lines (organisation_id, pay_period_id, employee_id, classification, ordinary_hours, gross_pay, reimbursements, status, source)
            values (${organisationId}, ${period!.id}, ${employeeId}, ${person.classification}, ${hours}, ${lineTotal(hours, person.rate)}, ${sum.total}, 'review',
              ${tx.json({ shiftIds: person.shiftIds, hourlyRate: person.rate, claimIds: sum.claimIds, travelMinutes: sum.travelMinutes, km: sum.km, kmRate: sum.kmRate, kmAmount: sum.kmAmount, expenses: sum.expenses })})`;
        }
        if (shifts.length) await tx`update shift_billing set pay_period_id = ${period!.id} where shift_id in ${db(shifts.map((row) => row.id as string))}`;
        if (claims.length) await tx`update shift_claims set pay_period_id = ${period!.id}, updated_at = now() where id in ${db(claims.map((row) => row.id as string))}`;
        return period!.id as string;
      });
    },
    async approvePayRun(organisationId: string, payRunId: string, actorUserId: string) {
      const rows = await sql`update pay_periods set status = 'approved', approved_by = ${actorUserId}, approved_at = now(), updated_at = now() where organisation_id = ${organisationId} and id = ${payRunId} and status = 'review' returning id`;
      if (rows.length) await sql`update payroll_lines set status = 'approved', updated_at = now() where organisation_id = ${organisationId} and pay_period_id = ${payRunId}`;
      return rows.length > 0;
    },
  };
}
export type FinanceStore = ReturnType<typeof createFinanceStore>;
