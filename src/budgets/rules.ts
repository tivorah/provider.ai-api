/**
 * Plan budgets, worked out from facts: what an NDIS plan allows per support category, what has been invoiced,
 * what has been delivered but not invoiced yet, and what is booked. Pure: no I/O, so the same figures come out of
 * the participant record, the budgets page, the dashboard, notifications, the bot and Sage.
 *
 * NDIS support item numbers start with their support category: 01_011_0107_1_1 is category 01, Assistance with
 * daily life. Categories 01 to 04 are Core, 05 and 06 Capital, 07 to 15 Capacity building. A plan's budget can be
 * split by purpose (Core as one flexible amount) or by category; spending goes to its own category's line first,
 * then to its purpose's line.
 */
export const budgetGroups = ["core", "capacity", "capital"] as const;
export type BudgetGroup = (typeof budgetGroups)[number];
export const budgetCategories = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12", "13", "14", "15"] as const;
export type BudgetCategory = (typeof budgetCategories)[number];
export type BudgetKey = BudgetGroup | BudgetCategory;
export const budgetKeys = [...budgetGroups, ...budgetCategories] as const;

export const groupLabels: Record<BudgetGroup, string> = { core: "Core supports", capacity: "Capacity building", capital: "Capital supports" };
export const categoryLabels: Record<BudgetCategory, string> = {
  "01": "Assistance with daily life", "02": "Transport", "03": "Consumables", "04": "Social, economic and community participation",
  "05": "Assistive technology", "06": "Home modifications and SDA",
  "07": "Support coordination", "08": "Improved living arrangements", "09": "Increased social and community participation", "10": "Finding and keeping a job",
  "11": "Improved relationships", "12": "Improved health and wellbeing", "13": "Improved learning", "14": "Improved life choices", "15": "Improved daily living skills",
};
export const groupOf = (category: BudgetCategory): BudgetGroup => (Number(category) <= 4 ? "core" : Number(category) <= 6 ? "capital" : "capacity");
/** The order purposes appear in an NDIS plan. */
const purposeOrder: BudgetGroup[] = ["core", "capacity", "capital"];
export const isGroup = (key: string): key is BudgetGroup => (budgetGroups as readonly string[]).includes(key);
export const labelOf = (key: BudgetKey) => (isGroup(key) ? groupLabels[key] : `${categoryLabels[key]} (${key})`);

/** The support category an NDIS item number belongs to, or undefined when it does not look like one. */
export function categoryOfItem(code: string | null | undefined): BudgetCategory | undefined {
  const match = /^\s*(\d{2})[_\s-]?\d{3}/.exec(code ?? "") ?? /^\s*(\d{2})\s*$/.exec(code ?? "");
  const prefix = match?.[1];
  return prefix && (budgetCategories as readonly string[]).includes(prefix) ? (prefix as BudgetCategory) : undefined;
}

/** Which of a plan's lines a category's spending counts against: its own category, else its purpose, else none. */
export function lineFor(category: BudgetCategory | undefined, keys: ReadonlySet<string>): BudgetKey | undefined {
  if (!category) return undefined;
  if (keys.has(category)) return category;
  const group = groupOf(category);
  return keys.has(group) ? group : undefined;
}

/** Money against a budget: invoiced, delivered but not yet invoiced, and booked. */
export interface Spend { spent: number; unbilled: number; committed: number }
export type BudgetStatus = "over" | "at_risk" | "underused" | "on_track" | "not_started" | "ended" | "no_budget";
export interface BudgetFigures extends Spend {
  allocated: number;
  /** Invoiced plus delivered. */
  used: number;
  /** Allocated less used. Negative when it is overspent. */
  remaining: number;
  /** Remaining less what is booked. */
  available: number;
  /** Where spending is heading by the plan's end, at the pace so far (or the bookings, if they are more). */
  projected: number;
  /** The day the money runs out at the pace so far, when that is before the plan ends. */
  runOutOn?: string;
  /** Share of the allocation used, 0 to 100 and beyond. */
  usedPercent: number;
  status: BudgetStatus;
}
export interface PlanClock { startsOn: string; endsOn: string; today: string }

const DAY_MS = 86_400_000;
const round = (value: number) => Math.round(value * 100) / 100;
const dayNumber = (iso: string) => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const isoOf = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
/** Spending needs a few weeks before its pace says anything. */
export const PACE_AFTER_DAYS = 21;
/** Under half the expected spend, past the plan's halfway mark: the participant may lose support they are funded for. */
const UNDERUSED_SHARE = 0.5;

/** How far through its dates a plan is. */
export function planClock({ startsOn, endsOn, today }: PlanClock) {
  const total = Math.max(1, dayNumber(endsOn) - dayNumber(startsOn) + 1);
  const elapsed = Math.min(total, Math.max(0, dayNumber(today) - dayNumber(startsOn) + 1));
  return { total, elapsed, left: total - elapsed, state: dayNumber(today) < dayNumber(startsOn) ? "upcoming" as const : dayNumber(today) > dayNumber(endsOn) ? "ended" as const : "current" as const };
}

