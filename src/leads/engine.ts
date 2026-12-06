/**
 * How leads move without anyone pressing a button:
 *
 *   arrive (mailbox, form, ad) → Sage reads it → scored → reply drafted → the team is told → a person approves → sent
 *   → their answer joins the conversation → a new draft → follow-ups when they go quiet → a person decides.
 *
 * Nothing is ever sent to a lead without a person approving it. Reading lead mailboxes is switched on and off per
 * source; the lead bot (Ivy, in Bots) does the chasing: overdue answers, follow-up drafts and quiet leads.
 */
import type { FastifyBaseLogger } from "fastify";
import { draftLeadMessage, triageEnquiry, type ConversationLine } from "../ai/leads.js";
import { leadAlertEmail } from "../email/messages.js";
import { sendDirectEmail, sendEmail } from "../email/send.js";
import { findMailProvider } from "../mail/registry.js";
import { createMailSessions } from "../mail/session.js";
import type { MailStore } from "../mail/store.js";
import { MailError, type MessageDetail } from "../mail/types.js";
import { decryptSecret } from "../integrations/crypto.js";
import { fromMeta } from "./intake.js";
import { demoMeta, liveMeta, MetaError, type MetaLead } from "./meta.js";
import { followUpDue, lostReasons, respondBy, responseOverdue, scoreLead, temperature, templateReply, type LeadChannel, type LeadFacts, type LeadStage } from "./rules.js";
import type { Lead, LeadSource, LeadStore, LeadSummary, MetaConnection } from "./store.js";
import { currentAiScope, type AiScope } from "../ai-usage/meter.js";

/** How a channel reads in a sentence. */
export const channelWords: Record<LeadChannel, string> = { email: "email", web_form: "your website form", meta: "a Facebook or Instagram ad", google_ads: "a Google ad", phone: "a phone call", referral: "a referral", walk_in: "a walk-in", other: "somewhere else" };
/** The most emails read from one mailbox in one look, and how far back the first look goes. */
const MAX_PER_LOOK = 40;

export interface Arrival {
  organisationId: string; channel: LeadChannel; sourceId?: string; fromName?: string; fromAddress?: string; phone?: string; subject: string; body: string;
  /** Answers from a form or ad, already labelled: they fill the lead directly and the rest is read from the message. */
  fields?: Partial<LeadFacts>; externalId?: string; campaign?: string; thread?: { threadId?: string; messageId?: string; references?: string }; receivedAt?: string;
  /** From the organisation's own form or ad: always an enquiry. */
  known: boolean;
  /** Brought in by an import, not as it happened: nobody is emailed about it. */
  imported?: boolean;
  /** Old enough that it was surely handled elsewhere: read by the rules (not Sage) and no reply drafted. */
  old?: boolean;
}
export type ArrivalOutcome = { status: "created" | "joined"; leadId: string } | { status: "skipped" | "duplicate" };

