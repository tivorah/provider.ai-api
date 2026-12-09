/**
 * What each bot does when it runs. Every bot follows the same shape of workflow:
 *
 *   look → do the safe part (only when set to "Acts") → tell the right person → follow up → hand over to a human.
 *
 * The ready-made bots follow fixed rules, so their results are predictable and cost nothing to run. The news bot and
 * custom bots use Sage. "Suggest" bots only report. "Act" bots also do the part that is safe to do without asking:
 * offer a shift (the worker still accepts), approve a clean timesheet (a person still runs pay), draft an invoice
 * (a person still approves it), send a payment reminder, or send a thin note back to its author.
 *
 * A bot never repeats itself: reminders and send-backs are recorded, and each has a limit before a person is asked to step in.
 */
import { assistantConfigured, runAssistant } from "../ai/assistant.js";
import { findSectorNews, NEWS_UNAVAILABLE_ON_BEDROCK } from "../ai/news.js";
import { buildPrincipal } from "../auth/principal.js";
import { documentsToReadEmail, incidentNotReportedEmail, invoiceReminderEmail, noteMissingEmail, noteSentBackEmail, shiftOfferEmail, when } from "../email/messages.js";
import type { EmailMessage, EmailOutcome } from "../email/send.js";
import type { FinanceStore } from "../finance/store.js";
import type { Repository } from "../repositories/index.js";
import type { Bot, BotStore, Finding, OfferAnswer } from "./store.js";
import { rankWorkers, type MatchCandidate } from "../roster/matching.js";
import type { RosterStore } from "../roster/store.js";
import type { LeadEngine } from "../leads/engine.js";
import type { BudgetStore } from "../budgets/store.js";
import { attentionOf, reviewTitle } from "../budgets/store.js";
import { reviewTaskTitle, type DocumentStore } from "../documents/store.js";
import { randomUUID } from "node:crypto";
import type { AiFeature } from "../ai-usage/config.js";
import { isCreditsRefusal, onBedrock, refusalMessage, type AiScope } from "../ai-usage/meter.js";
import type { GateResult } from "../ai-usage/logic.js";
/** What a bot run needs from AI credits. */
export interface BotUsage { check(scope: AiScope): Promise<GateResult>; run<T>(scope: AiScope, work: () => Promise<T>): Promise<T> }

export interface BotResult { status: "ok" | "failed"; summary: string; findings: Finding[]; /** Shifts this run left without a worker, for the open-shift bot. */ opened?: number }
export interface Dependencies { /** AI credits: each run's AI calls are checked and counted against the business. */ usage?: BotUsage; repository: Repository; finance?: FinanceStore; bots: BotStore; roster?: RosterStore; leads?: LeadEngine; budgets?: BudgetStore; documents?: DocumentStore; send: (message: EmailMessage) => Promise<EmailOutcome>; emailReady: boolean; log?: { info(details: object, text: string): void } }
/** What narrowed this run: answers to offers, one submitted note, or the event that started it. */
export interface RunOptions { answers?: OfferAnswer[]; noteId?: string; event?: string }

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A shift this close cannot wait for an answer: a person has to fill it. */
const TOO_SOON = 2 * HOUR;
/** A note with fewer words than this cannot tell the next worker much. */
export const THIN_NOTE_WORDS = 12;
const REMINDER_GAP_DAYS = 7;
const MAX_REMINDERS = 3;
const money = (amount: number) => new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" }).format(amount);
const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const hoursOf = (shift: { startsAt: string; endsAt: string }) => (new Date(shift.endsAt).getTime() - new Date(shift.startsAt).getTime()) / HOUR;
const overlaps = (a: { startsAt: string; endsAt: string }, b: { startsAt: string; endsAt: string }) => new Date(a.startsAt) < new Date(b.endsAt) && new Date(b.startsAt) < new Date(a.endsAt);
export const wordCount = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;
const financeMissing: BotResult = { status: "ok", summary: "Finance is not set up yet, so there was nothing to check.", findings: [{ title: "Finance needs setting up", detail: "Open Accounting & payroll and complete Set-up.", brief: "Finance needs setting up before this bot can help.", page: "finance", tone: "warning" }] };
const sentences = (parts: Array<string | false | undefined>) => parts.filter(Boolean).join(" ");

/**
 * Rosie. Open shifts in the next seven days are matched to the free worker with the fewest hours that week.
 * When set to act, the shift is offered to that worker with a time limit; if they decline or do not answer,
 * the next person is asked; when nobody is left, or the shift is too close to wait, a person is told.
 */
