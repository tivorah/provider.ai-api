import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { can, type PermissionMap } from "../auth/permissions.js";
import type { AppNotification, FinanceSummary, Role, Shift, WorkforceSummary } from "../domain.js";
import { engineFor } from "../bots/engine.js";
import { isMissingRelation } from "../http/errors.js";
import { homesFor } from "../homes/shared.js";
import { budgetsFor } from "../budgets/shared.js";
import { attentionOf, type BudgetAttention } from "../budgets/store.js";
import { documentsFor } from "../documents/shared.js";
import type { DocumentAttention } from "../documents/store.js";
import { appAccessFor } from "../app-access/shared.js";
import type { TeamLinkChanges } from "../app-access/worker-links.js";
import { leadsFor } from "../leads/shared.js";
import { incidentsFor } from "../incidents/shared.js";
import { rosterFor } from "../roster/shared.js";
import { usageFor } from "../ai-usage/shared.js";
import { plannerStoreFor, type PlannerFact } from "../dashboard/planner.js";
import { requestTimeZone } from "../http/time-zone.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const money = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD", maximumFractionDigits: 0 });
// A pay date is a calendar date, not an instant, so it is formatted as-is (UTC) and reads the same in every time zone.
const calendarDate = new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "short", timeZone: "UTC" });
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
/** "Isla Wilson, Grace Martin and 3 more" — distinct names, first two shown. */
function names(values: string[]) {
  const unique = [...new Set(values)];
  const shown = unique.slice(0, 2).join(", ");
  return unique.length > 2 ? `${shown} and ${unique.length - 2} more` : shown;
}

type Item = Omit<AppNotification, "read">;
/** Newest matching note and how many there are; `undefined` when the caller cannot see that queue. */
export interface NoteQueueFact { count: number; latestId?: string; latestAt?: string; oldestPendingAt?: string; }
/** Shift offers waiting for this person's answer. */
export interface OfferFact { id: string; expiresAt: string; startsAt: string }
/** A bot's latest run, when it left something for a person to do. */
export interface BotFact { runId: string; botName: string; needs: number; summary: string; at: string }
/** Incident reports that need someone: new ones and possibly reportable ones not yet told to the Commission (reviewers), and notes that flag an incident without a report number. */
export interface IncidentFact { fresh?: { count: number; latestId: string; latestNumber: string; at: string }; due: Array<{ id: string; number: string; dueAt: string }>; unlinked?: { count: number; latestId: string; at: string }; reviewer: boolean }
/** Assigned shifts in the next two weeks whose worker is away or outside their hours. */
/** Homes needing attention: leases ending (or ended) and rooms that empty soon or are empty now. */
export interface HomeFact { leases: Array<{ id: string; name: string; endsOn: string; ended: boolean }>; vacant: number; movingOut: number; soonDays: number }
/** Leads waiting on a person: replies to approve, enquiries nobody has picked up, leads who wrote back, sources that stopped working and Sage's monthly cap. */
export interface LeadFact { drafts: number; draftsAt?: string; fresh: number; freshAt?: string; replies: number; repliesAt?: string; broken?: number; brokenAt?: string; aiOverLimit?: number; month?: string }
/** This month's AI credits, for people who can see them: the share used and whether any bought credits remain. */
export interface AiCreditFact { month: string; percent: number; usedUp: boolean; usingTopUps: boolean; hardStop: boolean; resetsAt: string; resetsOn: string }
export interface AvailabilityFact { shiftId: string; workerName: string; startsAt: string; reason: string }
export interface NotificationFacts { role: Role; permissions?: PermissionMap; shifts: Shift[]; workforce?: WorkforceSummary; finance?: FinanceSummary; notesAwaitingReview?: NoteQueueFact; notesReturnedToMe?: NoteQueueFact; offers?: OfferFact[]; bots?: BotFact[]; incidents?: IncidentFact; availability?: AvailabilityFact[]; homes?: HomeFact; budgets?: BudgetAttention; documents?: DocumentAttention; teamLinks?: TeamLinkChanges; addedMe?: { organisation: string; at: string }; leads?: LeadFact; aiCredits?: AiCreditFact; planner?: PlannerFact; }

/**
 * Derives notifications from facts the caller's role may see. Pure: no I/O, so the
 * number of database queries behind the endpoint never depends on how many rows exist.
 * Every `id` is a fingerprint of the facts it describes; when they change the id
 * changes and the item is unread again. Times are ISO strings for the client to format.
 */