export function createLeadEngine(store: LeadStore, mail: MailStore | undefined, log: FastifyBaseLogger, audit: (entry: { organisationId: string; action: string; entityId: string; actorUserId?: string; metadata?: Record<string, unknown> }) => Promise<unknown>, usage?: { run<T>(scope: AiScope, work: () => Promise<T>): Promise<T> }) {
  /** AI work counted against the business's credits (inside a bot's run, the bot's own scope already counts it). */
  const ai = <T>(organisationId: string, work: () => Promise<T>) => (usage && !currentAiScope() ? usage.run({ organisationId, feature: "leads" }, work) : work());
  const sessions = mail ? createMailSessions(mail) : undefined;
  /** Sample leads have @example.com addresses: replies to them are recorded but never really sent. */
  const sample = (address?: string) => Boolean(address && /@example\.(com|org|net)$/i.test(address));

  async function alert(organisationId: string, lead: Pick<LeadSummary, "id" | "channel" | "score" | "ownerUserId" | "receivedAt">, kind: "new" | "reply", hasDraft: boolean) {
    try {
      const [organisation, settings, people] = await Promise.all([store.organisation(organisationId), store.settings(organisationId), store.people(organisationId, lead.ownerUserId)]);
      const due = kind === "new" ? respondBy(new Date(lead.receivedAt), settings.respondWithinHours, organisation.timeZone).toISOString() : undefined;
      await sendEmail(leadAlertEmail({ to: people.map((person) => person.email), organisation: organisation.name, kind, channel: channelWords[lead.channel], temperature: temperature(lead.score), score: lead.score, respondBy: due, timeZone: organisation.timeZone, hasDraft, leadId: lead.id }), log);
    } catch (error) { log.warn({ reason: (error as Error).message.slice(0, 160) }, "lead alert failed"); }
  }

  const conversation = (lead: Lead): ConversationLine[] => lead.messages.filter((message) => message.status !== "draft").map((message) => ({ direction: message.direction, at: message.createdAt, body: message.body }));

  /** Draft the next message on a lead and leave it waiting for approval. Returns the draft's id, or undefined when there is no one to write to. */
  async function draft(organisationId: string, leadId: string, purpose: "reply" | "follow_up", authorUserId?: string, instruction?: string) {
    const [lead, settings, organisation] = await Promise.all([store.get(organisationId, leadId), store.settings(organisationId), store.organisation(organisationId)]);
    if (!lead?.contactEmail) return undefined;
    const attempt = lead.followUpsSent + 1;
    const written = await ai(organisationId, () => draftLeadMessage({ facts: lead, summary: lead.summary, conversation: conversation(lead), organisation: organisation.name, settings, purpose, attempt, finalAttempt: purpose === "follow_up" && attempt >= settings.maxFollowUps, instruction }, log, store.aiBudget(organisationId)));
    const last = lead.messages.filter((message) => message.direction === "in" && message.subject).at(-1);
    const subject = purpose === "reply" && last ? (/^re:/i.test(last.subject) ? last.subject : `Re: ${last.subject}`) : written.subject;
    // Only one bot draft waits at a time; a person's own drafts are left alone.
    if (!authorUserId) await store.discardBotDrafts(organisationId, leadId);
    return store.addMessage(organisationId, leadId, { direction: "out", kind: "email", status: "draft", purpose, subject: subject.slice(0, 200), body: written.body, toAddress: lead.contactEmail, aiDrafted: written.source === "ai", authorUserId });
  }

  /** Something arrived. Either it joins a conversation already going, becomes a new lead, or (not an enquiry) is left alone. Never throws for bad content. */
  async function arrive(input: Arrival): Promise<ArrivalOutcome> {
    const { organisationId } = input;
    if (input.externalId && (await store.messageSeen(organisationId, input.externalId))) return { status: "duplicate" };
    const message = { direction: "in" as const, kind: input.channel === "email" ? "email" as const : "form" as const, status: "received" as const, subject: input.subject.slice(0, 300), body: input.body.slice(0, 50_000), fromAddress: input.fromAddress, externalId: input.externalId, thread: input.thread, createdAt: input.receivedAt };

    // Someone we already talk to wrote again: it joins their conversation and a fresh reply is drafted.
    const known = input.fromAddress ? await store.findByEmail(organisationId, input.fromAddress) : undefined;
    if (known) {
      const added = await store.addMessage(organisationId, known, message);
      if (!added) return { status: "duplicate" };
      await store.discardBotDrafts(organisationId, known, true);
      const draftId = input.old ? undefined : await draft(organisationId, known, "reply").catch((error) => { log.warn({ reason: (error as Error).message.slice(0, 160) }, "lead reply draft failed"); return undefined; });
      const lead = await store.get(organisationId, known);
      if (lead && !input.imported) await alert(organisationId, lead, "reply", Boolean(draftId));
      return { status: "joined", leadId: known };
    }

    const [organisation, settings] = await Promise.all([store.organisation(organisationId), store.settings(organisationId)]);
    const triage = await ai(organisationId, () => triageEnquiry({ fromName: input.fromName, fromAddress: input.fromAddress, subject: input.subject, body: input.body, organisation: organisation.name, settings, known: input.known }, log, store.aiBudget(organisationId, input.old)));
    if (triage.verdict !== "enquiry") return { status: "skipped" };
    // What a form or ad labelled beats what was read from free text.
    const given = Object.fromEntries(Object.entries(input.fields ?? {}).filter(([, value]) => value !== undefined && value !== "" && !(Array.isArray(value) && !value.length) && value !== "unknown"));
    const facts: LeadFacts = { ...triage.facts, ...given, contactEmail: (input.fields?.contactEmail ?? input.fromAddress ?? triage.facts.contactEmail)?.toLowerCase(), contactPhone: input.fields?.contactPhone ?? input.phone ?? triage.facts.contactPhone };
    if (!facts.contactName) facts.contactName = input.fromName ?? "";
    const { score, reasons } = scoreLead(facts, settings);
    const reply = facts.contactEmail && !input.old ? { direction: "out" as const, kind: "email" as const, status: "draft" as const, purpose: "reply" as const, subject: (input.channel === "email" && input.subject ? (/^re:/i.test(input.subject) ? input.subject : `Re: ${input.subject}`) : triage.reply.subject).slice(0, 200), body: triage.reply.body, toAddress: facts.contactEmail, aiDrafted: triage.source === "ai" } : undefined;
    const leadId = await store.create(organisationId, { ...facts, channel: input.channel, sourceId: input.sourceId, summary: triage.summary, triagedBy: triage.source, score, scoreReasons: reasons, campaign: input.campaign, externalId: input.externalId, receivedAt: input.receivedAt }, message, reply);
    if (!leadId) return { status: "duplicate" };
    await audit({ organisationId, action: "lead.received", entityId: leadId, metadata: { channel: input.channel, score, triagedBy: triage.source } });
    if (!input.imported) await alert(organisationId, { id: leadId, channel: input.channel, score, receivedAt: input.receivedAt ?? new Date().toISOString() }, "new", Boolean(reply));
    return { status: "created", leadId };
  }

  /** Look through one lead mailbox for what arrived since last time. */
  async function readMailbox(source: { id: string; organisationId: string; mailboxId: string; checkedUntil?: string }) {
    if (!mail || !sessions) return;
    const mailbox = await mail.byId(source.mailboxId);
    const provider = mailbox ? findMailProvider(mailbox.provider) : undefined;
    if (!mailbox || !provider || mailbox.status !== "connected") return store.markChecked(source.id, undefined, "The mailbox needs connecting again.");
    const since = source.checkedUntil ? new Date(source.checkedUntil).getTime() : Date.now() - 86_400_000;
    let newest = since;
    try {
      const session = await sessions.sessionFor(provider, mailbox);
      const fresh: string[] = [];
      let cursor: string | undefined;
      // Newest first: stop at the first page that reaches back past where the last look ended.
      for (let page = 0; page < 3 && fresh.length < MAX_PER_LOOK; page += 1) {
        const listed = await provider.list(session, { folder: "inbox", cursor });
        for (const item of listed.messages) {
          const at = new Date(item.date).getTime();
          if (at > since && item.from.address.toLowerCase() !== mailbox.address.toLowerCase()) fresh.push(item.id);
          if (at > newest) newest = at;
        }
        if (!listed.next || listed.messages.some((item) => new Date(item.date).getTime() <= since)) break;
        cursor = listed.next;
      }
      let created = 0;
      for (const id of fresh.slice(0, MAX_PER_LOOK).reverse()) {
        if (await store.messageSeen(source.organisationId, id)) continue;
        const detail: MessageDetail = await provider.read(session, id);
        const body = (detail.text ?? "").trim() || (detail.html ?? "").replace(/<[^>]+>/g, " ");
        const outcome = await arrive({ organisationId: source.organisationId, channel: "email", sourceId: source.id, fromName: detail.from.name, fromAddress: detail.from.address, subject: detail.subject, body, externalId: detail.id, thread: detail.thread, receivedAt: new Date(detail.date).toISOString(), known: false });
        if (outcome.status === "created") created += 1;
      }
      await store.markChecked(source.id, new Date(newest).toISOString());
      if (created) log.info({ sourceId: source.id, created }, "lead mailbox read");
    } catch (error) {
      const message = error instanceof MailError ? error.message : "The mailbox could not be read just now. It will be tried again shortly.";
      if (!(error instanceof MailError)) log.warn({ sourceId: source.id, reason: (error as Error).message.slice(0, 160) }, "lead mailbox read failed");
      await store.markChecked(source.id, undefined, message).catch(() => undefined);
    }
  }

  /**
   * Approve and send a draft. It goes from the mailbox the enquiry came to (in the same email thread) when there is
   * one, and otherwise from VivaWorkbench's own sender with replies directed to the organisation's address.
   */
  async function send(organisationId: string, messageId: string, approverUserId: string, approverEmail?: string): Promise<{ ok: true; via: "mailbox" | "provider" | "demo" } | { ok: false; reason: string }> {
    const claimed = await store.claimDraft(organisationId, messageId, approverUserId);
    if (!claimed) return { ok: false, reason: "This message has already been sent or discarded." };
    const lead = await store.get(organisationId, claimed.leadId);
    const to = claimed.toAddress ?? lead?.contactEmail;
    const fail = async (reason: string) => { await store.markFailed(claimed.id, reason); return { ok: false as const, reason }; };
    if (!lead || !to) return fail("There is no email address to send to. Add one to the lead first.");
    if (sample(to)) { await store.markSent(organisationId, claimed, "demo", undefined, approverUserId); return { ok: true, via: "demo" }; }
    if (mail && sessions && lead.mailboxId) {
      const mailbox = await mail.byId(lead.mailboxId);
      const provider = mailbox ? findMailProvider(mailbox.provider) : undefined;
      if (mailbox && provider && mailbox.status === "connected") {
        try {
          const session = await sessions.sessionFor(provider, mailbox);
          const inbound = await store.lastInbound(organisationId, lead.id);
          const original = inbound?.externalId ? await provider.read(session, inbound.externalId).catch(() => undefined) : undefined;
          const html = `<div>${claimed.body.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!).replace(/\r?\n/g, "<br>")}</div>`;
          await provider.send(session, { to: [to], cc: [], bcc: [], subject: claimed.subject || "Your enquiry", text: claimed.body, html, attachments: [], replyTo: original && original.from.address.toLowerCase() === to.toLowerCase() ? original : undefined });
          await store.markSent(organisationId, claimed, "mailbox", mailbox.address, approverUserId);
          return { ok: true, via: "mailbox" };
        } catch (error) {
          return fail(error instanceof MailError ? error.message : "The mailbox could not send it. Try again in a minute.");
        }
      }
    }
    const organisation = await store.organisation(organisationId);
    const outcome = await sendDirectEmail({ to, subject: claimed.subject || "Your enquiry", text: claimed.body, fromName: organisation.name, replyTo: organisation.contactEmail ?? approverEmail }, log);
    if (!outcome.ok) return fail(outcome.reason === "not_set_up" ? "Email sending is not set up yet. Connect the mailbox leads arrive in, or ask whoever runs VivaWorkbench to set up email." : outcome.reason === "no_recipient" ? "That email address does not look right." : "The email could not be sent. Try again in a minute.");
    await store.markSent(organisationId, claimed, "provider", undefined, approverUserId);
    return { ok: true, via: "provider" };
  }

  /**
   * The lead bot's round: leads past the response time, quiet leads due a follow-up (drafted when it acts), and leads
   * whose next step date has passed. Returns findings in the shape every bot reports.
   */
  async function roundUp(organisationId: string, acting: boolean) {
    const [leads, settings, organisation] = await Promise.all([store.openLeads(organisationId), store.settings(organisationId), store.organisation(organisationId)]);
    const findings: Array<{ title: string; detail: string; brief?: string; page: string; tone: "done" | "warning" | "info" }> = [];
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: organisation.timeZone }).format(new Date());
    const label = (lead: LeadSummary) => lead.participantName || lead.contactName || lead.contactEmail || "A lead";
    let drafted = 0, overdue = 0, waiting = 0;
    for (const lead of leads) {
      if (lead.drafts) waiting += 1;
      if (responseOverdue(lead, settings, organisation.timeZone)) {
        overdue += 1;
        findings.push({ title: label(lead), detail: `Nobody has answered this ${channelWords[lead.channel]} enquiry yet${lead.drafts ? ". A reply is drafted and waiting for approval" : ""}.`, brief: "An enquiry is past your response time. Needs you.", page: "leads", tone: "warning" });
        continue;
      }
      if (followUpDue(lead, settings)) {
        if (acting && !lead.drafts && lead.contactEmail) {
          const id = await draft(organisationId, lead.id, "follow_up").catch(() => undefined);
          if (id) { drafted += 1; findings.push({ title: label(lead), detail: `No answer for ${settings.followUpAfterDays} days. Follow-up ${lead.followUpsSent + 1} of ${settings.maxFollowUps} is drafted for you to approve.`, brief: "Follow-up drafted, waiting for your approval", page: "leads", tone: "done" }); }
        } else if (!lead.drafts) findings.push({ title: label(lead), detail: `No answer for ${settings.followUpAfterDays} days. Time to follow up.`, page: "leads", tone: "info" });
        continue;
      }
      if (lead.followUpsSent >= settings.maxFollowUps && lead.lastOutboundAt && (!lead.lastInboundAt || lead.lastInboundAt < lead.lastOutboundAt) && Date.now() - new Date(lead.lastOutboundAt).getTime() > settings.followUpAfterDays * 86_400_000) {
        findings.push({ title: label(lead), detail: "Every follow-up has gone without an answer. Call them, or mark the lead lost.", brief: "A lead has gone quiet after every follow-up. Needs you.", page: "leads", tone: "warning" });
        continue;
      }
      if (lead.nextActionOn && lead.nextActionOn <= today) findings.push({ title: label(lead), detail: `Next step was due ${lead.nextActionOn === today ? "today" : lead.nextActionOn}: ${lead.nextAction ?? "follow up"}.`, page: "leads", tone: "info" });
    }
    const summary = !leads.length ? "No open leads right now." : [
      `${leads.length} open ${leads.length === 1 ? "lead" : "leads"}.`,
      overdue ? `${overdue} past your response time.` : "Every new enquiry has been answered in time.",
      drafted ? `${drafted} follow-up${drafted === 1 ? "" : "s"} drafted.` : "",
      waiting ? `${waiting} ${waiting === 1 ? "lead has" : "leads have"} a reply waiting for approval.` : "",
    ].filter(Boolean).join(" ");
    return { status: "ok" as const, summary, findings };
  }

  // ---- Facebook lead ads

  /** A lead from a Facebook lead form becomes a lead here (or joins the conversation with the same person). */
  function fromFacebook(source: { id: string; organisationId: string }, lead: MetaLead, options: { imported?: boolean; old?: boolean } = {}) {
    const parsed = fromMeta(lead);
    return arrive({ organisationId: source.organisationId, channel: "meta", sourceId: source.id, fromName: parsed.fromName, fromAddress: parsed.fromAddress, phone: parsed.phone, subject: parsed.subject, body: parsed.body, fields: parsed.fields, campaign: parsed.campaign, externalId: `meta:${lead.id}`, receivedAt: lead.created_time ? new Date(lead.created_time).toISOString() : undefined, known: true, ...options });
  }
  const pageToken = (source: Pick<LeadSource, "settings">) => decryptSecret(String(source.settings.pageToken ?? ""));
  /** Facebook turned the connection down: say so on the connection and its pages, so someone reconnects. */
  async function refused(organisationId: string, error: unknown) {
    if (error instanceof MetaError && error.expired) await store.markMeta(organisationId, { status: "expired", error: error.message });
  }

  /** Facebook pushed a new lead for a page: fetch it with that page's token and bring it in. */
  async function facebookPushed(pageId: string, leadgenId: string) {
    for (const source of await store.sourcesForMetaPage(pageId)) {
      if (source.settings.demo) continue;
      try {
        if (await store.leadSeen(source.organisationId, "meta", `meta:${leadgenId}`)) continue;
        await fromFacebook(source, await liveMeta.lead(leadgenId, pageToken(source)));
        await store.markChecked(source.id, undefined);
      } catch (error) {
        await refused(source.organisationId, error);
        if (!(error instanceof MetaError && error.expired)) await store.markChecked(source.id, undefined, error instanceof MetaError ? error.message : "A lead from Facebook could not be fetched. It will arrive with the next import.");
        log.warn({ sourceId: source.id, reason: (error as Error).message.slice(0, 160) }, "meta lead fetch failed");
      }
    }
  }

  /**
   * Bring in what a page's lead forms already hold (Facebook keeps 90 days). Leads from the last two weeks are read by
   * Sage and get a draft reply; older ones are read by the rules and wait without a draft, since they were most likely
   * answered elsewhere. In sample mode, older sample leads are also given a history so the board and reports fill in.
   */
  async function importFacebook(organisationId: string, sourceId: string, days: number) {
    const source = await store.getSource(organisationId, sourceId);
    if (!source || source.kind !== "meta") return;
    const demo = source.settings.demo === true;
    const pageId = String(source.settings.pageId ?? "");
    const progress = (state: Record<string, unknown>) => store.changeSource(organisationId, sourceId, { settings: { ...source.settings, ...state } }).catch(() => undefined);
    await progress({ import: { status: "running", added: 0, startedAt: new Date().toISOString(), days } });
    let added = 0;
    try {
      const forms = demo ? await demoMeta.forms(pageId) : await liveMeta.forms(pageId, pageToken(source));
      const since = new Date(Date.now() - Math.min(days, 90) * 86_400_000);
      const recent = Date.now() - 14 * 86_400_000;
      for (const form of forms) {
        const leads = demo ? await demoMeta.leadsSince(form.id, since) : await liveMeta.leadsSince(form.id, pageToken(source), since);
        for (const lead of leads) {
          if (await store.leadSeen(organisationId, "meta", `meta:${lead.id}`)) continue;
          const old = Boolean(lead.created_time && new Date(lead.created_time).getTime() < recent);
          const outcome = await fromFacebook({ id: sourceId, organisationId }, lead, { imported: true, old });
          if (outcome.status !== "created") continue;
          added += 1;
          if (demo && old) await sampleHistory(organisationId, outcome.leadId, lead.id).catch((error) => log.warn({ reason: (error as Error).message.slice(0, 160) }, "sample history failed"));
          if (added % 5 === 0) await progress({ forms, import: { status: "running", added, days } });
        }
      }
      await progress({ forms, import: { status: "done", added, days, at: new Date().toISOString() } });
      await store.markChecked(sourceId, undefined);
      await audit({ organisationId, action: "lead_source.imported", entityId: sourceId, metadata: { added, days, demo } });
    } catch (error) {
      await refused(organisationId, error);
      await progress({ import: { status: "failed", added, days, at: new Date().toISOString(), error: error instanceof MetaError ? error.message : "The import stopped part-way. Try again." } });
      log.warn({ sourceId, reason: (error as Error).message.slice(0, 160) }, "meta import failed");
    }
    return added;
  }

  /** Sample mode: what happened to an older sample lead, the same every time for the same lead. */
  async function sampleHistory(organisationId: string, leadId: string, key: string) {
    const lead = await store.get(organisationId, leadId);
    if (!lead) return;
    const [organisation, settings] = await Promise.all([store.organisation(organisationId), store.settings(organisationId)]);
    let state = 0; for (const char of key) state = (Math.imul(state, 31) + char.charCodeAt(0)) >>> 0;
    const roll = () => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return state / 4294967296; };
    const start = new Date(lead.receivedAt).getTime();
    const at = (hours: number) => new Date(Math.min(start + hours * 3_600_000, Date.now() - 3_600_000)).toISOString();
    const answeredAfter = 0.25 + roll() * (roll() < 0.7 ? 3 : 26);
    const reply = { ...templateReply(lead, organisation.name, settings), to: lead.contactEmail, at: at(answeredAfter) };
    const r = roll();
    const lowFit = lead.score < 45;
    const path: LeadStage[] = r < (lowFit ? 0.05 : 0.3) ? ["contacted", "qualified", "intake", "won"] : r < (lowFit ? 0.6 : 0.48) ? ["contacted", "lost"] : r < 0.58 ? ["contacted", "qualified", "waitlist"] : r < 0.72 ? ["contacted", "qualified", "intake"] : r < 0.87 ? ["contacted", "qualified"] : ["contacted"];
    const gaps = [answeredAfter, 48, 120, 240];
    const steps = path.map((to, index) => ({ to, at: at(gaps.slice(0, index + 1).reduce((sum, gap) => sum + gap, 0)) }));
    const reasons = lowFit ? ["Outside our area", "No funding", "Service we don't offer"] : lostReasons.filter((reason) => !["Not an enquiry", "Other"].includes(reason));
    await store.sampleHistory(organisationId, leadId, { steps, reply: lead.contactEmail ? reply : undefined, lostReason: path.at(-1) === "lost" ? reasons[Math.floor(roll() * reasons.length)] : undefined });
  }

  /** A new sample lead, as if someone just filled in the form: read by Sage, drafted, and the team told. */
  async function facebookTest(organisationId: string, sourceId: string) {
    const source = await store.getSource(organisationId, sourceId);
    if (!source || source.kind !== "meta" || source.settings.demo !== true) return undefined;
    const form = (await demoMeta.forms(String(source.settings.pageId ?? "")))[0];
    if (!form) return undefined;
    return fromFacebook({ id: sourceId, organisationId }, demoMeta.testLead(form.id));
  }

  /** Ad spend for the last 90 days: from each connected ad account, or sample spend in sample mode. */
  async function syncSpend(organisationId: string, connection?: MetaConnection) {
    const current = connection ?? await store.metaConnection(organisationId);
    if (!current) return 0;
    const until = new Date().toISOString().slice(0, 10);
    const since = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
    let rows = 0;
    if (current.mode === "demo") {
      if (!current.adAccounts.some((account) => account.chosen)) return 0;
      const pages = (await store.metaSources(organisationId)).filter((source) => source.settings.demo === true).map((source) => String(source.settings.pageId));
      const spend = await demoMeta.spend(pages, since, until);
      await store.saveSpend(organisationId, "demo", "meta", spend);
      rows = spend.length;
    } else if (current.userToken) {
      const token = decryptSecret(current.userToken);
      // Only the accounts the business chose: the person connecting may also run ads for other businesses.
      for (const account of current.adAccounts.filter((item) => item.chosen)) {
        const spend = await liveMeta.spend(account.id, token, since, until);
        await store.saveSpend(organisationId, "sync", "meta", spend);
        rows += spend.length;
      }
    }
    await store.markMeta(organisationId, { status: "active", spendSynced: true });
    return rows;
  }

  /**
   * Every six hours for each live connection. Leads come first and use each page's own token, which keeps working after
   * the person's sign-in runs out: any lead from the last three days that Facebook pushed but we failed to fetch is
   * collected now, and a page Facebook stopped letting us read is marked. Then spend, which needs the person's sign-in.
   */
  async function checkFacebook(connection: MetaConnection) {
    for (const source of await store.metaSources(connection.organisationId)) {
      if (!source.enabled || source.settings.demo || !source.settings.pageToken) continue;
      await catchUp(connection.organisationId, source);
    }
    if (!connection.userToken || !connection.adAccounts.some((account) => account.chosen)) return;
    try { await syncSpend(connection.organisationId, connection); }
    catch (error) {
      if (error instanceof MetaError && error.expired) await store.markMeta(connection.organisationId, { status: "expired", pages: false, error: "Ad spend stopped updating because the Facebook sign-in it uses has run out. Leads are still arriving. Connect Facebook again to carry on." });
      else log.warn({ organisationId: connection.organisationId, reason: (error as Error).message.slice(0, 160) }, "facebook spend sync failed");
    }
  }
  async function catchUp(organisationId: string, source: LeadSource) {
    const since = new Date(Date.now() - 3 * 86_400_000);
    try {
      let added = 0;
      for (const form of await liveMeta.forms(String(source.settings.pageId), pageToken(source))) {
        if (form.status !== "ACTIVE") continue;
        for (const lead of await liveMeta.leadsSince(form.id, pageToken(source), since, 200)) {
          if (await store.leadSeen(organisationId, "meta", `meta:${lead.id}`)) continue;
          if ((await fromFacebook({ id: source.id, organisationId }, lead)).status === "created") added += 1;
        }
      }
      await store.markChecked(source.id, undefined);
      if (added) log.info({ sourceId: source.id, added }, "facebook leads collected that were missed");
    } catch (error) {
      if (error instanceof MetaError) await store.markChecked(source.id, undefined, error.expired ? "Facebook stopped letting VivaWorkbench read this page's leads. Connect Facebook again." : error.message);
      log.warn({ sourceId: source.id, reason: (error as Error).message.slice(0, 160) }, "facebook catch-up failed");
    }
  }

  let timer: NodeJS.Timeout | undefined;
  let ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    try { for (const source of await store.claimMailboxes()) await readMailbox(source); }
    catch (error) { log.error({ reason: (error as Error).message.slice(0, 200) }, "lead mailbox tick failed"); }
    try { for (const connection of await store.claimMetaChecks()) await checkFacebook(connection); }
    catch (error) { log.error({ reason: (error as Error).message.slice(0, 200) }, "facebook check tick failed"); }
    finally { ticking = false; }
  }
  return {
    store, arrive, draft, send, roundUp, tick, readMailbox, facebookPushed, importFacebook, facebookTest, syncSpend, sample,
    /** Read the lead mailboxes every minute or so (each one at most every ten). Off with BOTS_SCHEDULER=off. */
    start() { if (timer || process.env.BOTS_SCHEDULER === "off") return; timer = setInterval(() => void tick(), 60_000); timer.unref(); },
    async close() { if (timer) clearInterval(timer); await store.close(); },
  };
}
export type LeadEngine = ReturnType<typeof createLeadEngine>;
