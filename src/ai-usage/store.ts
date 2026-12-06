/**
 * Where AI usage is kept: each call's usage and credits, each business's settings, the credits it bought and which
 * alerts have gone out. On PostgreSQL in a running app; in memory for tests and the database-free setup.
 * Nothing here ever holds what was asked or answered.
 */
import type postgres from "postgres";
import { createDatabaseClient } from "../db/connection.js";
import { aiFeatureKeys, planKeys, type AiFeature, type PlanKey } from "./config.js";
import { defaultFeatures, defaultSettings, type AiSettings, type TokenUsage, type TopUp } from "./logic.js";

export const missingTable = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
/** Raised when the update that adds AI credits has not been applied; routes answer 503 DATABASE_UPDATE_NEEDED. */
export class AiUsageUpdateNeeded extends Error { constructor() { super("AI credits need a database update"); } }

export interface UsageEvent { id: string; at: string; feature: AiFeature; botId?: string; runId?: string; userId?: string; credits: number; over: number }
export interface NewUsageEvent extends TokenUsage { organisationId: string; feature: AiFeature; botId?: string; runId?: string; userId?: string; model: string; credits: number; costAud: number; over: number; at?: Date }
export interface Purchase extends TopUp { pack: string; priceAud: number; source: "stripe" | "test" | "auto" | "grant"; status: "paid"; createdAt: string; purchasedBy?: string }
export interface NewPurchase { organisationId: string; pack: string; credits: number; priceAud: number; source: Purchase["source"]; paymentRef?: string; purchasedBy?: string; expiresAt: Date }
export interface Totals { monthUsed: number; featureUsed: number; personToday: number; botMonth: number }

export interface UsageStore {
  ready(): Promise<boolean>;
  organisation(organisationId: string): Promise<{ name: string; timeZone: string }>;
  settings(organisationId: string): Promise<AiSettings & { lastAutoTopUpAt?: string }>;
  saveSettings(organisationId: string, next: Partial<AiSettings>, by?: string): Promise<AiSettings>;
  setPaymentMethod(organisationId: string, customerId: string, paymentMethodId?: string): Promise<void>;
  markAutoTopUp(organisationId: string, at: Date): Promise<boolean>;
  totals(organisationId: string, input: { monthStart: Date; dayStart: Date; feature: AiFeature; userId?: string; botId?: string }): Promise<Totals>;
  monthUsed(organisationId: string, monthStart: Date): Promise<number>;
  events(organisationId: string, since: Date, limit?: number): Promise<UsageEvent[]>;
  /** Records a call and takes what the plan does not cover from bought credits, in one step. */
  record(event: NewUsageEvent, allocation: (usedBefore: number, topUps: TopUp[]) => { fromTopUps: Array<{ id: string; credits: number }>; over: number }, monthStart: Date): Promise<{ usedBefore: number; usedAfter: number }>;
  topUps(organisationId: string): Promise<Purchase[]>;
  /** Adds bought credits. With a payment reference, a second call for the same payment does nothing (returns false). */
  addPurchase(purchase: NewPurchase): Promise<boolean>;
  /** True the first time an alert is claimed for that month and threshold, false after. */
  claimAlert(organisationId: string, month: string, threshold: number): Promise<boolean>;
  close(): Promise<void>;
}

const readFeatures = (value: unknown): AiSettings["features"] => {
  const stored = (value && typeof value === "object" ? value : {}) as Record<string, { on?: unknown; limit?: unknown }>;
  const base = defaultFeatures();
  for (const key of aiFeatureKeys) {
    const rule = stored[key];
    if (!rule) continue;
    base[key] = { on: rule.on !== false, limit: typeof rule.limit === "number" && rule.limit >= 0 ? rule.limit : null };
  }
  return base;
};
const readLimits = (value: unknown): Record<string, number> => Object.fromEntries(Object.entries((value && typeof value === "object" ? value : {}) as Record<string, unknown>).filter(([, limit]) => typeof limit === "number" && limit >= 0)) as Record<string, number>;
const num = (value: unknown) => Number(value ?? 0);
const iso = (value: unknown) => new Date(value as string | Date).toISOString();

