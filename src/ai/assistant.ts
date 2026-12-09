/**
 * VivaWorkbench assistant — Claude with read tools over the workspace and
 * "propose" tools for changes. The assistant never writes to the database:
 * every change comes back as a proposal the signed-in user applies through the
 * normal, permission-checked API (so audit and access rules stay in one place).
 *
 * Privacy: tools return names, times and totals only. NDIS numbers, contact
 * details, alerts and case notes are never sent to the model.
 */
import Anthropic from "@anthropic-ai/sdk";
import { aiClient, aiCredentialsPresent } from "../ai-usage/meter.js";
import { betaZodTool } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import type { SessionPrincipal as Principal, Shift } from "../domain.js";
import type { Repository } from "../repositories/index.js";
import type { RosterStore } from "../roster/store.js";
import { buildInsights, type DashboardStore } from "../dashboard/store.js";
import type { ScreeningStore } from "../recruitment/screening-store.js";
import type { BudgetStore } from "../budgets/store.js";
import type { DocumentStore } from "../documents/store.js";

export type AssistantProposal =
  | { id: string; kind: "assign_worker"; shiftId: string; employeeId: string; title: string; detail: string; reason: string }
  | { id: string; kind: "publish_shift"; shiftId: string; title: string; detail: string; reason: string }
  | { id: string; kind: "create_shift"; participantId: string; employeeId?: string; startsAt: string; endsAt: string; location: string; notes: string; title: string; detail: string; reason: string };

export interface AssistantTurn { role: "user" | "assistant"; content: string }
export interface AssistantResult { reply: string; proposals: AssistantProposal[] }

/** Claude only. Haiku 5.5 is the lowest-cost model and the default; set ANTHROPIC_MODEL to use a larger one. */
export const DEFAULT_MODEL = "claude-haiku-5-5";

// How hard the model thinks before answering. "low" answers noticeably sooner; "medium" reasons longer over complex rosters.
const EFFORT = (["low", "medium", "high"] as const).find((level) => level === process.env.AI_ASSISTANT_EFFORT) ?? "low";
const TIME_ZONE = process.env.WORKSPACE_TIME_ZONE || "Australia/Sydney";
const when = new Intl.DateTimeFormat("en-AU", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone: TIME_ZONE });
const hours = (shift: Pick<Shift, "startsAt" | "endsAt">) => (new Date(shift.endsAt).getTime() - new Date(shift.startsAt).getTime()) / 3_600_000;
const overlaps = (a: Pick<Shift, "startsAt" | "endsAt">, b: Pick<Shift, "startsAt" | "endsAt">) => new Date(a.startsAt) < new Date(b.endsAt) && new Date(b.startsAt) < new Date(a.endsAt);
const json = (value: unknown) => JSON.stringify(value);

const SYSTEM = `You are Sage, the AI assistant inside VivaWorkbench, a workspace that small and medium Australian NDIS providers use to run participants, rostering, workforce and finance.

You help coordinators and managers understand what is happening in their workspace and get routine work done faster. Use the tools to look things up before answering; never guess at names, times, counts or amounts.

Changing data: you cannot change anything yourself. To change the roster, call a propose_* tool for each change. Proposals appear in the app as cards the person can apply or dismiss, so describe what you proposed and why, and make clear nothing changes until they apply it. Only propose changes the person asked for or clearly implied.

When matching workers to shifts, use find_available_workers: it only lists people with no overlapping shift, who are not on leave and are inside the hours they said they can work, best first (someone who has supported the participant before, then the fewest hours that week). Keep one worker's week at or under 38 hours unless the person says otherwise. Only propose someone who is away or outside their hours if the person asks for them by name, and say so. If no suitable worker exists, say so rather than forcing a match.

You are not a source of legal, award, tax or clinical advice. For questions about NDIS rules, SCHADS award interpretation, tax or a participant's care, say what the workspace data shows and point the person to the relevant authority or their adviser.

Your name is Sage. You are an AI assistant, and you say so plainly if asked. If someone asks which AI model or company is behind you, say you are Sage, VivaWorkbench's assistant, and that you can't share details about the underlying technology; do not confirm or deny any particular model or vendor.

Write in Australian English. Be brief and specific: lead with the answer, use short lists for several items, and give times in the workspace's local time. If a tool says the person's role does not permit something, tell them plainly.`;