async function fillOpenShifts({ repository, bots, roster, send }: Dependencies, bot: Bot, options: RunOptions): Promise<BotResult> {
  const now = Date.now();
  const organisation = await bots.organisation(bot.organisationId);
  const at = (iso: string) => when(iso, organisation.timeZone);
  const findings: Finding[] = [];
  const answers = options.answers ?? [];
  let filled = 0;
  for (const answer of answers) if (answer.status === "accepted") { filled += 1; findings.push({ title: at(answer.startsAt), detail: `${answer.workerName} accepted. The shift is theirs.`, brief: `${at(answer.startsAt)}: ${answer.workerName.split(" ")[0]} accepted`, page: "roster", tone: "done" }); }
  const passedOn = new Set(answers.filter((answer) => answer.status === "declined" || answer.status === "expired").map((answer) => answer.shiftId));
  if (answers.length && !passedOn.size) return { status: "ok", summary: `${plural(filled, "shift")} filled: the worker accepted.`, findings };

  const shifts = (await repository.listShifts(bot.organisationId, { from: new Date(now - 7 * DAY), to: new Date(now + 15 * DAY) })).filter((shift) => shift.status !== "cancelled");
  const open = shifts.filter((shift) => !shift.employeeId && ["draft", "published"].includes(shift.status) && new Date(shift.startsAt).getTime() > now && new Date(shift.startsAt).getTime() <= now + 7 * DAY && (!answers.length || passedOn.has(shift.id)));
  if (!open.length) return answers.length ? { status: "ok", summary: sentences([filled ? `${plural(filled, "shift")} filled.` : "", "Nothing else to do."]), findings } : { status: "ok", summary: "Every shift in the next 7 days has a worker.", findings: [] };

  const acting = bot.mode === "act" && Boolean(bot.createdBy);
  const workers = (await repository.listEmployees(bot.organisationId)).filter((worker) => worker.status === "active");
  const reachable = acting ? await bots.workersWhoCanSignIn(bot.organisationId) : new Map<string, string>();
  const offers = await bots.offersOn(bot.organisationId, open.map((shift) => shift.id));
  const taken = shifts.filter((shift) => shift.employeeId).map((shift) => ({ employeeId: shift.employeeId!, startsAt: shift.startsAt, endsAt: shift.endsAt }));
  let offered = 0, waiting = 0, stuck = 0, matched = 0;
  /** Offers and matches made in this run, so nobody is given two clashing shifts. */
  const extra: Array<{ employeeId: string; startsAt: string; endsAt: string }> = [];
  const pools = new Map<string, MatchCandidate[]>();
  const peopleFor = async (participantId: string) => {
    if (!pools.has(participantId)) pools.set(participantId, await roster!.candidates(bot.organisationId, new Date(now - 11 * DAY), new Date(now + 19 * DAY), participantId).catch(() => []));
    const found = pools.get(participantId)!;
    return found.length ? found : undefined;
  };

  for (const shift of open) {
    const label = `${shift.participantName} · ${at(shift.startsAt)}`;
    const starts = new Date(shift.startsAt).getTime();
    const mine = offers.filter((offer) => offer.shiftId === shift.id);
    const live = mine.find((offer) => offer.status === "pending" && new Date(offer.expiresAt).getTime() > now);
    if (live) { waiting += 1; findings.push({ title: label, detail: `Waiting for ${live.workerName} to answer, by ${at(live.expiresAt)}.`, page: "roster", tone: "info" }); continue; }
    const tried = new Set(mine.map((offer) => offer.employeeId));
    const last = mine[0];
    const before = last ? `${last.workerName} ${last.status === "declined" ? "declined" : "did not answer in time"}. ` : "";
    // Availability, leave and who knows the participant come from the roster's matching rules; without them, clashes and hours only.
    const people = roster ? await peopleFor(shift.participantId) : undefined;
    let free: Array<{ worker: { id: string; firstName: string; lastName: string }; hours: number; why?: string }>;
    let away = 0;
    if (people) {
      const ranked = rankWorkers(shift, people.filter((person) => !tried.has(person.id)).map((person) => ({ ...person, shifts: [...person.shifts.filter((other) => (other as { id?: string }).id !== shift.id), ...extra.filter((item) => item.employeeId === person.id)] })), organisation.timeZone);
      free = ranked.matches.map((match) => { const found = workers.find((worker) => worker.id === match.id); return { worker: { id: match.id, firstName: match.firstName, lastName: found?.lastName ?? match.name.split(" ").slice(1).join(" ") }, hours: match.hours, why: match.why }; });
      away = ranked.skipped.filter((item) => /leave|navailable|Not available|Outside/.test(item.reason)).length;
    } else {
      const week = (other: { startsAt: string }) => Math.abs(new Date(other.startsAt).getTime() - starts) < 3.5 * DAY;
      free = workers.filter((worker) => !tried.has(worker.id)).map((worker) => ({ worker, mine: taken.filter((item) => item.employeeId === worker.id) }))
        .filter(({ mine: theirs }) => !theirs.some((item) => overlaps(item, shift)))
        .map(({ worker, mine: theirs }) => ({ worker, hours: theirs.filter(week).reduce((sum, item) => sum + hoursOf(item), 0) }))
        .filter(({ hours }) => hours + hoursOf(shift) <= 38).sort((a, b) => a.hours - b.hours);
    }
    const awayNote = away ? ` ${plural(away, "person was", "people were")} left out for being away or outside their hours.` : "";
    if (!free.length) { stuck += 1; findings.push({ title: label, detail: tried.size ? `${before}Nobody else is free.${awayNote} Assign someone yourself.` : `Nobody is free without a clash, being away or going over 38 hours.${awayNote}`, brief: `${at(shift.startsAt)}: nobody is free. Needs you.`, page: "roster", tone: "warning" }); continue; }
    const best = free[0]!;
    const bestName = `${best.worker.firstName} ${best.worker.lastName}`;
    if (!acting) { matched += 1; findings.push({ title: label, detail: best.why ? `${bestName} suits it: ${best.why}.` : `${bestName} is free and has ${Math.round(best.hours * 10) / 10} hours that week.`, page: "roster", tone: "info" }); taken.push({ employeeId: best.worker.id, startsAt: shift.startsAt, endsAt: shift.endsAt }); extra.push({ employeeId: best.worker.id, startsAt: shift.startsAt, endsAt: shift.endsAt }); continue; }
    if (starts - now < TOO_SOON) { stuck += 1; findings.push({ title: label, detail: `${before}It starts too soon to wait for an answer. ${bestName} is free: assign them yourself.`, brief: `${at(shift.startsAt)}: starts too soon to offer. Needs you.`, page: "roster", tone: "warning" }); continue; }
    const canAnswer = free.filter(({ worker }) => reachable.has(worker.id));
    if (!canAnswer.length) { stuck += 1; findings.push({ title: label, detail: `${before}${bestName} is free but has not been invited to sign in, so cannot be sent an offer. Invite them in Team & access, or assign the shift yourself.`, brief: `${at(shift.startsAt)}: the free worker cannot sign in yet. Needs you.`, page: "access", tone: "warning" }); continue; }
    // The worker gets the bot's time limit, but never past an hour before the shift starts.
    const deadline = new Date(Math.min(now + bot.answerHours * HOUR, starts - HOUR));
    let done = false;
    for (const { worker } of canAnswer.slice(0, 4)) {
      const name = `${worker.firstName} ${worker.lastName}`;
      const offer = await repository.createShiftOffer(bot.organisationId, bot.createdBy!, { shiftId: shift.id, employeeId: worker.id, message: `${bot.name} thinks this shift suits you.`, expiresAt: deadline });
      if (!offer.ok) { if (offer.reason === "clash" || offer.reason === "already_offered" || offer.reason === "worker_not_found") continue; break; }
      await bots.tagOffer(offer.offer.id, bot.id);
      const emailed = await send(shiftOfferEmail({ to: reachable.get(worker.id)!, firstName: worker.firstName, organisation: organisation.name, timeZone: organisation.timeZone, startsAt: shift.startsAt, endsAt: shift.endsAt, expiresAt: deadline.toISOString(), replyTo: organisation.contactEmail }));
      taken.push({ employeeId: worker.id, startsAt: shift.startsAt, endsAt: shift.endsAt }); // never two clashing shifts to one person in a run
      extra.push({ employeeId: worker.id, startsAt: shift.startsAt, endsAt: shift.endsAt });
      offered += 1; done = true;
      findings.push({ title: label, detail: `${before}Offered to ${name}, who has until ${at(deadline.toISOString())} to answer. ${emailed.status === "sent" ? "They have been emailed." : "They will see it when they sign in (no email was sent)."}`, brief: `${at(shift.startsAt)}: offered to ${worker.firstName}, answer due ${at(deadline.toISOString())}`, page: "roster", tone: "done" });
      break;
    }
    if (!done) { stuck += 1; findings.push({ title: label, detail: `${before}The shift could not be offered to anyone. Assign someone yourself.`, brief: `${at(shift.startsAt)}: could not be offered. Needs you.`, page: "roster", tone: "warning" }); }
  }
  const summary = answers.length
    ? sentences([filled ? `${plural(filled, "shift")} filled.` : "", offered ? `${plural(offered, "shift")} passed to the next person.` : "", stuck ? `${plural(stuck, "shift")} ${stuck === 1 ? "needs" : "need"} you.` : ""])
    : acting
      ? sentences([`${plural(open.length, "open shift")} in the next 7 days.`, offered ? `Offered ${offered}.` : "", waiting ? `Waiting on ${plural(waiting, "answer")}.` : "", stuck ? `${stuck} ${stuck === 1 ? "needs" : "need"} you.` : ""])
      : `${plural(open.length, "open shift")} in the next 7 days. Found a worker for ${matched}${waiting ? `; ${waiting} already offered` : ""}; ${stuck} with nobody free.${bot.mode === "act" && !bot.createdBy ? " (It cannot make offers until someone saves its settings again.)" : ""}`;
  return { status: "ok", summary, findings };
}

/**
 * Tick. Timesheets waiting for approval, and the travel and expenses claimed on them. When set to act, the clean ones
 * (clocked in and out, within 15 minutes of the roster) are approved, and so are claims within the business's own
 * limit that have any receipt needed. It never approves a claim above that limit, or any claim when no limit is
 * set: those are left, with the reason, for a person.
 */