export function createPostgresUsageStore(databaseUrl: string): UsageStore {
  const sql = createDatabaseClient(databaseUrl, 3);
  type Sql = postgres.Sql<Record<string, never>> | postgres.TransactionSql<Record<string, never>>;
  let installed = false;
  const ready = async () => (installed ||= Boolean((await sql`select to_regclass('public.ai_usage_alerts') is not null as ok`)[0]?.ok));
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    if (!(await ready())) throw new AiUsageUpdateNeeded();
    try { return await work(); } catch (error) { if (missingTable(error)) throw new AiUsageUpdateNeeded(); throw error; }
  };
  const settingsRow = (row: Record<string, unknown> | undefined): AiSettings & { lastAutoTopUpAt?: string } => {
    if (!row) return defaultSettings();
    return {
      plan: (planKeys as string[]).includes(row.plan as string) ? row.plan as PlanKey : "trial", hardStop: row.hard_stop !== false,
      monthlyCap: row.monthly_cap === null || row.monthly_cap === undefined ? null : Number(row.monthly_cap), features: readFeatures(row.features),
      sageDailyPerPerson: row.sage_daily_per_person === null || row.sage_daily_per_person === undefined ? null : Number(row.sage_daily_per_person),
      botLimits: readLimits(row.bot_limits), autoTopUp: Boolean(row.auto_top_up), autoTopUpPack: (row.auto_top_up_pack as string) || "small", alertEmails: row.alert_emails !== false,
      stripeCustomerId: (row.stripe_customer_id as string) || undefined, stripePaymentMethodId: (row.stripe_payment_method_id as string) || undefined,
      updatedAt: row.updated_at ? iso(row.updated_at) : undefined, lastAutoTopUpAt: row.last_auto_top_up_at ? iso(row.last_auto_top_up_at) : undefined,
    };
  };
  const purchaseRow = (row: Record<string, unknown>): Purchase => ({ id: row.id as string, pack: row.pack as string, credits: num(row.credits), used: num(row.used), priceAud: num(row.price_aud), source: row.source as Purchase["source"], status: "paid", createdAt: iso(row.created_at), expiresAt: iso(row.expires_at), purchasedBy: (row.purchased_by_name as string) || undefined });
  const selectTopUps = async (tx: Sql, organisationId: string, lock = false) => (lock
    ? await tx`select * from ai_credit_purchases where organisation_id = ${organisationId} and status = 'paid' and expires_at > now() and used < credits order by expires_at for update`
    : await tx`select * from ai_credit_purchases where organisation_id = ${organisationId} and status = 'paid' and expires_at > now() and used < credits order by expires_at`).map((row) => purchaseRow(row));

  return {
    ready: () => ready().catch(() => false),
    async organisation(organisationId) { const [row] = await sql`select name, timezone from organisations where id = ${organisationId}`; return { name: (row?.name as string) || "your business", timeZone: (row?.timezone as string) || "Australia/Sydney" }; },
    settings: (organisationId) => guard(async () => settingsRow((await sql`select * from ai_usage_settings where organisation_id = ${organisationId}`)[0])),
    saveSettings: (organisationId, next, by) => guard(async () => {
      const current = settingsRow((await sql`select * from ai_usage_settings where organisation_id = ${organisationId}`)[0]);
      const merged = { ...current, ...next, features: { ...current.features, ...(next.features ?? {}) } };
      const [row] = await sql`insert into ai_usage_settings (organisation_id, plan, hard_stop, monthly_cap, features, sage_daily_per_person, bot_limits, auto_top_up, auto_top_up_pack, alert_emails, updated_by, updated_at)
        values (${organisationId}, ${merged.plan}, ${merged.hardStop}, ${merged.monthlyCap}, ${sql.json(merged.features as never)}, ${merged.sageDailyPerPerson}, ${sql.json(merged.botLimits as never)}, ${merged.autoTopUp}, ${merged.autoTopUpPack}, ${merged.alertEmails}, ${by ?? null}, now())
        on conflict (organisation_id) do update set plan = excluded.plan, hard_stop = excluded.hard_stop, monthly_cap = excluded.monthly_cap, features = excluded.features, sage_daily_per_person = excluded.sage_daily_per_person,
          bot_limits = excluded.bot_limits, auto_top_up = excluded.auto_top_up, auto_top_up_pack = excluded.auto_top_up_pack, alert_emails = excluded.alert_emails, updated_by = excluded.updated_by, updated_at = now() returning *`;
      return settingsRow(row);
    }),
    setPaymentMethod: (organisationId, customerId, paymentMethodId) => guard(async () => {
      await sql`insert into ai_usage_settings (organisation_id, stripe_customer_id, stripe_payment_method_id) values (${organisationId}, ${customerId}, ${paymentMethodId ?? null})
        on conflict (organisation_id) do update set stripe_customer_id = excluded.stripe_customer_id, stripe_payment_method_id = coalesce(excluded.stripe_payment_method_id, ai_usage_settings.stripe_payment_method_id)`;
    }),
    markAutoTopUp: (organisationId, at) => guard(async () => (await sql`update ai_usage_settings set last_auto_top_up_at = ${at} where organisation_id = ${organisationId}
        and (last_auto_top_up_at is null or last_auto_top_up_at < ${new Date(at.getTime() - 6 * 3600_000)}) returning organisation_id`).length > 0),
    totals: (organisationId, input) => guard(async () => {
      const [row] = await sql`select coalesce(sum(credits), 0) as month_used,
          coalesce(sum(credits) filter (where feature = ${input.feature}), 0) as feature_used,
          coalesce(sum(credits) filter (where ${input.userId ?? null}::uuid is not null and user_id = ${input.userId ?? null}::uuid and feature = 'sage' and at >= ${input.dayStart}), 0) as person_today,
          coalesce(sum(credits) filter (where ${input.botId ?? null}::uuid is not null and bot_id = ${input.botId ?? null}::uuid), 0) as bot_month
        from ai_usage_events where organisation_id = ${organisationId} and at >= ${input.monthStart}`;
      return { monthUsed: num(row?.month_used), featureUsed: num(row?.feature_used), personToday: num(row?.person_today), botMonth: num(row?.bot_month) };
    }),
    monthUsed: (organisationId, monthStart) => guard(async () => num((await sql`select coalesce(sum(credits), 0) as used from ai_usage_events where organisation_id = ${organisationId} and at >= ${monthStart}`)[0]?.used)),
    events: (organisationId, since, limit = 50_000) => guard(async () => (await sql`select id, at, feature, bot_id, run_id, user_id, credits, over_credits from ai_usage_events
        where organisation_id = ${organisationId} and at >= ${since} order by at desc limit ${limit}`).map((row) => ({
      id: row.id as string, at: iso(row.at), feature: row.feature as AiFeature, botId: (row.bot_id as string) ?? undefined, runId: (row.run_id as string) ?? undefined, userId: (row.user_id as string) ?? undefined, credits: num(row.credits), over: num(row.over_credits),
    }))),
    record: (event, allocation, monthStart) => guard(() => sql.begin(async (tx) => {
      // One business's calls are recorded one at a time, so two at once cannot both spend the same bought credits.
      await tx`select pg_advisory_xact_lock(hashtext(${`ai-usage:${event.organisationId}`}))`;
      const usedBefore = num((await tx`select coalesce(sum(credits), 0) as used from ai_usage_events where organisation_id = ${event.organisationId} and at >= ${monthStart}`)[0]?.used);
      const topUps = await selectTopUps(tx, event.organisationId, true);
      const split = allocation(usedBefore, topUps);
      for (const part of split.fromTopUps) await tx`update ai_credit_purchases set used = used + ${part.credits} where id = ${part.id}`;
      await tx`insert into ai_usage_events (organisation_id, at, feature, bot_id, run_id, user_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, web_searches, credits, cost_aud, over_credits)
        values (${event.organisationId}, ${event.at ?? new Date()}, ${event.feature}, ${event.botId ?? null}, ${event.runId ?? null}, ${event.userId ?? null}, ${event.model.slice(0, 80)}, ${event.inputTokens}, ${event.outputTokens}, ${event.cacheReadTokens}, ${event.cacheWriteTokens}, ${event.webSearches}, ${event.credits}, ${event.costAud}, ${split.over})`;
      return { usedBefore, usedAfter: usedBefore + event.credits };
    })),
    topUps: (organisationId) => guard(async () => (await sql`select p.*, nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') as purchased_by_name
        from ai_credit_purchases p left join users u on u.id = p.purchased_by where p.organisation_id = ${organisationId} order by p.created_at desc limit 200`).map((row) => purchaseRow(row))),
    addPurchase: (purchase) => guard(async () => (await sql`insert into ai_credit_purchases (organisation_id, pack, credits, price_aud, source, payment_ref, purchased_by, expires_at)
        values (${purchase.organisationId}, ${purchase.pack}, ${purchase.credits}, ${purchase.priceAud}, ${purchase.source}, ${purchase.paymentRef ?? null}, ${purchase.purchasedBy ?? null}, ${purchase.expiresAt})
        on conflict (payment_ref) where payment_ref is not null do nothing returning id`).length > 0),
    claimAlert: (organisationId, month, threshold) => guard(async () => (await sql`insert into ai_usage_alerts (organisation_id, month, threshold) values (${organisationId}, ${month}, ${threshold}) on conflict do nothing returning threshold`).length > 0),
    close: () => sql.end({ timeout: 5 }),
  };
}