export function buildNotifications(facts: NotificationFacts, now = new Date()): Item[] {
  const items: Item[] = [];
  const at = now.getTime();
  const startsWithin = (shift: Shift, ms: number) => { const start = new Date(shift.startsAt).getTime(); return start >= at && start <= at + ms; };
  const byStart = [...facts.shifts].sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime());

  if (facts.role === "support_worker") {
    // A support worker's list only ever holds their own published shifts.
    const mine = byStart.filter((shift) => shift.status === "published" && startsWithin(shift, DAY_MS));
    const first = mine[0];
    if (first) items.push({ id: `my-shifts:${mine.length}:${first.id}:${first.startsAt}`, kind: "roster", severity: "info", title: mine.length === 1 ? "You have a shift in the next 24 hours" : `You have ${mine.length} shifts in the next 24 hours`, detail: [names(mine.map((shift) => shift.participantName)), mine.length === 1 ? first.location : ""].filter(Boolean).join(" · "), page: "roster", at: first.startsAt });
  } else if (can({ role: facts.role, permissions: facts.permissions }, "roster", "read")) {
    const open = byStart.filter((shift) => !shift.employeeId && (shift.status === "draft" || shift.status === "published") && startsWithin(shift, 7 * DAY_MS));
    const urgent = open.filter((shift) => startsWithin(shift, DAY_MS));
    if (urgent[0]) items.push({ id: `open-urgent:${urgent.length}:${urgent[0].id}`, kind: "roster", severity: "urgent", title: urgent.length === 1 ? "A shift in the next 24 hours has no worker" : `${urgent.length} shifts in the next 24 hours have no worker`, detail: names(urgent.map((shift) => shift.participantName)), page: "roster", at: urgent[0].startsAt });
    // The weekly item is skipped when every open shift is already covered by the urgent one above.
    if (open[0] && open.length > urgent.length) items.push({ id: `open-shifts:${open.length}:${open[0].id}`, kind: "roster", severity: "warning", title: `${plural(open.length, "shift")} in the next 7 days ${open.length === 1 ? "needs" : "need"} a worker`, detail: names(open.map((shift) => shift.participantName)), page: "roster", at: (open.find((shift) => !urgent.includes(shift)) ?? open[0]).startsAt });

    const drafts = byStart.filter((shift) => shift.status === "draft" && shift.employeeId && startsWithin(shift, 3 * DAY_MS));
    if (drafts[0]) items.push({ id: `draft-shifts:${drafts.length}:${drafts[0].id}`, kind: "roster", severity: "warning", title: drafts.length === 1 ? "A draft shift starts within 3 days" : `${drafts.length} draft shifts start within 3 days`, detail: `Publish so the worker can see ${drafts.length === 1 ? "it" : "them"} · ${names(drafts.map((shift) => shift.participantName))}`, page: "roster", at: drafts[0].startsAt });

    const cancelled = facts.shifts.filter((shift) => shift.status === "cancelled" && shift.updatedAt && new Date(shift.updatedAt).getTime() >= at - 2 * DAY_MS && new Date(shift.updatedAt).getTime() <= at)
      .sort((a, b) => new Date(b.updatedAt!).getTime() - new Date(a.updatedAt!).getTime());
    if (cancelled[0]) items.push({ id: `cancelled-shifts:${cancelled.length}:${cancelled[0].id}`, kind: "roster", severity: "info", title: `${plural(cancelled.length, "shift")} cancelled in the last 48 hours`, detail: names(cancelled.map((shift) => shift.participantName)), page: "roster", at: cancelled[0].updatedAt! });
  }

  if (facts.finance) {
    const { drafts, payrollReview } = facts.finance;
    if (drafts.count) items.push({ id: `invoices-draft:${drafts.count}:${Math.round(drafts.total * 100)}`, kind: "finance", severity: "info", title: `${plural(drafts.count, "draft invoice")} to review`, detail: `${money.format(drafts.total)} ready for approval`, page: "finance", at: drafts.latestAt ?? now.toISOString() });
    if (payrollReview.count) {
      const payDay = payrollReview.paymentDate ? new Date(`${payrollReview.paymentDate}T00:00:00Z`) : undefined;
      const dueSoon = payDay ? payDay.getTime() - at <= 2 * DAY_MS && payDay.getTime() - at >= -DAY_MS : false;
      items.push({ id: `payroll-review:${payrollReview.payPeriodId ?? "current"}:${payrollReview.count}`, kind: "finance", severity: dueSoon ? "urgent" : "warning", title: `${plural(payrollReview.count, "payroll line")} awaiting review`, detail: payDay ? `Pay date ${calendarDate.format(payDay)}` : "Current pay period", page: "finance", at: payrollReview.latestAt ?? now.toISOString() });
    }
  }

  // An offer has a time limit, so it leads the list: urgent in its last three hours.
  const offers = (facts.offers ?? []).filter((offer) => new Date(offer.expiresAt).getTime() > at).sort((a, b) => new Date(a.expiresAt).getTime() - new Date(b.expiresAt).getTime());
  if (offers[0]) {
    const left = new Date(offers[0].expiresAt).getTime() - at;
    const due = left < HOUR_MS ? `${Math.max(1, Math.round(left / 60_000))} minutes` : left < 36 * HOUR_MS ? `${Math.round(left / HOUR_MS)} hours` : `${Math.round(left / DAY_MS)} days`;
    items.push({ id: `shift-offers:${offers.length}:${offers[0].id}`, kind: "roster", severity: left < 3 * HOUR_MS ? "urgent" : "warning", title: offers.length === 1 ? "A shift has been offered to you" : `${offers.length} shifts have been offered to you`, detail: `Accept or decline. ${offers.length === 1 ? "The offer" : "The first offer"} runs out in ${due}`, page: "shifts", at: offers[0].expiresAt });
  }
  const incidents = facts.incidents;
  if (incidents) {
    const due = [...incidents.due].sort((a, b) => a.dueAt.localeCompare(b.dueAt));
    if (due[0]) {
      const left = new Date(due[0].dueAt).getTime() - at;
      const span = (ms: number) => (ms < HOUR_MS ? `${Math.max(1, Math.round(ms / 60_000))} minutes` : ms < 48 * HOUR_MS ? `${Math.round(ms / HOUR_MS)} hours` : `${Math.round(ms / DAY_MS)} days`);
      items.push({ id: `incidents-commission:${due.length}:${due[0].id}`, kind: "incidents", severity: left < 12 * HOUR_MS ? "urgent" : "warning",
        title: due.length === 1 ? `${due[0].number} may need to go to the NDIS Commission` : `${due.length} incidents may need to go to the NDIS Commission`,
        detail: left > 0 ? `Decide and record it. ${due.length === 1 ? "Due" : "The first is due"} in ${span(left)}` : `${due.length === 1 ? "It was" : "The first was"} due ${span(-left)} ago. Record when the Commission was told`, page: "incidents", at: due[0].dueAt });
    }
    if (incidents.fresh?.count) items.push({ id: `incidents-new:${incidents.fresh.count}:${incidents.fresh.latestId}`, kind: "incidents", severity: "warning", title: incidents.fresh.count === 1 ? `New incident report ${incidents.fresh.latestNumber}` : `${incidents.fresh.count} new incident reports`, detail: "Read what happened and start the review", page: "incidents", at: incidents.fresh.at });
    if (incidents.unlinked?.count) items.push(incidents.reviewer
      ? { id: `incidents-unlinked:${incidents.unlinked.count}:${incidents.unlinked.latestId}`, kind: "incidents", severity: "info", title: `${plural(incidents.unlinked.count, "shift note")} ${incidents.unlinked.count === 1 ? "says" : "say"} an incident happened, with no report`, detail: "Check an incident report was made for each", page: "notes", at: incidents.unlinked.at }
      : { id: `incidents-unlinked:${incidents.unlinked.count}:${incidents.unlinked.latestId}`, kind: "incidents", severity: "warning", title: incidents.unlinked.count === 1 ? "Your shift note says an incident happened" : `${incidents.unlinked.count} of your shift notes say an incident happened`, detail: "Report it to get an incident number, then add the number to the note", page: "incidents", at: incidents.unlinked.at });
  }
  const unavailable = facts.availability ?? [];
  if (unavailable[0]) {
    const people = [...new Set(unavailable.map((item) => item.workerName))];
    items.push({ id: `availability:${unavailable.length}:${unavailable.map((item) => item.shiftId).sort().join(",").slice(0, 80)}`, kind: "roster", severity: unavailable.some((item) => new Date(item.startsAt).getTime() - at < 3 * 24 * HOUR_MS) ? "urgent" : "warning",
      title: unavailable.length === 1 ? `${unavailable[0].workerName} has a shift but is unavailable` : `${plural(unavailable.length, "shift")} with someone who is unavailable`,
      detail: unavailable.length === 1 ? unavailable[0].reason : `${names(people)}: away or outside their hours`, page: "roster", at: unavailable[0].startsAt });
  }
  const planner = facts.planner;
  if (planner) {
    const given = [...planner.given].sort((a, b) => b.at.localeCompare(a.at));
    if (given[0]) items.push({ id: `tasks-given:${given.map((task) => task.id.slice(0, 8)).sort().join(",").slice(0, 120)}`, kind: "tasks", severity: "info",
      title: given.length === 1 ? `${given[0].by || "A manager"} gave you a task` : `You have ${given.length} new tasks`,
      detail: given.length === 1 ? given[0].title : names(given.map((task) => task.title)), page: "dashboard", at: given[0].at });
    if (planner.overdue || planner.dueToday) items.push({ id: `tasks-due:${planner.day}:${planner.overdue}:${planner.dueToday}`, kind: "tasks", severity: planner.overdue ? "warning" : "info",
      title: planner.overdue ? `${plural(planner.overdue, "task")} ${planner.overdue === 1 ? "is" : "are"} overdue` : `${plural(planner.dueToday, "task")} due today`,
      detail: planner.overdue && planner.dueToday ? `And ${planner.dueToday} more due today. Tick them off on the dashboard` : "Tick them off on the dashboard when they’re done", page: "dashboard", at: now.toISOString() });
    const visits = [...planner.appointments].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
    if (visits[0]) items.push({ id: `appointments-today:${planner.day}:${visits.map((item) => item.id.slice(0, 8)).join(",").slice(0, 120)}`, kind: "tasks", severity: "info",
      title: visits.length === 1 ? "You have an appointment today" : `You have ${visits.length} appointments today`,
      detail: names(visits.map((item) => item.title)), page: "dashboard", at: visits[0].startsAt });
  }
  const leads = facts.leads;
  if (leads) {
    if (leads.drafts) items.push({ id: `lead-drafts:${leads.drafts}:${leads.draftsAt}`, kind: "leads", severity: "warning", title: leads.drafts === 1 ? "A reply to a lead is waiting for your approval" : `${leads.drafts} replies to leads are waiting for your approval`, detail: "Nothing is sent until you approve it", page: "leads", at: leads.draftsAt ?? now.toISOString() });
    if (leads.fresh) items.push({ id: `lead-new:${leads.fresh}:${leads.freshAt}`, kind: "leads", severity: "info", title: leads.fresh === 1 ? "A new enquiry came in" : `${leads.fresh} new enquiries`, detail: "The first provider to call usually wins", page: "leads", at: leads.freshAt ?? now.toISOString() });
    // Leads stop arriving without anyone noticing, so this one is a warning that stays until it is fixed.
    if (leads.broken) items.push({ id: `lead-sources-broken:${leads.broken}:${leads.brokenAt ?? ""}`, kind: "leads", severity: "warning", title: leads.broken === 1 ? "A lead source has stopped working" : `${leads.broken} lead sources have stopped working`, detail: "Reconnect it in Leads › Sources so enquiries keep arriving", page: "leads", at: leads.brokenAt ?? now.toISOString() });
    if (leads.aiOverLimit) items.push({ id: `lead-ai-limit:${leads.month ?? ""}`, kind: "leads", severity: "info", title: "Sage has read this month's allowance of enquiries", detail: "New enquiries are read by the rules until next month. Raise the limit in Lead settings.", page: "leads", at: now.toISOString() });
    if (leads.replies) items.push({ id: `lead-replies:${leads.replies}:${leads.repliesAt}`, kind: "leads", severity: "info", title: leads.replies === 1 ? "A lead wrote back" : `${leads.replies} leads wrote back`, detail: "Read their answer and reply", page: "leads", at: leads.repliesAt ?? now.toISOString() });
  }
  const budgets = facts.budgets;
  if (budgets) {
    const fingerprint = (list: Array<{ participantId: string }>) => list.map((item) => item.participantId.slice(0, 8)).join(",").slice(0, 120);
    if (budgets.over.length) items.push({ id: `budgets-over:${fingerprint(budgets.over)}`, kind: "budgets", severity: "urgent",
      title: budgets.over.length === 1 ? `${budgets.over[0]!.name}'s plan is booked past its budget` : `${budgets.over.length} plans are booked past their budget`,
      detail: `${budgets.over.length === 1 ? budgets.over[0]!.label : names(budgets.over.map((item) => item.name))}. Cut back the booked shifts or talk to the plan manager`, page: "budgets", at: now.toISOString() });
    if (budgets.atRisk.length) {
      const first = budgets.atRisk[0]!;
      const runsOut = first.runOutOn ? new Date(`${first.runOutOn}T00:00:00Z`) : undefined;
      items.push({ id: `budgets-risk:${fingerprint(budgets.atRisk)}`, kind: "budgets", severity: "warning",
        title: budgets.atRisk.length === 1 ? `${first.name}'s plan will run out before it ends` : `${budgets.atRisk.length} plans will run out before they end`,
        detail: `${first.name}: ${first.label === "Whole plan" ? "the plan" : first.label}${runsOut ? ` runs out about ${calendarDate.format(runsOut)}` : " is spending too fast"}. Check the supports with them`, page: "budgets", at: now.toISOString() });
    }
    if (budgets.underused.length) items.push({ id: `budgets-under:${fingerprint(budgets.underused)}`, kind: "budgets", severity: "info",
      title: budgets.underused.length === 1 ? `${budgets.underused[0]!.name} is using little of their plan` : `${budgets.underused.length} participants are using little of their plans`,
      detail: `${names(budgets.underused.map((item) => item.name))}. Funding left unused may be lost at the plan review`, page: "budgets", at: now.toISOString() });
  }
  const documents = facts.documents;
  if (documents) {
    const { mine, reviews, unread } = documents;
    if (mine.toRead) items.push({ id: `documents-mine:${mine.toRead}:${mine.overdue}:${mine.latestId ?? ""}`, kind: "documents", severity: mine.overdue ? "warning" : "info",
      title: mine.overdue ? `${plural(mine.overdue, "policy", "policies")} you need to read ${mine.overdue === 1 ? "is" : "are"} overdue` : mine.toRead === 1 ? "A policy is waiting for you to read" : `${mine.toRead} policies are waiting for you to read`,
      detail: mine.firstDueAt && !mine.overdue ? `Read and acknowledge by ${calendarDate.format(new Date(mine.firstDueAt))}` : "Open each one, read it, then confirm you have", page: "documents", at: mine.firstDueAt ?? now.toISOString() });
    const late = reviews.filter((review) => review.overdue);
    if (reviews.length) items.push({ id: `documents-review:${reviews.map((review) => `${review.id.slice(0, 8)}${review.nextReviewOn}`).join(",").slice(0, 120)}`, kind: "documents", severity: late.length ? "warning" : "info",
      title: late.length ? (late.length === 1 ? `${late[0]!.reference} ${late[0]!.title} is overdue for review` : `${late.length} documents are overdue for review`) : reviews.length === 1 ? `${reviews[0]!.reference} ${reviews[0]!.title} is due for review` : `${reviews.length} documents are due for review in the next 30 days`,
      detail: `${reviews[0]!.reference} ${late.length ? "was" : "is"} due ${calendarDate.format(new Date(`${reviews[0]!.nextReviewOn}T00:00:00Z`))}. Check it is still right, or publish a new version`, page: "documents", at: new Date(`${reviews[0]!.nextReviewOn}T00:00:00Z`).toISOString() });
    if (unread.length) {
      const people = unread.reduce((sum, item) => sum + item.overdue, 0);
      items.push({ id: `documents-unread:${unread.map((item) => `${item.id.slice(0, 8)}${item.overdue}`).join(",").slice(0, 120)}`, kind: "documents", severity: "info",
        title: unread.length === 1 ? `${plural(people, "person", "people")} ${people === 1 ? "has" : "have"} not read ${unread[0]!.reference} in time` : `${unread.length} documents have people overdue to read them`,
        detail: `${names(unread.map((item) => `${item.reference} (${item.overdue})`))}. Send a reminder from Policies`, page: "documents", at: now.toISOString() });
    }
  }
  const homes = facts.homes;
  if (homes) {
    const leases = [...homes.leases].sort((a, b) => a.endsOn.localeCompare(b.endsOn));
    if (leases[0]) {
      const ended = leases.filter((lease) => lease.ended);
      const endsAt = new Date(`${leases[0].endsOn}T00:00:00Z`);
      items.push({ id: `home-leases:${leases.map((lease) => `${lease.id.slice(0, 8)}${lease.endsOn}`).join(",").slice(0, 120)}`, kind: "homes", severity: ended.length ? "urgent" : "warning",
        title: ended.length ? (ended.length === 1 ? `The lease on ${ended[0]!.name} has ended` : `${ended.length} home leases have ended`) : leases.length === 1 ? `The lease on ${leases[0].name} ends soon` : `${leases.length} home leases end in the next ${homes.soonDays} days`,
        detail: ended.length ? "Renew it, or record the new end date" : `${leases.length === 1 ? "It ends" : `${leases[0].name} ends first,`} ${calendarDate.format(endsAt)}. Start the renewal`, page: "homes", at: endsAt.toISOString() });
    }
    if (homes.vacant || homes.movingOut) items.push({ id: `home-rooms:${homes.vacant}:${homes.movingOut}`, kind: "homes", severity: "info",
      title: homes.vacant ? `${plural(homes.vacant, "room")} ${homes.vacant === 1 ? "is" : "are"} empty` : `${plural(homes.movingOut, "room")} will be empty soon`,
      detail: [homes.vacant && homes.movingOut ? `${homes.movingOut} more after move-outs` : homes.movingOut ? `Someone moves out within ${homes.soonDays} days` : "", "Match someone to the vacancy"].filter(Boolean).join(" · "), page: "homes", at: now.toISOString() });
  }
  for (const bot of facts.bots ?? []) items.push({ id: `bot-run:${bot.runId}`, kind: "bots", severity: "warning", title: `${bot.botName} needs you${bot.needs > 1 ? ` (${bot.needs} things)` : ""}`, detail: bot.summary.slice(0, 160), page: "bots", at: bot.at });

  const awaiting = facts.notesAwaitingReview;
  if (awaiting?.count && awaiting.latestId) {
    // Notes waiting more than a day are a warning: supervisors should see support evidence promptly.
    const stale = awaiting.oldestPendingAt ? at - new Date(awaiting.oldestPendingAt).getTime() > DAY_MS : false;
    items.push({ id: `notes-review:${awaiting.count}:${awaiting.latestId}`, kind: "roster", severity: stale ? "warning" : "info", title: `${plural(awaiting.count, "shift note")} awaiting review`, detail: stale ? "Some have waited more than a day" : "Approve or return them to the worker", page: "notes", at: awaiting.latestAt ?? now.toISOString() });
  }
  const returned = facts.notesReturnedToMe;
  if (returned?.count && returned.latestId) items.push({ id: `notes-returned:${returned.count}:${returned.latestId}`, kind: "roster", severity: "warning", title: returned.count === 1 ? "A shift note was returned to you" : `${returned.count} shift notes were returned to you`, detail: "Your supervisor asked for changes", page: "shifts", at: returned.latestAt ?? now.toISOString() });

  const newest = facts.workforce?.recentOnboarding[0];
  if (facts.workforce?.onboarding && newest) {
    const { onboarding, recentOnboarding } = facts.workforce;
    const shown = recentOnboarding.slice(0, 2).map((person) => person.name).join(", ");
    items.push({ id: `onboarding:${onboarding}:${newest.id}`, kind: "workforce", severity: "info", title: `${plural(onboarding, "team member")} still onboarding`, detail: onboarding > 2 ? `${shown} and ${onboarding - 2} more` : shown, page: "people", at: newest.createdAt });
  }

  // People who joined with their own link code, or left from their sign-in, in the last 7 days.
  const links = facts.teamLinks;
  if (links?.joined[0]) {
    const first = links.joined[0];
    items.push({ id: `team-joined:${links.joined.map((item) => item.id.slice(0, 8)).join(",").slice(0, 120)}`, kind: "workforce", severity: "info",
      title: links.joined.length === 1 ? `${first.name} joined with their link code` : `${links.joined.length} people joined with their link codes`,
      detail: links.joined.length === 1 ? "Their sign-in now opens your business. Check their record and offer them shifts" : `${names(links.joined.map((item) => item.name))}. Check their records and offer them shifts`, page: "people", at: first.at });
  }
  if (links?.left[0]) {
    const first = links.left[0];
    const upcoming = links.left.reduce((sum, item) => sum + item.upcoming, 0);
    items.push({ id: `team-left:${links.left.map((item) => item.id.slice(0, 8)).join(",").slice(0, 120)}`, kind: "workforce", severity: upcoming ? "warning" : "info",
      title: links.left.length === 1 ? `${first.name} left your business` : `${links.left.length} people left your business`,
      detail: upcoming ? `${plural(upcoming, "upcoming shift")} still ${upcoming === 1 ? "has" : "have"} them on it. Give ${upcoming === 1 ? "it" : "them"} to someone else` : "Their records are kept. They had no upcoming shifts", page: upcoming ? "roster" : "people", at: first.at });
  }
  if (facts.addedMe) items.push({ id: `added-me:${facts.addedMe.at}`, kind: "workforce", severity: "info", title: `You were added to ${facts.addedMe.organisation}`, detail: "Your shifts here open with the sign-in you already have. Switch businesses from the menu at the top", page: "dashboard", at: facts.addedMe.at });

  const credits = facts.aiCredits;
  if (credits && credits.percent >= 75) {
    const level = credits.percent >= 100 ? 100 : credits.percent >= 90 ? 90 : 75;
    const resets = calendarDate.format(new Date(`${credits.resetsOn}T00:00:00Z`));
    items.push(credits.usedUp
      ? { id: `ai-credits:${credits.month}:used-up`, kind: "bots", severity: credits.hardStop ? "urgent" : "warning", title: credits.hardStop ? "AI credits are used up for this month" : "This month's AI credits are used up", detail: credits.hardStop ? `AI features have paused until ${resets}. Add credits in Settings to keep them going` : "AI features are still on because the hard stop is off", page: "settings", at: now.toISOString() }
      : level === 100 ? { id: `ai-credits:${credits.month}:topups`, kind: "bots", severity: "info", title: "Now using your extra AI credits", detail: "This month's plan credits are used; the credits you bought are being used", page: "settings", at: now.toISOString() }
        : { id: `ai-credits:${credits.month}:${level}`, kind: "bots", severity: level >= 90 ? "warning" : "info", title: `${level}% of this month's AI credits used`, detail: `They reset on ${resets}. See what is using them, or add more, in Settings`, page: "settings", at: now.toISOString() });
  }

  // Urgent first, then warnings, then information; within a level, whatever is closest to now.
  const rank = { urgent: 0, warning: 1, info: 2 } as const;
  return items.sort((a, b) => rank[a.severity] - rank[b.severity] || Math.abs(new Date(a.at).getTime() - at) - Math.abs(new Date(b.at).getTime() - at));
}

