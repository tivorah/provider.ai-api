/** Where leads, their sources, conversations and settings are kept. Every statement is scoped to one organisation. */
import { randomBytes } from "node:crypto";
import type { AiBudget } from "../ai/leads.js";
import { createDatabaseClient } from "../db/connection.js";
import { defaultLeadSettings, openStages, type Funding, type LeadChannel, type LeadFacts, type LeadSettings, type LeadStage, type Relationship, type ScoreReason, type SourceKind, type StartTiming } from "./rules.js";

export class LeadsUpdateNeeded extends Error { constructor() { super("LEADS_UPDATE_NEEDED"); } }
const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
const guard = async <T>(work: () => Promise<T>): Promise<T> => { try { return await work(); } catch (error) { if (missing(error)) throw new LeadsUpdateNeeded(); throw error; } };
/** How long a mailbox source waits between looks. */
export const MAILBOX_EVERY_MINUTES = 10;
export const LEAD_SOURCES_MAX = 20;

export interface LeadSource {
  id: string; kind: SourceKind; name: string; enabled: boolean; token: string; mailboxId?: string; mailboxAddress?: string; mailboxOwner?: string; mailboxOwnerId?: string; mailboxStatus?: string; mailboxProvider?: string;
  settings: Record<string, unknown>; checkedUntil?: string; lastCheckedAt?: string; lastLeadAt?: string; lastError?: string; leads: number; won: number; createdAt: string;
}
export interface LeadSummary extends LeadFacts {
  id: string; channel: LeadChannel; stage: LeadStage; sourceId?: string; sourceName?: string; summary: string; triagedBy: "ai" | "rules" | "person"; score: number; scoreReasons: ScoreReason[];
  campaign?: string; ownerUserId?: string; ownerName?: string; nextAction?: string; nextActionOn?: string; lostReason?: string; participantId?: string;
  firstResponseAt?: string; lastInboundAt?: string; lastOutboundAt?: string; followUpsSent: number; receivedAt: string; updatedAt: string; drafts: number; unanswered: boolean; lastMessage?: string;
}
export interface LeadMessage {
  id: string; leadId: string; direction: "in" | "out" | "internal"; kind: "email" | "form" | "call" | "sms" | "note"; status: "received" | "draft" | "sent" | "failed" | "logged" | "discarded";
  purpose: "reply" | "follow_up" | "other"; subject: string; body: string; fromAddress?: string; toAddress?: string; aiDrafted: boolean; externalId?: string;
  thread?: { threadId?: string; messageId?: string; references?: string }; sentVia?: "mailbox" | "provider" | "demo"; error?: string; authorName?: string; approvedByName?: string; approvedAt?: string; sentAt?: string; createdAt: string;
}
export interface StageChange { from?: LeadStage; to: LeadStage; byName?: string; at: string }
export interface Lead extends LeadSummary { messages: LeadMessage[]; stages: StageChange[]; sourceKind?: SourceKind; mailboxId?: string }
export interface NewLead extends LeadFacts { channel: LeadChannel; sourceId?: string; summary: string; triagedBy: "ai" | "rules" | "person"; score: number; scoreReasons: ScoreReason[]; campaign?: string; externalId?: string; receivedAt?: string; ownerUserId?: string; createdBy?: string; stage?: LeadStage }
export interface NewMessage { direction: LeadMessage["direction"]; kind: LeadMessage["kind"]; status: LeadMessage["status"]; purpose?: LeadMessage["purpose"]; subject?: string; body: string; fromAddress?: string; toAddress?: string; aiDrafted?: boolean; externalId?: string; thread?: LeadMessage["thread"]; authorUserId?: string; createdAt?: string }
export interface LeadChange extends Partial<LeadFacts> { stage?: LeadStage; ownerUserId?: string | null; nextAction?: string | null; nextActionOn?: string | null; lostReason?: string | null; participantId?: string; summary?: string; score?: number; scoreReasons?: ScoreReason[]; triagedBy?: "ai" | "rules" | "person" }

export type SpendPlatform = "meta" | "google_ads" | "other";
export interface SpendRow { campaign: string; day: string; spendCents: number; impressions?: number; clicks?: number }
/** A Facebook page the connected person manages; `token` is encrypted (absent in sample mode). */
export interface MetaPageRecord { id: string; name: string; category?: string; token?: string }
/** `chosen`: the business said this ad account is its own, so its spend counts. Only chosen accounts are read. */
export interface MetaAdAccount { id: string; name: string; currency?: string; chosen?: boolean }
export interface MetaConnection {
  id: string; organisationId: string; mode: "live" | "demo"; accountId: string; accountName: string; userToken?: string; tokenExpiresAt?: string; pages: MetaPageRecord[]; adAccounts: MetaAdAccount[];
  status: "active" | "expired"; lastError?: string; lastCheckedAt?: string; spendSyncedAt?: string; createdAt: string;
}

const stamp = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
const text = (value: unknown) => (value === null || value === undefined || value === "" ? undefined : String(value));
export const newToken = () => randomBytes(24).toString("base64url");

