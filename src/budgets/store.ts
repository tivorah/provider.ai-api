/**
 * Plan budgets on PostgreSQL. Three queries whatever the number of plans: the plans and their lines, invoiced
 * spending, and shifts (delivered but not invoiced, and booked). Every statement is scoped to one organisation.
 *
 * - Invoiced: lines on any invoice that is not void, for the participant, with a service date inside the plan.
 * - Delivered, not invoiced: completed shifts inside the plan with no invoice yet, priced at the shift's own support
 *   item or else the participant's usual one, as the invoice would price them.
 * - Booked: shifts not yet finished inside the plan (draft, published or under way).
 */
import { createDatabaseClient } from "../db/connection.js";
import { categoryOfItem, planBudget, worstOf, type BudgetKey, type BudgetLineInput, type CategorySpend, type PlanBudgetFigures } from "./rules.js";

export interface PlanBudget extends PlanBudgetFigures {
  planId: string; participantId: string; participantName: string; planNumber?: string; management: string;
  startsOn: string; endsOn: string; totalBudget: number; today: string;
  /** Whether anyone has split this plan's budget into lines yet. */
  linesSet: boolean;
  /** Shifts in the plan that have no support item (or a zero rate), so they could not be priced. */
  unpriced: number;
}
/** Plans that need a person, for notifications and the dashboard. */
export interface BudgetAttention {
  over: Array<{ participantId: string; name: string; label: string }>;
  atRisk: Array<{ participantId: string; name: string; label: string; runOutOn?: string }>;
  underused: Array<{ participantId: string; name: string }>;
}
/** The plans that need a person, worst first, from already-worked-out budgets. */
export function attentionOf(budgets: PlanBudget[]): BudgetAttention {
  const result: BudgetAttention = { over: [], atRisk: [], underused: [] };
  for (const budget of budgets) {
    const worst = worstOf(budget);
    const name = budget.participantName;
    if (worst.status === "over") result.over.push({ participantId: budget.participantId, name, label: worst.label });
    else if (worst.status === "at_risk") result.atRisk.push({ participantId: budget.participantId, name, label: worst.label, runOutOn: worst.runOutOn });
    else if (budget.total.status === "underused") result.underused.push({ participantId: budget.participantId, name });
  }
  result.atRisk.sort((a, b) => (a.runOutOn ?? "9999").localeCompare(b.runOutOn ?? "9999"));
  return result;
}
/** Every budget review task's title has this shape, so open ones can be found again. */
export const reviewTitle = (name: string, why: "over" | "at_risk" | "underused") => why === "underused" ? `Plan budget: talk to ${name} about using their plan` : `Plan budget: review ${name}'s ${why === "over" ? "booked supports" : "spending"}`;
const REVIEW_TITLE_MATCH = "Plan budget: %";
export class BudgetRefusal extends Error { constructor(readonly code: string, message: string) { super(message); } }

const day = (value: unknown) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
const money = (value: unknown) => Math.round(Number(value ?? 0) * 100) / 100;