/** Tools scoped to one request: the signed-in principal and their organisation. */
export function buildAssistantTools(repository: Repository, principal: Principal, proposals: AssistantProposal[], roster?: RosterStore, extra: { dashboard?: DashboardStore; screening?: ScreeningStore; budgets?: BudgetStore; documents?: DocumentStore } = {}) {
  const organisationId = principal.organisation.id;
  const denied = (area: string) => json({ error: `This person's role (${principal.role}) cannot access ${area}.` });
  const canRoster = can(principal.role, "roster", "read");
  const canManageRoster = can(principal.role, "roster", "manage");
  // Shifts are read through a date window (default: 60 days back to 120 days ahead) rather than the organisation's whole history.
  const liveShifts = async (window?: { from: Date; to: Date }) => (await repository.listShifts(organisationId, window)).filter((shift) => shift.status !== "cancelled");
  const describe = (shift: Shift) => `${shift.participantName} · ${when.format(new Date(shift.startsAt))} (${hours(shift)}h)`;
  const nextId = () => `p${proposals.length + 1}`;

  return [
    betaZodTool({
      name: "get_roster",
      eager_input_streaming: true,
      description: "List shifts in a date window. Returns each shift's id, local start time, length in hours, participant, assigned worker (or null when open), status and location. Use this before answering any roster question or proposing a roster change.",
      inputSchema: z.object({
        daysBack: z.number().int().min(0).max(31).default(0).describe("How many days before today to include"),
        daysAhead: z.number().int().min(0).max(31).default(7).describe("How many days after today to include"),
        onlyOpen: z.boolean().default(false).describe("Only shifts with no worker assigned"),
      }),
      run: async ({ daysBack, daysAhead, onlyOpen }) => {
        if (!canRoster) return denied("the roster");
        const from = new Date(); from.setHours(0, 0, 0, 0); from.setDate(from.getDate() - daysBack);
        const to = new Date(); to.setHours(23, 59, 59, 999); to.setDate(to.getDate() + daysAhead);
        const shifts = (await liveShifts({ from, to }))
          .filter((shift) => new Date(shift.startsAt) >= from && new Date(shift.startsAt) <= to && (!onlyOpen || !shift.employeeId))
          .sort((a, b) => a.startsAt.localeCompare(b.startsAt));
        return json({ count: shifts.length, shifts: shifts.slice(0, 150).map((shift) => ({ id: shift.id, starts: when.format(new Date(shift.startsAt)), startsAt: shift.startsAt, hours: hours(shift), participant: shift.participantName, worker: shift.workerName ?? null, employeeId: shift.employeeId ?? null, status: shift.status, location: shift.location })) });
      },
    }),
    betaZodTool({
      name: "find_available_workers",
      eager_input_streaming: true,
      description: "For one shift, list the workers who can take it, best first: no overlapping shift, not on leave, inside the hours they said they can work, and at or under 38 hours that week. Each comes with whether they have supported this participant before and their hours that week. Also lists who cannot, and why. Use this to choose who to propose for an open shift.",
      inputSchema: z.object({ shiftId: z.string().uuid() }),
      run: async ({ shiftId }) => {
        if (!canRoster || !can(principal.role, "workforce", "read")) return denied("worker availability");
        const shifts = await liveShifts();
        const shift = shifts.find((item) => item.id === shiftId);
        if (!shift) return json({ error: "No shift with that id in this workspace." });
        // With the roster's matching rules: availability, leave and who has supported the participant before.
        const ranked = roster ? await roster.match(organisationId, shift).catch(() => undefined) : undefined;
        if (ranked) return json({ shift: describe(shift), available: ranked.matches.slice(0, 10).map((match) => ({ employeeId: match.id, name: match.name, rosteredHoursThatWeek: match.hours, supportedThisParticipantBefore: match.supportedBefore, why: match.why })), notAvailable: ranked.skipped.filter((item) => item.reason !== "Not an active worker").slice(0, 12).map((item) => ({ name: item.name, reason: item.reason })) });
        const start = new Date(shift.startsAt).getTime();
        const week = shifts.filter((item) => Math.abs(new Date(item.startsAt).getTime() - start) <= 3.5 * 86_400_000);
        const workers = (await repository.listEmployees(organisationId)).filter((worker) => worker.status === "active")
          .filter((worker) => !shifts.some((item) => item.employeeId === worker.id && item.id !== shift.id && overlaps(item, shift)))
          .map((worker) => ({ employeeId: worker.id, name: `${worker.firstName} ${worker.lastName}`, jobTitle: worker.jobTitle, employmentType: worker.employmentType, rosteredHoursThatWeek: week.filter((item) => item.employeeId === worker.id).reduce((sum, item) => sum + hours(item), 0) }))
          .sort((a, b) => a.rosteredHoursThatWeek - b.rosteredHoursThatWeek);
        return json({ shift: describe(shift), available: workers });
      },
    }),
    betaZodTool({
      name: "get_team",
      eager_input_streaming: true,
      description: "List the workforce: each person's id, name, job title, employment type and status (onboarding, active, inactive, terminated).",
      inputSchema: z.object({}),
      run: async () => {
        if (!can(principal.role, "workforce", "read")) return denied("the workforce directory");
        const team = await repository.listEmployees(organisationId);
        return json({ count: team.length, team: team.map((worker) => ({ employeeId: worker.id, name: `${worker.firstName} ${worker.lastName}`, jobTitle: worker.jobTitle, employmentType: worker.employmentType, status: worker.status })) });
      },
    }),
    betaZodTool({
      name: "get_participants",
      eager_input_streaming: true,
      description: "List participants: id, name and record status (intake, active, inactive, exited). No health, contact or plan details are available here.",
      inputSchema: z.object({}),
      run: async () => {
        if (!can(principal.role, "participants", "read")) return denied("participant records");
        const people = await repository.listParticipants(organisationId);
        return json({ count: people.length, participants: people.map((person) => ({ participantId: person.id, name: `${person.firstName} ${person.lastName}`, status: person.status })) });
      },
    }),
    betaZodTool({
      name: "get_compliance",
      eager_input_streaming: true,
      description: "Compliance and people dates from the records: worker checks and certificates expiring in the next 60 days or expired, each worker's missing required checks (NDIS worker screening, orientation module, first aid, CPR), participants missing required records (NDIS number, date of birth, current plan, active service agreement, consent, contact), NDIS plans and service agreements ending in the next 30 days, performance reviews due, birthdays and work anniversaries in the next 30 days, and new starters still onboarding.",
      inputSchema: z.object({}),
      run: async () => {
        const canWorkforce = can(principal.role, "workforce", "read");
        const canParticipants = can(principal.role, "participants", "read");
        if (!canWorkforce && !canParticipants) return denied("workforce or participant records");
        if (!extra.dashboard || !(await extra.dashboard.ready().catch(() => false))) return json({ error: "Compliance records need the latest database update." });
        const today = new Date().toLocaleDateString("en-CA", { timeZone: TIME_ZONE });
        const insights = buildInsights(await extra.dashboard.snapshot(organisationId), today);
        return json({
          today,
          ...(canWorkforce ? {
            expiringDocuments: insights.expiring.map(({ name, document, expiresOn, expired }) => ({ worker: name, document, expiresOn, expired })),
            workerCompliance: { averagePercent: insights.workerCompliance.average, behind: insights.workerCompliance.people.filter((person) => person.percent < 100).map(({ name, percent, missing, status }) => ({ worker: name, percent, missing, status })) },
            reviewsDue: insights.reviews.map(({ name, dueOn, overdue }) => ({ worker: name, dueOn, overdue })),
            onboarding: insights.onboarding.map(({ name, percent, missing }) => ({ worker: name, percent, stillNeeds: missing })),
          } : {}),
          ...(canParticipants ? {
            participantCompliance: { averagePercent: insights.participantCompliance.average, behind: insights.participantCompliance.people.filter((person) => person.percent < 100).map(({ name, percent, missing }) => ({ participant: name, percent, missing })) },
            plansEnding: insights.plansEnding.map(({ name, what, endsOn }) => ({ participant: name, what, endsOn })),
          } : {}),
          celebrations: insights.celebrations.filter((item) => (item.who === "worker" ? canWorkforce : canParticipants)).map((item) => ({ kind: item.kind, who: item.who, name: item.name, on: item.on, ...("years" in item ? { years: item.years } : {}) })),
        });
      },
    }),
    betaZodTool({
      name: "get_recruitment",
      eager_input_streaming: true,
      description: "Recruitment: each job (id, title, status, location) with how many applicants are at each stage, and, for jobs with criteria set, the applicants ranked by match score with their recommendation and a one-line summary. Pass jobId to look at one job. Contact details are not available.",
      inputSchema: z.object({ jobId: z.string().optional().describe("Only this job. Leave out for every job.") }),
      run: async ({ jobId }) => {
        if (!can(principal.role, "recruitment", "read")) return denied("recruitment");
        const jobs = (await repository.listJobs(organisationId)).filter((job) => !jobId || job.id === jobId);
        const candidates = await repository.listCandidates(organisationId);
        const ready = extra.screening ? await extra.screening.ready().catch(() => false) : false;
        const result = [];
        for (const job of jobs.slice(0, 20)) {
          const mine = candidates.filter((candidate) => candidate.jobId === job.id);
          const stages = Object.fromEntries(["applied", "screening", "interview", "offer", "hired", "rejected", "withdrawn"].map((stage) => [stage, mine.filter((candidate) => candidate.stage === stage).length]));
          const assessments = ready ? await extra.screening!.assessmentsForJob(organisationId, job.id) : [];
          const ranked = assessments.map((assessment) => ({ assessment, candidate: mine.find((candidate) => candidate.id === assessment.candidateId) }))
            .filter((item) => item.candidate && !["rejected", "withdrawn"].includes(item.candidate.stage))
            .sort((a, b) => b.assessment.score - a.assessment.score).slice(0, jobId ? 15 : 5)
            .map(({ assessment, candidate }) => ({ name: `${candidate!.firstName} ${candidate!.lastName}`, stage: candidate!.stage, score: assessment.score, recommendation: assessment.recommendation, summary: assessment.summary.slice(0, 240) }));
          result.push({ jobId: job.id, title: job.title, status: job.status, location: job.location, applicants: mine.length, stages, unscored: mine.length - assessments.length, topMatches: ranked });
        }
        return json({ jobs: result });
      },
    }),
    betaZodTool({
      name: "get_plan_budgets",
      eager_input_streaming: true,
      description: "NDIS plan budgets for active participants' current plans (or one participant's): the plan's dates and total, each budget line (Core, Capacity building, Capital, or one support category) with allocated, invoiced, delivered-but-not-invoiced and booked amounts in AUD, the projected spend at plan end, the day it runs out if early, and a status (over, at_risk, underused, on_track). Use for questions about how much funding is left, who will run out, or who is under-using their plan.",
      inputSchema: z.object({ participantId: z.string().uuid().optional().describe("One participant's id, from get_participants. Leave out for everyone.") }),
      run: async ({ participantId }) => {
        if (!can(principal.role, "participants", "read") && !can(principal.role, "finance", "read")) return denied("plan budgets");
        if (!extra.budgets || !(await extra.budgets.ready())) return json({ error: "Plan budgets are not set up in this workspace yet." });
        const shape = (budget: NonNullable<Awaited<ReturnType<BudgetStore["forParticipant"]>>>) => ({
          participant: budget.participantName, participantId: budget.participantId, plan: { number: budget.planNumber ?? null, startsOn: budget.startsOn, endsOn: budget.endsOn, total: budget.totalBudget, management: budget.management },
          whole: { status: budget.total.status, invoiced: budget.total.spent, notInvoicedYet: budget.total.unbilled, booked: budget.total.committed, remaining: budget.total.remaining, projectedAtEnd: budget.total.projected, runsOutOn: budget.total.runOutOn ?? null },
          lines: budget.lines.map((line) => ({ line: line.label, status: line.status, allocated: line.allocated, invoiced: line.spent, notInvoicedYet: line.unbilled, booked: line.committed, remaining: line.remaining, projectedAtEnd: line.projected, runsOutOn: line.runOutOn ?? null })),
          linesSet: budget.linesSet, notMatchedToALine: budget.outside, shiftsWithoutAPrice: budget.unpriced,
        });
        if (participantId) {
          const budget = await extra.budgets.forParticipant(organisationId, participantId);
          return budget ? json(shape(budget)) : json({ error: "That participant has no plan on file." });
        }
        const all = await extra.budgets.current(organisationId);
        return json({ count: all.length, today: all[0]?.today ?? null, plans: all.map(shape).slice(0, 80) });
      },
    }),
    betaZodTool({
      name: "get_policies",
      eager_input_streaming: true,
      description: "The business's policies and procedures (document control). For people who look after compliance: every document with its reference, kind, NDIS Practice Standards area, owner, status, version in use, next review date and review state (overdue, due_soon, ok), and how many people have acknowledged the version they must read (and how many are overdue), plus who is overdue on one document when documentId is given. For everyone else: the policy library and which documents they still have to read. Use for questions about policy reviews, who has read a policy, or audit readiness.",
      inputSchema: z.object({ documentId: z.string().uuid().optional().describe("One document's id, from an earlier get_policies call, to list who has and has not read it.") }),
      run: async ({ documentId }) => {
        if (!extra.documents || !(await extra.documents.ready())) return json({ error: "Policies and procedures are not set up in this workspace yet." });
        if (!can(principal.role, "compliance", "read")) {
          const mine = await extra.documents.mine(organisationId, principal.id);
          return json({ today: mine.today, documents: mine.items.map((item) => ({ reference: item.reference, title: item.title, kind: item.kind, area: item.area, mustRead: item.mine, state: item.state, dueAt: item.dueAt ?? null, acknowledgedAt: item.acknowledgedAt ?? null })) });
        }
        if (documentId) {
          const document = await extra.documents.get(organisationId, documentId);
          if (!document) return json({ error: "No document with that id." });
          return json({ reference: document.reference, title: document.title, status: document.status, versionInUse: document.current?.versionNo ?? null, nextReviewOn: document.nextReviewOn ?? null, reviewState: document.reviewState, readers: document.readers,
            people: document.people.map((person) => ({ name: person.name, role: person.role, state: person.state, openedAt: person.openedAt ?? null, acknowledgedAt: person.acknowledgedAt ?? null, dueAt: person.dueAt ?? null })).slice(0, 200) });
        }
        const register = await extra.documents.list(organisationId);
        return json({ today: register.today, count: register.items.length, documents: register.items.slice(0, 150).map((item) => ({ id: item.id, reference: item.reference, title: item.title, kind: item.kind, area: item.area, status: item.status, owner: item.ownerName ?? null,
          versionInUse: item.current?.versionNo ?? null, draftWaiting: Boolean(item.draft), nextReviewOn: item.nextReviewOn ?? null, reviewState: item.reviewState, mustRead: item.readers.required, acknowledged: item.readers.acknowledged, overdue: item.readers.overdue, percent: item.readers.percent })) });
      },
    }),
    betaZodTool({
      name: "get_finance_summary",
      eager_input_streaming: true,
      description: "Invoices (participant, payer, service period, amount in AUD, status) and the current pay period's payroll lines (worker, hours, gross, net, status). Use for questions about unpaid claims, draft invoices or payroll awaiting review.",
      inputSchema: z.object({}),
      run: async () => {
        if (!can(principal.role, "finance", "read")) return denied("finance");
        const finance = await repository.getFinanceSnapshot(organisationId);
        return json({ payPeriod: finance.payPeriod ?? null, invoices: finance.invoices.map(({ participant, payer, period, amount, status }) => ({ participant, payer, period, amount, status })), payroll: finance.payroll.map(({ employee, ordinaryHours, overtimeHours, grossPay, netPay, status }) => ({ employee, ordinaryHours, overtimeHours, grossPay, netPay, status })) });
      },
    }),
    betaZodTool({
      name: "propose_assign_worker",
      eager_input_streaming: true,
      description: "Propose assigning a worker to a shift (or replacing the current worker). Records a proposal card for the person to apply; it does not change the roster. Check availability with find_available_workers first.",
      inputSchema: z.object({ shiftId: z.string().uuid(), employeeId: z.string().uuid(), reason: z.string().max(240).describe("One sentence on why this worker suits this shift") }),
      run: async ({ shiftId, employeeId, reason }) => {
        if (!canManageRoster) return denied("roster changes");
        const shifts = await liveShifts();
        const shift = shifts.find((item) => item.id === shiftId);
        const worker = (await repository.listEmployees(organisationId)).find((item) => item.id === employeeId && item.status === "active");
        if (!shift) return json({ error: "No shift with that id in this workspace." });
        if (!worker) return json({ error: "No active worker with that id in this workspace." });
        if (shift.status === "completed" || shift.status === "in_progress") return json({ error: "That shift has started or finished and cannot be reassigned." });
        const clash = shifts.find((item) => item.employeeId === worker.id && item.id !== shift.id && overlaps(item, shift));
        if (clash) return json({ error: `${worker.firstName} already has an overlapping shift: ${describe(clash)}.` });
        const already = proposals.find((item) => item.kind === "assign_worker" && item.shiftId === shiftId);
        if (already) proposals.splice(proposals.indexOf(already), 1);
        // Allowed when the person asked for them, but the card says plainly that they are away or outside their hours.
        const check = roster ? await roster.check(organisationId, worker.id, { id: shift.id, startsAt: shift.startsAt, endsAt: shift.endsAt, participantId: shift.participantId }).catch(() => undefined) : undefined;
        const warning = check && !check.ok ? check.reason : undefined;
        proposals.push({ id: nextId(), kind: "assign_worker", shiftId, employeeId, title: `Assign ${worker.firstName} ${worker.lastName}`, detail: warning ? `${describe(shift)} · Note: ${warning.charAt(0).toLowerCase()}${warning.slice(1)}` : describe(shift), reason });
        return json({ recorded: true, note: "Shown to the person as a proposal. Nothing changes until they apply it.", ...(warning ? { warning: `${worker.firstName}: ${warning}. Tell the person.` } : {}) });
      },
    }),
    betaZodTool({
      name: "propose_publish_shift",
      eager_input_streaming: true,
      description: "Propose publishing a draft shift so the assigned worker can see it. Records a proposal card; it does not change the roster.",
      inputSchema: z.object({ shiftId: z.string().uuid(), reason: z.string().max(240) }),
      run: async ({ shiftId, reason }) => {
        if (!canManageRoster) return denied("roster changes");
        const shift = (await liveShifts()).find((item) => item.id === shiftId);
        if (!shift) return json({ error: "No shift with that id in this workspace." });
        if (shift.status !== "draft") return json({ error: `That shift is already ${shift.status}.` });
        proposals.push({ id: nextId(), kind: "publish_shift", shiftId, title: "Publish draft shift", detail: `${describe(shift)} · ${shift.workerName ?? "no worker yet"}`, reason });
        return json({ recorded: true });
      },
    }),
    betaZodTool({
      name: "propose_create_shift",
      eager_input_streaming: true,
      description: "Propose a new shift for an active participant, optionally with a worker. Records a proposal card; it does not change the roster. Times are ISO 8601 with a UTC offset.",
      inputSchema: z.object({
        participantId: z.string().uuid(), employeeId: z.string().uuid().optional(),
        startsAt: z.string().datetime({ offset: true }), endsAt: z.string().datetime({ offset: true }),
        location: z.string().max(200).default(""), notes: z.string().max(500).default("").describe("Short brief for the worker, e.g. the support type"),
        reason: z.string().max(240),
      }),
      run: async ({ participantId, employeeId, startsAt, endsAt, location, notes, reason }) => {
        if (!canManageRoster) return denied("roster changes");
        if (new Date(endsAt) <= new Date(startsAt)) return json({ error: "The shift must end after it starts." });
        if (hours({ startsAt, endsAt }) > 16) return json({ error: "A single shift cannot be longer than 16 hours." });
        const participant = (await repository.listParticipants(organisationId)).find((item) => item.id === participantId && item.status === "active");
        if (!participant) return json({ error: "No active participant with that id in this workspace." });
        const worker = employeeId ? (await repository.listEmployees(organisationId)).find((item) => item.id === employeeId && item.status === "active") : undefined;
        if (employeeId && !worker) return json({ error: "No active worker with that id in this workspace." });
        if (worker) {
          const clash = (await liveShifts({ from: new Date(new Date(startsAt).getTime() - 2 * 86_400_000), to: new Date(endsAt) })).find((item) => item.employeeId === worker.id && overlaps(item, { startsAt, endsAt }));
          if (clash) return json({ error: `${worker.firstName} already has an overlapping shift: ${describe(clash)}.` });
        }
        proposals.push({ id: nextId(), kind: "create_shift", participantId, ...(worker ? { employeeId: worker.id } : {}), startsAt, endsAt, location, notes, title: `New shift for ${participant.firstName} ${participant.lastName}`, detail: `${when.format(new Date(startsAt))} (${hours({ startsAt, endsAt })}h) · ${worker ? `${worker.firstName} ${worker.lastName}` : "open shift"}`, reason });
        return json({ recorded: true });
      },
    }),
  ];
}

