import assert from "node:assert/strict";
import test from "node:test";
import { buildNotifications } from "../routes/notifications.js";
import { commissionDeadline, formatNumber, INCIDENT_NUMBER } from "./store.js";

test("incidents: numbers read INC-year-0001 and keep growing past four digits", () => {
  assert.equal(formatNumber(2026, 7), "INC-2026-0007");
  assert.equal(formatNumber(2026, 12345), "INC-2026-12345");
  assert.ok(INCIDENT_NUMBER.test("INC-2026-0007") && !INCIDENT_NUMBER.test("INC-26-7") && !INCIDENT_NUMBER.test("inc-2026-0007"));
});

test("incidents: the NDIS Commission deadline is 24 hours, or 5 business days for an unauthorised restrictive practice with nobody hurt", () => {
  const friday = new Date("2026-11-20T01:00:00Z"); // Friday midday in Sydney
  assert.equal(commissionDeadline("serious_injury", friday, true, "Australia/Sydney").toISOString(), "2026-11-21T01:00:00.000Z");
  assert.equal(commissionDeadline("restrictive_practice", friday, true, "Australia/Sydney").toISOString(), "2026-11-21T01:00:00.000Z", "harm makes it 24 hours");
  // Mon, Tue, Wed, Thu, Fri of the next week: the weekend does not count.
  assert.equal(commissionDeadline("restrictive_practice", friday, false, "Australia/Sydney").toISOString(), "2026-11-27T01:00:00.000Z");
});

test("incidents: reviewers see new reports and the Commission clock; a worker is reminded to report what their note mentions", () => {
  const now = new Date("2026-11-22T00:00:00Z");
  const base = { role: "compliance_manager" as const, shifts: [] };
  const reviewer = buildNotifications({ ...base, incidents: { reviewer: true, fresh: { count: 2, latestId: "a", latestNumber: "INC-2026-0009", at: "2026-11-21T23:00:00Z" }, due: [{ id: "b", number: "INC-2026-0008", dueAt: "2026-11-22T04:00:00Z" }] } }, now);
  const clock = reviewer.find((item) => item.id.startsWith("incidents-commission:"));
  assert.ok(clock && clock.severity === "urgent" && clock.title.includes("INC-2026-0008") && clock.detail.includes("4 hours"), JSON.stringify(clock));
  assert.ok(reviewer.find((item) => item.id.startsWith("incidents-new:"))?.title === "2 new incident reports");
  assert.equal(reviewer[0]!.id, clock!.id, "the Commission clock leads the list");
  const overdue = buildNotifications({ ...base, incidents: { reviewer: true, due: [{ id: "b", number: "INC-2026-0008", dueAt: "2026-11-21T20:00:00Z" }] } }, now)[0]!;
  assert.ok(overdue.detail.includes("ago"), overdue.detail);
  const worker = buildNotifications({ role: "support_worker", shifts: [], incidents: { reviewer: false, due: [], unlinked: { count: 1, latestId: "n", at: "2026-11-21T22:00:00Z" } } }, now);
  assert.ok(worker.some((item) => item.page === "incidents" && item.title === "Your shift note says an incident happened"));
});