/** The same store in memory: for tests and a server without a database. */
export function createMemoryUsageStore(organisations: Record<string, { name?: string; timeZone?: string }> = {}): UsageStore & { all(): Array<NewUsageEvent & { id: string; at: Date }> } {
  const settings = new Map<string, AiSettings & { lastAutoTopUpAt?: string }>();
  const events: Array<NewUsageEvent & { id: string; at: Date }> = [];
  const purchases: Array<Purchase & { organisationId: string; paymentRef?: string }> = [];
  const alerts = new Set<string>();
  let sequence = 0;
  const id = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`;
  const sum = (list: Array<{ credits: number }>) => Math.round(list.reduce((total, item) => total + item.credits, 0) * 100) / 100;
  const live = (organisationId: string, now = new Date()) => purchases.filter((item) => item.organisationId === organisationId && new Date(item.expiresAt) > now && item.used < item.credits).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  return {
    all: () => events,
    ready: async () => true,
    organisation: async (organisationId) => ({ name: organisations[organisationId]?.name ?? "your business", timeZone: organisations[organisationId]?.timeZone ?? "Australia/Sydney" }),
    settings: async (organisationId) => structuredClone(settings.get(organisationId) ?? defaultSettings()),
    async saveSettings(organisationId, next) {
      const current = settings.get(organisationId) ?? defaultSettings();
      const merged = { ...current, ...next, features: { ...current.features, ...(next.features ?? {}) }, updatedAt: new Date().toISOString() };
      settings.set(organisationId, merged);
      return structuredClone(merged);
    },
    async setPaymentMethod(organisationId, customerId, paymentMethodId) { const current = settings.get(organisationId) ?? defaultSettings(); settings.set(organisationId, { ...current, stripeCustomerId: customerId, stripePaymentMethodId: paymentMethodId ?? current.stripePaymentMethodId }); },
    async markAutoTopUp(organisationId, at) {
      const current = settings.get(organisationId) ?? defaultSettings();
      if (current.lastAutoTopUpAt && at.getTime() - new Date(current.lastAutoTopUpAt).getTime() < 6 * 3600_000) return false;
      settings.set(organisationId, { ...current, lastAutoTopUpAt: at.toISOString() });
      return true;
    },
    async totals(organisationId, input) {
      const month = events.filter((event) => event.organisationId === organisationId && event.at >= input.monthStart);
      return {
        monthUsed: sum(month), featureUsed: sum(month.filter((event) => event.feature === input.feature)),
        personToday: input.userId ? sum(month.filter((event) => event.userId === input.userId && event.feature === "sage" && event.at >= input.dayStart)) : 0,
        botMonth: input.botId ? sum(month.filter((event) => event.botId === input.botId)) : 0,
      };
    },
    monthUsed: async (organisationId, monthStart) => sum(events.filter((event) => event.organisationId === organisationId && event.at >= monthStart)),
    events: async (organisationId, since, limit = 50_000) => events.filter((event) => event.organisationId === organisationId && event.at >= since).sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, limit)
      .map((event) => ({ id: event.id, at: event.at.toISOString(), feature: event.feature, botId: event.botId, runId: event.runId, userId: event.userId, credits: event.credits, over: event.over })),
    async record(event, allocation, monthStart) {
      const usedBefore = sum(events.filter((item) => item.organisationId === event.organisationId && item.at >= monthStart));
      const split = allocation(usedBefore, live(event.organisationId));
      for (const part of split.fromTopUps) { const found = purchases.find((item) => item.id === part.id); if (found) found.used = Math.round((found.used + part.credits) * 100) / 100; }
      events.push({ ...event, over: split.over, id: id(), at: event.at ?? new Date() });
      return { usedBefore, usedAfter: usedBefore + event.credits };
    },
    topUps: async (organisationId) => purchases.filter((item) => item.organisationId === organisationId).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(({ organisationId: _, paymentRef: __, ...rest }) => ({ ...rest })),
    async addPurchase(purchase) {
      if (purchase.paymentRef && purchases.some((item) => item.paymentRef === purchase.paymentRef)) return false;
      purchases.push({ id: id(), organisationId: purchase.organisationId, pack: purchase.pack, credits: purchase.credits, used: 0, priceAud: purchase.priceAud, source: purchase.source, status: "paid", paymentRef: purchase.paymentRef, createdAt: new Date().toISOString(), expiresAt: purchase.expiresAt.toISOString(), purchasedBy: purchase.purchasedBy });
      return true;
    },
    async claimAlert(organisationId, month, threshold) { const key = `${organisationId}:${month}:${threshold}`; if (alerts.has(key)) return false; alerts.add(key); return true; },
    close: async () => undefined,
  };
}
