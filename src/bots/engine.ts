/**
 * The engine that makes bots run: on the clock, when something happens in the workspace, and when a worker
 * answers an offer a bot made. One per running app, shared by every route that needs it.
 *
 * It also decides who is told afterwards. The organisation's owners are emailed when a bot did something or
 * needs a person (or after every run, or never: each bot has its own setting). A run started by hand sends no
 * email, because the person is looking at the result.
 */
import type { FastifyInstance } from "fastify";
import { botRunEmail, shiftOfferEmail } from "../email/messages.js";
import { emailConfigured, sendEmail, type EmailMessage, type EmailOutcome } from "../email/send.js";
import { createFinanceStore, type FinanceStore } from "../finance/store.js";
import { MemoryRepository } from "../repositories/index.js";
import { refreshCache } from "../trash/shared.js";
import { rosterFor } from "../roster/shared.js";
import { leadsFor } from "../leads/shared.js";
import { budgetsFor } from "../budgets/shared.js";
import { documentsFor } from "../documents/shared.js";
import { runBot, type BotResult, type RunOptions } from "./run.js";
import { botEvents, createBotStore, type Bot, type BotEventKey, type BotKind, type BotRun, type BotStore, type BotTrigger, type OfferAnswer } from "./store.js";
import { usageFor } from "../ai-usage/shared.js";

/** What each ready-made bot is called on the screen and in emails. */
export const botRoles: Record<BotKind, string> = { shift_filler: "Open shift filler", timesheet_chaser: "Timesheet chaser", invoice_run: "Invoice run", overdue_followup: "Overdue follow-up", note_checker: "Shift note checker", news_watch: "Sector news", roster_builder: "Roster builder", lead_triage: "Lead follow-up", budget_watch: "Plan budget watch", policy_watch: "Policy keeper", custom: "Your bot" };
/** Custom bots call Sage, so a burst of events becomes one run a little later rather than one run each. */
const EVENT_SETTLE_MS = 90_000;
const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");