/** True for values copied from `.env.example` and never replaced ("your-key-here", "changeme", "<paste>"…). */
export const looksLikePlaceholder = (value: string) => value.trim().length < 12 || /^(your|change|replace|example|todo|xxx|<|\.\.\.)/i.test(value.trim());

export function assistantConfigured() {
  return process.env.AI_ASSISTANT_ENABLED === "true" && aiCredentialsPresent();
}

/** What Sage is doing while it looks things up, in the person's words (never the tool's name). */
const STEP: Record<string, string> = {
  get_roster: "Looking at the roster…",
  find_available_workers: "Checking who is available…",
  get_team: "Looking at your team…",
  get_participants: "Looking at your participants…",
  get_finance_summary: "Checking invoices and payroll…",
  propose_assign_worker: "Preparing a worker assignment…",
  propose_publish_shift: "Preparing shifts to publish…",
  propose_create_shift: "Preparing a new shift…",
};

/**
 * Progress while Sage works, sent to the browser as it happens:
 *  - `step`     what it is doing now (shown as a status line)
 *  - `text`     the next piece of the answer
 *  - `restart`  the text so far was a lead-in to more lookups, not the answer: clear it
 *  - `proposal` a suggested change, ready for the person to review
 */
export type AssistantEvent =
  | { type: "step"; text: string }
  | { type: "text"; delta: string }
  | { type: "restart" }
  | { type: "proposal"; proposal: AssistantProposal };

