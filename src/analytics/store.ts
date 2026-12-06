/**
 * Analytics: how the business is going, worked out in the database from shifts, invoices, candidates and plans.
 * Every figure is for one organisation, and weeks follow the organisation's own time zone (Monday to Sunday).
 */
import { createDatabaseClient } from "../db/connection.js";

export const analyticsPeriods = [4, 12, 26] as const;
export interface WeekRow { weekStart: string; hours: number; completed: number; cancelled: number; unfilled: number }
export interface Ranked { name: string; hours: number; shifts: number }
export interface Analytics {
  period: { weeks: number; from: string; to: string };
  totals: { hours: number; completed: number; cancelled: number; unfilled: number; fillRate: number | null; notesRate: number | null };
  /** The same length of time immediately before, for "up/down on the previous period". */
  previous: { hours: number; completed: number; cancelled: number };
  upcoming: { shifts: number; unfilled: number };
  people: { activeParticipants: number; activeWorkers: number };
  weekly: WeekRow[];
  workers?: Ranked[]; participants?: Ranked[];
  pipeline?: Array<{ stage: string; count: number }>;
  planManagement?: Array<{ management: string; count: number }>;
  finance?: { invoiced: number; previousInvoiced: number; paid: number; outstanding: number; drafts: number };
}
/** Which parts the person is allowed to see; the rest are left out of the answer entirely. */
export interface AnalyticsScope { workers: boolean; participants: boolean; recruitment: boolean; finance: boolean }
const missingTable = (error: unknown) => (error as { code?: string }).code === "42P01";
const round = (value: unknown, places = 1) => Math.round(Number(value ?? 0) * 10 ** places) / 10 ** places;