export function createLeadStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 3);

  const sourceRow = (row: Record<string, unknown>): LeadSource => ({
    id: row.id as string, kind: row.kind as SourceKind, name: row.name as string, enabled: Boolean(row.enabled), token: row.token as string, mailboxId: text(row.mailbox_id), mailboxAddress: text(row.mailbox_address), mailboxOwner: text(row.mailbox_owner), mailboxOwnerId: text(row.mailbox_owner_id),
    mailboxStatus: text(row.mailbox_status), mailboxProvider: text(row.mailbox_provider), settings: (row.settings as Record<string, unknown>) ?? {}, checkedUntil: stamp(row.checked_until), lastCheckedAt: stamp(row.last_checked_at), lastLeadAt: stamp(row.last_lead_at), lastError: text(row.last_error),
    leads: Number(row.lead_count ?? 0), won: Number(row.won_count ?? 0), createdAt: stamp(row.created_at)!,
  });
  const leadRow = (row: Record<string, unknown>): LeadSummary => ({
    id: row.id as string, channel: row.channel as LeadChannel, stage: row.stage as LeadStage, sourceId: text(row.source_id), sourceName: text(row.source_name),
    contactName: (row.contact_name as string) ?? "", contactEmail: text(row.contact_email), contactPhone: text(row.contact_phone), relationship: row.relationship as Relationship, participantName: (row.participant_name as string) ?? "",
    ndisNumber: text(row.ndis_number), funding: row.funding as Funding, planManager: text(row.plan_manager), services: (row.services as string[]) ?? [], suburb: text(row.suburb), postcode: text(row.postcode), state: text(row.state),
    hoursPerWeek: row.hours_per_week === null || row.hours_per_week === undefined ? undefined : Number(row.hours_per_week), startTiming: row.start_timing as StartTiming, needs: (row.needs as string) ?? "",
    summary: (row.summary as string) ?? "", triagedBy: row.triaged_by as LeadSummary["triagedBy"], score: Number(row.score), scoreReasons: (row.score_reasons as ScoreReason[]) ?? [], campaign: text(row.campaign),
    ownerUserId: text(row.owner_user_id), ownerName: text(row.owner_name), nextAction: text(row.next_action), nextActionOn: row.next_action_on instanceof Date ? row.next_action_on.toISOString().slice(0, 10) : text(row.next_action_on), lostReason: text(row.lost_reason), participantId: text(row.participant_id),
    firstResponseAt: stamp(row.first_response_at), lastInboundAt: stamp(row.last_inbound_at), lastOutboundAt: stamp(row.last_outbound_at), followUpsSent: Number(row.follow_ups_sent ?? 0),
    receivedAt: stamp(row.received_at)!, updatedAt: stamp(row.updated_at)!, drafts: Number(row.drafts ?? 0),
    unanswered: Boolean(row.last_inbound_at) && (!row.last_outbound_at || new Date(row.last_inbound_at as string) > new Date(row.last_outbound_at as string)), lastMessage: text(row.last_message),
  });
  const messageRow = (row: Record<string, unknown>): LeadMessage => ({
    id: row.id as string, leadId: row.lead_id as string, direction: row.direction as LeadMessage["direction"], kind: row.kind as LeadMessage["kind"], status: row.status as LeadMessage["status"], purpose: row.purpose as LeadMessage["purpose"],
    subject: (row.subject as string) ?? "", body: (row.body as string) ?? "", fromAddress: text(row.from_address), toAddress: text(row.to_address), aiDrafted: Boolean(row.ai_drafted), externalId: text(row.external_id),
    thread: (row.thread as LeadMessage["thread"]) ?? undefined, sentVia: text(row.sent_via) as LeadMessage["sentVia"], error: text(row.error), authorName: text(row.author_name), approvedByName: text(row.approved_by_name),
    approvedAt: stamp(row.approved_at), sentAt: stamp(row.sent_at), createdAt: stamp(row.created_at)!,
  });
  const settingsRow = (row: Record<string, unknown> | undefined): LeadSettings => row ? {
    services: (row.services as string[]) ?? [], serviceArea: (row.service_area as string[]) ?? [], respondWithinHours: Number(row.respond_within_hours), followUpAfterDays: Number(row.follow_up_after_days),
    maxFollowUps: Number(row.max_follow_ups), signature: (row.signature as string) ?? "", replyGuidance: (row.reply_guidance as string) ?? "",
    aiMonthlyLimit: row.ai_monthly_limit === undefined || row.ai_monthly_limit === null ? defaultLeadSettings.aiMonthlyLimit : Number(row.ai_monthly_limit),
  } : { ...defaultLeadSettings };

  const leadSelect = (organisationId: string) => sql`
    select l.*, s.name as source_name, nullif(trim(concat_ws(' ', u.first_name, u.last_name)), '') as owner_name,
      (select count(*) from lead_messages m where m.lead_id = l.id and m.status = 'draft') as drafts,
      (select left(m.body, 160) from lead_messages m where m.lead_id = l.id and m.status in ('received', 'sent', 'logged') order by m.created_at desc limit 1) as last_message
    from leads l left join lead_sources s on s.id = l.source_id left join users u on u.id = l.owner_user_id
    where l.organisation_id = ${organisationId}`;
  const sourceSelect = (organisationId: string) => sql`
    select s.*, mb.address as mailbox_address, mb.status as mailbox_status, mb.provider as mailbox_provider, mb.user_id as mailbox_owner_id, nullif(trim(concat_ws(' ', u.first_name, u.last_name)), '') as mailbox_owner,
      (select count(*) from leads l where l.source_id = s.id) as lead_count, (select count(*) from leads l where l.source_id = s.id and l.stage = 'won') as won_count
    from lead_sources s left join mailboxes mb on mb.id = s.mailbox_id left join users u on u.id = mb.user_id
    where s.organisation_id = ${organisationId}`;

  async function stageChange(tx: typeof sql, organisationId: string, leadId: string, from: LeadStage | undefined, to: LeadStage, by?: string) {
    await tx`insert into lead_stage_changes (organisation_id, lead_id, from_stage, to_stage, changed_by) values (${organisationId}, ${leadId}, ${from ?? null}, ${to}, ${by ?? null})`;
  }

  return {
    close: () => sql.end({ timeout: 2 }),
    async ready() { try { await sql`select 1 from leads limit 1`; await sql`select 1 from lead_settings limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },
    async organisation(organisationId: string) {
      const [row] = await sql`select name, coalesce(timezone, 'Australia/Sydney') as zone, contact_email from organisations where id = ${organisationId}`;
      return { name: (row?.name as string) ?? "Your provider", timeZone: (row?.zone as string) ?? "Australia/Sydney", contactEmail: text(row?.contact_email) };
    },
    /** People to tell about leads: the lead's owner, or else everyone who may manage leads (owners, administrators, intake roles). */
    async people(organisationId: string, ownerUserId?: string): Promise<Array<{ id: string; email: string; firstName: string }>> {
      const rows = ownerUserId
        ? await sql`select u.id, u.email, u.first_name from users u join memberships m on m.user_id = u.id where m.organisation_id = ${organisationId} and u.id = ${ownerUserId} and coalesce(m.status, 'active') = 'active'`
        : await sql`select u.id, u.email, u.first_name from users u join memberships m on m.user_id = u.id where m.organisation_id = ${organisationId} and m.role in ('owner', 'administrator') and coalesce(m.status, 'active') = 'active' order by m.role desc limit 6`;
      return rows.map((row) => ({ id: row.id as string, email: row.email as string, firstName: (row.first_name as string) ?? "" }));
    },

    settings: (organisationId: string) => guard(async () => settingsRow((await sql`select * from lead_settings where organisation_id = ${organisationId}`)[0])),
    saveSettings: (organisationId: string, input: LeadSettings) => guard(async () => settingsRow((await sql`
      insert into lead_settings (organisation_id, services, service_area, respond_within_hours, follow_up_after_days, max_follow_ups, signature, reply_guidance, ai_monthly_limit)
      values (${organisationId}, ${input.services}, ${input.serviceArea}, ${input.respondWithinHours}, ${input.followUpAfterDays}, ${input.maxFollowUps}, ${input.signature}, ${input.replyGuidance}, ${input.aiMonthlyLimit})
      on conflict (organisation_id) do update set services = excluded.services, service_area = excluded.service_area, respond_within_hours = excluded.respond_within_hours, follow_up_after_days = excluded.follow_up_after_days,
        max_follow_ups = excluded.max_follow_ups, signature = excluded.signature, reply_guidance = excluded.reply_guidance, ai_monthly_limit = excluded.ai_monthly_limit, updated_at = now() returning *`)[0])),

    // ---- Sources
    listSources: (organisationId: string) => guard(async () => (await sql`${sourceSelect(organisationId)} order by s.created_at`).map(sourceRow)),
    getSource: (organisationId: string, sourceId: string) => guard(async () => { const [row] = await sql`${sourceSelect(organisationId)} and s.id = ${sourceId}`; return row ? sourceRow(row) : undefined; }),
    /** A form or ad source from its secret address, with the organisation it belongs to. */
    async sourceByToken(token: string) {
      try { const [row] = await sql`select id, organisation_id from lead_sources where token = ${token} and enabled`; return row ? { id: row.id as string, organisationId: row.organisation_id as string } : undefined; }
      catch (error) { if (missing(error)) return undefined; throw error; }
    },
    /** Another business already takes this page's leads (sample pages never count). */
    async metaPageTaken(pageId: string, organisationId: string) {
      try { return (await sql`select 1 from lead_sources where kind = 'meta' and enabled and settings->>'pageId' = ${pageId} and coalesce(settings->>'demo', 'false') <> 'true' and organisation_id <> ${organisationId} limit 1`).length > 0; }
      catch (error) { if (missing(error)) return false; throw error; }
    },
    async sourcesForMetaPage(pageId: string) {
      try { return (await sql`select id, organisation_id, settings from lead_sources where kind = 'meta' and enabled and settings->>'pageId' = ${pageId}`).map((row) => ({ id: row.id as string, organisationId: row.organisation_id as string, settings: row.settings as Record<string, unknown> })); }
      catch (error) { if (missing(error)) return []; throw error; }
    },
    countSources: (organisationId: string) => guard(async () => Number((await sql`select count(*) as count from lead_sources where organisation_id = ${organisationId}`)[0]!.count)),
    createSource: (organisationId: string, input: { kind: SourceKind; name: string; mailboxId?: string; settings: Record<string, unknown>; createdBy: string }) => guard(async () => {
      // A mailbox starts from a day ago, so the first look picks up yesterday's enquiries without wading through years of mail.
      const [row] = await sql`insert into lead_sources (organisation_id, kind, name, mailbox_id, token, settings, checked_until, created_by)
        values (${organisationId}, ${input.kind}, ${input.name}, ${input.mailboxId ?? null}, ${newToken()}, ${sql.json(input.settings as never)}, ${input.kind === "mailbox" ? sql`now() - interval '1 day'` : null}, ${input.createdBy}) returning id`;
      return row!.id as string;
    }),
    changeSource: (organisationId: string, sourceId: string, input: { name?: string; enabled?: boolean; settings?: Record<string, unknown>; rotateToken?: boolean }) => guard(async () => (await sql`
      update lead_sources set name = coalesce(${input.name ?? null}, name), enabled = coalesce(${input.enabled ?? null}, enabled),
        settings = case when ${input.settings ? true : false} then ${sql.json((input.settings ?? {}) as never)} else settings end,
        token = case when ${input.rotateToken ?? false} then ${newToken()} else token end, last_error = case when ${input.enabled ?? null}::boolean then null else last_error end, updated_at = now()
      where organisation_id = ${organisationId} and id = ${sourceId} returning id`).length > 0),
    removeSource: (organisationId: string, sourceId: string) => guard(async () => (await sql`delete from lead_sources where organisation_id = ${organisationId} and id = ${sourceId} returning id`).length > 0),
    /** Mailbox sources due a look, across every organisation, claimed so two servers never read the same one. */
    async claimMailboxes(limit = 10) {
      try {
        return (await sql`update lead_sources s set last_checked_at = now() where s.id in (
            select s2.id from lead_sources s2 join mailboxes mb on mb.id = s2.mailbox_id
            where s2.kind = 'mailbox' and s2.enabled and mb.status = 'connected'
              and (s2.last_checked_at is null or s2.last_checked_at < now() - make_interval(mins => ${MAILBOX_EVERY_MINUTES}))
            order by s2.last_checked_at nulls first limit ${limit} for update of s2 skip locked)
          returning s.id, s.organisation_id, s.mailbox_id, s.checked_until`).map((row) => ({ id: row.id as string, organisationId: row.organisation_id as string, mailboxId: row.mailbox_id as string, checkedUntil: stamp(row.checked_until) }));
      } catch (error) { if (missing(error)) return []; throw error; }
    },
    async markChecked(sourceId: string, checkedUntil: string | undefined, error?: string) {
      await sql`update lead_sources set checked_until = coalesce(${checkedUntil ?? null}::timestamptz, checked_until), last_error = ${error ?? null}, updated_at = now() where id = ${sourceId}`;
    },

    // ---- Leads
    list: (organisationId: string, options: { stage?: LeadStage | "open" | "all"; limit?: number } = {}) => guard(async () => {
      const stage = options.stage ?? "all";
      const rows = await sql`${leadSelect(organisationId)}
        ${stage === "open" ? sql`and l.stage in ${sql([...openStages])}` : stage === "all" ? sql`` : sql`and l.stage = ${stage}`}
        order by l.received_at desc limit ${Math.min(options.limit ?? 500, 1000)}`;
      return rows.map(leadRow);
    }),
    get: (organisationId: string, leadId: string) => guard(async (): Promise<Lead | undefined> => {
      const [row] = await sql`${leadSelect(organisationId)} and l.id = ${leadId}`;
      if (!row) return undefined;
      const [messages, stages, source] = await Promise.all([
        sql`select m.*, nullif(trim(concat_ws(' ', a.first_name, a.last_name)), '') as author_name, nullif(trim(concat_ws(' ', p.first_name, p.last_name)), '') as approved_by_name
          from lead_messages m left join users a on a.id = m.author_user_id left join users p on p.id = m.approved_by
          where m.lead_id = ${leadId} and m.organisation_id = ${organisationId} and m.status <> 'discarded' order by m.created_at, m.id`,
        sql`select c.*, nullif(trim(concat_ws(' ', u.first_name, u.last_name)), '') as by_name from lead_stage_changes c left join users u on u.id = c.changed_by where c.lead_id = ${leadId} order by c.changed_at`,
        sql`select kind, mailbox_id from lead_sources where id = ${row.source_id ?? null}`,
      ]);
      return { ...leadRow(row), messages: messages.map(messageRow), stages: stages.map((item) => ({ from: text(item.from_stage) as LeadStage | undefined, to: item.to_stage as LeadStage, byName: text(item.by_name), at: stamp(item.changed_at)! })),
        sourceKind: text(source[0]?.kind) as SourceKind | undefined, mailboxId: text(source[0]?.mailbox_id) };
    }),
    /** The newest lead still in play from this address, so a second email joins the conversation instead of starting another. */
    findByEmail: (organisationId: string, email: string) => guard(async () => {
      const [row] = await sql`select id from leads where organisation_id = ${organisationId} and lower(contact_email) = ${email.toLowerCase()} and (stage <> 'lost' or updated_at > now() - interval '60 days') order by received_at desc limit 1`;
      return row?.id as string | undefined;
    }),
    async messageSeen(organisationId: string, externalId: string) { return (await sql`select 1 from lead_messages where organisation_id = ${organisationId} and external_id = ${externalId} and direction = 'in'`).length > 0; },
    async leadSeen(organisationId: string, channel: LeadChannel, externalId: string) { return (await sql`select 1 from leads where organisation_id = ${organisationId} and channel = ${channel} and external_id = ${externalId}`).length > 0; },
    managerExists: (organisationId: string, userId: string) => guard(async () => (await sql`select 1 from memberships where organisation_id = ${organisationId} and user_id = ${userId}`).length > 0),
    /** Everyone who could own a lead. */
    owners: (organisationId: string) => guard(async () => (await sql`select u.id, nullif(trim(concat_ws(' ', u.first_name, u.last_name)), '') as name, u.email from users u join memberships m on m.user_id = u.id
      where m.organisation_id = ${organisationId} and coalesce(m.status, 'active') = 'active' and m.role <> 'support_worker' order by u.first_name, u.last_name`).map((row) => ({ id: row.id as string, name: (row.name as string) ?? (row.email as string) }))),

    /** A new lead with its first message (and the bot's first draft, when there is one), all at once. Undefined when it was already added. */
    create: (organisationId: string, lead: NewLead, first?: NewMessage, draft?: NewMessage) => guard(async () => sql.begin(async (tx) => {
      const stage = lead.stage ?? "new";
      const [row] = await tx`insert into leads (organisation_id, source_id, channel, stage, contact_name, contact_email, contact_phone, relationship, participant_name, ndis_number, funding, plan_manager, services, suburb, postcode, state,
          hours_per_week, start_timing, needs, summary, triaged_by, score, score_reasons, campaign, external_id, owner_user_id, received_at, last_inbound_at, created_by)
        values (${organisationId}, ${lead.sourceId ?? null}, ${lead.channel}, ${stage}, ${lead.contactName}, ${lead.contactEmail ?? null}, ${lead.contactPhone ?? null}, ${lead.relationship}, ${lead.participantName}, ${lead.ndisNumber ?? null},
          ${lead.funding}, ${lead.planManager ?? null}, ${lead.services}, ${lead.suburb ?? null}, ${lead.postcode ?? null}, ${lead.state ?? null}, ${lead.hoursPerWeek ?? null}, ${lead.startTiming}, ${lead.needs}, ${lead.summary},
          ${lead.triagedBy}, ${lead.score}, ${tx.json(lead.scoreReasons as never)}, ${lead.campaign ?? null}, ${lead.externalId ?? null}, ${lead.ownerUserId ?? null}, ${lead.receivedAt ?? sql`now()`},
          ${first?.direction === "in" ? (first.createdAt ?? sql`now()`) : null}, ${lead.createdBy ?? null})
        on conflict (organisation_id, channel, external_id) where external_id is not null do nothing returning id`;
      if (!row) return undefined;
      const leadId = row.id as string;
      await stageChange(tx as never, organisationId, leadId, undefined, stage, lead.createdBy);
      for (const message of [first, draft]) if (message) await insertMessage(tx as never, organisationId, leadId, message);
      if (lead.sourceId) await tx`update lead_sources set last_lead_at = now() where id = ${lead.sourceId}`;
      return leadId;
    })),
    change: (organisationId: string, leadId: string, input: LeadChange, actorUserId?: string) => guard(async () => sql.begin(async (tx) => {
      const [current] = await tx`select stage from leads where organisation_id = ${organisationId} and id = ${leadId} for update`;
      if (!current) return false;
      const has = (key: keyof LeadChange) => Object.prototype.hasOwnProperty.call(input, key);
      const value = <K extends keyof LeadChange>(key: K, column: string) => (has(key) ? tx`${tx(column)} = ${(input[key] ?? null) as never},` : tx``);
      await tx`update leads set
        ${value("contactName", "contact_name")} ${value("contactEmail", "contact_email")} ${value("contactPhone", "contact_phone")} ${value("relationship", "relationship")} ${value("participantName", "participant_name")}
        ${value("ndisNumber", "ndis_number")} ${value("funding", "funding")} ${value("planManager", "plan_manager")} ${has("services") ? tx`services = ${input.services ?? []},` : tx``}
        ${value("suburb", "suburb")} ${value("postcode", "postcode")} ${value("state", "state")} ${value("hoursPerWeek", "hours_per_week")} ${value("startTiming", "start_timing")} ${value("needs", "needs")}
        ${value("summary", "summary")} ${value("score", "score")} ${has("scoreReasons") ? tx`score_reasons = ${tx.json((input.scoreReasons ?? []) as never)},` : tx``} ${value("triagedBy", "triaged_by")}
        ${value("stage", "stage")} ${value("ownerUserId", "owner_user_id")} ${value("nextAction", "next_action")} ${value("nextActionOn", "next_action_on")} ${value("lostReason", "lost_reason")} ${value("participantId", "participant_id")}
        updated_at = now() where id = ${leadId}`;
      if (input.stage && input.stage !== current.stage) await stageChange(tx as never, organisationId, leadId, current.stage as LeadStage, input.stage, actorUserId);
      return true;
    })),
    remove: (organisationId: string, leadId: string) => guard(async () => (await sql`delete from leads where organisation_id = ${organisationId} and id = ${leadId} returning id`).length > 0),

    // ---- Messages
    addMessage: (organisationId: string, leadId: string, message: NewMessage) => guard(async () => sql.begin(async (tx) => insertMessage(tx as never, organisationId, leadId, message))),
    getMessage: (organisationId: string, messageId: string) => guard(async () => { const [row] = await sql`select * from lead_messages where organisation_id = ${organisationId} and id = ${messageId}`; return row ? messageRow(row) : undefined; }),
    /** The newest message that came in on this lead, for threading the reply. */
    lastInbound: (organisationId: string, leadId: string) => guard(async () => { const [row] = await sql`select * from lead_messages where organisation_id = ${organisationId} and lead_id = ${leadId} and direction = 'in' order by created_at desc limit 1`; return row ? messageRow(row) : undefined; }),
    editDraft: (organisationId: string, messageId: string, input: { subject: string; body: string; toAddress?: string }) => guard(async () => (await sql`
      update lead_messages set subject = ${input.subject}, body = ${input.body}, to_address = coalesce(${input.toAddress ?? null}, to_address), updated_at = now() where organisation_id = ${organisationId} and id = ${messageId} and status in ('draft', 'failed') returning id`).length > 0),
    /** Claim a draft for sending, so two clicks never send it twice. */
    claimDraft: (organisationId: string, messageId: string, approverUserId: string) => guard(async () => {
      const [row] = await sql`update lead_messages set status = 'sent', approved_by = ${approverUserId}, approved_at = now(), error = null, updated_at = now() where organisation_id = ${organisationId} and id = ${messageId} and status in ('draft', 'failed') returning *`;
      return row ? messageRow(row) : undefined;
    }),
    /** It went: stamp the conversation, start the clock on the next follow-up, and move a new lead to "contacted". */
    markSent: (organisationId: string, message: LeadMessage, via: "mailbox" | "provider" | "demo", fromAddress: string | undefined, actorUserId: string) => guard(async () => sql.begin(async (tx) => {
      await tx`update lead_messages set status = 'sent', sent_via = ${via}, from_address = ${fromAddress ?? null}, sent_at = now(), updated_at = now() where id = ${message.id}`;
      await answered(tx as never, organisationId, message.leadId, actorUserId, message.purpose === "follow_up");
    })),
    markFailed: (messageId: string, error: string) => guard(async () => { await sql`update lead_messages set status = 'failed', error = ${error.slice(0, 300)}, updated_at = now() where id = ${messageId}`; }),
    discard: (organisationId: string, messageId: string) => guard(async () => (await sql`update lead_messages set status = 'discarded', updated_at = now() where organisation_id = ${organisationId} and id = ${messageId} and status in ('draft', 'failed') returning id`).length > 0),
    removeNote: (organisationId: string, messageId: string) => guard(async () => (await sql`delete from lead_messages where organisation_id = ${organisationId} and id = ${messageId} and direction = 'internal' returning id`).length > 0),
    /** Discard drafts something newer has made out of date: the bot's own, and (when they wrote back) any follow-up. */
    async discardBotDrafts(organisationId: string, leadId: string, theyAnswered = false) { await sql`update lead_messages set status = 'discarded', updated_at = now() where organisation_id = ${organisationId} and lead_id = ${leadId} and status = 'draft' and ((ai_drafted and author_user_id is null) or (${theyAnswered} and purpose = 'follow_up'))`; },

    // ---- For the bot, notifications and reports
    openLeads: (organisationId: string) => guard(async () => (await sql`${leadSelect(organisationId)} and l.stage in ${sql([...openStages])} order by l.received_at`).map(leadRow)),
    attention: async (organisationId: string) => {
      try {
        const [row] = await sql`select
            (select count(*) from lead_messages where organisation_id = ${organisationId} and status = 'draft') as drafts,
            (select max(created_at) from lead_messages where organisation_id = ${organisationId} and status = 'draft') as drafts_at,
            (select count(*) from leads where organisation_id = ${organisationId} and stage = 'new') as fresh,
            (select max(received_at) from leads where organisation_id = ${organisationId} and stage = 'new') as fresh_at,
            (select count(*) from leads l where l.organisation_id = ${organisationId} and l.stage in ${sql([...openStages])} and l.last_inbound_at is not null and (l.last_outbound_at is null or l.last_inbound_at > l.last_outbound_at) and l.stage <> 'new') as replies,
            (select max(last_inbound_at) from leads l where l.organisation_id = ${organisationId} and l.stage in ${sql([...openStages])} and l.stage <> 'new' and (l.last_outbound_at is null or l.last_inbound_at > l.last_outbound_at)) as replies_at`;
        // Broken sources and the AI cap come from tables added later, so a database part-way updated still gets the rest.
        const extra = await sql`select
            (select count(distinct case when s.kind = 'meta' and s.settings ? 'connectionId' then 'facebook' else s.id::text end) from lead_sources s left join mailboxes mb on mb.id = s.mailbox_id where s.organisation_id = ${organisationId} and s.enabled and (s.last_error is not null or (s.kind = 'mailbox' and coalesce(mb.status, 'missing') <> 'connected'))) as broken,
            (select max(updated_at) from lead_sources where organisation_id = ${organisationId} and enabled and last_error is not null) as broken_at,
            (select over_limit from lead_ai_usage where organisation_id = ${organisationId} and month = date_trunc('month', now())::date) as over_limit,
            (select to_char(date_trunc('month', now()), 'YYYY-MM')) as month`.then((rows) => rows[0]).catch(() => undefined);
        return { drafts: Number(row?.drafts ?? 0), draftsAt: stamp(row?.drafts_at), fresh: Number(row?.fresh ?? 0), freshAt: stamp(row?.fresh_at), replies: Number(row?.replies ?? 0), repliesAt: stamp(row?.replies_at),
          broken: Number(extra?.broken ?? 0), brokenAt: stamp(extra?.broken_at), aiOverLimit: Number(extra?.over_limit ?? 0), month: text(extra?.month) };
      } catch (error) { if (missing(error)) return undefined; throw error; }
    },
    /** Numbers for the reports: by source, the funnel, why leads were lost, and how fast the first answer went out. */
    report: (organisationId: string, fromIso: string) => guard(async () => {
      const [bySource, byStage, lost, speed, weekly] = await Promise.all([
        sql`select coalesce(s.name, case l.channel when 'phone' then 'Phone calls' when 'referral' then 'Referrals' when 'walk_in' then 'Walk-ins' else 'Added by hand' end) as name, l.channel,
              count(*) as leads, count(*) filter (where l.stage = 'won') as won, count(*) filter (where l.stage = 'lost') as lost, round(avg(l.score)) as average_score,
              percentile_cont(0.5) within group (order by extract(epoch from (l.first_response_at - l.received_at)) / 60) filter (where l.first_response_at is not null) as median_minutes
            from leads l left join lead_sources s on s.id = l.source_id where l.organisation_id = ${organisationId} and l.received_at >= ${fromIso} group by 1, 2 order by leads desc`,
        sql`select stage, count(*) as count from leads where organisation_id = ${organisationId} and received_at >= ${fromIso} group by stage`,
        sql`select coalesce(lost_reason, 'No reason given') as reason, count(*) as count from leads where organisation_id = ${organisationId} and stage = 'lost' and received_at >= ${fromIso} group by 1 order by count desc`,
        sql`select percentile_cont(0.5) within group (order by extract(epoch from (first_response_at - received_at)) / 60) as median_minutes,
              count(*) filter (where first_response_at is not null) as answered, count(*) as total,
              count(*) filter (where first_response_at is not null and first_response_at - received_at <= interval '1 hour') as within_hour
            from leads where organisation_id = ${organisationId} and received_at >= ${fromIso}`,
        sql`select to_char(date_trunc('week', received_at), 'YYYY-MM-DD') as week, count(*) as leads, count(*) filter (where stage = 'won') as won from leads where organisation_id = ${organisationId} and received_at >= ${fromIso} group by 1 order by 1`,
      ]);
      // Leads ever reached each stage (from the stage history), so the funnel counts people who passed through, not just who is there now.
      const reached = await sql`select c.to_stage as stage, count(distinct c.lead_id) as count from lead_stage_changes c join leads l on l.id = c.lead_id where l.organisation_id = ${organisationId} and l.received_at >= ${fromIso} group by 1`;
      const number = (value: unknown) => (value === null || value === undefined ? undefined : Math.round(Number(value)));
      return {
        sources: bySource.map((row) => ({ name: row.name as string, channel: row.channel as LeadChannel, leads: Number(row.leads), won: Number(row.won), lost: Number(row.lost), averageScore: number(row.average_score) ?? 0, medianMinutes: number(row.median_minutes) })),
        stages: Object.fromEntries(byStage.map((row) => [row.stage as string, Number(row.count)])) as Partial<Record<LeadStage, number>>,
        reached: Object.fromEntries(reached.map((row) => [row.stage as string, Number(row.count)])) as Partial<Record<LeadStage, number>>,
        lostReasons: lost.map((row) => ({ reason: row.reason as string, count: Number(row.count) })),
        speed: { medianMinutes: number(speed[0]?.median_minutes), answered: Number(speed[0]?.answered ?? 0), total: Number(speed[0]?.total ?? 0), withinHour: Number(speed[0]?.within_hour ?? 0) },
        weekly: weekly.map((row) => ({ week: row.week as string, leads: Number(row.leads), won: Number(row.won) })),
        spend: await spendReport(organisationId, fromIso),
      };
    }),

    // ---- Ad spend: synced from Meta, sample spend in demo, or typed in a month at a time
    saveSpend: (organisationId: string, origin: "sync" | "demo", platform: SpendPlatform, rows: SpendRow[]) => guard(async () => {
      for (let start = 0; start < rows.length; start += 200) {
        const batch = rows.slice(start, start + 200).map((row) => ({ organisation_id: organisationId, platform, campaign: row.campaign.slice(0, 200), day: row.day, spend_cents: Math.max(0, Math.round(row.spendCents)), impressions: row.impressions ?? 0, clicks: row.clicks ?? 0, origin }));
        if (batch.length) await sql`insert into lead_ad_spend ${sql(batch)} on conflict (organisation_id, platform, campaign, day, origin) do update set spend_cents = excluded.spend_cents, impressions = excluded.impressions, clicks = excluded.clicks, updated_at = now()`;
      }
    }),
    manualSpend: (organisationId: string) => guard(async () => (await sql`select id, platform, campaign, to_char(day, 'YYYY-MM') as month, spend_cents from lead_ad_spend where organisation_id = ${organisationId} and origin = 'manual' order by day desc, platform limit 200`)
      .map((row) => ({ id: row.id as string, platform: row.platform as SpendPlatform, campaign: (row.campaign as string) || undefined, month: row.month as string, cents: Number(row.spend_cents) }))),
    /** A month's spend typed in by hand. Typing the same platform, campaign and month again replaces it. */
    addManualSpend: (organisationId: string, input: { platform: SpendPlatform; campaign?: string; month: string; cents: number; by: string }) => guard(async () => {
      const [row] = await sql`insert into lead_ad_spend (organisation_id, platform, campaign, day, spend_cents, origin, created_by) values (${organisationId}, ${input.platform}, ${input.campaign?.trim().slice(0, 200) ?? ""}, ${`${input.month}-01`}, ${input.cents}, 'manual', ${input.by})
        on conflict (organisation_id, platform, campaign, day, origin) do update set spend_cents = excluded.spend_cents, created_by = excluded.created_by, updated_at = now() returning id`;
      return row!.id as string;
    }),
    removeSpend: (organisationId: string, spendId: string) => guard(async () => (await sql`delete from lead_ad_spend where organisation_id = ${organisationId} and id = ${spendId} and origin = 'manual' returning id`).length > 0),

    // ---- Sage's monthly allowance for each organisation
    /** A budget for one organisation. `rulesOnly` (importing old leads) never asks Sage and never counts against the cap. */
    aiBudget(organisationId: string, rulesOnly = false): AiBudget {
      return {
        async allow() {
          if (rulesOnly) return false;
          const [row] = await sql`select coalesce((select ai_monthly_limit from lead_settings where organisation_id = ${organisationId}), ${defaultLeadSettings.aiMonthlyLimit}) as cap,
              coalesce((select calls from lead_ai_usage where organisation_id = ${organisationId} and month = date_trunc('month', now())::date), 0) as calls`;
          if (Number(row!.calls) < Number(row!.cap)) return true;
          await sql`insert into lead_ai_usage (organisation_id, month, over_limit) values (${organisationId}, date_trunc('month', now())::date, 1) on conflict (organisation_id, month) do update set over_limit = lead_ai_usage.over_limit + 1`;
          return false;
        },
        async spent(usage) {
          await sql`insert into lead_ai_usage (organisation_id, month, calls, input_tokens, output_tokens) values (${organisationId}, date_trunc('month', now())::date, 1, ${usage.input_tokens ?? 0}, ${usage.output_tokens ?? 0})
            on conflict (organisation_id, month) do update set calls = lead_ai_usage.calls + 1, input_tokens = lead_ai_usage.input_tokens + excluded.input_tokens, output_tokens = lead_ai_usage.output_tokens + excluded.output_tokens`;
        },
      };
    },
    async aiUsage(organisationId: string) {
      try {
        const [row] = await sql`select coalesce((select ai_monthly_limit from lead_settings where organisation_id = ${organisationId}), ${defaultLeadSettings.aiMonthlyLimit}) as cap, u.calls, u.over_limit
          from (select 1) one left join lead_ai_usage u on u.organisation_id = ${organisationId} and u.month = date_trunc('month', now())::date`;
        return { used: Number(row?.calls ?? 0), limit: Number(row?.cap ?? defaultLeadSettings.aiMonthlyLimit), overLimit: Number(row?.over_limit ?? 0) };
      } catch (error) { if (missing(error)) return undefined; throw error; }
    },

    // ---- The Facebook connection
    metaConnection: (organisationId: string) => guard(async () => { const [row] = await sql`select * from meta_connections where organisation_id = ${organisationId}`; return row ? connectionRow(row) : undefined; }),
    /** Connecting again replaces the old connection: new account, new tokens, new page list. */
    saveMetaConnection: (organisationId: string, input: { mode: "live" | "demo"; accountId: string; accountName: string; userToken?: string; tokenExpiresAt?: string; pages: MetaPageRecord[]; adAccounts: MetaAdAccount[]; by: string }) => guard(async () => {
      const [row] = await sql`insert into meta_connections (organisation_id, mode, account_id, account_name, user_token, token_expires_at, pages, ad_accounts, status, last_error, last_checked_at, connected_by)
        values (${organisationId}, ${input.mode}, ${input.accountId}, ${input.accountName}, ${input.userToken ?? null}, ${input.tokenExpiresAt ?? null}, ${sql.json(input.pages as never)}, ${sql.json(input.adAccounts as never)}, 'active', null, now(), ${input.by})
        on conflict (organisation_id) do update set mode = excluded.mode, account_id = excluded.account_id, account_name = excluded.account_name, user_token = excluded.user_token, token_expires_at = excluded.token_expires_at,
          pages = excluded.pages, ad_accounts = excluded.ad_accounts, status = 'active', last_error = null, last_checked_at = now(), connected_by = excluded.connected_by, updated_at = now() returning *`;
      return connectionRow(row!);
    }),
    /** Facebook stopped accepting the connection (or started again): the connection and every page source say so. */
    /** `pages: false` when only ad spend is affected (the person's own sign-in ran out; each page's token still works). */
    async markMeta(organisationId: string, input: { status: "active" | "expired"; error?: string; checked?: boolean; spendSynced?: boolean; pages?: boolean }) {
      await sql`update meta_connections set status = ${input.status}, last_error = ${input.error ?? null}, last_checked_at = case when ${input.checked ?? false} then now() else last_checked_at end,
        spend_synced_at = case when ${input.spendSynced ?? false} then now() else spend_synced_at end, updated_at = now() where organisation_id = ${organisationId}`;
      if (input.pages !== false) await sql`update lead_sources set last_error = ${input.status === "expired" ? input.error ?? "Facebook needs connecting again." : null}, updated_at = now() where organisation_id = ${organisationId} and kind = 'meta' and settings ? 'connectionId'`;
    },
    /** Which ad accounts are this business's own. Spend read from the others is cleared; the next sync reads the chosen ones. */
    chooseAdAccounts: (organisationId: string, ids: string[]) => guard(async () => sql.begin(async (tx) => {
      const [row] = await tx`select ad_accounts from meta_connections where organisation_id = ${organisationId} for update`;
      if (!row) return undefined;
      const accounts = ((row.ad_accounts as MetaAdAccount[]) ?? []).map((account) => ({ ...account, chosen: ids.includes(account.id) }));
      await tx`update meta_connections set ad_accounts = ${tx.json(accounts as never)}, updated_at = now() where organisation_id = ${organisationId}`;
      await tx`delete from lead_ad_spend where organisation_id = ${organisationId} and origin in ('sync', 'demo')`;
      return accounts;
    })),
    /** Live connections made by a Facebook account (its app-scoped id), across every business. */
    async metaConnectionsFor(accountId: string) {
      try { return (await sql`select organisation_id from meta_connections where mode = 'live' and account_id = ${accountId}`).map((row) => row.organisation_id as string); }
      catch (error) { if (missing(error)) return []; throw error; }
    },
    recordDeletion: (code: string, facebookUser: string, connections: number) => guard(async () => { await sql`insert into meta_data_deletions (code, facebook_user, connections, completed_at) values (${code}, ${facebookUser}, ${connections}, now())`; }),
    async deletion(code: string) {
      try { const [row] = await sql`select requested_at, completed_at from meta_data_deletions where code = ${code}`; return row ? { requestedAt: stamp(row.requested_at)!, completedAt: stamp(row.completed_at) } : undefined; }
      catch (error) { if (missing(error)) return undefined; throw error; }
    },
    /** Disconnect: pages stop taking leads and every Facebook token is deleted, page tokens included. Leads already in are kept. */
    removeMetaConnection: (organisationId: string, reason = "Facebook was disconnected. Connect it again to receive these leads.") => guard(async () => sql.begin(async (tx) => {
      await tx`update lead_sources set enabled = false, settings = settings - 'pageToken', last_error = ${reason}, updated_at = now() where organisation_id = ${organisationId} and kind = 'meta' and settings ? 'connectionId'`;
      await tx`delete from lead_ad_spend where organisation_id = ${organisationId} and origin in ('sync', 'demo')`;
      return (await tx`delete from meta_connections where organisation_id = ${organisationId} returning id`).length > 0;
    })),
    /** Sample leads only, for clearing them out before going live. Their conversations go with them. */
    removeSampleLeads: (organisationId: string) => guard(async () => Number((await sql`with gone as (delete from leads where organisation_id = ${organisationId} and channel = 'meta' and external_id like 'meta:demo-%' returning id) select count(*) as count from gone`)[0]!.count)),
    /** Live connections due a health check (every 6 hours) and a spend sync, across every organisation, claimed so two servers never do the same one. */
    async claimMetaChecks(limit = 10) {
      try {
        return (await sql`update meta_connections c set last_checked_at = now() where c.id in (
            select id from meta_connections where mode = 'live' and (last_checked_at is null or last_checked_at < now() - interval '6 hours')
            order by last_checked_at nulls first limit ${limit} for update skip locked) returning *`).map(connectionRow);
      } catch (error) { if (missing(error)) return []; throw error; }
    },
    metaSources: (organisationId: string) => guard(async () => (await sql`${sourceSelect(organisationId)} and s.kind = 'meta' order by s.created_at`).map(sourceRow)),

    /** What has stopped working: sources with an error (or whose mailbox was disconnected) and the Facebook connection. */
    async health(organisationId: string) {
      try {
        const [sources, connection] = await Promise.all([
          sql`select s.id, s.name, s.kind, s.last_error, mb.status as mailbox_status from lead_sources s left join mailboxes mb on mb.id = s.mailbox_id
            where s.organisation_id = ${organisationId} and s.enabled and (s.last_error is not null or (s.kind = 'mailbox' and coalesce(mb.status, 'missing') <> 'connected')) order by s.created_at`,
          sql`select status, last_error, token_expires_at, mode from meta_connections where organisation_id = ${organisationId}`,
        ]);
        const expires = stamp(connection[0]?.token_expires_at);
        return {
          broken: sources.map((row) => ({ id: row.id as string, name: row.name as string, kind: row.kind as SourceKind, reason: text(row.last_error) ?? "The mailbox needs connecting again." })),
          facebook: connection[0] ? { status: connection[0].status as "active" | "expired", reason: text(connection[0].last_error), expiresAt: expires, demo: connection[0].mode === "demo" } : undefined,
        };
      } catch (error) { if (missing(error)) return { broken: [], facebook: undefined }; throw error; }
    },

    /**
     * Sample mode only: give an older sample lead the history it would have had (answered, moved along, won or lost),
     * so the board and reports look like a business a few months in. Never used on real leads.
     */
    sampleHistory: (organisationId: string, leadId: string, plan: { steps: Array<{ to: LeadStage; at: string }>; reply?: { subject: string; body: string; to?: string; at: string }; lostReason?: string }) => guard(async () => sql.begin(async (tx) => {
      await tx`update lead_messages set status = 'discarded', updated_at = now() where organisation_id = ${organisationId} and lead_id = ${leadId} and status = 'draft'`;
      if (plan.reply) await tx`insert into lead_messages (organisation_id, lead_id, direction, kind, status, purpose, subject, body, to_address, ai_drafted, sent_via, sent_at, approved_at, created_at)
        values (${organisationId}, ${leadId}, 'out', 'email', 'sent', 'reply', ${plan.reply.subject}, ${plan.reply.body}, ${plan.reply.to ?? null}, true, 'demo', ${plan.reply.at}, ${plan.reply.at}, ${plan.reply.at})`;
      let from: LeadStage = "new";
      for (const step of plan.steps) { await tx`insert into lead_stage_changes (organisation_id, lead_id, from_stage, to_stage, changed_at) values (${organisationId}, ${leadId}, ${from}, ${step.to}, ${step.at})`; from = step.to; }
      await tx`update leads set stage = ${from}, lost_reason = ${plan.lostReason ?? null}, first_response_at = ${plan.reply?.at ?? null}, last_outbound_at = ${plan.reply?.at ?? null}, updated_at = now() where organisation_id = ${organisationId} and id = ${leadId}`;
    })),
  };

  /** Spend against what it brought in, by platform and by campaign. Leads are matched to spend by channel and campaign name. */
  async function spendReport(organisationId: string, fromIso: string) {
    try {
      const [spend, leads] = await Promise.all([
        sql`select platform, campaign, sum(spend_cents) as cents, sum(clicks) as clicks from lead_ad_spend where organisation_id = ${organisationId} and day >= ${fromIso.slice(0, 10)}::date - (case when origin = 'manual' then 31 else 0 end) group by 1, 2`,
        sql`select channel, coalesce(campaign, '') as campaign, count(*) as leads, count(*) filter (where stage = 'won') as won from leads where organisation_id = ${organisationId} and received_at >= ${fromIso} and channel in ('meta', 'google_ads') group by 1, 2`,
      ]);
      const platforms = new Map<SpendPlatform, { platform: SpendPlatform; cents: number; leads: number; won: number }>();
      const at = (platform: SpendPlatform) => platforms.get(platform) ?? platforms.set(platform, { platform, cents: 0, leads: 0, won: 0 }).get(platform)!;
      const campaigns = new Map<string, { platform: SpendPlatform; campaign: string; cents: number; clicks: number; leads: number; won: number }>();
      const campaign = (platform: SpendPlatform, name: string) => { const id = `${platform}:${name}`; return campaigns.get(id) ?? campaigns.set(id, { platform, campaign: name, cents: 0, clicks: 0, leads: 0, won: 0 }).get(id)!; };
      for (const row of spend) {
        const platform = row.platform as SpendPlatform;
        at(platform).cents += Number(row.cents);
        if (row.campaign) { const item = campaign(platform, row.campaign as string); item.cents += Number(row.cents); item.clicks += Number(row.clicks); }
      }
      for (const row of leads) {
        const platform = row.channel as SpendPlatform;
        const total = at(platform);
        total.leads += Number(row.leads); total.won += Number(row.won);
        if (row.campaign) { const item = campaign(platform, row.campaign as string); item.leads += Number(row.leads); item.won += Number(row.won); }
      }
      return { platforms: [...platforms.values()].filter((item) => item.cents || item.leads), campaigns: [...campaigns.values()].sort((a, b) => b.cents - a.cents || b.leads - a.leads).slice(0, 30) };
    } catch (error) { if (missing(error)) return { platforms: [], campaigns: [] }; throw error; }
  }

  function connectionRow(row: Record<string, unknown>): MetaConnection {
    return {
      id: row.id as string, organisationId: row.organisation_id as string, mode: row.mode as "live" | "demo", accountId: row.account_id as string, accountName: (row.account_name as string) ?? "",
      userToken: text(row.user_token), tokenExpiresAt: stamp(row.token_expires_at), pages: (row.pages as MetaPageRecord[]) ?? [], adAccounts: (row.ad_accounts as MetaAdAccount[]) ?? [],
      status: row.status as "active" | "expired", lastError: text(row.last_error), lastCheckedAt: stamp(row.last_checked_at), spendSyncedAt: stamp(row.spend_synced_at), createdAt: stamp(row.created_at)!,
    };
  }

  /** We answered: stamp the conversation, start the clock on the next follow-up, and move a new lead to "contacted". */
  async function answered(tx: typeof sql, organisationId: string, leadId: string, actorUserId: string | undefined, followUp: boolean) {
    const [current] = await tx`select stage from leads where id = ${leadId} for update`;
    if (!current) return;
    await tx`update leads set last_outbound_at = now(), first_response_at = coalesce(first_response_at, now()), follow_ups_sent = follow_ups_sent + ${followUp ? 1 : 0},
      stage = case when stage = 'new' then 'contacted' else stage end, updated_at = now() where id = ${leadId}`;
    if (current.stage === "new") await stageChange(tx, organisationId, leadId, "new", "contacted", actorUserId);
  }

  async function insertMessage(tx: typeof sql, organisationId: string, leadId: string, message: NewMessage) {
    const [row] = await tx`insert into lead_messages (organisation_id, lead_id, direction, kind, status, purpose, subject, body, from_address, to_address, ai_drafted, external_id, thread, author_user_id, created_at)
      values (${organisationId}, ${leadId}, ${message.direction}, ${message.kind}, ${message.status}, ${message.purpose ?? "reply"}, ${message.subject ?? ""}, ${message.body}, ${message.fromAddress ?? null}, ${message.toAddress ?? null},
        ${message.aiDrafted ?? false}, ${message.externalId ?? null}, ${message.thread ? tx.json(message.thread as never) : null}, ${message.authorUserId ?? null}, ${message.createdAt ?? sql`now()`})
      on conflict do nothing returning id`;
    if (!row) return undefined;
    if (message.direction === "in") await tx`update leads set last_inbound_at = greatest(coalesce(last_inbound_at, 'epoch'), ${message.createdAt ?? sql`now()`}::timestamptz), updated_at = now() where id = ${leadId}`;
    // A call or text logged as made counts as an answer for the response clock.
    if (message.direction === "out" && message.status === "logged") await answered(tx, organisationId, leadId, message.authorUserId, false);
    return row.id as string;
  }
}
export type LeadStore = ReturnType<typeof createLeadStore>;
