/**
 * A worker's own work, for the shift app and the web: their timesheets, their payslips, a pay summary, and a short brief
 * before each shift (who they are supporting, alerts, who to call, what the last worker handed over).
 *
 * Everything is matched to the signed-in person through the employee record with their email in the business they are
 * in right now, the same way their shifts are. Nobody can read another person's pay or timesheets here.
 */
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import { createDatabaseClient } from "../db/connection.js";
import { hoursFromMinutes, paidMinutes } from "../finance/money.js";
import { categoryLabel } from "../claims/rules.js";
import { claimsInstalled, selectClaims, type Claim } from "../claims/store.js";
import { MemoryRepository } from "../repositories/index.js";

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const DAY = 86_400_000;
const day = (value: unknown) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
const iso = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
export type TimesheetState = "waiting" | "approved" | "in_pay_run" | "paid";
/** A claim as the worker sees it on their own timesheet. */
const ownClaim = (claim: Claim) => ({ id: claim.id, kind: claim.kind, quantity: claim.quantity, amount: claim.amount, category: claim.category, note: claim.note, status: claim.status, reason: claim.reason, hasReceipt: claim.hasReceipt, needsReceipt: claim.needsReceipt, paid: claim.paid, autoApproved: claim.autoApproved });

/** Australian financial year (1 July to 30 June) that a date falls in, as its first day. */
const financialYearStart = (date: string) => { const [year, month] = date.split("-").map(Number) as [number, number]; return `${month >= 7 ? year : year - 1}-07-01`; };