async function chaseTimesheets({ finance }: Dependencies, bot: Bot): Promise<BotResult> {
  if (!finance) return financeMissing;
  const rows = (await finance.timesheets(bot.organisationId, isoDay(new Date(Date.now() - 14 * DAY)), isoDay(new Date()))).filter((row) => !row.inPayRun);
  const waiting = rows.filter((row) => row.status === "pending" || row.claims.some((claim) => claim.status === "pending"));
  if (!waiting.length) return { status: "ok", summary: "No timesheets or claims are waiting for approval.", findings: [] };
  const sorted = await finance.sortPendingClaims(bot.organisationId, waiting.map((row) => row.shiftId));
  const autoIds = new Set(sorted.auto.map((claim) => claim.id));
  const timeReason = (row: (typeof waiting)[number]) => (row.status !== "pending" ? undefined : !row.clocked ? "not clocked in and out" : Math.abs(row.hours - hoursOf(row)) > 0.25 ? "hours differ from the roster" : undefined);
  const why = (row: (typeof waiting)[number]) => [timeReason(row), ...new Set(sorted.held.get(row.shiftId) ?? [])].filter((reason): reason is string => Boolean(reason));
  const acting = bot.mode === "act" && Boolean(bot.createdBy);
  const findings: Finding[] = [];
  let approved = 0;
  let claimsApproved = 0;
  if (acting) {
    // Claims first, marked as approved by Tick, so approving the timesheet afterwards has nothing over the limit left to sweep up.
    if (sorted.auto.length) claimsApproved = (await finance.autoApproveClaims(bot.organisationId, sorted.auto.map((claim) => claim.id), bot.createdBy!)).length;
    const clean = waiting.filter((row) => row.status === "pending" && why(row).length === 0);
    if (clean.length) approved = await finance.setTimesheets(bot.organisationId, clean.map((row) => row.shiftId), true, bot.createdBy!);
    if (approved || claimsApproved) {
      findings.push({
        title: sentences([approved ? `Approved ${plural(approved, "timesheet")}.` : "", claimsApproved ? `Approved ${plural(claimsApproved, "claim")}.` : ""]),
        detail: sentences([approved ? "Each was clocked in and out, and the hours matched the roster to within 15 minutes." : "", claimsApproved ? `Each claim was within your $${sorted.settings.autoApproveLimit.toFixed(2)} limit, with a receipt where one is needed.` : ""]),
        brief: sentences([approved ? `Approved ${plural(approved, "clean timesheet")}` : "", claimsApproved ? `Approved ${plural(claimsApproved, "claim")} within your limit` : ""]),
        page: "finance", tone: "done",
      });
    }
  }
  const left = acting ? waiting.filter((row) => why(row).length > 0) : waiting;
  const pendingClaims = (row: (typeof waiting)[number]) => row.claims.filter((claim) => claim.status === "pending" && !(acting && autoIds.has(claim.id))).length;
  const people = new Map<string, { count: number; hours: number; claims: number; reasons: Set<string> }>();
  for (const row of left) {
    const person = people.get(row.employeeName) ?? { count: 0, hours: 0, claims: 0, reasons: new Set<string>() };
    person.count += 1;
    person.hours += row.status === "pending" ? row.hours : 0;
    person.claims += pendingClaims(row);
    for (const reason of why(row)) person.reasons.add(reason);
    people.set(row.employeeName, person);
  }
  findings.push(...[...people].sort((a, b) => b[1].hours - a[1].hours).slice(0, 12).map(([name, person]): Finding => ({
    title: name,
    detail: `${plural(person.count, "timesheet")} · ${Math.round(person.hours * 100) / 100} hours${person.claims ? ` · ${plural(person.claims, "claim")}` : ""}${person.reasons.size ? ` · ${[...person.reasons].join(", ")}` : " awaiting approval"}`,
    page: "finance", tone: "warning",
  })));
  if (left.length) findings.push({ title: "", detail: "", brief: `${plural(left.length, "timesheet")} from ${plural(people.size, "person", "people")} ${left.length === 1 ? "needs" : "need"} a person to check`, tone: "warning" });
  const claimCount = waiting.reduce((sum, row) => sum + row.claims.filter((claim) => claim.status === "pending").length, 0);
  const pendingSheets = waiting.filter((row) => row.status === "pending");
  const ready = pendingSheets.filter((row) => why(row).length === 0).length;
  const reasons = [...new Set(left.flatMap((row) => why(row)))];
  const summary = acting
    ? sentences([
      approved ? `Approved ${plural(approved, "clean timesheet")}.` : "",
      claimsApproved ? `Approved ${plural(claimsApproved, "claim")} within your limit.` : "",
      left.length ? `${plural(left.length, "timesheet")} from ${plural(people.size, "person", "people")} ${left.length === 1 ? "needs" : "need"} a person to check${reasons.length ? ` (${reasons.join("; ")})` : ""}.` : "Nothing is left for you to check.",
    ])
    : sentences([
      pendingSheets.length ? `${plural(pendingSheets.length, "timesheet")} from the last 14 days ${pendingSheets.length === 1 ? "is" : "are"} waiting for approval, across ${plural(people.size, "person", "people")}.` : "",
      claimCount ? `${plural(claimCount, "travel or expense claim")} ${claimCount === 1 ? "is" : "are"} waiting too.` : "",
      ready ? `${ready} ${ready === 1 ? "is" : "are"} clean and could be approved straight away.` : "",
    ]);
  // The line that only exists for the email is not a card on the screen.
  return { status: "ok", summary, findings: findings.filter((finding) => finding.title || finding.brief) };
}

/** Penny. Works out what can be invoiced; when set to act, drafts the invoices and keeps reminding until someone approves them. */
async function runInvoices({ finance }: Dependencies, bot: Bot): Promise<BotResult> {
  if (!finance) return financeMissing;
  const from = isoDay(new Date(Date.now() - 14 * DAY)), to = isoDay(new Date());
  const groups = await finance.unbilled(bot.organisationId, from, to);
  const ready = groups.filter((group) => !group.problem), blocked = groups.filter((group) => group.problem);
  const warnings = blocked.map((group): Finding => ({ title: group.participantName, detail: `Not invoiced: ${group.problem}.`, page: "finance", tone: "warning" }));
  if (blocked.length) warnings.push({ title: "", detail: "", brief: `${plural(blocked.length, "participant")} could not be invoiced until their billing details are completed`, tone: "warning" });
  // Drafts from earlier runs that nobody has approved yet.
  const stale = (await finance.listInvoices(bot.organisationId, "draft")).filter((invoice) => Date.now() - new Date(invoice.createdAt).getTime() > 2 * DAY);
  const waiting: Finding[] = stale.length ? [{ title: `${plural(stale.length, "earlier draft")} still waiting`, detail: `${money(stale.reduce((sum, invoice) => sum + invoice.total, 0))} has been drafted for more than 2 days and not approved.`, brief: `${plural(stale.length, "draft invoice")} (${money(stale.reduce((sum, invoice) => sum + invoice.total, 0))}) waiting more than 2 days for approval`, page: "finance", tone: "warning" }] : [];
  const tidy = (list: Finding[]) => list.filter((finding) => finding.title || finding.brief);
  if (!ready.length) return { status: "ok", summary: sentences([blocked.length ? `Nothing could be invoiced: ${plural(blocked.length, "participant")} need set-up first.` : "Nothing new to invoice for the last 14 days.", stale.length ? `${plural(stale.length, "earlier draft")} still ${stale.length === 1 ? "needs" : "need"} approving.` : ""]), findings: tidy([...waiting, ...warnings]) };
  const total = ready.reduce((sum, group) => sum + group.amount, 0);
  if (bot.mode !== "act") return { status: "ok", summary: `${money(total)} is ready to invoice for ${plural(ready.length, "participant")}.`, findings: tidy([...ready.map((group): Finding => ({ title: group.participantName, detail: `${plural(group.shifts, "shift")} · ${group.hours} hours · ${money(group.amount)}`, page: "finance", tone: "info" })), ...waiting, ...warnings]) };
  const result = await finance.generateInvoices(bot.organisationId, from, to, ready.map((group) => group.participantId));
  const drafted = result.created.reduce((sum, item) => sum + item.total, 0);
  return { status: "ok", summary: sentences([`Drafted ${plural(result.created.length, "invoice")} worth ${money(drafted)}. They are waiting for someone to review and approve.`, stale.length ? `${plural(stale.length, "earlier draft")} still ${stale.length === 1 ? "needs" : "need"} approving too.` : ""]),
    findings: tidy([...result.created.map((item): Finding => ({ title: `${item.reference} · ${item.participantName}`, detail: `${money(item.total)} · draft`, brief: `${item.reference}: ${money(item.total)} drafted, waiting for approval`, page: "finance", tone: "done" })), ...waiting, ...warnings]) };
}