export function createAnalyticsStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 2);
  return {
    close: () => sql.end({ timeout: 2 }),
    async read(organisationId: string, weeks: number, scope: AnalyticsScope): Promise<Analytics> {
      const [organisation] = await sql`select timezone from organisations where id = ${organisationId}`;
      const zone = (organisation?.timezone as string) ?? "Australia/Sydney";
      // The period is whole weeks ending with the current one; "previous" is the same number of weeks before it.
      const [bounds] = await sql`select (date_trunc('week', now() at time zone ${zone})::date - ${(weeks - 1) * 7}::int) as start_day, (date_trunc('week', now() at time zone ${zone})::date - ${(weeks * 2 - 1) * 7}::int) as previous_day, (now() at time zone ${zone})::date as today`;
      const start = bounds!.start_day as Date | string; const previousStart = bounds!.previous_day as Date | string;
      const day = (value: Date | string) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
      const from = sql`(${day(start)}::date::timestamp at time zone ${zone})`; const previousFrom = sql`(${day(previousStart)}::date::timestamp at time zone ${zone})`;
      const hours = sql`extract(epoch from (s.ends_at - s.starts_at)) / 3600`;
      const unfilled = sql`s.status not in ('cancelled', 'completed') and s.employee_id is null`;

      const weekly = await sql`
        with weeks as (select generate_series(${day(start)}::date, date_trunc('week', now() at time zone ${zone})::date, interval '7 days')::date as week_start),
        past as (select date_trunc('week', s.starts_at at time zone ${zone})::date as week_start, s.status, s.employee_id, ${hours} as hours from shifts s where s.organisation_id = ${organisationId} and s.starts_at >= ${from} and s.starts_at < now())
        select w.week_start::text, coalesce(sum(p.hours) filter (where p.status = 'completed'), 0) as hours, count(*) filter (where p.status = 'completed') as completed,
          count(*) filter (where p.status = 'cancelled') as cancelled, count(*) filter (where p.status not in ('cancelled', 'completed') and p.employee_id is null) as unfilled
        from weeks w left join past p using (week_start) group by w.week_start order by w.week_start`;
      const [totals] = await sql`select count(*) filter (where s.status <> 'cancelled') as wanted, count(*) filter (where s.status <> 'cancelled' and s.employee_id is not null) as staffed,
          count(*) filter (where s.status = 'completed') as completed,
          count(*) filter (where s.status = 'completed' and (s.completion_note is not null or exists (select 1 from shift_notes n where n.shift_id = s.id))) as noted
        from shifts s where s.organisation_id = ${organisationId} and s.starts_at >= ${from} and s.starts_at < now()`;
      const [previous] = await sql`select coalesce(sum(${hours}) filter (where s.status = 'completed'), 0) as hours, count(*) filter (where s.status = 'completed') as completed, count(*) filter (where s.status = 'cancelled') as cancelled
        from shifts s where s.organisation_id = ${organisationId} and s.starts_at >= ${previousFrom} and s.starts_at < ${from}`;
      const [upcoming] = await sql`select count(*) filter (where s.status <> 'cancelled') as shifts, count(*) filter (where ${unfilled}) as unfilled from shifts s where s.organisation_id = ${organisationId} and s.starts_at >= now() and s.starts_at < now() + interval '14 days'`;
      const [people] = await sql`select (select count(*) from participants where organisation_id = ${organisationId} and status = 'active') as participants, (select count(*) from employees where organisation_id = ${organisationId} and status = 'active') as workers`;
      const weekRows: WeekRow[] = weekly.map((row) => ({ weekStart: row.week_start as string, hours: round(row.hours), completed: Number(row.completed), cancelled: Number(row.cancelled), unfilled: Number(row.unfilled) }));
      const sum = (key: "hours" | "completed" | "cancelled" | "unfilled") => round(weekRows.reduce((total, row) => total + row[key], 0));
      const result: Analytics = {
        period: { weeks, from: day(start), to: day(bounds!.today as Date | string) },
        totals: { hours: sum("hours"), completed: sum("completed"), cancelled: sum("cancelled"), unfilled: sum("unfilled"), fillRate: Number(totals!.wanted) ? round(Number(totals!.staffed) / Number(totals!.wanted), 3) : null, notesRate: Number(totals!.completed) ? round(Number(totals!.noted) / Number(totals!.completed), 3) : null },
        previous: { hours: round(previous!.hours), completed: Number(previous!.completed), cancelled: Number(previous!.cancelled) },
        upcoming: { shifts: Number(upcoming!.shifts), unfilled: Number(upcoming!.unfilled) },
        people: { activeParticipants: Number(people!.participants), activeWorkers: Number(people!.workers) },
        weekly: weekRows,
      };
      const ranked = (rows: Array<Record<string, unknown>>): Ranked[] => rows.map((row) => ({ name: row.name as string, hours: round(row.hours), shifts: Number(row.shifts) }));
      if (scope.workers) result.workers = ranked(await sql`select e.first_name || ' ' || e.last_name as name, sum(${hours}) as hours, count(*) as shifts from shifts s join employees e on e.id = s.employee_id
        where s.organisation_id = ${organisationId} and s.status = 'completed' and s.starts_at >= ${from} and s.starts_at < now() group by e.id order by hours desc limit 8`);
      if (scope.participants) {
        result.participants = ranked(await sql`select p.first_name || ' ' || p.last_name as name, sum(${hours}) as hours, count(*) as shifts from shifts s join participants p on p.id = s.participant_id
          where s.organisation_id = ${organisationId} and s.status = 'completed' and s.starts_at >= ${from} and s.starts_at < now() group by p.id order by hours desc limit 8`);
        // Each active participant counted once, by the plan that covers today; those without one are shown as such.
        const plans = await sql`select coalesce(c.management::text, 'none') as management, count(*) as count from participants p
          left join lateral (select management from participant_plans pl where pl.participant_id = p.id and pl.starts_on <= ${day(bounds!.today as Date | string)}::date and pl.ends_on >= ${day(bounds!.today as Date | string)}::date order by pl.starts_on desc limit 1) c on true
          where p.organisation_id = ${organisationId} and p.status = 'active' group by 1`;
        result.planManagement = plans.map((row) => ({ management: row.management as string, count: Number(row.count) }));
      }
      if (scope.recruitment) result.pipeline = (await sql`select stage::text as stage, count(*) as count from candidates where organisation_id = ${organisationId} and stage in ('applied', 'screening', 'interview', 'offer') group by 1`).map((row) => ({ stage: row.stage as string, count: Number(row.count) }));
      if (scope.finance) {
        try {
          const [money] = await sql`select coalesce(sum(total) filter (where status in ('approved', 'sent', 'paid') and created_at >= ${from}), 0) as invoiced,
              coalesce(sum(total) filter (where status in ('approved', 'sent', 'paid') and created_at >= ${previousFrom} and created_at < ${from}), 0) as previous_invoiced,
              coalesce(sum(total) filter (where status = 'paid' and paid_at >= ${from}), 0) as paid,
              coalesce(sum(total) filter (where status in ('approved', 'sent')), 0) as outstanding, coalesce(sum(total) filter (where status = 'draft'), 0) as drafts
            from invoices where organisation_id = ${organisationId}`;
          result.finance = { invoiced: round(money!.invoiced, 2), previousInvoiced: round(money!.previous_invoiced, 2), paid: round(money!.paid, 2), outstanding: round(money!.outstanding, 2), drafts: round(money!.drafts, 2) };
        } catch (error) { if (!missingTable(error)) throw error; }
      }
      return result;
    },
  };
}
export type AnalyticsStore = ReturnType<typeof createAnalyticsStore>;
