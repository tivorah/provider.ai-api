/** Where each business's subscription is kept, and how many staff it has. PostgreSQL only: in memory, nothing is billed. */
import { createDatabaseClient } from "../db/connection.js";
import { trialDays, type BillingInterval, type PlanKey } from "./config.js";
import type { StripeStatus, Subscription } from "./logic.js";

export interface StripeFields { plan?: PlanKey; interval: BillingInterval; status: string; customerId: string; subscriptionId: string; itemId?: string; currentPeriodEnd?: string; cancelAtPeriodEnd: boolean; quantity?: number }
const statuses: StripeStatus[] = ["none", "trialing", "active", "past_due", "canceled", "incomplete", "unpaid", "paused"];
const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : undefined);

function read(row: Record<string, unknown>): Subscription {
  return {
    organisationId: row.organisation_id as string, plan: row.plan as PlanKey, interval: row.billing_interval as BillingInterval,
    status: statuses.includes(row.status as StripeStatus) ? row.status as StripeStatus : "none", trialEndsAt: iso(row.trial_ends_at)!,
    currentPeriodEnd: iso(row.current_period_end), cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
    stripeCustomerId: (row.stripe_customer_id as string) ?? undefined, stripeSubscriptionId: (row.stripe_subscription_id as string) ?? undefined, stripeItemId: (row.stripe_item_id as string) ?? undefined,
    seats: Number(row.seats ?? 0), reminded: Array.isArray(row.reminded) ? (row.reminded as number[]) : [],
  };
}

export function createBillingStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 3);
  let installed = false;
  return {
    async ready() { return (installed ||= Boolean((await sql`select to_regclass('public.subscriptions') is not null as ok`)[0]?.ok)); },
    /** The business's subscription. A business made after the update gets its trial from the day it was made. */
    async get(organisationId: string): Promise<Subscription | undefined> {
      let [row] = await sql`select * from subscriptions where organisation_id = ${organisationId}`;
      if (!row) {
        await sql`insert into subscriptions (organisation_id, trial_ends_at) select id, created_at + make_interval(days => ${trialDays}) from organisations where id = ${organisationId} on conflict (organisation_id) do nothing`;
        [row] = await sql`select * from subscriptions where organisation_id = ${organisationId}`;
      }
      return row ? read(row) : undefined;
    },
    async bySubscriptionId(subscriptionId: string) {
      const [row] = await sql`select * from subscriptions where stripe_subscription_id = ${subscriptionId}`;
      return row ? read(row) : undefined;
    },
    /** Staff billed for: everyone with an active sign-in to the business. */
    async seats(organisationId: string): Promise<number> {
      const [row] = await sql`select count(*)::int as n from memberships m join users u on u.id = m.user_id where m.organisation_id = ${organisationId} and m.status = 'active' and u.is_active`;
      return Number(row?.n ?? 0);
    },
    async saveStripe(organisationId: string, fields: StripeFields) {
      await sql`update subscriptions set
        plan = coalesce(${fields.plan ?? null}, plan), billing_interval = ${fields.interval}, status = ${statuses.includes(fields.status as StripeStatus) ? fields.status : "incomplete"},
        stripe_customer_id = ${fields.customerId}, stripe_subscription_id = ${fields.subscriptionId}, stripe_item_id = coalesce(${fields.itemId ?? null}, stripe_item_id),
        current_period_end = ${fields.currentPeriodEnd ?? null}, cancel_at_period_end = ${fields.cancelAtPeriodEnd}, seats = coalesce(${fields.quantity ?? null}, seats), updated_at = now()
        where organisation_id = ${organisationId}`;
    },
    async setStatus(organisationId: string, status: StripeStatus) { await sql`update subscriptions set status = ${status}, updated_at = now() where organisation_id = ${organisationId}`; },
    async setSeats(organisationId: string, seats: number) { await sql`update subscriptions set seats = ${seats}, updated_at = now() where organisation_id = ${organisationId}`; },
    /** Paying businesses, for keeping the number of staff billed for up to date. */
    async paying(): Promise<Subscription[]> {
      return (await sql`select * from subscriptions where stripe_subscription_id is not null and status in ('active', 'trialing', 'past_due')`).map(read);
    },
    /** Businesses with no plan whose trial ends within `days`, or ended in the last two days. */
    async trialsEnding(days: number): Promise<Subscription[]> {
      return (await sql`select * from subscriptions where (stripe_subscription_id is null or status not in ('active', 'trialing', 'past_due'))
        and trial_ends_at < now() + make_interval(days => ${days}) and trial_ends_at > now() - interval '2 days'`).map(read);
    },
    /** True the first time a reminder is claimed. */
    async claimReminder(organisationId: string, mark: number): Promise<boolean> {
      const rows = await sql`update subscriptions set reminded = reminded || ${sql.json([mark])} where organisation_id = ${organisationId} and not (reminded @> ${sql.json([mark])}) returning organisation_id`;
      return rows.length > 0;
    },
    async organisationName(organisationId: string) { return ((await sql`select name from organisations where id = ${organisationId}`)[0]?.name as string) ?? "your business"; },
    async close() { await sql.end({ timeout: 5 }); },
  };
}
export type BillingStore = ReturnType<typeof createBillingStore>;