/**
 * Chase. Invoices past their due date. When set to act, the payer is emailed a polite reminder: at most one a
 * week and three in all, after which a person is asked to phone them.
 */
async function followUpOverdue({ finance, bots, send, emailReady }: Dependencies, bot: Bot): Promise<BotResult> {
  if (!finance) return financeMissing;
  const overdue = (await finance.listInvoices(bot.organisationId, "sent")).filter((invoice) => invoice.overdue).sort((a, b) => (a.dueDate ?? "").localeCompare(b.dueDate ?? "")).slice(0, 20);
  if (!overdue.length) return { status: "ok", summary: "No invoices are overdue.", findings: [] };
  const days = (due?: string) => (due ? Math.max(1, Math.round((Date.now() - new Date(`${due}T12:00:00`).getTime()) / DAY)) : 0);
  const total = money(overdue.reduce((sum, invoice) => sum + invoice.total, 0));
  if (bot.mode !== "act") return { status: "ok", summary: `${plural(overdue.length, "invoice")} overdue, ${total} in total.`,
    findings: overdue.map((invoice): Finding => ({ title: `${invoice.reference} · ${money(invoice.total)}`, detail: `${plural(days(invoice.dueDate), "day")} overdue · contact ${invoice.payerName} about ${invoice.participantName}`, brief: `${invoice.reference}: ${money(invoice.total)}, ${plural(days(invoice.dueDate), "day")} overdue`, page: "finance", tone: "warning" })) };
  const organisation = await bots.organisation(bot.organisationId);
  const reminders = await bots.actions(bot.organisationId, "invoice_reminder", overdue.map((invoice) => invoice.id));
  const longDate = new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const findings: Finding[] = [];
  let sent = 0, needs = 0;
  for (const invoice of overdue) {
    const title = `${invoice.reference} · ${money(invoice.total)}`;
    const late = plural(days(invoice.dueDate), "day");
    const history = reminders.get(invoice.id);
    if (history && history.count >= MAX_REMINDERS) { needs += 1; findings.push({ title, detail: `${late} overdue. Reminded ${history.count} times with no payment: time to phone ${invoice.payerName}.`, brief: `${invoice.reference}: ${money(invoice.total)}, reminded ${history.count} times. Time to phone them.`, page: "finance", tone: "warning" }); continue; }
    if (history && Date.now() - new Date(history.lastAt).getTime() < REMINDER_GAP_DAYS * DAY) { findings.push({ title, detail: `${late} overdue. Reminder ${history.count} of ${MAX_REMINDERS} went to ${invoice.payerName} on ${when(history.lastAt, organisation.timeZone)}; the next goes a week after.`, page: "finance", tone: "info" }); continue; }
    const detail = await finance.getInvoice(bot.organisationId, invoice.id);
    if (!detail?.payerEmail) { needs += 1; findings.push({ title, detail: `${late} overdue. There is no email address for ${invoice.payerName}: add one under the participant's billing details, or contact them yourself.`, brief: `${invoice.reference}: ${money(invoice.total)}, no email address for the payer. Needs you.`, page: "finance", tone: "warning" }); continue; }
    if (!emailReady) { needs += 1; findings.push({ title, detail: `${late} overdue. Email is not set up, so no reminder could be sent. Contact ${invoice.payerName} yourself.`, brief: `${invoice.reference}: ${money(invoice.total)}, ${late} overdue. No reminder sent (email is not set up).`, page: "finance", tone: "warning" }); continue; }
    const outcome = await send(invoiceReminderEmail({ to: detail.payerEmail, organisation: detail.issuer.name || organisation.name, reference: invoice.reference, amount: money(invoice.total), dueDate: invoice.dueDate ? longDate.format(new Date(`${invoice.dueDate}T00:00:00Z`)) : "its due date", daysOverdue: days(invoice.dueDate), paymentDetails: detail.issuer.paymentDetails, replyTo: organisation.contactEmail, payerName: invoice.payerName }));
    if (outcome.status !== "sent") { needs += 1; findings.push({ title, detail: `${late} overdue. The reminder to ${invoice.payerName} could not be sent. Contact them yourself.`, brief: `${invoice.reference}: the reminder could not be sent. Needs you.`, page: "finance", tone: "warning" }); continue; }
    await bots.recordAction(bot.organisationId, "invoice_reminder", invoice.id);
    sent += 1;
    findings.push({ title, detail: `${late} overdue. Reminder ${(history?.count ?? 0) + 1} of ${MAX_REMINDERS} emailed to ${invoice.payerName}.`, brief: `${invoice.reference}: ${money(invoice.total)}, reminder ${(history?.count ?? 0) + 1} sent`, page: "finance", tone: "done" });
  }
  return { status: "ok", summary: sentences([`${plural(overdue.length, "invoice")} overdue, ${total} in total.`, sent ? `Sent ${plural(sent, "reminder")}.` : "", needs ? `${needs} ${needs === 1 ? "needs" : "need"} you.` : "", !sent && !needs ? "Everyone has been reminded recently." : ""]), findings };
}

/** What Scribe writes on a note it sends back. Kept inside the workspace, so it may name the participant. */
export const sendBackComment = (botName: string, words: number, participantFirst: string) => `${botName} (automatic check): this note is only ${plural(words, "word")}. Please add what support you gave, how ${participantFirst} was during the shift, and anything the next worker should know. Then send it again.`;

/**
 * Scribe. Completed shifts with no note after a day, and notes too short to rely on. When set to act, a thin note
 * is sent back to its author once with what to add (they edit and send it again), and a worker with a missing
 * note is reminded once. Whatever is still a problem after that is put in front of a supervisor.
 */
