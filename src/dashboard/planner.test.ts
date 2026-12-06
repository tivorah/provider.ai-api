import assert from "node:assert/strict";
import test from "node:test";
import type { LightMyRequestResponse } from "fastify";
import { buildApp } from "../app.js";
import { MemoryRepository } from "../repositories/index.js";
import { buildNotifications } from "../routes/notifications.js";
import { plannerFact, sortTasks, type Task } from "./planner.js";

const secret = "test-secret-that-is-long-enough-1234";
const cookieFrom = (response: LightMyRequestResponse) => response.headers["set-cookie"]?.toString().split(";")[0] ?? "";
const workspace = (email: string, organisationName: string) => ({ organisationName, firstName: "Olive", lastName: "Owner", email, password: "SecurePass123!" });
const task = (id: string, extra: Partial<Task> = {}): Task => ({ id, title: `Task ${id}`, createdByName: "Olive Owner", createdAt: "2026-12-01T00:00:00.000Z", ...extra });

test("tasks: open first, overdue and soonest due at the top, undated after, done last", () => {
  const sorted = sortTasks([
    task("undated"), task("later", { dueOn: "2026-12-20" }), task("done", { dueOn: "2026-12-01", doneAt: "2026-12-06T01:00:00.000Z" }),
    task("overdue", { dueOn: "2026-12-01" }), task("newer-undated", { createdAt: "2026-12-05T00:00:00.000Z" }),
  ]);
  assert.deepEqual(sorted.map((item) => item.id), ["overdue", "later", "newer-undated", "undated", "done"]);
});

test("tasks: a person's facts count their overdue and due-today tasks and the ones others gave them this week", () => {
  const now = new Date("2026-12-06T09:00:00.000Z");
  const fact = plannerFact("me", [
    task("a", { assigneeId: "me", dueOn: "2026-12-01", createdById: "boss", createdByName: "Bea Boss", createdAt: "2026-12-05T00:00:00.000Z" }),
    task("b", { assigneeId: "me", dueOn: "2026-12-06", createdById: "me" }),
    task("c", { assigneeId: "me", createdById: "boss", createdAt: "2026-11-01T00:00:00.000Z" }),
    task("d", { assigneeId: "someone-else", dueOn: "2026-12-01" }),
    task("e", { assigneeId: "me", dueOn: "2026-12-01", doneAt: "2026-12-06T08:00:00.000Z" }),
  ], [
    { id: "ap1", title: "Plan review", kind: "plan_review", startsAt: "2026-12-06T23:00:00.000Z", status: "scheduled", attendeeId: "me", createdByName: "", createdAt: "" },
    { id: "ap2", title: "Done already", kind: "meeting", startsAt: "2026-12-06T01:00:00.000Z", status: "done", attendeeId: "me", createdByName: "", createdAt: "" },
  ], "2026-12-06", now);
  assert.deepEqual([fact.overdue, fact.dueToday], [1, 1]);
  assert.deepEqual(fact.given.map((item) => [item.id, item.by]), [["a", "Bea Boss"]], "an old task and their own don't count as new");
  assert.deepEqual(fact.appointments.map((item) => item.id), ["ap1"]);
});

test("tasks: the notification feed says what was given, what is due and today's appointments", () => {
  const now = new Date("2026-12-06T09:00:00.000Z");
  const items = buildNotifications({ role: "support_worker", shifts: [], planner: {
    day: "2026-12-06", overdue: 2, dueToday: 1,
    given: [{ id: "11111111-aaaa", title: "Call Marisa's GP", by: "Bea Boss", at: "2026-12-06T08:00:00.000Z" }],
    appointments: [{ id: "22222222-bbbb", title: "Plan review with Marisa", startsAt: "2026-12-06T23:00:00.000Z" }],
  } }, now);
  const byTitle = Object.fromEntries(items.map((item) => [item.title, item]));
  assert.equal(byTitle["Bea Boss gave you a task"]?.detail, "Call Marisa's GP");
  assert.equal(byTitle["2 tasks are overdue"]?.severity, "warning");
  assert.equal(byTitle["You have an appointment today"]?.page, "dashboard");
  assert.ok(items.every((item) => item.kind === "tasks"));
  // The due-tasks notice is per day, so tomorrow's is unread again.
  const tomorrow = buildNotifications({ role: "support_worker", shifts: [], planner: { day: "2026-12-07", overdue: 2, dueToday: 1, given: [], appointments: [] } }, now);
  assert.notEqual(tomorrow.find((item) => item.title === "2 tasks are overdue")?.id, byTitle["2 tasks are overdue"]?.id);
});

