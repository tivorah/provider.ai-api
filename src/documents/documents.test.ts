import assert from "node:assert/strict";
import test from "node:test";
import { buildNotifications } from "../routes/notifications.js";
import { reviewTaskReference, reviewTaskTitle } from "./store.js";
import { acknowledgementVersion, addMonths, completion, csvCell, inAudience, nextReference, readState, reviewState } from "./rules.js";

test("documents: review state on a given day", () => {
  assert.equal(reviewState(undefined, "2026-12-09"), "not_set");
  assert.equal(reviewState("2026-12-08", "2026-12-09"), "overdue");
  assert.equal(reviewState("2026-12-09", "2026-12-09"), "due_soon", "due today is not yet overdue");
  assert.equal(reviewState("2027-01-08", "2026-12-09"), "due_soon", "30 days out");
  assert.equal(reviewState("2027-01-09", "2026-12-09"), "ok");
});

test("documents: months are added to the last day of a short month", () => {
  assert.equal(addMonths("2026-12-09", 12), "2027-12-09");
  assert.equal(addMonths("2027-01-31", 1), "2027-02-28");
  assert.equal(addMonths("2028-01-31", 1), "2028-02-29");
  assert.equal(addMonths("2026-11-30", 3), "2027-02-28");
});

test("documents: who a document is for", () => {
  const worker = { userId: "a", role: "support_worker" as const };
  assert.equal(inAudience({ audience: "everyone", roles: [], userIds: [] }, worker), true);
  assert.equal(inAudience({ audience: "roles", roles: ["support_worker"], userIds: [] }, worker), true);
  assert.equal(inAudience({ audience: "roles", roles: ["finance_officer"], userIds: [] }, worker), false);
  assert.equal(inAudience({ audience: "people", roles: [], userIds: ["a"] }, worker), true);
  assert.equal(inAudience({ audience: "nobody", roles: ["support_worker"], userIds: ["a"] }, worker), false);
});

test("documents: a small correction does not ask everyone to read again", () => {
  const v1 = { id: "1", versionNo: 1, needsAcknowledgement: true, publishedAt: "2026-01-01T00:00:00Z" };
  const v2 = { id: "2", versionNo: 2, needsAcknowledgement: false, publishedAt: "2026-06-01T00:00:00Z" };
  const v3 = { id: "3", versionNo: 3, needsAcknowledgement: true, publishedAt: "2026-12-01T00:00:00Z" };
  assert.equal(acknowledgementVersion([v1, v2])?.versionNo, 1);
  assert.equal(acknowledgementVersion([v2, v1, v3])?.versionNo, 3);
  assert.equal(acknowledgementVersion([{ ...v1, needsAcknowledgement: false }]), undefined);

  const now = new Date("2026-12-09T00:00:00Z");
  // Acknowledged version 1; version 2 was a correction, so they are still up to date.
  assert.equal(readState({ required: acknowledgementVersion([v1, v2]), acknowledgedNos: [1], withinDays: 14, now }).state, "acknowledged");
  // Version 3 asks again: published 8 days ago with 14 days to read it.
  const fresh = readState({ required: v3, acknowledgedNos: [1], withinDays: 14, now });
  assert.equal(fresh.state, "to_read");
  assert.equal(fresh.dueAt, "2026-12-15T00:00:00.000Z");
  assert.equal(readState({ required: v3, acknowledgedNos: [1], withinDays: 7, now }).state, "overdue");
  assert.equal(readState({ required: undefined, acknowledgedNos: [], withinDays: 7, now }).state, "not_needed");
});

test("documents: completion, references and safe CSV cells", () => {
  assert.equal(completion(0, 0), 100);
  assert.equal(completion(2, 3), 66);
  assert.equal(nextReference("policy", ["POL-001", "POL-009", "PRO-004", "pol-010x"]), "POL-010");
  assert.equal(nextReference("procedure", []), "PRO-001");
  assert.equal(csvCell("=SUM(A1)"), "'=SUM(A1)");
  assert.equal(csvCell('Said "hi", then left'), '"Said ""hi"", then left"');
  assert.equal(csvCell(undefined), "");
});

test("documents: review tasks can be found again by reference", () => {
  const title = reviewTaskTitle("POL-004", "Incident management");
  assert.equal(title, "Document review: POL-004 Incident management");
  assert.equal(reviewTaskReference(title), "POL-004");
  assert.equal(reviewTaskReference("Plan budget: Ava"), undefined);
});