export function createBudgetStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 3);

  /** Figures for the given plans, in the order given. */
  async function figures(organisationId: string, plans: Array<Record<string, unknown>>, today: string): Promise<PlanBudget[]> {
    if (!plans.length) return [];
    const ids = plans.map((plan) => plan.id as string);
    // A shift is priced the way an invoice line would be: hours to two places times the hourly rate, or the rate once for "each".
    const price = sql`round(case when r.unit = 'hour' then round(extract(epoch from s.ends_at - s.starts_at) / 3600.0, 2) * r.rate else r.rate end, 2)`;
    const [lines, invoiced, shifts] = await Promise.all([
      sql`select plan_id, category, allocated, note from plan_budget_lines where organisation_id = ${organisationId} and plan_id = any(${ids}::uuid[])`,
      sql`select pl.id as plan_id, il.support_item_number as code, sum(il.line_total) as amount
        from participant_plans pl
          join invoices i on i.participant_id = pl.participant_id and i.organisation_id = pl.organisation_id and i.status <> 'void'
          join invoice_lines il on il.invoice_id = i.id and il.service_date between pl.starts_on and pl.ends_on
        where pl.organisation_id = ${organisationId} and pl.id = any(${ids}::uuid[])
        group by pl.id, il.support_item_number`,
      sql`select pl.id as plan_id, r.code,
          coalesce(sum(case when s.status = 'completed' and sb.invoice_id is null then ${price} end), 0) as unbilled,
          coalesce(sum(case when s.status in ('draft', 'published', 'in_progress') and s.ends_at > now() then ${price} end), 0) as committed,
          count(*) filter (where (r.id is null or r.rate <= 0) and ((s.status = 'completed' and sb.invoice_id is null) or (s.status in ('draft', 'published', 'in_progress') and s.ends_at > now()))) as unpriced
        from participant_plans pl join organisations o on o.id = pl.organisation_id
          join shifts s on s.participant_id = pl.participant_id and s.organisation_id = pl.organisation_id and (s.starts_at at time zone o.timezone)::date between pl.starts_on and pl.ends_on
          left join participant_billing b on b.participant_id = s.participant_id
          left join support_rates r on r.id = coalesce(s.support_rate_id, b.default_rate_id)
          left join shift_billing sb on sb.shift_id = s.id
        where pl.organisation_id = ${organisationId} and pl.id = any(${ids}::uuid[]) and s.status <> 'cancelled'
        group by pl.id, r.code`,
    ]);
    const linesByPlan = new Map<string, BudgetLineInput[]>();
    for (const row of lines) linesByPlan.set(row.plan_id, [...(linesByPlan.get(row.plan_id) ?? []), { key: row.category as BudgetKey, allocated: money(row.allocated), note: (row.note as string) ?? undefined }]);
    const spendByPlan = new Map<string, CategorySpend[]>();
    const unpricedByPlan = new Map<string, number>();
    for (const row of invoiced) spendByPlan.set(row.plan_id, [...(spendByPlan.get(row.plan_id) ?? []), { category: categoryOfItem(row.code), spent: money(row.amount), unbilled: 0, committed: 0 }]);
    for (const row of shifts) {
      spendByPlan.set(row.plan_id, [...(spendByPlan.get(row.plan_id) ?? []), { category: categoryOfItem(row.code), spent: 0, unbilled: money(row.unbilled), committed: money(row.committed) }]);
      unpricedByPlan.set(row.plan_id, (unpricedByPlan.get(row.plan_id) ?? 0) + Number(row.unpriced));
    }
    return plans.map((plan) => {
      const id = plan.id as string;
      const planLines = linesByPlan.get(id) ?? [];
      const startsOn = day(plan.starts_on), endsOn = day(plan.ends_on), totalBudget = money(plan.total_budget);
      return {
        planId: id, participantId: plan.participant_id as string, participantName: plan.participant_name as string, planNumber: (plan.plan_number as string) ?? undefined, management: plan.management as string,
        startsOn, endsOn, totalBudget, today, linesSet: planLines.length > 0, unpriced: unpricedByPlan.get(id) ?? 0,
        ...planBudget(totalBudget, planLines, spendByPlan.get(id) ?? [], { startsOn, endsOn, today }),
      };
    });
  }

  const today = async (organisationId: string) => day((await sql`select (now() at time zone coalesce(o.timezone, 'Australia/Sydney'))::date as today from organisations o where o.id = ${organisationId}`)[0]?.today ?? new Date());
  const planColumns = sql`pl.id, pl.participant_id, pl.plan_number, pl.management, pl.starts_on, pl.ends_on, pl.total_budget, trim(coalesce(nullif(p.preferred_name, ''), p.first_name) || ' ' || p.last_name) as participant_name`;

  return {
    close: () => sql.end({ timeout: 2 }),
    /** Whether the plan budgets update has been applied. */
    async ready() { try { await sql`select 1 from plan_budget_lines limit 0`; return true; } catch (error) { if (["42P01", "42703"].includes((error as { code?: string }).code ?? "")) return false; throw error; } },

    /**
     * One participant's plan budget: the plan asked for, else the one covering today, else the next to start, else
     * the latest. Undefined when the participant has no plan (or the plan asked for is not theirs).
     */
    async forParticipant(organisationId: string, participantId: string, planId?: string): Promise<PlanBudget | undefined> {
      const now = await today(organisationId);
      const plans = await sql`select ${planColumns} from participant_plans pl join participants p on p.id = pl.participant_id
        where pl.organisation_id = ${organisationId} and pl.participant_id = ${participantId} order by pl.starts_on desc`;
      const chosen = planId ? plans.find((plan) => plan.id === planId)
        : plans.find((plan) => day(plan.starts_on) <= now && day(plan.ends_on) >= now) ?? [...plans].reverse().find((plan) => day(plan.starts_on) > now) ?? plans[0];
      if (!chosen) return undefined;
      return (await figures(organisationId, [chosen], now))[0];
    },

    /** Every active participant's current plan, for the budgets page, the dashboard, notifications and the bot. */
    async current(organisationId: string): Promise<PlanBudget[]> {
      const now = await today(organisationId);
      const plans = await sql`select distinct on (pl.participant_id) ${planColumns} from participant_plans pl join participants p on p.id = pl.participant_id
        where pl.organisation_id = ${organisationId} and p.status = 'active' and pl.starts_on <= ${now}::date and pl.ends_on >= ${now}::date
        order by pl.participant_id, pl.starts_on desc limit 1000`;
      return figures(organisationId, [...plans].sort((a, b) => String(a.participant_name).localeCompare(String(b.participant_name))), now);
    },

    /** Open budget review tasks per participant (the newest), so the bot never makes a second one while one is open. */
    async openReviews(organisationId: string, participantIds: string[]): Promise<Map<string, { id: string; createdAt: string; assignee?: string }>> {
      if (!participantIds.length) return new Map();
      const rows = await sql`select distinct on (t.participant_id) t.participant_id, t.id, t.created_at, nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') as assignee
        from tasks t left join users u on u.id = t.assignee_id
        where t.organisation_id = ${organisationId} and t.participant_id = any(${participantIds}::uuid[]) and t.done_at is null and t.title like ${REVIEW_TITLE_MATCH}
        order by t.participant_id, t.created_at desc`;
      return new Map(rows.map((row) => [row.participant_id as string, { id: row.id as string, createdAt: new Date(row.created_at as string).toISOString(), assignee: (row.assignee as string) ?? undefined }]));
    },
    /** A to-do for a person: look at this participant's budget. Made by the budget bot, so it carries the bot's name. */
    async addReview(organisationId: string, input: { participantId: string; title: string; notes: string; dueOn: string; assigneeId?: string; createdBy?: string; createdByName: string }) {
      const [row] = await sql`insert into tasks (organisation_id, title, notes, due_on, assignee_id, participant_id, created_by, created_by_name)
        values (${organisationId}, ${input.title.slice(0, 200)}, ${input.notes.slice(0, 2000)}, ${input.dueOn}, ${input.assigneeId ?? null}, ${input.participantId}, ${input.createdBy ?? null}, ${input.createdByName}) returning id`;
      return String(row!.id);
    },

    /** Replace a plan's lines. The lines may not add up to more than the plan's total. */
    async saveLines(organisationId: string, participantId: string, planId: string, lines: BudgetLineInput[]) {
      return sql.begin(async (tx) => {
        const [plan] = await tx`select id, total_budget from participant_plans where organisation_id = ${organisationId} and participant_id = ${participantId} and id = ${planId} for update`;
        if (!plan) throw new BudgetRefusal("NOT_FOUND", "Plan not found");
        const sum = Math.round(lines.reduce((total, line) => total + line.allocated * 100, 0)) / 100;
        if (sum > money(plan.total_budget) + 0.005) throw new BudgetRefusal("OVER_TOTAL", `The categories add up to ${sum.toLocaleString("en-AU", { style: "currency", currency: "AUD" })}, more than the plan's total of ${money(plan.total_budget).toLocaleString("en-AU", { style: "currency", currency: "AUD" })}. Change the amounts, or the plan's total first.`);
        const keys = lines.map((line) => line.key);
        await tx`delete from plan_budget_lines where plan_id = ${planId} and organisation_id = ${organisationId} and not (category = any(${keys}::text[]))`;
        for (const line of lines) {
          await tx`insert into plan_budget_lines (organisation_id, plan_id, category, allocated, note) values (${organisationId}, ${planId}, ${line.key}, ${line.allocated.toFixed(2)}, ${line.note ?? null})
            on conflict (plan_id, category) do update set allocated = excluded.allocated, note = excluded.note, updated_at = now()`;
        }
        return { lines: lines.length, total: sum };
      });
    },
  };
}
export type BudgetStore = ReturnType<typeof createBudgetStore>;
