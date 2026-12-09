/**
 * Finance work for a disability provider: rates, billing contacts, invoices built from completed shifts,
 * timesheet approval and pay runs. Reading needs `finance.read`; anything that changes money needs `finance.manage`.
 */
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { requirePermission } from "../auth/permissions.js";
import { MemoryRepository } from "../repositories/index.js";
import { csv } from "../finance/money.js";
import { budgetsFor } from "../budgets/shared.js";
import { worstOf } from "../budgets/rules.js";
import { createFinanceStore, FinanceRefusal, type FinanceStore } from "../finance/store.js";

const id = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-11-21");
const range = z.object({ from: date, to: date }).refine((value) => value.from <= value.to, "The end date is before the start date").refine((value) => (Date.parse(value.to) - Date.parse(value.from)) / 86_400_000 <= 366, "Choose a period of a year or less");
const money = z.coerce.number().min(0).max(100_000).transform((value) => Math.round(value * 100) / 100);
const refusalStatus: Record<string, number> = { NOT_FOUND: 404, INVALID_STATE: 409, PAYROLL_EXTERNAL: 409, NOTHING_TO_PAY: 409, PAY_RATE_MISSING: 409, PAY_RUN_EXISTS: 409, KM_RATE_MISSING: 409 };

export const financeWorkRoutes: FastifyPluginAsync = async (app) => {
  const budgetStore = budgetsFor(app);
  /** The worst line of each active participant's current plan, when it needs attention. Never stops invoicing if it fails. */
  const planBudgets = async (organisationId: string) => {
    const found = new Map<string, { status: string; label: string; remaining: number; runOutOn?: string }>();
    try {
      if (!budgetStore || !(await budgetStore.ready())) return found;
      for (const budget of await budgetStore.current(organisationId)) {
        const worst = worstOf(budget);
        if (worst.status === "over" || worst.status === "at_risk") found.set(budget.participantId, { status: worst.status, label: worst.label, remaining: worst.remaining, runOutOn: worst.runOutOn });
      }
    } catch (error) { app.log.warn({ reason: (error as Error).message }, "plan budgets unavailable for invoicing"); }
    return found;
  };
  // These features live in PostgreSQL. Without a database (tests, demo memory mode) they answer "not available".
  const store: FinanceStore | undefined = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createFinanceStore(process.env.DATABASE_URL) : undefined;
  app.addHook("onClose", async () => { await store?.close(); });
  app.addHook("preHandler", app.requireAuth);
  const read = requirePermission("finance", "read");
  const manage = requirePermission("finance", "manage");
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Finance needs the database to be set up." } });
  const invalid = (reply: FastifyReply, message = "Check the details and try again", error?: z.ZodError) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message, ...(error ? { fields: error.flatten().fieldErrors } : {}) } });
  /** Turns a refused money action into a clear answer; anything else is a real error. */
  const refused = (reply: FastifyReply, error: unknown) => { if (error instanceof FinanceRefusal) return reply.code(refusalStatus[error.code] ?? 409).send({ error: { code: error.code, message: error.message } }); throw error; };
  const audit = (request: { principal?: { id: string; organisation: { id: string } }; id: string; ip: string }, action: string, entityType: string, entityId: string, metadata: Record<string, unknown> = {}) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType, entityId, requestId: request.id, ipAddress: request.ip, metadata });
  const org = (request: { principal?: { organisation: { id: string } } }) => request.principal!.organisation.id;

  // ── Set-up ─────────────────────────────────────────────────────────────────
  app.get("/finance/settings", { preHandler: read }, async (request, reply) => (store ? { data: await store.getSettings(org(request)) } : unavailable(reply)));
  app.patch("/finance/settings", { preHandler: manage }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const parsed = z.object({ invoicePrefix: z.string().trim().min(1).max(12).regex(/^[A-Za-z0-9-]+$/, "Letters, numbers and dashes only"), paymentTermsDays: z.coerce.number().int().min(0).max(120), gstRegistered: z.boolean(), businessName: z.string().trim().max(160), abn: z.string().trim().max(20), paymentDetails: z.string().trim().max(600), payrollMode: z.enum(["built_in", "external"]), payrollProvider: z.string().trim().max(80) }).partial().strict().safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the finance settings", parsed.error);
    const saved = await store.updateSettings(org(request), parsed.data);
    await audit(request, "finance.settings_updated", "organisation", org(request), { fields: Object.keys(parsed.data) });
    return { data: saved };
  });
  app.get("/finance/rates", { preHandler: read }, async (request, reply) => (store ? { data: await store.listRates(org(request)) } : unavailable(reply)));
  app.put("/finance/rates", { preHandler: manage }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const parsed = z.object({ id: id.optional(), code: z.string().trim().max(40).default(""), name: z.string().trim().min(2).max(120), unit: z.enum(["hour", "each", "km"]).default("hour"), rate: money, gstFree: z.boolean().default(true), active: z.boolean().default(true) }).strict().safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the rate", parsed.error);
    const saved = await store.saveRate(org(request), parsed.data);
    if (!saved) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Rate not found" } });
    await audit(request, parsed.data.id ? "finance.rate_updated" : "finance.rate_created", "support_rate", saved.id, { rate: saved.rate });
    return { data: saved };
  });
  app.get("/finance/billing", { preHandler: read }, async (request, reply) => (store ? { data: await store.listBilling(org(request)) } : unavailable(reply)));
  app.put("/finance/billing/:participantId", { preHandler: manage }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ participantId: id }).safeParse(request.params);
    const body = z.object({ payerType: z.enum(["plan_managed", "self_managed", "ndia_managed"]), payerName: z.string().trim().max(160).default(""), payerEmail: z.union([z.literal(""), z.string().trim().toLowerCase().email().max(254)]).default(""), defaultRateId: id.nullable().default(null) }).strict().safeParse(request.body);
    if (!params.success || !body.success) return invalid(reply, "Check who this participant’s invoices go to", body.success ? undefined : body.error);
    if (!(await store.saveBilling(org(request), params.data.participantId, body.data))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Participant not found" } });
    await audit(request, "finance.billing_updated", "participant", params.data.participantId, { payerType: body.data.payerType });
    return { data: { saved: true } };
  });
  app.get("/finance/pay", { preHandler: read }, async (request, reply) => (store ? { data: await store.listPay(org(request)) } : unavailable(reply)));
  app.put("/finance/pay/:employeeId", { preHandler: manage }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ employeeId: id }).safeParse(request.params);
    const body = z.object({ hourlyRate: money, classification: z.string().trim().max(80).default("") }).strict().safeParse(request.body);
    if (!params.success || !body.success) return invalid(reply, "Check the pay rate", body.success ? undefined : body.error);
    if (!(await store.savePay(org(request), params.data.employeeId, body.data))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Team member not found" } });
    await audit(request, "finance.pay_rate_updated", "employee", params.data.employeeId);
    return { data: { saved: true } };
  });

  // ── Invoices ───────────────────────────────────────────────────────────────
  app.get("/finance/unbilled", { preHandler: read }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const query = range.safeParse(request.query);
    if (!query.success) return invalid(reply, "Choose a valid period", query.error);
    const [groups, budgets] = await Promise.all([store.unbilled(org(request), query.data.from, query.data.to), planBudgets(org(request))]);
    // Each participant's plan, so an invoice that would take a plan past its budget is seen before it is raised.
    return { data: groups.map((group) => { const budget = budgets.get(group.participantId); return budget ? { ...group, budget } : group; }) };
  });
  app.post("/finance/invoices/generate", { preHandler: manage, config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const parsed = z.object({ from: date, to: date, participantIds: z.array(id).max(500).optional() }).strict().safeParse(request.body);
    if (!parsed.success || parsed.data.from > parsed.data.to) return invalid(reply, "Choose a valid period", parsed.success ? undefined : parsed.error);
    const result = await store.generateInvoices(org(request), parsed.data.from, parsed.data.to, parsed.data.participantIds);
    await audit(request, "finance.invoices_generated", "organisation", org(request), { from: parsed.data.from, to: parsed.data.to, created: result.created.length, skipped: result.skipped.length });
    return reply.code(201).send({ data: result });
  });
  app.get("/finance/invoices", { preHandler: read }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const query = z.object({ status: z.enum(["draft", "approved", "sent", "paid", "void"]).optional() }).safeParse(request.query);
    if (!query.success) return invalid(reply, "Check the status");
    return { data: await store.listInvoices(org(request), query.data.status) };
  });
  app.get("/finance/invoices/:invoiceId", { preHandler: read }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ invoiceId: id }).safeParse(request.params);
    const invoice = params.success ? await store.getInvoice(org(request), params.data.invoiceId) : undefined;
    return invoice ? { data: invoice } : reply.code(404).send({ error: { code: "NOT_FOUND", message: "Invoice not found" } });
  });
  app.post("/finance/invoices/:invoiceId/:action", { preHandler: manage }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ invoiceId: id, action: z.enum(["approve", "send", "pay", "void"]) }).safeParse(request.params);
    const body = z.object({ paidOn: date.optional() }).strict().safeParse(request.body ?? {});
    if (!params.success || !body.success) return invalid(reply);
    try { await store.actOnInvoice(org(request), params.data.invoiceId, params.data.action, body.data.paidOn); } catch (error) { return refused(reply, error); }
    await audit(request, `finance.invoice_${params.data.action === "pay" ? "paid" : params.data.action === "send" ? "sent" : `${params.data.action}d`.replace("voidd", "voided")}`, "invoice", params.data.invoiceId);
    return { data: await store.getInvoice(org(request), params.data.invoiceId) };
  });

  // ── Timesheets and pay ─────────────────────────────────────────────────────
  app.get("/finance/timesheets", { preHandler: read }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const query = range.safeParse(request.query);
    if (!query.success) return invalid(reply, "Choose a valid period", query.error);
    return { data: await store.timesheets(org(request), query.data.from, query.data.to) };
  });
  app.post("/finance/timesheets/approval", { preHandler: manage }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const parsed = z.object({ shiftIds: z.array(id).min(1).max(1000), approved: z.boolean() }).strict().safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Choose at least one timesheet", parsed.error);
    const changed = await store.setTimesheets(org(request), parsed.data.shiftIds, parsed.data.approved, request.principal!.id);
    await audit(request, parsed.data.approved ? "finance.timesheets_approved" : "finance.timesheets_unapproved", "organisation", org(request), { count: changed });
    return { data: { changed } };
  });
  /** Approved hours for another payroll system: one row per shift. */
  app.get("/finance/timesheets/export", { preHandler: read }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const query = range.safeParse(request.query);
    if (!query.success) return invalid(reply, "Choose a valid period", query.error);
    const rows = (await store.timesheets(org(request), query.data.from, query.data.to)).filter((row) => row.status === "approved");
    await audit(request, "finance.timesheets_exported", "organisation", org(request), { from: query.data.from, to: query.data.to, rows: rows.length });
    return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="approved-hours-${query.data.from}-to-${query.data.to}.csv"`)
      .send(csv([["Employee", "Participant", "Date", "Start", "End", "Hours", "Source", "Travel time (minutes)", "Kilometres", "Expenses"], ...rows.map((row) => {
        const approved = row.claims.filter((claim) => claim.status === "approved");
        const sum = (kinds: string[], pick: (claim: (typeof approved)[number]) => number) => Math.round(approved.filter((claim) => kinds.includes(claim.kind)).reduce((total, claim) => total + pick(claim), 0) * 100) / 100;
        return [row.employeeName, row.participantName, row.date, row.startsAt, row.endsAt, row.hours, row.clocked ? "Clocked" : "Rostered", sum(["travel_time"], (claim) => claim.quantity), sum(["participant_km", "travel_km"], (claim) => claim.quantity), sum(["expense"], (claim) => claim.amount)];
      })]));
  });
  app.get("/finance/pay-runs", { preHandler: read }, async (request, reply) => (store ? { data: await store.listPayRuns(org(request)) } : unavailable(reply)));
  app.post("/finance/pay-runs", { preHandler: manage }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const parsed = z.object({ periodStart: date, periodEnd: date, paymentDate: date }).strict().refine((value) => value.periodStart <= value.periodEnd, "The period ends before it starts").safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the pay period dates", parsed.error);
    try {
      const payRunId = await store.createPayRun(org(request), parsed.data);
      await audit(request, "finance.pay_run_created", "pay_period", payRunId, parsed.data);
      return reply.code(201).send({ data: await store.getPayRun(org(request), payRunId) });
    } catch (error) { return refused(reply, error); }
  });
  app.get("/finance/pay-runs/:payRunId", { preHandler: read }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ payRunId: id }).safeParse(request.params);
    const run = params.success ? await store.getPayRun(org(request), params.data.payRunId) : undefined;
    return run ? { data: run } : reply.code(404).send({ error: { code: "NOT_FOUND", message: "Pay run not found" } });
  });
  app.post("/finance/pay-runs/:payRunId/approve", { preHandler: manage }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ payRunId: id }).safeParse(request.params);
    if (!params.success || !(await store.approvePayRun(org(request), params.data.payRunId, request.principal!.id))) return reply.code(409).send({ error: { code: "INVALID_STATE", message: "Only a pay run in review can be approved" } });
    await audit(request, "finance.pay_run_approved", "pay_period", params.data.payRunId);
    return { data: await store.getPayRun(org(request), params.data.payRunId) };
  });
  app.get("/finance/pay-runs/:payRunId/export", { preHandler: read }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ payRunId: id }).safeParse(request.params);
    const run = params.success ? await store.getPayRun(org(request), params.data.payRunId) : undefined;
    if (!run) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Pay run not found" } });
    await audit(request, "finance.pay_run_exported", "pay_period", run.id);
    return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="pay-run-${run.periodStart}-to-${run.periodEnd}.csv"`)
      .send(csv([["Employee", "Classification", "Hours (including travel time)", "Travel time (minutes)", "Gross pay (before tax and super)", "Kilometres", "Expenses", "Reimbursements (not wages)", "Period start", "Period end", "Payment date"], ...run.lines.map((line) => [line.employeeName, line.classification, line.hours, line.travelMinutes, line.gross, line.km, line.expenses, line.reimbursements, run.periodStart, run.periodEnd, run.paymentDate])]));
  });
};