async function checkNotes({ repository, bots, send }: Dependencies, bot: Bot, options: RunOptions): Promise<BotResult> {
  const gaps = await bots.noteGaps(bot.organisationId, options.noteId);
  const thin = gaps.thin.map((note) => ({ ...note, words: wordCount(note.body) })).filter((note) => note.words < THIN_NOTE_WORDS);
  const { missing, unreported } = gaps;
  if (!missing.length && !thin.length && !unreported.length) return { status: "ok", summary: options.noteId ? "The note has enough detail." : "Every completed shift from the last week has a usable note.", findings: [] };
  const organisation = await bots.organisation(bot.organisationId);
  const day = new Intl.DateTimeFormat("en-AU", { weekday: "short", day: "numeric", month: "short", timeZone: organisation.timeZone });
  const acting = bot.mode === "act" && Boolean(bot.createdBy);
  const findings: Finding[] = [];
  let sentBack = 0, reminded = 0, needs = 0, chased = 0;

  // A note says an incident happened, with no incident report: the worker is asked once to report it, then a supervisor.
  const asked = acting ? await bots.actions(bot.organisationId, "incident_unreported", unreported.map((note) => note.noteId)) : new Map();
  // One email per worker per run, however many of their notes need a report.
  const emailedThisRun = new Map<string, Awaited<ReturnType<typeof send>>>();
  for (const note of unreported) {
    const whose = note.author && note.author !== "the author" ? `${note.author}'s note` : "A shift note";
    const said = `${whose} says an incident happened, but there is no incident report number on it.`;
    let emailed = acting && !asked.has(note.noteId) && note.authorUserId ? emailedThisRun.get(note.authorUserId) : undefined;
    if (acting && !asked.has(note.noteId) && note.authorUserId && !emailed) {
      const contact = await bots.userContact(bot.organisationId, note.authorUserId);
      emailed = contact ? await send(incidentNotReportedEmail({ to: contact.email, firstName: contact.firstName, organisation: organisation.name, botName: bot.name, replyTo: organisation.contactEmail })) : undefined;
      if (emailed) emailedThisRun.set(note.authorUserId, emailed);
    }
    if (emailed?.status === "sent") {
      await bots.recordAction(bot.organisationId, "incident_unreported", note.noteId);
      chased += 1;
      findings.push({ title: `Incident not reported · ${note.participant}`, detail: `${said} ${note.author} has been emailed to report it and add the number.`, brief: `${note.authorFirst ?? "A worker"} was asked to report an incident their note mentions`, page: "incidents", tone: "done" });
      continue;
    }
    needs += 1;
    findings.push({ title: `Incident not reported · ${note.participant}`, detail: `${said} ${asked.has(note.noteId) && whose !== "A shift note" ? `${note.author} was asked already. ` : asked.has(note.noteId) ? "The author was asked already. " : ""}Check it has been reported, or report it for them.`, brief: "A shift note mentions an incident that has no incident report. Check it has been reported.", page: "incidents", tone: "warning" });
  }

  const returned = acting ? await bots.actions(bot.organisationId, "note_sent_back", thin.map((note) => note.noteId)) : new Map();
  for (const note of thin) {
    const short = `Only ${plural(note.words, "word")}: “${note.body.trim().slice(0, 60)}”.`;
    if (!acting) { needs += 1; findings.push({ title: note.participant, detail: `${short} Ask ${note.author} for more detail.`, page: "notes", tone: "warning" }); continue; }
    if (returned.has(note.noteId)) { needs += 1; findings.push({ title: note.participant, detail: `${short} It was sent back once already and is still short. A supervisor should read it.`, brief: "A note is still too short after being sent back once. A supervisor should read it.", page: "notes", tone: "warning" }); continue; }
    const result = await repository.reviewShiftNote(bot.organisationId, note.noteId, bot.createdBy!, "returned", sendBackComment(bot.name, note.words, note.participantFirst));
    if (!result.ok) continue; // someone reviewed it in the meantime
    await bots.recordAction(bot.organisationId, "note_sent_back", note.noteId);
    const contact = note.authorUserId ? await bots.userContact(bot.organisationId, note.authorUserId) : undefined;
    const emailed = contact ? await send(noteSentBackEmail({ to: contact.email, firstName: contact.firstName, organisation: organisation.name, botName: bot.name, replyTo: organisation.contactEmail })) : undefined;
    sentBack += 1;
    findings.push({ title: note.participant, detail: `${short} Sent back to ${note.author} with what to add.${emailed?.status === "sent" ? " They have been emailed." : " They will see it when they sign in."}`, brief: `A ${plural(note.words, "word")} note was sent back to ${note.authorFirst ?? "its author"} for more detail`, page: "notes", tone: "done" });
  }

  const nudged = acting ? await bots.actions(bot.organisationId, "note_reminder", missing.map((item) => item.shiftId)) : new Map();
  const reachable = acting && missing.length ? await bots.workersWhoCanSignIn(bot.organisationId) : new Map<string, string>();
  const emails = new Set([...reachable.values()].map((email) => email.toLowerCase()));
  for (const item of missing.slice(0, 20)) {
    const title = `${item.participant} · ${day.format(new Date(item.endedAt))}`;
    const canRemind = acting && item.workerEmail && emails.has(item.workerEmail.toLowerCase());
    if (!canRemind || nudged.has(item.shiftId)) { needs += 1; findings.push({ title, detail: nudged.has(item.shiftId) ? `${item.worker} was reminded and there is still no note. Follow up with them.` : `No shift note from ${item.worker}.`, brief: `${day.format(new Date(item.endedAt))}: still no note from ${item.workerFirst ?? "the worker"}${nudged.has(item.shiftId) ? " after a reminder" : ""}`, page: "notes", tone: "warning" }); continue; }
    const outcome = await send(noteMissingEmail({ to: item.workerEmail!, firstName: item.workerFirst ?? "there", organisation: organisation.name, botName: bot.name, timeZone: organisation.timeZone, endedAt: item.endedAt, replyTo: organisation.contactEmail }));
    if (outcome.status !== "sent") { needs += 1; findings.push({ title, detail: `No shift note from ${item.worker}. A reminder could not be emailed${outcome.status === "not_set_up" ? " (email is not set up)" : ""}.`, brief: `${day.format(new Date(item.endedAt))}: no note from ${item.workerFirst ?? "the worker"}`, page: "notes", tone: "warning" }); continue; }
    await bots.recordAction(bot.organisationId, "note_reminder", item.shiftId);
    reminded += 1;
    findings.push({ title, detail: `No shift note yet. ${item.worker} has been emailed a reminder.`, brief: `${day.format(new Date(item.endedAt))}: ${item.workerFirst ?? "the worker"} reminded to write their note`, page: "notes", tone: "done" });
  }
  // Only the counts that are not zero, so it never says "and 0 notes too short".
  const shortfalls = [missing.length ? `${plural(missing.length, "completed shift")} with no note after 24 hours` : "", thin.length ? `${plural(thin.length, "note")} too short to rely on` : ""].filter(Boolean).join(", and ");
  const summary = acting
    ? sentences([chased ? `Asked for an incident report on ${plural(chased, "note")} that ${chased === 1 ? "mentions" : "mention"} an incident.` : "", sentBack ? `Sent ${plural(sentBack, "thin note")} back for more detail.` : "", reminded ? `Reminded ${plural(reminded, "worker")} about a missing note.` : "", needs ? `${needs} ${needs === 1 ? "needs" : "need"} a supervisor.` : ""]) || "Nothing needed doing."
    : sentences([unreported.length ? `${plural(unreported.length, "note")} ${unreported.length === 1 ? "mentions an incident" : "mention an incident"} with no incident report.` : "", shortfalls ? `${shortfalls}.` : ""]);
  return { status: "ok", summary, findings };
}