test("tasks and appointments: managers give them out, workers tick off their own, other businesses see nothing", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("planner@test.local", "Planner Care") });
    assert.equal(owner.statusCode, 201);
    const boss = { cookie: cookieFrom(owner) };
    const organisationId = repository.memberships.at(-1)!.organisationId;
    const ownerId = repository.memberships.at(-1)!.userId;

    // A support worker joins the business.
    const account = await app.providerAuth.api.signUpEmail({ body: { name: "Will Worker", email: "will@planner.test", password: "MemberSecure123!" } });
    repository.users.push({ id: account.user.id, email: "will@planner.test", firstName: "Will", lastName: "Worker", passwordHash: "managed-by-better-auth", isActive: true });
    repository.memberships.push({ organisationId, userId: account.user.id, role: "support_worker" });
    const login = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "will@planner.test", password: "MemberSecure123!" } });
    assert.equal(login.statusCode, 200);
    const worker = { cookie: cookieFrom(login) };
    const workerId = account.user.id;

    // The owner gives Will a task; Will sees it, ticks it off and can undo that.
    const given = await app.inject({ method: "POST", url: "/v1/dashboard/tasks", headers: boss, payload: { title: "Call Marisa's GP", dueOn: "2026-01-01", assigneeId: workerId } });
    assert.equal(given.statusCode, 201);
    assert.equal(given.json().data.assigneeName, "Will Worker");
    const taskId = given.json().data.id as string;
    let view = (await app.inject({ method: "GET", url: "/v1/dashboard", headers: worker })).json().data.planner;
    assert.deepEqual(view.tasks.map((item: Task) => item.title), ["Call Marisa's GP"]);
    assert.deepEqual([view.canPlan, view.people.length], [false, 0], "workers don't get the team list");
    const ticked = await app.inject({ method: "PATCH", url: `/v1/dashboard/tasks/${taskId}`, headers: worker, payload: { done: true } });
    assert.equal(ticked.statusCode, 200);
    assert.ok(ticked.json().data.doneAt);
    assert.equal(ticked.json().data.doneByName, "Will Worker");
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/dashboard/tasks/${taskId}`, headers: worker, payload: { done: false } })).json().data.doneAt, undefined);

    // Will can't rewrite, delete or hand on what he was given, and can't give tasks to others.
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/dashboard/tasks/${taskId}`, headers: worker, payload: { title: "Something easier" } })).statusCode, 403);
    assert.equal((await app.inject({ method: "DELETE", url: `/v1/dashboard/tasks/${taskId}`, headers: worker })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: "/v1/dashboard/tasks", headers: worker, payload: { title: "Do my rostering", assigneeId: ownerId } })).statusCode, 403);
    // His own task needs no assignee: it's his. He can change and delete it.
    const own = await app.inject({ method: "POST", url: "/v1/dashboard/tasks", headers: worker, payload: { title: "Renew first aid" } });
    assert.deepEqual([own.statusCode, own.json().data.assigneeId], [201, workerId]);
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/dashboard/tasks/${own.json().data.id}`, headers: worker, payload: { notes: "Book the Tuesday course" } })).json().data.notes, "Book the Tuesday course");
    assert.equal((await app.inject({ method: "DELETE", url: `/v1/dashboard/tasks/${own.json().data.id}`, headers: worker })).statusCode, 204);

    // Only active members can be given tasks; titles are required.
    assert.equal((await app.inject({ method: "POST", url: "/v1/dashboard/tasks", headers: boss, payload: { title: "x" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/v1/dashboard/tasks", headers: boss, payload: { title: "Ghost task", assigneeId: "00000000-0000-4000-8000-000000000000" } })).statusCode, 400);

    // Appointments: managers book them; the worker going sees his own and can mark it done, not cancel it.
    const startsAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    assert.equal((await app.inject({ method: "POST", url: "/v1/dashboard/appointments", headers: worker, payload: { title: "Plan review", startsAt } })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: "/v1/dashboard/appointments", headers: boss, payload: { title: "Plan review", startsAt, endsAt: startsAt } })).statusCode, 400);
    const booked = await app.inject({ method: "POST", url: "/v1/dashboard/appointments", headers: boss, payload: { title: "Plan review with Marisa", kind: "plan_review", startsAt, location: "12 Harbour St", attendeeId: workerId } });
    assert.equal(booked.statusCode, 201);
    const appointmentId = booked.json().data.id as string;
    await app.inject({ method: "POST", url: "/v1/dashboard/appointments", headers: boss, payload: { title: "Owner-only meeting", startsAt } });
    view = (await app.inject({ method: "GET", url: "/v1/dashboard", headers: worker })).json().data.planner;
    assert.deepEqual(view.appointments.map((item: { title: string }) => item.title), ["Plan review with Marisa"], "workers only see the ones they go to");
    const bossView = (await app.inject({ method: "GET", url: "/v1/dashboard", headers: boss })).json().data.planner;
    assert.equal(bossView.appointments.length, 2);
    assert.deepEqual(bossView.people.map((person: { name: string }) => person.name).sort(), ["Olive Owner", "Will Worker"]);
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/dashboard/appointments/${appointmentId}`, headers: worker, payload: { status: "cancelled" } })).statusCode, 403);
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/dashboard/appointments/${appointmentId}`, headers: worker, payload: { status: "done" } })).json().data.status, "done");

    // Will's notifications mention the task he was given.
    const feed = (await app.inject({ method: "GET", url: "/v1/notifications", headers: worker })).json().data.items as Array<{ title: string; kind: string }>;
    assert.ok(feed.some((item) => item.kind === "tasks" && item.title === "Olive Owner gave you a task"));
    assert.ok(feed.some((item) => item.kind === "tasks" && /overdue/.test(item.title)));

    // Another business can't see or touch any of it.
    const other = { cookie: cookieFrom(await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("other-planner@test.local", "Other Care") })) };
    assert.deepEqual((await app.inject({ method: "GET", url: "/v1/dashboard", headers: other })).json().data.planner.tasks, []);
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/dashboard/tasks/${taskId}`, headers: other, payload: { done: true } })).statusCode, 404);
    assert.equal((await app.inject({ method: "DELETE", url: `/v1/dashboard/appointments/${appointmentId}`, headers: other })).statusCode, 404);
    assert.equal((await app.inject({ method: "POST", url: "/v1/dashboard/tasks", headers: other, payload: { title: "Steal a worker", assigneeId: workerId } })).statusCode, 400);

    // The owner can delete both.
    assert.equal((await app.inject({ method: "DELETE", url: `/v1/dashboard/tasks/${taskId}`, headers: boss })).statusCode, 204);
    assert.equal((await app.inject({ method: "DELETE", url: `/v1/dashboard/appointments/${appointmentId}`, headers: boss })).statusCode, 204);
  } finally { await app.close(); }
});