export function createBotEngine(app: FastifyInstance, bots: BotStore, finance: FinanceStore) {
  const send = (message: EmailMessage): Promise<EmailOutcome> => sendEmail(message, app.log);
  const dependencies = () => ({ usage: usageFor(app), repository: app.repository, finance, bots, roster: rosterFor(app), leads: leadsFor(app), budgets: budgetsFor(app), documents: documentsFor(app), send, emailReady: emailConfigured(), log: app.log });
  const waiting = new Map<string, NodeJS.Timeout>();
  let isUpdated = false;
  /** Whether the database update that adds the workflows has been applied. Checked until it has, then remembered. */
  const updated = async () => (isUpdated ||= await bots.ready());

  /** Email the owners about a run, when the bot's setting says this run is worth an email. */
  async function alertOwners(bot: Bot, result: BotResult): Promise<EmailOutcome | undefined> {
    if (bot.notify === "off") return undefined;
    const reports = bot.kind === "news_watch" || bot.kind === "custom";
    const acted = result.findings.some((finding) => finding.tone === "done") || (reports && result.status === "ok" && (bot.kind === "custom" || result.findings.length > 0));
    const needs = result.findings.filter((finding) => finding.tone === "warning" && finding.title).length + (result.status === "failed" ? 1 : 0);
    if (bot.notify === "attention" && !acted && !needs) return undefined;
    const [organisation, owners] = await Promise.all([bots.organisation(bot.organisationId), bots.owners(bot.organisationId)]);
    const brief = result.findings.filter((finding) => finding.brief);
    // A custom bot's answer can name people, so the email only says a report is waiting.
    const summary = bot.kind === "custom" && result.status === "ok" ? "It has finished and its report is waiting for you in the workspace." : result.summary;
    const headline = result.status === "failed" ? undefined : bot.kind === "news_watch" && result.findings.length ? `${bot.name} has ${result.findings.length} ${result.findings.length === 1 ? "update" : "updates"} for you` : bot.kind === "custom" ? `${bot.name} has a report for you` : undefined;
    return send(botRunEmail({ to: owners.map((owner) => owner.email), organisation: organisation.name, botName: bot.name, role: botRoles[bot.kind], needs, acted, summary, headline,
      points: brief.slice(0, 8).map((finding) => ({ text: finding.brief!, tone: finding.tone })), more: Math.max(0, brief.length - 8) }));
  }

  /**
   * Run one bot now and keep the result. Never throws: a failure is recorded as a failed run.
   * A run that an event started and that found nothing leaves no trace, so the history stays readable.
   */
  async function planAllows(bot: Bot) {
    const { billingFor } = await import("../billing/shared.js");
    const { botAllowed } = await import("../billing/logic.js");
    const found = await billingFor(app)?.current(bot.organisationId).catch(() => undefined);
    if (!found) return true;
    // Custom bots count in the order they were made: the earliest ones within the plan's number keep running.
    const custom = bot.kind === "custom" ? (await bots.list(bot.organisationId)).filter((item) => item.kind === "custom" && item.enabled) : [];
    const position = custom.findIndex((item) => item.id === bot.id);
    return !botAllowed(found.standing, bot, Math.max(0, position));
  }

  async function execute(bot: Bot, trigger: BotTrigger, options: RunOptions = {}): Promise<BotRun | undefined> {
    // Scheduled and event runs follow the plan: a bot the plan doesn't include (or a lapsed business's bots) waits.
    if (trigger !== "manual" && !(await planAllows(bot))) return undefined;
    const startedAt = new Date();
    const result = await runBot(dependencies(), bot, options);
    if (trigger === "event" && bot.kind !== "custom" && result.status === "ok" && !result.findings.length) return undefined;
    const run = await bots.recordRun(bot, trigger, result, startedAt);
    // The roster builder hands the shifts it could not fill to the open-shift bot.
    if (result.opened) emit(bot.organisationId, "shift.opened");
    await app.repository.appendAudit({ organisationId: bot.organisationId, actorUserId: trigger === "manual" ? undefined : bot.createdBy, action: "bot.ran", entityType: "bot", entityId: bot.id, metadata: { kind: bot.kind, trigger, mode: bot.mode, status: result.status, findings: result.findings.length } }).catch(() => undefined);
    // Some bots change records through their own database connection; whatever is cached for this organisation is now stale.
    await Promise.resolve(refreshCache(app, bot.organisationId)).catch(() => undefined);
    if (trigger === "manual") return run;
    try {
      const outcome = await alertOwners(bot, result);
      if (outcome) { await bots.markEmailed(run.id, outcome.status, outcome.count); return { ...run, emailStatus: outcome.status, emailCount: outcome.count }; }
    } catch (error) { app.log.error({ botId: bot.id, reason: (error as Error).message }, "bot alert failed"); }
    return run;
  }

  /** Workers' answers to offers that bots made: tell the owners about a filled shift, pass a declined one to the next person. */
  async function settleAnswers() {
    let answers: OfferAnswer[];
    try { answers = await bots.claimAnswers(); } catch (error) { if (missing(error)) return; throw error; }
    const byBot = new Map<string, OfferAnswer[]>();
    for (const answer of answers) if (answer.status !== "withdrawn") byBot.set(answer.botId, [...(byBot.get(answer.botId) ?? []), answer]);
    for (const [botId, list] of byBot) {
      const bot = await bots.byId(botId);
      // A bot that has been paused or set back to "Suggests" has stopped acting, so it does not follow up either.
      if (!bot || !bot.enabled || bot.mode !== "act") continue;
      await execute(bot, "answer", { answers: list }).catch((error) => app.log.error({ botId, reason: (error as Error).message }, "bot follow-up failed"));
    }
  }

  let ticking = false;
  /** Once a minute: run whichever bots are due, then deal with any answers. A bot is claimed before it runs, so two servers never double up. */
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      for (const bot of await bots.claimDue()) await execute(bot, "schedule").catch((error) => app.log.error({ botId: bot.id, reason: (error as Error).message }, "scheduled bot failed"));
      await settleAnswers();
    } catch (error) { if (!missing(error)) app.log.error({ reason: (error as Error).message }, "bot scheduler tick failed"); }
    finally { ticking = false; }
  }

  /**
   * Something happened in the workspace. Any switched-on bot that listens for it runs, in the background:
   * the person who caused the event is never kept waiting.
   */
  function emit(organisationId: string, key: BotEventKey, detail: { noteId?: string; incidentId?: string } = {}) {
    void (async () => {
      // Nothing reacts to events until the database has what the workflows need; the scheduled runs carry on as before.
      if (!(await updated())) return;
      const says = botEvents.find((event) => event.key === key)?.says ?? key;
      for (const bot of await bots.listening(organisationId, key)) {
        if (bot.kind !== "custom") { await execute(bot, "event", { ...detail, event: says }); continue; }
        clearTimeout(waiting.get(bot.id));
        const timer = setTimeout(() => { waiting.delete(bot.id); void bots.byId(bot.id).then((latest) => (latest?.enabled ? execute(latest, "event", { event: says }) : undefined)).catch((error) => app.log.error({ botId: bot.id, reason: (error as Error).message }, "bot event run failed")); }, EVENT_SETTLE_MS);
        timer.unref();
        waiting.set(bot.id, timer);
      }
    })().catch((error) => { if (!missing(error)) app.log.error({ event: key, reason: (error as Error).message }, "bot event failed"); });
  }

  /** A coordinator (not a bot) offered a shift: the worker is emailed the same way. */
  function offerMade(organisationId: string, offerId: string) {
    void (async () => {
      const contact = await bots.offerContact(organisationId, offerId);
      if (!contact || contact.status !== "pending") return;
      const organisation = await bots.organisation(organisationId);
      await send(shiftOfferEmail({ to: contact.email, firstName: contact.firstName, organisation: organisation.name, timeZone: organisation.timeZone, startsAt: contact.startsAt, endsAt: contact.endsAt, expiresAt: contact.expiresAt, replyTo: organisation.contactEmail }));
    })().catch((error) => { if (!missing(error)) app.log.error({ reason: (error as Error).message }, "shift offer email failed"); });
  }

  let timer: NodeJS.Timeout | undefined;
  return {
    bots, finance, execute, tick, emit, offerMade,
    /** Start the clock (once). Switched off with BOTS_SCHEDULER=off, for tests and one-off scripts. */
    start() { if (timer || process.env.BOTS_SCHEDULER === "off") return; timer = setInterval(() => void tick(), Number(process.env.BOTS_TICK_MS) >= 5_000 ? Number(process.env.BOTS_TICK_MS) : 60_000); timer.unref(); },
    async close() { if (timer) clearInterval(timer); for (const pending of waiting.values()) clearTimeout(pending); await bots.close(); await finance.close(); },
  };
}
export type BotEngine = ReturnType<typeof createBotEngine>;

// Keyed by the repository: every route plugin sees the same engine, however Fastify nests them.
const engines = new WeakMap<object, BotEngine | null>();
/** The bot engine for this app, or undefined when there is no database (tests run in memory, with no bots). */
export function engineFor(app: FastifyInstance): BotEngine | undefined {
  const key = app.repository as object;
  if (!engines.has(key)) {
    const live = Boolean(process.env.DATABASE_URL) && !(app.repository instanceof MemoryRepository);
    const engine = live ? createBotEngine(app, createBotStore(process.env.DATABASE_URL!), createFinanceStore(process.env.DATABASE_URL!)) : null;
    engines.set(key, engine);
    if (engine) app.addHook("onClose", async () => { await engine.close(); });
  }
  return engines.get(key) ?? undefined;
}