// Fingerprints are built by this file from counts, UUIDs and ISO timestamps, so anything else is rejected before it can be stored.
const readSchema = z.object({ ids: z.array(z.string().min(1).max(160).regex(/^[A-Za-z0-9:._-]+$/)).min(1).max(50) }).strict();

export const notificationRoutes: FastifyPluginAsync = async (app) => {
  const plannerStore = plannerStoreFor(app);
  app.addHook("preHandler", app.requireAuth);

  /**
   * At most ten bounded repository queries (four only for shift-note reviewers and workers), run in parallel, whatever the size of the workspace:
   * one windowed shift read, two workforce aggregates, two finance aggregates and the read set.
   * Roles skip the queries for areas they cannot see.
   */
  app.get("/notifications", async (request) => {
    const principal = request.principal!;
    const organisationId = principal.organisation.id;
    const now = new Date();
    const worker = principal.role === "support_worker";
    /** A queue fact from two bounded reads (newest and oldest one row each); silently absent before migration 0011. */
    const noteQueue = async (query: { status: "submitted" | "returned"; authorUserId?: string }): Promise<NoteQueueFact | undefined> => {
      try {
        const newestPage = await app.repository.listShiftNotes(organisationId, { ...query, limit: 1, offset: 0 });
        if (!newestPage.total) return { count: 0 };
        const oldestPage = newestPage.total > 1 ? await app.repository.listShiftNotes(organisationId, { ...query, limit: 1, offset: newestPage.total - 1 }) : newestPage;
        return { count: newestPage.total, latestId: newestPage.items[0]?.id, latestAt: newestPage.items[0]?.createdAt, oldestPendingAt: oldestPage.items[0]?.createdAt };
      } catch (error) {
        if (isMissingRelation(error)) return undefined;
        throw error;
      }
    };
    // Bots that left something for a person, from their latest run in the last three days. Custom bots' own words stay on the Bots screen.
    const botAlerts = async (): Promise<BotFact[]> => {
      const store = engineFor(app)?.bots;
      if (!store || !can(principal, "organisation", "admin")) return [];
      try {
        return (await store.presence(organisationId)).flatMap((bot) => {
          const run = bot.lastRun;
          const needs = run ? run.findings.filter((finding) => finding.tone === "warning" && finding.title).length + (run.status === "failed" ? 1 : 0) : 0;
          return run && needs && now.getTime() - new Date(run.startedAt).getTime() < 3 * DAY_MS ? [{ runId: run.id, botName: bot.name, needs, summary: bot.kind === "custom" ? "Its latest report is ready to read." : run.summary, at: run.startedAt }] : [];
        });
      } catch (error) { if (isMissingRelation(error)) return []; throw error; }
    };
    const myOffers = async (): Promise<OfferFact[]> => {
      try { return (await app.repository.listShiftOffers(organisationId, { workerEmail: principal.email, status: "pending" })).map((offer) => ({ id: offer.id, expiresAt: offer.expiresAt, startsAt: offer.startsAt })); }
      catch (error) { if (isMissingRelation(error)) return []; throw error; }
    };
    const incidentStore = incidentsFor(app);
    const incidentAlerts = async (): Promise<IncidentFact | undefined> => {
      if (!incidentStore) return undefined;
      const reviewer = can(principal, "compliance", "manage");
      if (!reviewer && !can(principal, "roster", "perform")) return undefined;
      const found = await incidentStore.attention(organisationId, { reviewer, authorUserId: reviewer ? undefined : principal.id });
      return found ? { ...found, reviewer } : undefined;
    };
    const rosterStore = rosterFor(app);
    const availabilityAlerts = async (): Promise<AvailabilityFact[]> => {
      if (!rosterStore || worker || !can(principal, "roster", "manage")) return [];
      try { return (await rosterStore.warnings(organisationId, now, new Date(now.getTime() + 14 * DAY_MS))).map(({ shiftId, workerName, startsAt, reason }) => ({ shiftId, workerName, startsAt, reason })); }
      catch { return []; }
    };
    const homeStore = homesFor(app);
    const homeAlerts = async (): Promise<HomeFact | undefined> => {
      if (!homeStore || !can(principal, "participants", "manage")) return undefined;
      try { return await homeStore.attention(organisationId); } catch { return undefined; }
    };
    const budgetStore = budgetsFor(app);
    const budgetAlerts = async (): Promise<BudgetAttention | undefined> => {
      if (!budgetStore || !(can(principal, "participants", "manage") || can(principal, "finance", "manage"))) return undefined;
      try { return (await budgetStore.ready()) ? attentionOf(await budgetStore.current(organisationId)) : undefined; } catch { return undefined; }
    };
    const documentStore = documentsFor(app);
    const documentAlerts = async (): Promise<DocumentAttention | undefined> => {
      if (!documentStore) return undefined;
      try { return (await documentStore.ready()) ? await documentStore.attention(organisationId, principal.id, can(principal, "compliance", "manage")) : undefined; } catch { return undefined; }
    };
    const accessStore = appAccessFor(app);
    const teamLinkAlerts = async (): Promise<TeamLinkChanges | undefined> => {
      if (!accessStore || !(can(principal, "workforce", "manage") || can(principal, "access", "manage"))) return undefined;
      try { return await accessStore.teamLinkChanges(organisationId); } catch { return undefined; }
    };
    const addedMeAlert = async () => {
      if (!accessStore) return undefined;
      try { const at = await accessStore.addedMe(organisationId, principal.id); return at ? { organisation: principal.organisation.name, at } : undefined; } catch { return undefined; }
    };
    const leadEngine = leadsFor(app);
    const leadAlerts = async (): Promise<LeadFact | undefined> => {
      if (!leadEngine || !can(principal, "leads", "manage")) return undefined;
      try { return await leadEngine.store.attention(organisationId); } catch { return undefined; }
    };
    const creditAlerts = async (): Promise<AiCreditFact | undefined> => {
      if (!can(principal, "ai_usage", "read")) return undefined;
      try {
        const brief = await usageFor(app).brief(organisationId, { forecast: false });
        return { month: brief.month.key, percent: brief.percent, usedUp: brief.status === "used_up", usingTopUps: brief.planLeft <= 0 && brief.topUpsLeft > 0, hardStop: brief.hardStop, resetsAt: brief.month.resetsAt, resetsOn: brief.month.resetsOn };
      } catch { return undefined; }
    };
    // Tasks given to this person and their appointments today, by their own calendar day (`?tz=`).
    const plannerAlerts = async (): Promise<PlannerFact | undefined> => {
      try {
        if (!(await plannerStore.ready())) return undefined;
        const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: requestTimeZone(request.query), year: "numeric", month: "2-digit", day: "2-digit" });
        const today = dayKey.format(now);
        const fact = await plannerStore.facts(organisationId, principal.id, { today, from: new Date(now.getTime() - DAY_MS), to: new Date(now.getTime() + DAY_MS) });
        return { ...fact, appointments: fact.appointments.filter((item) => dayKey.format(new Date(item.startsAt)) === today) };
      } catch (error) { if (isMissingRelation(error)) return undefined; throw error; }
    };
    const [shifts, workforce, finance, readKeys, notesAwaitingReview, notesReturnedToMe, offers, bots, incidents, availability, homes, budgets, documents, teamLinks, addedMe, leads, aiCredits, planner] = await Promise.all([
      can(principal, "roster", "read") ? app.repository.listShifts(organisationId, { from: new Date(now.getTime() - 2 * DAY_MS), to: new Date(now.getTime() + (worker ? 1 : 14) * DAY_MS), workerEmail: worker ? principal.email : undefined }) : Promise.resolve([] as Shift[]),
      can(principal, "workforce", "read") ? app.repository.getWorkforceSummary(organisationId) : Promise.resolve(undefined),
      can(principal, "finance", "read") ? app.repository.getFinanceSummary(organisationId) : Promise.resolve(undefined),
      app.repository.getNotificationReads(organisationId, principal.id),
      can(principal, "shift_notes", "review") ? noteQueue({ status: "submitted" }) : Promise.resolve(undefined),
      can(principal, "roster", "perform") ? noteQueue({ status: "returned", authorUserId: principal.id }) : Promise.resolve(undefined),
      myOffers(), botAlerts(), incidentAlerts(), availabilityAlerts(), homeAlerts(), budgetAlerts(), documentAlerts(), teamLinkAlerts(), addedMeAlert(), leadAlerts(), creditAlerts(), plannerAlerts(),
    ]);
    const read = new Set(readKeys);
    const items: AppNotification[] = buildNotifications({ role: principal.role, permissions: principal.permissions, shifts, workforce, finance, notesAwaitingReview, notesReturnedToMe, offers, bots, incidents, availability, homes, budgets, documents, teamLinks, addedMe, leads, aiCredits, planner }, now).map((item) => ({ ...item, read: read.has(item.id) }));
    return { data: { items, unread: items.filter((item) => !item.read).length } };
  });

  // Read state belongs to the signed-in user in their own organisation; neither id is ever taken from the request.
  app.post("/notifications/read", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = readSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Send between 1 and 50 notification ids" } });
    await app.repository.markNotificationsRead(request.principal!.organisation.id, request.principal!.id, parsed.data.ids);
    return reply.code(204).send();
  });
};