export interface AssistantRunOptions { dashboard?: DashboardStore; screening?: ScreeningStore; budgets?: BudgetStore; documents?: DocumentStore; client?: Anthropic; onEvent?: (event: AssistantEvent) => void; signal?: AbortSignal; /** Matching rules (availability, leave, continuity), when there is a database. */ roster?: RosterStore }

let sharedClient: Anthropic | undefined;

export async function runAssistant(repository: Repository, principal: Principal, turns: AssistantTurn[], options: AssistantRunOptions = {}): Promise<AssistantResult> {
  const client = options.client ?? (sharedClient ??= aiClient({ timeout: 120_000 }));
  const emit = options.onEvent ?? (() => {});
  const proposals: AssistantProposal[] = [];
  let announced = 0;
  const announceProposals = () => { while (announced < proposals.length) emit({ type: "proposal", proposal: proposals[announced++]! }); };
  const now = new Intl.DateTimeFormat("en-AU", { dateStyle: "full", timeStyle: "short", timeZone: TIME_ZONE }).format(new Date());
  // Volatile context rides with the latest user turn so the system prompt and tools stay cacheable.
  const messages: Anthropic.Beta.BetaMessageParam[] = turns.map((turn, index) => ({
    role: turn.role,
    content: index === turns.length - 1 && turn.role === "user"
      ? `${turn.content}\n\n<context>Now: ${now} (${TIME_ZONE}). Asked by ${principal.firstName}, ${principal.role.replaceAll("_", " ")} at ${principal.organisation.name}.</context>`
      : turn.content,
  }));

  emit({ type: "step", text: "Reading your question…" });
  // Streamed: each turn's text reaches the browser as it is written, and each lookup is announced as it starts.
  const model = process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;
  const runner = client.beta.messages.toolRunner({
    model,
    max_tokens: 16000,
    max_iterations: 16,
    stream: true,
    output_config: { effort: EFFORT },
    // On the larger models, a safety-classifier decline is retried on a suitable fallback model in the same call.
    // Haiku has no server-side fallback, so the option is only sent when another model is configured.
    ...(model.startsWith("claude-haiku") ? {} : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }),
    cache_control: { type: "ephemeral" },
    system: SYSTEM,
    tools: buildAssistantTools(repository, principal, proposals, options.roster, { dashboard: options.dashboard, screening: options.screening, budgets: options.budgets, documents: options.documents }),
    messages,
  }, { signal: options.signal });

  let message: Anthropic.Beta.BetaMessage | undefined;
  for await (const stream of runner) {
    // The previous turn's tools have run by now: hand over anything they proposed.
    announceProposals();
    let wrote = false;
    stream.on("text", (delta) => { if (delta) { wrote = true; emit({ type: "text", delta }); } });
    stream.on("contentBlock", (block) => { if (block.type === "tool_use") emit({ type: "step", text: STEP[block.name] ?? "Checking your workspace…" }); });
    message = await stream.finalMessage();
    // Text written before a lookup ("Let me check…") is not the answer; the answer is the last turn's text.
    if (message.stop_reason === "tool_use" && wrote) emit({ type: "restart" });
  }
  announceProposals();

  if (!message || message.stop_reason === "refusal") return { reply: "I can’t help with that request. Try rephrasing it, or ask about your roster, team, participants or finance.", proposals: [] };
  const reply = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
  return { reply: reply || (proposals.length ? "I’ve prepared the changes below for you to review." : "I couldn’t produce an answer for that. Please try again."), proposals };
}