/** Scout. Reads the web for what has changed for disability providers and writes a short read-up with its sources. */
async function watchNews({ bots, log }: Dependencies, bot: Bot): Promise<BotResult> {
  if (!assistantConfigured()) return { status: "failed", summary: `${bot.name} needs Sage to be switched on for this workspace before it can read the web.`, findings: [] };
  if (onBedrock()) return { status: "failed", summary: NEWS_UNAVAILABLE_ON_BEDROCK, findings: [] };
  const items = await findSectorNews(await bots.reportedLinks(bot.id), log);
  if (!items.length) return { status: "ok", summary: "Nothing new worth your time since the last read-up.", findings: [] };
  return { status: "ok", summary: `${plural(items.length, "update")} for disability providers, most important first.`, findings: items.map((item): Finding => ({ title: item.title, detail: item.summary, brief: item.title, url: item.url, source: item.source, tone: "info" })) };
}

/**
 * Mason. Builds the roster from repeating schedules, a few weeks ahead. Each shift goes to the schedule's usual worker
 * when they are free, available and under their hours; otherwise it is left open, and the open-shift bot (or a person)
 * takes it from there. Also warns when a schedule is about to end, so support does not stop by accident.
 * When set to "Suggests" it only says what it would add.
 */
async function buildRoster({ roster, bots }: Dependencies, bot: Bot): Promise<BotResult> {
  if (!roster) return { status: "ok", summary: "Repeating schedules need the database to be set up.", findings: [] };
  const acting = bot.mode === "act";
  const result = await roster.build(bot.organisationId, { actorUserId: bot.createdBy, dryRun: !acting });
  const shifts = acting ? result.created : result.planned;
  const day = new Intl.DateTimeFormat("en-AU", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: result.timeZone });
  const at = (iso: string) => day.format(new Date(iso)).replace(/\s?([ap]m)/i, (match) => match.toLowerCase().trim());
  const open = shifts.filter((shift) => !shift.employeeId);
  const filler = acting && open.length ? await bots.byKind(bot.organisationId, "shift_filler") : undefined;
  const fillerOn = Boolean(filler?.enabled && filler.mode === "act" && filler.events.includes("shift.opened"));
  const findings: Finding[] = [];
  const byPerson = new Map<string, typeof shifts>();
  for (const shift of shifts.filter((item) => item.employeeId)) byPerson.set(shift.participantName, [...(byPerson.get(shift.participantName) ?? []), shift]);
  for (const [participant, list] of byPerson) findings.push({ title: participant, detail: `${acting ? "Added" : "Would add"} ${plural(list.length, "shift")} with ${list[0]!.workerName}${list.length > 1 ? "" : ` (${at(list[0]!.startsAt)})`}.`, brief: `${plural(list.length, "shift")} ${acting ? "added" : "due"} with the usual worker`, page: "roster", tone: acting ? "done" : "info" });
  for (const shift of open.slice(0, 15)) {
    const handover = !acting ? "It would be left open." : fillerOn ? `Left open: ${filler!.name} will offer it.` : "Left open: it needs a worker.";
    findings.push({ title: `${shift.participantName} · ${at(shift.startsAt)}`, detail: `${shift.why ?? "No usual worker"}. ${handover}`, brief: `${at(shift.startsAt)}: ${acting ? (fillerOn ? "left open for the open-shift bot" : "left open. Needs a worker.") : "would be left open"}`, page: "roster", tone: acting && !fillerOn ? "warning" : "info" });
  }
  for (const ending of result.endingSoon) findings.push({ title: `${ending.participantName}'s schedule ends soon`, detail: `${ending.summary} ends on ${new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${ending.endsOn}T00:00:00Z`))}. Extend it if their support carries on.`, brief: "A repeating schedule ends within two weeks. Check whether it should carry on.", page: "participants", tone: "warning" });
  for (const waiting of result.waiting.slice(0, 5)) findings.push({ title: waiting.participantName, detail: `${waiting.participantName} ${waiting.reason}.`, page: "participants", tone: "info" });
  if (!result.schedules && !result.waiting.length) return { status: "ok", summary: "There are no repeating schedules yet. Add one from a participant's record or the roster.", findings: [] };
  const horizon = `the next ${plural(result.weeks, "week")}`;
  const summary = !shifts.length
    ? `The roster is already built for ${horizon}.${result.endingSoon.length ? ` ${plural(result.endingSoon.length, "schedule")} ${result.endingSoon.length === 1 ? "ends" : "end"} soon.` : ""}`
    : sentences([`${acting ? "Added" : "Would add"} ${plural(shifts.length, "shift")} for ${horizon}${acting ? ` as ${result.status === "draft" ? "drafts" : "published shifts"}` : ""}.`, shifts.length - open.length ? `${shifts.length - open.length} with the usual worker.` : "", open.length ? `${open.length} ${acting ? (fillerOn ? `left open for ${filler!.name}` : open.length === 1 ? "needs a worker" : "need a worker") : "would be left open"}.` : "", result.endingSoon.length ? `${plural(result.endingSoon.length, "schedule")} ${result.endingSoon.length === 1 ? "ends" : "end"} soon.` : ""]);
  return { status: "ok", summary, findings, opened: acting ? open.length : 0 };
}

/** A custom bot: its prompt goes to Sage, with the permissions of the person who made the bot. Sage can only suggest. */
async function runPrompt({ repository, roster, budgets, documents }: Dependencies, bot: Bot, options: RunOptions): Promise<BotResult> {
  if (!assistantConfigured()) return { status: "failed", summary: "Custom bots need Sage to be switched on for this workspace.", findings: [] };
  const owner = bot.createdBy ? await repository.getPrincipal(bot.createdBy, bot.organisationId) : undefined;
  if (!owner || owner.membership.status === "suspended") return { status: "failed", summary: "The person who created this bot no longer has access, so it cannot run. Create it again from your own account.", findings: [] };
  const principal = buildPrincipal(owner.user, owner.organisation, owner.membership);
  const why = options.event ? ` This run started because this just happened: ${options.event}.` : "";
  const result = await runAssistant(repository, principal, [{ role: "user", content: `${bot.prompt}\n\nYou are running as a bot called ${bot.name}, with nobody watching live.${why} Look things up, then report in a few short sentences, most important first. If nothing needs attention, say so in one sentence.` }], { roster, budgets, documents });
  return { status: "ok", summary: result.reply.slice(0, 1500), findings: result.proposals.map((proposal): Finding => ({ title: proposal.title, detail: `${proposal.detail}. ${proposal.reason} Open Sage to apply it.`, page: "roster", tone: "info" })) };
}

/**
 * Ivy. Enquiries are read and replies drafted the moment they arrive (see Leads); this round chases what is left:
 * enquiries past the response time, quiet leads due a follow-up (drafted for approval when set to act), leads that
 * went quiet after every follow-up, and next steps that are due. Nothing is ever sent to a lead without a person.
 */
async function chaseLeads({ leads }: Dependencies, bot: Bot): Promise<BotResult> {
  if (!leads) return { status: "ok", summary: "Leads are not set up yet, so there was nothing to check.", findings: [] };
  if (!(await leads.store.ready())) return { status: "failed", summary: "This bot needs the latest database update before it can run.", findings: [] };
  return leads.roundUp(bot.organisationId, bot.mode === "act");
}

/** A budget review task left open this long goes to a person to chase. */
const REVIEW_STALE_DAYS = 14;
const shortDay = new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "short", timeZone: "UTC" });

/**
 * Bea. Every active participant's current plan: booked past its budget, spending fast enough to run out before
 * the plan ends, or hardly used. When set to act, a review task is put on the planner for whoever switched the bot
 * on (one per participant while it is open). A task left open for two weeks is handed back to a person to chase.
 */
async function watchBudgets({ budgets }: Dependencies, bot: Bot): Promise<BotResult> {
  if (!budgets) return { status: "ok", summary: "Plan budgets are not set up yet, so there was nothing to check.", findings: [] };
  if (!(await budgets.ready())) return { status: "failed", summary: "This bot needs the latest database update before it can run.", findings: [] };
  const all = await budgets.current(bot.organisationId);
  if (!all.length) return { status: "ok", summary: "No active participant has a current plan on file.", findings: [] };
  const { over, atRisk, underused } = attentionOf(all);
  const cases = [
    ...over.map((item) => ({ ...item, why: "over" as const, says: `${item.label === "Whole plan" ? "the plan" : item.label} is booked past its budget`, dueIn: 2 })),
    ...atRisk.map((item) => ({ ...item, why: "at_risk" as const, says: `${item.label === "Whole plan" ? "the plan" : item.label} ${item.runOutOn ? `runs out about ${shortDay.format(new Date(`${item.runOutOn}T00:00:00Z`))}` : "is spending too fast"}`, dueIn: 5 })),
    ...underused.map((item) => ({ ...item, why: "underused" as const, label: "Whole plan", runOutOn: undefined, says: "very little of the plan has been used", dueIn: 14 })),
  ];
  if (!cases.length) return { status: "ok", summary: `All ${plural(all.length, "current plan")} are on track.`, findings: [] };
  const counts = sentences([over.length ? `${plural(over.length, "plan")} booked past budget.` : "", atRisk.length ? `${plural(atRisk.length, "plan")} will run out early.` : "", underused.length ? `${plural(underused.length, "plan")} hardly used.` : ""]);
  const tone = (why: string) => (why === "underused" ? "info" as const : "warning" as const);
  if (bot.mode !== "act") return { status: "ok", summary: counts, findings: cases.map((item): Finding => ({ title: item.name, detail: `${sentence(item.says)}.`, brief: `${item.name}: ${item.says}`, page: "budgets", tone: tone(item.why) })) };

  const open = await budgets.openReviews(bot.organisationId, cases.map((item) => item.participantId));
  const findings: Finding[] = [];
  let made = 0;
  for (const item of cases) {
    const existing = open.get(item.participantId);
    if (existing) {
      const age = Math.floor((Date.now() - new Date(existing.createdAt).getTime()) / DAY);
      if (age >= REVIEW_STALE_DAYS && item.why !== "underused") findings.push({ title: item.name, detail: `${sentence(item.says)}. The review task has been open ${plural(age, "day")}${existing.assignee ? ` with ${existing.assignee}` : ""}: call the plan manager or the participant.`, brief: `${item.name}: review open ${plural(age, "day")}, still ${item.says}`, page: "budgets", tone: "warning" });
      continue;
    }
    const dueOn = isoDay(new Date(Date.now() + item.dueIn * DAY));
    await budgets.addReview(bot.organisationId, { participantId: item.participantId, title: reviewTitle(item.name, item.why), dueOn, assigneeId: bot.createdBy, createdBy: bot.createdBy, createdByName: bot.name,
      notes: item.why === "underused" ? `${bot.name} found that very little of ${item.name}'s plan has been used. Check whether they are getting the supports they are funded for; unused funding may be lost at the plan review.`
        : `${bot.name} found that ${item.label.toLowerCase() === "whole plan" ? "the whole plan" : item.label} ${item.why === "over" ? "has more booked than the money left" : "is being spent fast enough to run out before the plan ends"}. Open Plan budgets to see the figures, then adjust the roster or talk to the plan manager.` });
    made += 1;
    findings.push({ title: item.name, detail: `${sentence(item.says)}. Review task added, due ${shortDay.format(new Date(`${dueOn}T00:00:00Z`))}.`, brief: `${item.name}: ${item.says}; review task added`, page: "budgets", tone: "done" });
  }
  return { status: "ok", summary: sentences([counts, made ? `Added ${plural(made, "review task")} to the planner.` : "Review tasks are already open for each of them."]), findings };
}
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Dot chases a document only when it is overdue or due within this many days, so people are not nagged the day it is published. */
const READ_CHASE_DAYS = 3;
/**
 * Dot. Policies and procedures: reviews coming up or overdue, and people who have not read what they must.
 * When set to act: a review task goes to each document's owner (or the person who switched Dot on), one per document
 * while it is open; each person with something overdue or due soon gets one email a week listing it, three times at
 * most per version. A review still open after two weeks, and anyone reminded three times, is handed to a person.
 */
