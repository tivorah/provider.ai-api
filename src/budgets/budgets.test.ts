import assert from "node:assert/strict";
import test from "node:test";
import { buildNotifications } from "../routes/notifications.js";
import { budgetFigures, categoryOfItem, lineFor, planBudget, planClock, worstOf } from "./rules.js";

// A year-long plan, 100 days in.
const clock = { startsOn: "2026-01-01", endsOn: "2026-12-31", today: "2026-04-10" };
const none = { spent: 0, unbilled: 0, committed: 0 };

test("budgets: the support category comes from the NDIS item number", () => {
  assert.equal(categoryOfItem("01_011_0107_1_1"), "01");
  assert.equal(categoryOfItem("04_104_0125_6_1"), "04");
  assert.equal(categoryOfItem("07_002_0106_8_3"), "07");
  assert.equal(categoryOfItem("15_037_0117_1_3"), "15");
  assert.equal(categoryOfItem("16_001_0001_1_1"), undefined, "there is no category 16");
  assert.equal(categoryOfItem(""), undefined);
  assert.equal(categoryOfItem("Daily living"), undefined);
  assert.equal(categoryOfItem(null), undefined);
});

test("budgets: spending counts against its own category first, then its purpose", () => {
  assert.equal(lineFor("04", new Set(["core", "04"])), "04");
  assert.equal(lineFor("04", new Set(["core"])), "core");
  assert.equal(lineFor("07", new Set(["core"])), undefined, "support coordination is not core");
  assert.equal(lineFor("07", new Set(["capacity"])), "capacity");
  assert.equal(lineFor("05", new Set(["capital"])), "capital");
  assert.equal(lineFor(undefined, new Set(["core"])), undefined);
});

test("budgets: how far through its dates a plan is", () => {
  assert.deepEqual(planClock(clock), { total: 365, elapsed: 100, left: 265, state: "current" });
  assert.equal(planClock({ ...clock, today: "2025-12-01" }).state, "upcoming");
  assert.equal(planClock({ ...clock, today: "2025-12-01" }).elapsed, 0);
  assert.equal(planClock({ ...clock, today: "2027-02-01" }).state, "ended");
  assert.equal(planClock({ ...clock, today: "2027-02-01" }).elapsed, 365);
});

test("budgets: spending at the pace the plan allows is on track", () => {
  // 100/365 of $36,500 is $10,000.
  const figures = budgetFigures(36_500, { spent: 9_000, unbilled: 1_000, committed: 400 }, clock);
  assert.equal(figures.status, "on_track");
  assert.equal(figures.used, 10_000);
  assert.equal(figures.remaining, 26_500);
  assert.equal(figures.available, 26_100);
  assert.equal(figures.projected, 36_500);
  assert.equal(figures.runOutOn, undefined);
});

test("budgets: spending too fast runs out before the plan ends, on a day it names", () => {
  // $200 a day against $36,500 leaves $16,500: 82 more days, to 1 July.
  const figures = budgetFigures(36_500, { spent: 18_000, unbilled: 2_000, committed: 0 }, clock);
  assert.equal(figures.status, "at_risk");
  assert.equal(figures.runOutOn, "2026-07-01");
  assert.equal(figures.projected, 73_000);
});

test("budgets: booked past the money left is over, even before it is spent", () => {
  assert.equal(budgetFigures(10_000, { spent: 4_000, unbilled: 0, committed: 6_500 }, clock).status, "over");
  assert.equal(budgetFigures(10_000, { spent: 10_500, unbilled: 0, committed: 0 }, clock).status, "over");
});

test("budgets: little spent past halfway is underused; early on it is too soon to say", () => {
  const late = { ...clock, today: "2026-08-01" };
  assert.equal(budgetFigures(36_500, { spent: 3_000, unbilled: 0, committed: 0 }, late).status, "underused");
  assert.equal(budgetFigures(36_500, { spent: 3_000, unbilled: 0, committed: 0 }, clock).status, "on_track");
  assert.equal(budgetFigures(36_500, { spent: 300, unbilled: 0, committed: 0 }, { ...clock, today: "2026-01-10" }).runOutOn, undefined, "no pace before three weeks");
});

test("budgets: a plan that has not started or has ended says so", () => {
  assert.equal(budgetFigures(10_000, none, { ...clock, today: "2025-12-15" }).status, "not_started");
  assert.equal(budgetFigures(10_000, { spent: 8_000, unbilled: 0, committed: 0 }, { ...clock, today: "2027-01-15" }).status, "ended");
  assert.equal(budgetFigures(0, none, clock).status, "no_budget");
  assert.equal(budgetFigures(0, { spent: 50, unbilled: 0, committed: 0 }, clock).status, "over");
});

test("budgets: a plan's lines, its total, and what falls outside the lines", () => {
  const result = planBudget(50_000, [{ key: "core", allocated: 30_000 }, { key: "07", allocated: 5_000 }], [
    { category: "01", spent: 6_000, unbilled: 500, committed: 1_000 },
    { category: "04", spent: 1_000, unbilled: 0, committed: 0 },
    { category: "07", spent: 2_000, unbilled: 0, committed: 300 },
    { category: "15", spent: 700, unbilled: 0, committed: 0 },
    { spent: 0, unbilled: 120, committed: 0 },
  ], clock);
  assert.deepEqual(result.lines.map((line) => [line.key, line.used, line.committed]), [["core", 7_500, 1_000], ["07", 2_000, 300]]);
  assert.equal(result.lines[0]!.label, "Core supports");
  assert.equal(result.lines[1]!.label, "Support coordination (07)");
  assert.equal(result.lines[1]!.group, "capacity");
  assert.equal(result.total.used, 10_320);
  assert.equal(result.total.allocated, 50_000);
  assert.deepEqual(result.outside, { spent: 700, unbilled: 120, committed: 0, categories: ["Improved daily living skills (15)", "No NDIS item number"] });
  assert.equal(result.unallocated, 15_000);
  // Support coordination: $2,000 in 100 days runs out before the end; it is the line to look at.
  assert.equal(result.lines[1]!.status, "at_risk");
  assert.equal(worstOf(result).label, "Support coordination (07)");
});

test("budgets: notifications say which plans are booked past their budget, will run out, or are hardly used", () => {
  const items = buildNotifications({ role: "owner", shifts: [], budgets: {
    over: [{ participantId: "11111111-aaaa", name: "Lucas Brown", label: "Core supports" }],
    atRisk: [{ participantId: "22222222-bbbb", name: "Isla Wilson", label: "Support coordination (07)", runOutOn: "2027-01-17" }, { participantId: "33333333-cccc", name: "Ava Lee", label: "Whole plan", runOutOn: "2027-03-01" }],
    underused: [{ participantId: "44444444-dddd", name: "Grace Martin" }],
  } }, new Date("2026-12-09T00:00:00Z")).filter((item) => item.kind === "budgets");
  assert.deepEqual(items.map((item) => item.severity), ["urgent", "warning", "info"]);
  assert.equal(items[0]!.title, "Lucas Brown's plan is booked past its budget");
  assert.equal(items[1]!.title, "2 plans will run out before they end");
  assert.match(items[1]!.detail, /Isla Wilson: Support coordination \(07\) runs out about 17 Jan/);
  assert.ok(items.every((item) => item.page === "budgets"));
  assert.equal(buildNotifications({ role: "owner", shifts: [], budgets: { over: [], atRisk: [], underused: [] } }).filter((item) => item.kind === "budgets").length, 0);
});