export const myWorkRoutes: FastifyPluginAsync = async (app) => {
  const live = Boolean(process.env.DATABASE_URL) && !(app.repository instanceof MemoryRepository);
  const sql = live ? createDatabaseClient(process.env.DATABASE_URL!, 2) : undefined;
  app.addHook("onClose", async () => { await sql?.end({ timeout: 2 }); });
  app.addHook("preHandler", app.requireAuth);
  const forbidden = (reply: FastifyReply) => reply.code(403).send({ error: { code: "FORBIDDEN", message: "This is for people who work shifts." } });
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "This needs the database to be set up." } });
  const today = async (organisationId: string) => {
    const [row] = await sql!`select to_char(now() at time zone o.timezone, 'YYYY-MM-DD') as today, o.timezone from organisations o where o.id = ${organisationId}`;
    return { today: row!.today as string, timeZone: row!.timezone as string };
  };
  const me = async (organisationId: string, email: string) => {
    const [row] = await sql!`select e.id, e.first_name, e.last_name, e.job_title, coalesce(ep.hourly_rate, 0) as hourly_rate, coalesce(nullif(ep.classification, ''), e.job_title) as classification
      from employees e left join employee_pay ep on ep.employee_id = e.id where e.organisation_id = ${organisationId} and employee_sign_in_email(e.user_id, e.email) = lower(${email}) order by e.user_id is null limit 1`;
    return row ? { id: row.id as string, name: `${row.first_name} ${row.last_name}`, jobTitle: row.job_title as string, hourlyRate: Number(row.hourly_rate), classification: row.classification as string } : undefined;
  };
  const state = (row: Record<string, unknown>, todayIs: string): TimesheetState =>
    row.pay_period_id ? (row.run_status !== "review" && row.run_status !== "draft" && day(row.payment_date) <= todayIs ? "paid" : "in_pay_run") : row.timesheet_status === "approved" ? "approved" : "waiting";

  /** Completed shifts as timesheet lines, newest first, with where each one is up to on its way to being paid. */
  app.get("/me/timesheets", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "perform")) return forbidden(reply);
    if (!sql) return unavailable(reply);
    const { today: todayIs } = await today(principal.organisation.id);
    const query = z.object({ from: isoDay.optional(), to: isoDay.optional() }).safeParse(request.query);
    const to = (query.success && query.data.to) || todayIs;
    const from = (query.success && query.data.from) || new Date(new Date(`${to}T00:00:00Z`).getTime() - 27 * DAY).toISOString().slice(0, 10);
    if (from > to || new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime() > 186 * DAY) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose up to six months at a time" } });
    const worker = await me(principal.organisation.id, principal.email);
    if (!worker) return { data: { linked: false, from, to, items: [], totals: { hours: 0, waiting: 0, approved: 0, inPayRun: 0, paid: 0 } } };
    const rows = await sql`select s.id, s.starts_at, s.ends_at, s.clocked_in_at, s.clocked_out_at, s.location, (s.starts_at at time zone o.timezone)::date as local_date,
        trim(coalesce(nullif(p.preferred_name, ''), p.first_name) || ' ' || p.last_name) as participant, coalesce(sb.timesheet_status, 'pending') as timesheet_status, sb.pay_period_id, pp.status as run_status, pp.payment_date
      from shifts s join organisations o on o.id = s.organisation_id join participants p on p.id = s.participant_id left join shift_billing sb on sb.shift_id = s.id left join pay_periods pp on pp.id = sb.pay_period_id
      where s.organisation_id = ${principal.organisation.id} and s.employee_id = ${worker.id} and s.status = 'completed'
        and (s.starts_at at time zone o.timezone)::date between ${from}::date and ${to}::date
      order by s.starts_at desc limit 500`;
    const items = rows.map((row) => ({
      shiftId: row.id as string, date: day(row.local_date), participant: row.participant as string, location: row.location as string,
      rosteredStart: iso(row.starts_at)!, rosteredEnd: iso(row.ends_at)!, clockedIn: iso(row.clocked_in_at), clockedOut: iso(row.clocked_out_at),
      hours: hoursFromMinutes(paidMinutes({ startsAt: row.starts_at, endsAt: row.ends_at, clockedInAt: row.clocked_in_at, clockedOutAt: row.clocked_out_at })),
      state: state(row, todayIs), paymentDate: row.payment_date ? day(row.payment_date) : undefined,
      claims: [] as Array<ReturnType<typeof ownClaim>>,
    }));
    // Travel and expenses claimed on each shift, so the worker can see where each one is up to.
    const claims = await selectClaims(sql, principal.organisation.id, { shiftIds: items.map((item) => item.shiftId) });
    for (const claim of claims) items.find((item) => item.shiftId === claim.shiftId)?.claims.push(ownClaim(claim));
    const sum = (wanted?: TimesheetState) => Math.round(items.filter((item) => !wanted || item.state === wanted).reduce((total, item) => total + item.hours, 0) * 100) / 100;
    const claimTotal = (wanted: (claim: Claim) => boolean) => Math.round(claims.filter(wanted).reduce((total, claim) => total + (claim.kind === "expense" ? claim.amount : 0), 0) * 100) / 100;
    return { data: { linked: true, from, to, items, totals: { hours: sum(), waiting: sum("waiting"), approved: sum("approved"), inPayRun: sum("in_pay_run"), paid: sum("paid"),
      claims: { waiting: claims.filter((claim) => claim.status === "pending").length, rejected: claims.filter((claim) => claim.status === "rejected").length, expensesWaiting: claimTotal((claim) => claim.status === "pending"), expensesApproved: claimTotal((claim) => claim.status === "approved" && !claim.paid) } } } };
  });

  /** Payslips: every finished pay run this person was paid in, newest first. Pay runs still being checked are not shown. */
  app.get("/me/payslips", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "perform")) return forbidden(reply);
    if (!sql) return unavailable(reply);
    const worker = await me(principal.organisation.id, principal.email);
    if (!worker) return { data: { linked: false, items: [] } };
    const rows = await sql`select pp.id, pp.period_start, pp.period_end, pp.payment_date, l.ordinary_hours, l.gross_pay, l.reimbursements from payroll_lines l join pay_periods pp on pp.id = l.pay_period_id
      where l.organisation_id = ${principal.organisation.id} and l.employee_id = ${worker.id} and pp.status not in ('draft', 'review') order by pp.payment_date desc limit 60`;
    return { data: { linked: true, items: rows.map((row) => ({ id: row.id as string, periodStart: day(row.period_start), periodEnd: day(row.period_end), paymentDate: day(row.payment_date), hours: Number(row.ordinary_hours), gross: Number(row.gross_pay), reimbursements: Number(row.reimbursements ?? 0) })) } };
  });

  app.get("/me/payslips/:id", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "perform")) return forbidden(reply);
    if (!sql) return unavailable(reply);
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    const worker = await me(principal.organisation.id, principal.email);
    const notFound = () => reply.code(404).send({ error: { code: "NOT_FOUND", message: "Payslip not found" } });
    if (!params.success || !worker) return notFound();
    const [line] = await sql`select pp.id, pp.period_start, pp.period_end, pp.payment_date, l.classification, l.ordinary_hours, l.gross_pay, l.reimbursements, l.source from payroll_lines l join pay_periods pp on pp.id = l.pay_period_id
      where l.organisation_id = ${principal.organisation.id} and l.employee_id = ${worker.id} and pp.id = ${params.data.id} and pp.status not in ('draft', 'review')`;
    if (!line) return notFound();
    const paymentDate = day(line.payment_date);
    const [settings] = await sql`select business_name, abn, payroll_mode, payroll_provider from finance_settings where organisation_id = ${principal.organisation.id}`;
    const [ytd] = await sql`select coalesce(sum(l.gross_pay), 0) as gross, coalesce(sum(l.ordinary_hours), 0) as hours from payroll_lines l join pay_periods pp on pp.id = l.pay_period_id
      where l.organisation_id = ${principal.organisation.id} and l.employee_id = ${worker.id} and pp.status not in ('draft', 'review') and pp.payment_date between ${financialYearStart(paymentDate)}::date and ${paymentDate}::date`;
    const source = (line.source ?? {}) as { shiftIds?: string[]; hourlyRate?: number; claimIds?: string[]; travelMinutes?: number; km?: number; kmRate?: number; kmAmount?: number; expenses?: number };
    const paidClaims = source.claimIds?.length && (await claimsInstalled(sql)) ? await selectClaims(sql, principal.organisation.id, { ids: source.claimIds }) : [];
    const shifts = source.shiftIds?.length ? await sql`select s.id, s.starts_at, s.ends_at, s.clocked_in_at, s.clocked_out_at, (s.starts_at at time zone o.timezone)::date as local_date,
        trim(coalesce(nullif(p.preferred_name, ''), p.first_name) || ' ' || p.last_name) as participant
      from shifts s join organisations o on o.id = s.organisation_id join participants p on p.id = s.participant_id where s.organisation_id = ${principal.organisation.id} and s.id in ${sql(source.shiftIds)} order by s.starts_at` : [];
    const rate = Number(source.hourlyRate ?? 0);
    const travelMinutes = Number(source.travelMinutes ?? 0);
    return { data: {
      id: line.id as string, periodStart: day(line.period_start), periodEnd: day(line.period_end), paymentDate,
      employer: { name: (settings?.business_name as string) || principal.organisation.name, abn: (settings?.abn as string) || undefined },
      employee: { name: worker.name, classification: (line.classification as string) || worker.classification },
      hourlyRate: rate, hours: Number(line.ordinary_hours), gross: Number(line.gross_pay),
      // Travel time between shifts is paid time and is part of the hours and gross pay above.
      travelTime: travelMinutes > 0 ? { minutes: travelMinutes, hours: hoursFromMinutes(travelMinutes), amount: Math.round(hoursFromMinutes(travelMinutes) * rate * 100) / 100 } : undefined,
      // Money paid back for kilometres and expenses. Not wages, so not part of gross pay.
      reimbursements: {
        total: Number(line.reimbursements ?? 0),
        km: Number(source.km ?? 0) > 0 ? { km: Number(source.km), rate: Number(source.kmRate ?? 0), amount: Number(source.kmAmount ?? 0) } : undefined,
        expenses: paidClaims.filter((claim) => claim.kind === "expense").map((claim) => ({ id: claim.id, date: claim.date, label: claim.category ? categoryLabel[claim.category] : "Expense", note: claim.note || undefined, amount: claim.amount })),
      },
      yearToDate: { from: financialYearStart(paymentDate), gross: Number(ytd!.gross), hours: Number(ytd!.hours) },
      shifts: shifts.map((row) => { const hours = hoursFromMinutes(paidMinutes({ startsAt: row.starts_at, endsAt: row.ends_at, clockedInAt: row.clocked_in_at, clockedOutAt: row.clocked_out_at })); return { shiftId: row.id as string, date: day(row.local_date), participant: row.participant as string, hours, amount: Math.round(hours * rate * 100) / 100 }; }),
      // VivaWorkbench works out gross pay from approved hours. Tax, super and take-home pay come from the business's payroll.
      taxAndSuper: settings?.payroll_mode === "external" && settings?.payroll_provider ? `Tax withheld, super and your take-home pay are on the payslip from ${settings.payroll_provider}.` : "Tax withheld, super and your take-home pay are not worked out in VivaWorkbench yet. Your employer's payroll provides them.",
    } };
  });

  /** The numbers for the top of the Pay screen. */
  app.get("/me/pay-summary", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "perform")) return forbidden(reply);
    if (!sql) return unavailable(reply);
    const worker = await me(principal.organisation.id, principal.email);
    if (!worker) return { data: { linked: false } };
    const { today: todayIs } = await today(principal.organisation.id);
    // Hours not yet in a pay run: completed shifts since the last pay run this person was in.
    const [open] = await sql`select coalesce(sum(case when coalesce(sb.timesheet_status, 'pending') = 'approved' then 1 else 0 end), 0) as approved_count, count(*) as shifts,
        coalesce(json_agg(json_build_object('s', s.starts_at, 'e', s.ends_at, 'i', s.clocked_in_at, 'o', s.clocked_out_at, 'a', coalesce(sb.timesheet_status, 'pending'))) filter (where s.id is not null), '[]') as rows
      from shifts s left join shift_billing sb on sb.shift_id = s.id where s.organisation_id = ${principal.organisation.id} and s.employee_id = ${worker.id} and s.status = 'completed' and sb.pay_period_id is null
        and s.starts_at > now() - interval '62 days'`;
    const pending = ((open?.rows ?? []) as Array<{ s: string; e: string; i?: string; o?: string; a: string }>).map((row) => ({ hours: hoursFromMinutes(paidMinutes({ startsAt: row.s, endsAt: row.e, clockedInAt: row.i, clockedOutAt: row.o })), approved: row.a === "approved" }));
    const total = (rows: typeof pending) => Math.round(rows.reduce((sum, row) => sum + row.hours, 0) * 100) / 100;
    const [next] = await sql`select pp.payment_date, l.gross_pay from payroll_lines l join pay_periods pp on pp.id = l.pay_period_id where l.employee_id = ${worker.id} and pp.payment_date >= ${todayIs}::date order by pp.payment_date limit 1`;
    const [last] = await sql`select pp.id, pp.payment_date, l.gross_pay, l.ordinary_hours from payroll_lines l join pay_periods pp on pp.id = l.pay_period_id
      where l.employee_id = ${worker.id} and pp.status not in ('draft', 'review') and pp.payment_date <= ${todayIs}::date order by pp.payment_date desc limit 1`;
    const claims = (await claimsInstalled(sql)) ? (await selectClaims(sql, principal.organisation.id, { employeeId: worker.id })).filter((claim) => !claim.paid && claim.status !== "rejected") : [];
    const [upcoming] = await sql`select count(*)::int as count, min(starts_at) as next from shifts s where s.organisation_id = ${principal.organisation.id} and s.employee_id = ${worker.id} and s.status = 'published' and s.starts_at between now() and now() + interval '7 days'`;
    return { data: {
      linked: true, employeeName: worker.name, classification: worker.classification, hourlyRate: worker.hourlyRate,
      notYetPaid: { hours: total(pending), approvedHours: total(pending.filter((row) => row.approved)), waitingHours: total(pending.filter((row) => !row.approved)), shifts: Number(open?.shifts ?? 0) },
      nextPayment: next ? { date: day(next.payment_date), gross: Number(next.gross_pay) } : undefined,
      claims: { waiting: claims.filter((claim) => claim.status === "pending").length, approved: claims.filter((claim) => claim.status === "approved").length, expenses: Math.round(claims.filter((claim) => claim.kind === "expense").reduce((sum, claim) => sum + claim.amount, 0) * 100) / 100, km: Math.round(claims.filter((claim) => claim.kind === "participant_km" || claim.kind === "travel_km").reduce((sum, claim) => sum + claim.quantity, 0) * 100) / 100 },
      lastPayslip: last ? { id: last.id as string, date: day(last.payment_date), gross: Number(last.gross_pay), hours: Number(last.ordinary_hours) } : undefined,
      week: { shifts: upcoming?.count ?? 0, next: iso(upcoming?.next) },
    } };
  });

  /**
   * Before a shift: who they are supporting (and how they like to be called), alerts, communication, who to call, and the
   * last note from the shift before. Only for the worker on the shift, from two weeks before it until two days after.
   */
  app.get("/shifts/:shiftId/brief", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "perform")) return forbidden(reply);
    if (!sql) return unavailable(reply);
    const params = z.object({ shiftId: z.string().uuid() }).safeParse(request.params);
    const notFound = () => reply.code(404).send({ error: { code: "NOT_FOUND", message: "Shift not found" } });
    if (!params.success) return notFound();
    const [shift] = await sql`select s.id, s.participant_id, s.starts_at, s.ends_at, s.location, s.notes, p.first_name, p.last_name, p.preferred_name, p.phone, p.critical_alerts, p.communication_preferences
      from shifts s join employees e on e.id = s.employee_id join participants p on p.id = s.participant_id
      where s.organisation_id = ${principal.organisation.id} and s.id = ${params.data.shiftId} and employee_sign_in_email(e.user_id, e.email) = lower(${principal.email}) and s.status <> 'cancelled'
        and s.starts_at <= now() + interval '14 days' and s.ends_at >= now() - interval '2 days'`;
    if (!shift) return notFound();
    const [contact] = await sql`select name, relationship, phone from participant_representatives where organisation_id = ${principal.organisation.id} and participant_id = ${shift.participant_id} order by is_primary desc, created_at limit 1`;
    const [handover] = await sql`select n.body, n.wellbeing, n.created_at, trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')) as author from shift_notes n join shifts s on s.id = n.shift_id left join users u on u.id = n.author_user_id
      where n.organisation_id = ${principal.organisation.id} and n.participant_id = ${shift.participant_id} and n.shift_id <> ${shift.id} and s.starts_at < ${shift.starts_at} and n.status <> 'returned'
      order by s.starts_at desc, n.created_at desc limit 1`;
    const preferences = (shift.communication_preferences ?? {}) as Record<string, unknown>;
    const communication = Object.entries(preferences).filter(([, value]) => typeof value === "string" && value.trim()).map(([key, value]) => ({ label: key.replace(/([A-Z])/g, " $1").replace(/^./, (letter) => letter.toUpperCase()), value: String(value) }));
    return { data: {
      shiftId: shift.id as string, location: shift.location as string, notes: (shift.notes as string) || undefined,
      participant: { name: `${shift.first_name} ${shift.last_name}`, preferredName: (shift.preferred_name as string) || undefined, phone: (shift.phone as string) || undefined, alerts: (shift.critical_alerts as string[]) ?? [], communication },
      contact: contact ? { name: contact.name as string, relationship: contact.relationship as string, phone: (contact.phone as string) || undefined } : undefined,
      handover: handover ? { body: String(handover.body).slice(0, 800), wellbeing: (handover.wellbeing as string) || undefined, author: (handover.author as string) || "Another worker", at: iso(handover.created_at)! } : undefined,
    } };
  });
};