async function keepPolicies({ documents, bots, send, emailReady }: Dependencies, bot: Bot): Promise<BotResult> {
  if (!documents) return { status: "ok", summary: "Policies and procedures are not set up yet, so there was nothing to check.", findings: [] };
  if (!(await documents.ready())) return { status: "failed", summary: "This bot needs the latest database update before it can run.", findings: [] };
  const watch = await documents.watch(bot.organisationId);
  const { reviews, readers } = watch;
  if (!reviews.length && !readers.length) return { status: "ok", summary: "Every document in use is reviewed on time, and everyone has read what they need to.", findings: [] };
  const organisation = await bots.organisation(bot.organisationId);
  const day = new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "short", timeZone: organisation.timeZone });
  const calendar = (value: string) => shortDay.format(new Date(`${value}T00:00:00Z`));
  const overdueReviews = reviews.filter((review) => review.state === "overdue");
  const behind = readers.filter((reader) => reader.documents.some((document) => document.state === "overdue"));
  const counts = sentences([
    overdueReviews.length ? `${plural(overdueReviews.length, "review")} overdue.` : "",
    reviews.length > overdueReviews.length ? `${plural(reviews.length - overdueReviews.length, "review")} due in the next 30 days.` : "",
    readers.length ? `${plural(readers.length, "person", "people")} still to read something${behind.length ? `, ${behind.length} overdue` : ""}.` : "",
  ]);
  const reviewFinding = (review: (typeof reviews)[number], extra = ""): Finding => ({ title: `${review.reference} ${review.title}`, detail: `${review.state === "overdue" ? `Review was due ${calendar(review.nextReviewOn)}` : `Review due ${calendar(review.nextReviewOn)}`}${review.ownerName ? ` · owner ${review.ownerName}` : " · no owner"}.${extra}`, brief: `${review.reference}: review ${review.state === "overdue" ? "overdue" : `due ${calendar(review.nextReviewOn)}`}`, page: "documents", tone: review.state === "overdue" ? "warning" : "info" });
  const readerFinding = (reader: (typeof readers)[number]): Finding => {
    const late = reader.documents.filter((document) => document.state === "overdue");
    return { title: reader.name, detail: `${plural(reader.documents.length, "document")} to read${late.length ? `, ${late.length} overdue` : ""}: ${reader.documents.slice(0, 4).map((document) => document.reference).join(", ")}${reader.documents.length > 4 ? " and more" : ""}.`, brief: `${reader.name}: ${plural(reader.documents.length, "document")} to read`, page: "documents", tone: late.length ? "warning" : "info" };
  };
  if (bot.mode !== "act") return { status: "ok", summary: counts, findings: [...reviews.map((review) => reviewFinding(review)), ...[...readers].sort((a, b) => Number(b.documents.some((d) => d.state === "overdue")) - Number(a.documents.some((d) => d.state === "overdue"))).slice(0, 12).map(readerFinding)] };

  const findings: Finding[] = [];
  let tasks = 0, emails = 0, needs = 0;
  // Reviews: one open task per document, to its owner.
  const open = await documents.openReviewTasks(bot.organisationId);
  for (const review of reviews) {
    const existing = open.get(review.reference);
    if (existing) {
      const age = Math.floor((Date.now() - new Date(existing.createdAt).getTime()) / DAY);
      if (age >= REVIEW_STALE_DAYS && review.state === "overdue") { needs += 1; findings.push(reviewFinding(review, ` The review task has been open ${plural(age, "day")}${existing.assignee ? ` with ${existing.assignee}` : ""}: check in with them.`)); }
      continue;
    }
    const dueOn = review.state === "overdue" ? isoDay(new Date(Date.now() + 3 * DAY)) : review.nextReviewOn;
    await documents.addTask(bot.organisationId, { title: reviewTaskTitle(review.reference, review.title), dueOn, assigneeId: review.ownerId ?? bot.createdBy, createdBy: bot.createdBy, createdByName: bot.name,
      notes: `${bot.name} found that ${review.reference} ${review.title} ${review.state === "overdue" ? `was due for review on ${calendar(review.nextReviewOn)}` : `is due for review on ${calendar(review.nextReviewOn)}`}. Read it through: if it is still right, open Policies and press "Mark as reviewed". If it needs changes, upload the new version and publish it.` });
    tasks += 1;
    findings.push({ ...reviewFinding(review, ` Review task added${review.ownerName ? ` for ${review.ownerName}` : ""}, due ${calendar(dueOn)}.`), brief: `${review.reference}: review task added`, tone: "done" });
  }
  // Reading: one email a week per person, for documents overdue or due soon, three times at most per version.
  const chase = readers.map((reader) => ({ reader, documents: reader.documents.filter((document) => document.state === "overdue" || new Date(document.dueAt).getTime() - Date.now() <= READ_CHASE_DAYS * DAY) })).filter((item) => item.documents.length);
  const versionIds = [...new Set(chase.flatMap((item) => item.documents.map((document) => document.versionId)))];
  const history = new Map(await Promise.all(versionIds.map(async (versionId) => [versionId, await bots.actions(bot.organisationId, `policy_reminder:${versionId}`, chase.map((item) => item.reader.userId))] as const)));
  const handOver: string[] = [];
  if (chase.length && !emailReady) { needs += 1; findings.push({ title: "Reminders not sent", detail: `Email is not set up, so ${plural(chase.length, "person", "people")} with documents overdue or due soon could not be reminded. Ask them in person or set up email.`, brief: `${plural(chase.length, "person", "people")} to remind, but email is not set up`, page: "documents", tone: "warning" }); }
  for (const { reader, documents: due } of emailReady ? chase : []) {
    const sendable = due.filter((document) => {
      const past = history.get(document.versionId)?.get(reader.userId);
      if (past && past.count >= MAX_REMINDERS) { if (document.state === "overdue") handOver.push(`${reader.name} (${document.reference})`); return false; }
      return !past || Date.now() - new Date(past.lastAt).getTime() >= REMINDER_GAP_DAYS * DAY;
    });
    if (!sendable.length) continue;
    const round = Math.max(...sendable.map((document) => (history.get(document.versionId)?.get(reader.userId)?.count ?? 0) + 1));
    const outcome = await send(documentsToReadEmail({ to: reader.email, firstName: reader.firstName, organisation: organisation.name, kind: "reminder", botName: bot.name, reminder: round, replyTo: organisation.contactEmail,
      documents: sendable.map((document) => ({ reference: document.reference, title: document.title, due: day.format(new Date(document.dueAt)), overdue: document.state === "overdue" })) }));
    if (outcome.status !== "sent") { needs += 1; findings.push({ title: reader.name, detail: `The reminder about ${sendable.map((document) => document.reference).join(", ")} could not be sent. Ask them in person.`, brief: `${reader.name}: reminder could not be sent`, page: "documents", tone: "warning" }); continue; }
    for (const document of sendable) await bots.recordAction(bot.organisationId, `policy_reminder:${document.versionId}`, reader.userId);
    emails += 1;
    findings.push({ title: reader.name, detail: `Reminded about ${sendable.map((document) => document.reference).join(", ")} (reminder ${round} of ${MAX_REMINDERS}).`, brief: `${reader.name}: reminder ${round} sent`, page: "documents", tone: "done" });
  }
  if (handOver.length) { needs += 1; findings.push({ title: "Still not read after 3 reminders", detail: `${handOver.slice(0, 8).join(", ")}${handOver.length > 8 ? ` and ${handOver.length - 8} more` : ""}. Talk to them, or sit down and go through it together.`, brief: `${plural(handOver.length, "overdue document")} still unread after 3 reminders`, page: "documents", tone: "warning" }); }
  return { status: "ok", summary: sentences([counts, tasks ? `Added ${plural(tasks, "review task")} to the planner.` : "", emails ? `Sent ${plural(emails, "reminder")}.` : "", needs ? `${needs} ${needs === 1 ? "thing needs" : "things need"} you.` : "", !tasks && !emails && !needs ? "Tasks and reminders are already in hand." : ""]), findings };
}