/** The figures and the verdict for one amount of money over a plan's dates. */
export function budgetFigures(allocated: number, spend: Spend, clock: PlanClock): BudgetFigures {
  const { total, elapsed, left, state } = planClock(clock);
  const used = round(spend.spent + spend.unbilled);
  const remaining = round(allocated - used);
  const available = round(remaining - spend.committed);
  const pace = elapsed >= PACE_AFTER_DAYS ? used / elapsed : 0;
  const projected = round(used + Math.max(spend.committed, pace * left));
  let runOutOn: string | undefined;
  if (state === "current" && pace > 0 && remaining > 0) {
    const day = dayNumber(clock.today) + Math.floor(remaining / pace);
    if (day < dayNumber(clock.endsOn)) runOutOn = isoOf(day);
  }
  const usedPercent = allocated > 0 ? Math.round((used / allocated) * 1000) / 10 : 0;
  const base = { allocated: round(allocated), spent: round(spend.spent), unbilled: round(spend.unbilled), committed: round(spend.committed), used, remaining, available, projected, runOutOn, usedPercent };
  if (allocated <= 0) return { ...base, status: used > 0 || spend.committed > 0 ? "over" : "no_budget" };
  if (state === "upcoming") return { ...base, status: available < 0 ? "over" : "not_started" };
  if (state === "ended") return { ...base, status: remaining < 0 ? "over" : "ended" };
  if (remaining < 0 || available < 0) return { ...base, status: "over" };
  if (projected > allocated || runOutOn) return { ...base, status: "at_risk" };
  if (elapsed >= PACE_AFTER_DAYS && elapsed / total >= 0.5 && used < allocated * (elapsed / total) * UNDERUSED_SHARE) return { ...base, status: "underused" };
  return { ...base, status: "on_track" };
}

/** Spending in one support category (or with no recognisable item number: `category` undefined). */
export interface CategorySpend extends Spend { category?: BudgetCategory }
export interface BudgetLineInput { key: BudgetKey; allocated: number; note?: string }
export interface BudgetLine extends BudgetFigures { key: BudgetKey; label: string; group: BudgetGroup; note?: string }
export interface PlanBudgetFigures {
  lines: BudgetLine[];
  /** The whole plan, against its total budget. */
  total: BudgetFigures;
  /** Spending that matches no line (or has no item number), so it only counts towards the total. */
  outside: Spend & { categories: string[] };
  /** The plan's total less what the lines add up to. */
  unallocated: number;
}

/** Each line's figures, the plan's, and what fell outside the lines. */
export function planBudget(totalBudget: number, lines: BudgetLineInput[], spending: CategorySpend[], clock: PlanClock): PlanBudgetFigures {
  const keys = new Set<string>(lines.map((line) => line.key));
  const byLine = new Map<string, Spend>();
  const outside = { spent: 0, unbilled: 0, committed: 0, categories: new Set<string>() };
  const sum: Spend = { spent: 0, unbilled: 0, committed: 0 };
  for (const item of spending) {
    sum.spent += item.spent; sum.unbilled += item.unbilled; sum.committed += item.committed;
    const key = lineFor(item.category, keys);
    if (!key) { outside.spent += item.spent; outside.unbilled += item.unbilled; outside.committed += item.committed; outside.categories.add(item.category ? labelOf(item.category) : "No NDIS item number"); continue; }
    const into = byLine.get(key) ?? { spent: 0, unbilled: 0, committed: 0 };
    into.spent += item.spent; into.unbilled += item.unbilled; into.committed += item.committed;
    byLine.set(key, into);
  }
  // Core, then Capacity building, then Capital; within each, the purpose's own line before its categories.
  const order = (key: BudgetKey) => (isGroup(key) ? purposeOrder.indexOf(key) * 100 : purposeOrder.indexOf(groupOf(key)) * 100 + Number(key));
  const figured = [...lines].sort((a, b) => order(a.key) - order(b.key)).map((line): BudgetLine => ({
    key: line.key, label: labelOf(line.key), group: isGroup(line.key) ? line.key : groupOf(line.key), note: line.note,
    ...budgetFigures(line.allocated, byLine.get(line.key) ?? { spent: 0, unbilled: 0, committed: 0 }, clock),
  }));
  return {
    lines: figured,
    total: budgetFigures(totalBudget, sum, clock),
    outside: { spent: round(outside.spent), unbilled: round(outside.unbilled), committed: round(outside.committed), categories: [...outside.categories] },
    unallocated: round(totalBudget - lines.reduce((total, line) => total + line.allocated, 0)),
  };
}

/** Worst first: what a person should look at. */
export const statusRank: Record<BudgetStatus, number> = { over: 0, at_risk: 1, underused: 2, on_track: 3, not_started: 4, no_budget: 5, ended: 6 };
/** The line or total that most needs attention. */
export function worstOf(figures: PlanBudgetFigures): BudgetFigures & { label: string } {
  // A line wins a tie with the whole plan: it says where the money is going.
  const candidates = [...figures.lines, { ...figures.total, label: "Whole plan" }];
  return candidates.sort((a, b) => statusRank[a.status] - statusRank[b.status])[0]!;
}