test("documents: notifications for a reader and for a compliance manager", () => {
  const now = new Date("2026-12-09T00:00:00Z");
  const reader = buildNotifications({ role: "support_worker", shifts: [], documents: { today: "2026-12-09", mine: { toRead: 2, overdue: 1, firstDueAt: "2026-12-01T00:00:00Z", latestId: "a,b" }, reviews: [], unread: [] } }, now);
  const mine = reader.find((item) => item.kind === "documents");
  assert.equal(mine?.severity, "warning");
  assert.equal(mine?.title, "1 policy you need to read is overdue");
  assert.equal(mine?.page, "documents");

  const manager = buildNotifications({ role: "compliance_manager", shifts: [], documents: {
    today: "2026-12-09", mine: { toRead: 0, overdue: 0 },
    reviews: [{ id: "11111111-aaaa", reference: "POL-001", title: "Code of conduct", nextReviewOn: "2026-12-01", overdue: true }, { id: "22222222-bbbb", reference: "PRO-002", title: "Medication", nextReviewOn: "2026-12-20", overdue: false }],
    unread: [{ id: "33333333-cccc", reference: "POL-003", title: "Privacy", overdue: 4 }],
  } }, now).filter((item) => item.kind === "documents");
  assert.equal(manager.length, 2);
  assert.equal(manager[0]?.title, "POL-001 Code of conduct is overdue for review");
  assert.equal(manager[1]?.title, "4 people have not read POL-003 in time");
});

test("documents: Dot adds review tasks, emails people once a week, and hands over after three reminders", async () => {
  const { runBot } = await import("../bots/run.js");
  const day = 86_400_000;
  const at = (days: number) => new Date(Date.now() + days * day).toISOString();
  const doc = (id: string, state: "overdue" | "to_read", dueAt: string) => ({ id, versionId: `00000000-0000-0000-0000-00000000000${id}`, reference: `POL-00${id}`, title: `Policy ${id}`, state, dueAt });
  const tasks: Array<{ title: string; assigneeId?: string }> = [];
  const sent: Array<{ to: string[]; subject: string }> = [];
  const recorded: string[] = [];
  const documents = {
    ready: async () => true,
    watch: async () => ({
      today: "2026-12-09",
      reviews: [{ id: "r1", reference: "POL-001", title: "Code of conduct", nextReviewOn: "2026-12-20", state: "due_soon" as const, ownerId: "owner-1", ownerName: "Sophia Nguyen" }],
      readers: [
        { userId: "a", name: "Ava W", firstName: "Ava", email: "ava@example.com", documents: [doc("1", "overdue", at(-2))] },
        { userId: "b", name: "Ben K", firstName: "Ben", email: "ben@example.com", documents: [doc("1", "overdue", at(-9))] },
        { userId: "c", name: "Cat L", firstName: "Cat", email: "cat@example.com", documents: [doc("1", "overdue", at(-3))] },
        { userId: "d", name: "Dan M", firstName: "Dan", email: "dan@example.com", documents: [doc("2", "to_read", at(10))] },
      ],
    }),
    openReviewTasks: async () => new Map(),
    addTask: async (_organisationId: string, input: { title: string; assigneeId?: string }) => { tasks.push(input); return "t1"; },
  };
  const history: Record<string, { count: number; lastAt: string }> = { b: { count: 3, lastAt: at(-7) }, c: { count: 1, lastAt: at(-2) } };
  const bots = {
    organisation: async () => ({ name: "Harbour Care", timeZone: "Australia/Sydney", contactEmail: undefined }),
    actions: async (_organisationId: string, _kind: string, ids: string[]) => new Map(ids.filter((id) => history[id]).map((id) => [id, history[id]!])),
    recordAction: async (_organisationId: string, kind: string, subject: string) => { recorded.push(`${kind}:${subject}`); },
  };
  const bot = { id: "bot", organisationId: "org", kind: "policy_watch", name: "Dot", persona: "pear:blue", prompt: "", schedule: "weekly", runHour: 9, mode: "act", enabled: true, notify: "attention", answerHours: 12, events: [], createdBy: "manager-1" };
  const result = await runBot({ documents, bots, send: async (message: { to: string[]; subject: string }) => { sent.push(message); return { status: "sent", count: 1 }; }, emailReady: true } as never, bot as never);
  assert.equal(result.status, "ok");
  assert.deepEqual(tasks.map((task) => [task.title, task.assigneeId]), [["Document review: POL-001 Code of conduct", "owner-1"]], "the review goes to the document's owner");
  assert.deepEqual(sent.map((message) => message.to[0]), ["ava@example.com"], "only Ava: Ben has had three, Cat was reminded two days ago, Dan is not due for ten days");
  assert.match(sent[0]!.subject, /waiting for you to read/);
  assert.deepEqual(recorded, ["policy_reminder:00000000-0000-0000-0000-000000000001:a"]);
  const handOver = result.findings.find((finding) => finding.title === "Still not read after 3 reminders");
  assert.match(handOver?.detail ?? "", /Ben K \(POL-001\)/);
});