export async function runBot(dependencies: Dependencies, bot: Bot, options: RunOptions = {}): Promise<BotResult> {
  const work = { shift_filler: fillOpenShifts, timesheet_chaser: chaseTimesheets, invoice_run: runInvoices, overdue_followup: followUpOverdue, note_checker: checkNotes, news_watch: watchNews, roster_builder: buildRoster, lead_triage: chaseLeads, budget_watch: watchBudgets, policy_watch: keepPolicies, custom: runPrompt }[bot.kind];
  const feature: AiFeature = bot.kind === "news_watch" ? "news" : bot.kind === "lead_triage" ? "leads" : "bots";
  const scope = { organisationId: bot.organisationId, feature, botId: bot.id, runId: randomUUID() };
  // Bots that need AI to do anything stop politely when the business has paused AI or used its credits.
  if (dependencies.usage && (bot.kind === "news_watch" || bot.kind === "custom")) {
    const gate = await dependencies.usage.check(scope).catch(() => ({ ok: true as const }));
    if (!gate.ok) return { status: "ok", summary: `${bot.name} skipped this run: ${gate.message.charAt(0).toLowerCase()}${gate.message.slice(1)}`, findings: [{ title: "AI credits", detail: gate.message, brief: "Skipped: AI credits are paused or used up", page: "settings", tone: "warning" }] };
  }
  const run = () => work(dependencies, bot, options);
  try { return await (dependencies.usage ? dependencies.usage.run(scope, run) : run()); }
  catch (error) {
    if (isCreditsRefusal(error)) return { status: "ok", summary: `${bot.name} stopped part-way: ${refusalMessage(error)}`, findings: [{ title: "AI credits", detail: refusalMessage(error), brief: "Stopped: AI credits are paused or used up", page: "settings", tone: "warning" }] };
    const needsUpdate = ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
    return { status: "failed", summary: needsUpdate ? "This bot needs the latest database update before it can run." : "Something went wrong while this bot was working. It will try again on its next run.", findings: [] };
  }
}
