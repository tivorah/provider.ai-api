import assert from "node:assert/strict";
import { test } from "node:test";
import type { LightMyRequestResponse } from "fastify";
import { buildApp } from "./app.js";
import { MemoryRepository } from "./repositories/index.js";
import { randomUUID } from "node:crypto";
import { createDatabaseClient, isDatabaseUnavailable } from "./db/connection.js";
import { can } from "./auth/permissions.js";

const workspace = (email: string, organisationName: string) => ({ organisationName, firstName: "Test", lastName: "Owner", email, password: "SecurePass123!" });
const cookieFrom = (response: LightMyRequestResponse) => response.headers["set-cookie"]?.toString().split(";")[0] ?? "";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** An ISO time `days` from today at a fixed UTC hour, so roster tests never drift out of the default shift window. */
const at = (days: number, hour: number, minute = 0) => { const date = new Date(Date.now() + days * DAY); date.setUTCHours(hour, minute, 0, 0); return date.toISOString(); };
const fromNow = (ms: number) => new Date(Date.now() + ms).toISOString();
const secret = "test-secret-that-is-long-enough-1234";
/** Signs a second person into an existing organisation with the given role (what accepting an invitation will do). */
async function addMember(app: ReturnType<typeof buildApp>, repository: MemoryRepository, organisationId: string, email: string, role: MemoryRepository["memberships"][number]["role"]) {
  const account = await app.providerAuth.api.signUpEmail({ body: { name: "Team Member", email, password: "MemberSecure123!" } });
  repository.users.push({ id: account.user.id, email, firstName: "Team", lastName: "Member", passwordHash: "managed-by-better-auth", isActive: true });
  repository.memberships.push({ organisationId, userId: account.user.id, role });
  const login = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email, password: "MemberSecure123!" } });
  assert.equal(login.statusCode, 200);
  return { cookie: cookieFrom(login) };
}

test("health endpoint responds", async () => {
  const app = buildApp({ repository: new MemoryRepository(), authSecret: "test-secret-that-is-long-enough-1234" });
  const response = await app.inject({ method: "GET", url: "/health" });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().status, "ok");
  await app.close();
});

test("workspace registration creates an authenticated owner", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234" });
  const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("owner@harbour.test", "Harbour Care") });
  assert.equal(registration.statusCode, 201);
  const me = await app.inject({ method: "GET", url: "/v1/auth/me", headers: { cookie: cookieFrom(registration) } });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().data.role, "owner");
  assert.equal(repository.audits[0]?.action, "workspace.created");
  const logout = await app.inject({ method: "POST", url: "/v1/auth/logout", headers: { cookie: cookieFrom(registration), origin: "http://localhost:5173" } });
  assert.equal(logout.statusCode, 204);
  const revoked = await app.inject({ method: "GET", url: "/v1/auth/me", headers: { cookie: cookieFrom(registration) } });
  assert.equal(revoked.statusCode, 401);
  await app.close();
});

test("failed workspace creation removes the new Better Auth identity so registration can be retried", async () => {
  const repository = new MemoryRepository();
  const originalRegister = repository.registerWorkspace.bind(repository);
  let failOnce = true;
  repository.registerWorkspace = async (input) => {
    if (failOnce) { failOnce = false; throw new Error("WORKSPACE_WRITE_FAILED"); }
    return originalRegister(input);
  };
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234", logger: false });
  try {
    const input = workspace("retry@test.local", "Retry Supports");
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/register", payload: input })).statusCode, 500);
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/register", payload: input })).statusCode, 201);
  } finally { await app.close(); }
});

test("recruitment records are isolated between organisations", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234" });
  const alpha = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("alpha@test.local", "Alpha Supports") });
  const beta = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("beta@test.local", "Beta Supports") });
  const alphaCookie = cookieFrom(alpha); const betaCookie = cookieFrom(beta);
  const created = await app.inject({ method: "POST", url: "/v1/candidates", headers: { cookie: alphaCookie }, payload: { firstName: "Mia", lastName: "Thompson", email: "mia@example.test", location: "Parramatta, NSW", score: 94, source: "direct" } });
  assert.equal(created.statusCode, 201);
  const alphaList = await app.inject({ method: "GET", url: "/v1/candidates", headers: { cookie: alphaCookie } });
  const betaList = await app.inject({ method: "GET", url: "/v1/candidates", headers: { cookie: betaCookie } });
  assert.equal(alphaList.json().data.length, 1);
  assert.equal(betaList.json().data.length, 0);
  const crossTenantMove = await app.inject({ method: "PATCH", url: `/v1/candidates/${created.json().data.id}/stage`, headers: { cookie: betaCookie }, payload: { stage: "offer" } });
  assert.equal(crossTenantMove.statusCode, 404);
  await app.close();
});

test("candidate can be converted to an onboarding employee once", async () => {
  const app = buildApp({ repository: new MemoryRepository(), authSecret: "test-secret-that-is-long-enough-1234" });
  const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("people@test.local", "People Supports") });
  const cookie = cookieFrom(registration);
  const candidate = await app.inject({ method: "POST", url: "/v1/candidates", headers: { cookie }, payload: { firstName: "Amara", lastName: "Okafor", email: "amara@example.test", location: "Liverpool, NSW", score: 91, source: "referral" } });
  const converted = await app.inject({ method: "POST", url: `/v1/candidates/${candidate.json().data.id}/convert`, headers: { cookie } });
  assert.equal(converted.statusCode, 201);
  assert.equal(converted.json().data.employee.status, "onboarding");
  const repeated = await app.inject({ method: "POST", url: `/v1/candidates/${candidate.json().data.id}/convert`, headers: { cookie } });
  assert.equal(repeated.statusCode, 409);
  await app.close();
});

test("participant records are validated, audited and isolated between organisations", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234" });
  const alpha = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("participant-alpha@test.local", "Participant Alpha") });
  const beta = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("participant-beta@test.local", "Participant Beta") });
  const created = await app.inject({ method: "POST", url: "/v1/participants", headers: { cookie: cookieFrom(alpha) }, payload: { firstName: "Ethan", lastName: "Carter", preferredName: "Ethan", ndisNumber: "430112233", status: "active", criticalAlerts: ["Epilepsy support plan"] } });
  assert.equal(created.statusCode, 201);
  const id = created.json().data.id;
  const ownRecord = await app.inject({ method: "GET", url: `/v1/participants/${id}`, headers: { cookie: cookieFrom(alpha) } });
  const crossTenantRecord = await app.inject({ method: "GET", url: `/v1/participants/${id}`, headers: { cookie: cookieFrom(beta) } });
  assert.equal(ownRecord.statusCode, 200);
  assert.equal(crossTenantRecord.statusCode, 404);
  assert.equal(repository.audits.some((event) => event.action === "participant.created" && event.entityId === id), true);
  assert.equal(repository.audits.some((event) => event.action === "participant.viewed" && event.entityId === id), true);
  await app.close();
});

test("Xero connection exposes safe status and fails closed when deployment credentials are absent", async () => {
  const app = buildApp({ repository: new MemoryRepository(), authSecret: "test-secret-that-is-long-enough-1234" });
  const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("xero-owner@test.local", "Xero Supports") });
  const cookie = cookieFrom(registration);
  const status = await app.inject({ method: "GET", url: "/v1/integrations/xero/status", headers: { cookie } });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json().data.status, "disconnected");
  const authorize = await app.inject({ method: "POST", url: "/v1/integrations/xero/authorize", headers: { cookie } });
  assert.equal(authorize.statusCode, 503);
  assert.equal(authorize.json().error.code, "XERO_NOT_CONFIGURED");
  await app.close();
});

test("finance permissions are enforced by the API role membership", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234" });
  const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("worker@test.local", "Worker Supports") });
  repository.memberships[0]!.role = "support_worker";
  const finance = await app.inject({ method: "GET", url: "/v1/finance", headers: { cookie: cookieFrom(registration) } });
  assert.equal(finance.statusCode, 403);
  assert.equal(finance.json().error.code, "FORBIDDEN");
  await app.close();
});

test("dashboard requires authentication and reports tenant roster data", async () => {
  const app = buildApp({ repository: new MemoryRepository(), authSecret: "test-secret-that-is-long-enough-1234" });
  try {
    const anonymous = await app.inject({ method: "GET", url: "/v1/dashboard" });
    assert.equal(anonymous.statusCode, 401);
    const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("overview@example.test", "Overview Test") });
    const response = await app.inject({ method: "GET", url: "/v1/dashboard", headers: { cookie: cookieFrom(registration) } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().data.widgets[0].id, "today-shifts");
    assert.deepEqual(response.json().data.roster, []);
    assert.deepEqual(response.json().data.attention, []);
    assert.match(response.json().data.summary, /0 shifts scheduled today/);
  } finally {
    await app.close();
  }
});

test("assigned worker can complete a published shift once with a reviewed note", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234", logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("roster-owner@test.local", "Roster Test") });
    const ownerCookie = cookieFrom(owner);
    const organisationId = owner.json().data.organisation.id;
    const workerEmail = "shift-worker@test.local";
    const workerAuth = await app.providerAuth.api.signUpEmail({ body: { name: "Ava Worker", email: workerEmail, password: "WorkerSecure123!" } });
    const workerId = workerAuth.user.id;
    repository.users.push({ id: workerId, email: workerEmail, firstName: "Ava", lastName: "Worker", passwordHash: "managed-by-better-auth", isActive: true });
    repository.memberships.push({ organisationId, userId: workerId, role: "support_worker" });
    const employeeId = randomUUID();
    repository.employees.push({ id: employeeId, organisationId, firstName: "Ava", lastName: "Worker", email: workerEmail, jobTitle: "Support Worker", employmentType: "casual", status: "active", createdAt: new Date().toISOString() });
    const participant = await app.inject({ method: "POST", url: "/v1/participants", headers: { cookie: ownerCookie }, payload: { firstName: "Grace", lastName: "Martin", status: "active" } });
    const startsAt = new Date(Date.now() - 10 * 60_000).toISOString();
    const endsAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const shift = await app.inject({ method: "POST", url: "/v1/shifts", headers: { cookie: ownerCookie }, payload: { participantId: participant.json().data.id, employeeId, startsAt, endsAt, status: "published" } });
    assert.equal(shift.statusCode, 201);
    const shiftId = shift.json().data.id;
    const mobile = await app.inject({ method: "POST", url: "/v1/auth/mobile-login", payload: { email: workerEmail, password: "WorkerSecure123!" } });
    assert.equal(mobile.statusCode, 200);
    const bearer = { authorization: `Bearer ${mobile.json().data.token}` };
    const roster = await app.inject({ method: "GET", url: "/v1/shifts", headers: bearer });
    assert.equal(roster.json().data.length, 1);
    const denied = await app.inject({ method: "GET", url: `/v1/participants/${participant.json().data.id}`, headers: bearer });
    assert.equal(denied.statusCode, 403);
    const inProgress = await app.inject({ method: "POST", url: `/v1/shifts/${shiftId}/clock-in`, headers: bearer });
    assert.equal(inProgress.statusCode, 200);
    assert.equal(inProgress.json().data.status, "in_progress");
    const missingNote = await app.inject({ method: "POST", url: `/v1/shifts/${shiftId}/clock-out`, headers: bearer });
    assert.equal(missingNote.statusCode, 400);
    const completed = await app.inject({ method: "POST", url: `/v1/shifts/${shiftId}/clock-out`, headers: bearer, payload: { completionNote: "Supported community access and confirmed next visit.", noteSource: "manual" } });
    assert.equal(completed.statusCode, 200);
    assert.equal(completed.json().data.status, "completed");
    const duplicate = await app.inject({ method: "POST", url: `/v1/shifts/${shiftId}/clock-out`, headers: bearer, payload: { completionNote: "Supported community access and confirmed next visit." } });
    assert.equal(duplicate.statusCode, 409);
    assert.ok(repository.audits.some((event) => event.action === "shift.clock-out" && event.entityId === shiftId));
    const loggedOut = await app.inject({ method: "POST", url: "/v1/auth/logout", headers: bearer });
    assert.equal(loggedOut.statusCode, 204);
    assert.equal((await app.inject({ method: "GET", url: "/v1/auth/me", headers: bearer })).statusCode, 401);
  } finally { await app.close(); }
});

test("the phone app signs in every role; each sees only what the role allows, and mine=true narrows the roster", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234", logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("phone-owner@test.local", "Phone Test") });
    const ownerCookie = { cookie: cookieFrom(owner) };
    const organisationId = owner.json().data.organisation.id;
    const workerEmail = "phone-worker@test.local";
    const workerAuth = await app.providerAuth.api.signUpEmail({ body: { name: "Ava Worker", email: workerEmail, password: "WorkerSecure123!" } });
    repository.users.push({ id: workerAuth.user.id, email: workerEmail, firstName: "Ava", lastName: "Worker", passwordHash: "managed-by-better-auth", isActive: true });
    repository.memberships.push({ organisationId, userId: workerAuth.user.id, role: "support_worker" });
    const employeeId = randomUUID();
    repository.employees.push({ id: employeeId, organisationId, firstName: "Ava", lastName: "Worker", email: workerEmail, phone: "0400 000 000", jobTitle: "Support Worker", employmentType: "casual", status: "active", createdAt: new Date().toISOString() });
    const participant = await app.inject({ method: "POST", url: "/v1/participants", headers: ownerCookie, payload: { firstName: "Grace", lastName: "Martin", status: "active" } });
    const startsAt = new Date(Date.now() + 2 * HOUR).toISOString();
    const endsAt = new Date(Date.now() + 4 * HOUR).toISOString();
    for (const assigned of [employeeId, undefined]) {
      const shift = await app.inject({ method: "POST", url: "/v1/shifts", headers: ownerCookie, payload: { participantId: participant.json().data.id, ...(assigned ? { employeeId: assigned } : {}), startsAt, endsAt, status: "published" } });
      assert.equal(shift.statusCode, 201);
    }

    // An owner is no longer turned away from the phone app.
    const ownerPhone = await app.inject({ method: "POST", url: "/v1/auth/mobile-login", payload: { email: "phone-owner@test.local", password: "SecurePass123!" } });
    assert.equal(ownerPhone.statusCode, 200);
    assert.equal(ownerPhone.json().data.user.role, "owner");
    const ownerBearer = { authorization: `Bearer ${ownerPhone.json().data.token}` };
    assert.equal((await app.inject({ method: "GET", url: "/v1/shifts", headers: ownerBearer })).json().data.length, 2);
    assert.equal((await app.inject({ method: "GET", url: "/v1/shifts?mine=true", headers: ownerBearer })).json().data.length, 0);
    assert.equal((await app.inject({ method: "GET", url: "/v1/employees", headers: ownerBearer })).json().data[0].phone, "0400 000 000");
    assert.equal((await app.inject({ method: "GET", url: "/v1/notifications", headers: ownerBearer })).statusCode, 200);

    // The worker still sees only their own shift, with or without mine=true, and none of the manager tools.
    const workerPhone = await app.inject({ method: "POST", url: "/v1/auth/mobile-login", payload: { email: workerEmail, password: "WorkerSecure123!" } });
    const workerBearer = { authorization: `Bearer ${workerPhone.json().data.token}` };
    assert.equal((await app.inject({ method: "GET", url: "/v1/shifts", headers: workerBearer })).json().data.length, 1);
    assert.equal((await app.inject({ method: "GET", url: "/v1/shifts?mine=false", headers: workerBearer })).json().data.length, 1);
    assert.equal((await app.inject({ method: "GET", url: "/v1/employees", headers: workerBearer })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: "/v1/participants", headers: workerBearer })).statusCode, 403);
    assert.notEqual((await app.inject({ method: "GET", url: "/v1/finance/claims", headers: workerBearer })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: "/v1/finance/timesheets/approval", headers: workerBearer, payload: { shiftIds: [randomUUID()], approved: true } })).statusCode, 403);
    const open = (await app.inject({ method: "GET", url: "/v1/shifts", headers: ownerBearer })).json().data.find((shift: { employeeId?: string }) => !shift.employeeId);
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/shifts/${open.id}`, headers: workerBearer, payload: { employeeId } })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: `/v1/shifts/${open.id}/offers`, headers: workerBearer, payload: { employeeId } })).statusCode, 403);
  } finally { await app.close(); }
});

test("managers can move, resize and reassign a shift within their own workspace", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234", logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("update-owner@test.local", "Update Test") });
    const cookie = { cookie: cookieFrom(owner) };
    const organisationId = owner.json().data.organisation.id;
    const employeeId = randomUUID();
    repository.employees.push({ id: employeeId, organisationId, firstName: "Jack", lastName: "Harris", email: "jack@test.local", jobTitle: "Support Worker", employmentType: "casual", status: "active", createdAt: new Date().toISOString() });
    const participant = await app.inject({ method: "POST", url: "/v1/participants", headers: cookie, payload: { firstName: "Isla", lastName: "Wilson", status: "active" } });
    const created = await app.inject({ method: "POST", url: "/v1/shifts", headers: cookie, payload: { participantId: participant.json().data.id, startsAt: at(10, 9), endsAt: at(10, 12), status: "draft" } });
    const shiftId = created.json().data.id;
    const [movedStart, movedEnd] = [at(11, 10), at(11, 14, 30)];

    const moved = await app.inject({ method: "PATCH", url: `/v1/shifts/${shiftId}`, headers: cookie, payload: { startsAt: movedStart, endsAt: movedEnd, employeeId, status: "published", location: "Library" } });
    assert.equal(moved.statusCode, 200);
    assert.equal(moved.json().data.startsAt, movedStart);
    assert.equal(moved.json().data.endsAt, movedEnd);
    assert.equal(moved.json().data.workerName, "Jack Harris");
    assert.equal(moved.json().data.status, "published");
    assert.equal(moved.json().data.location, "Library");
    assert.ok(repository.audits.some((event) => event.action === "shift.updated" && event.entityId === shiftId));

    const unassigned = await app.inject({ method: "PATCH", url: `/v1/shifts/${shiftId}`, headers: cookie, payload: { employeeId: null } });
    assert.equal(unassigned.statusCode, 200);
    assert.equal(unassigned.json().data.employeeId, undefined);
    assert.equal(unassigned.json().data.startsAt, movedStart);

    const backwards = await app.inject({ method: "PATCH", url: `/v1/shifts/${shiftId}`, headers: cookie, payload: { startsAt: movedStart, endsAt: at(11, 9) } });
    assert.equal(backwards.statusCode, 400);
    const halfPair = await app.inject({ method: "PATCH", url: `/v1/shifts/${shiftId}`, headers: cookie, payload: { startsAt: movedStart } });
    assert.equal(halfPair.statusCode, 400);
    const unknownWorker = await app.inject({ method: "PATCH", url: `/v1/shifts/${shiftId}`, headers: cookie, payload: { employeeId: randomUUID() } });
    assert.equal(unknownWorker.statusCode, 404);

    const other = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("other-owner@test.local", "Other Org") });
    const foreign = await app.inject({ method: "PATCH", url: `/v1/shifts/${shiftId}`, headers: { cookie: cookieFrom(other) }, payload: { notes: "not mine" } });
    assert.equal(foreign.statusCode, 404);

    repository.shifts.find((shift) => shift.id === shiftId)!.status = "completed";
    const locked = await app.inject({ method: "PATCH", url: `/v1/shifts/${shiftId}`, headers: cookie, payload: { notes: "too late" } });
    assert.equal(locked.statusCode, 409);
  } finally { await app.close(); }
});

test("cookie mutations reject a foreign origin and login rate limit is enforced", async () => {
  const app = buildApp({ repository: new MemoryRepository(), authSecret: "test-secret-that-is-long-enough-1234", logger: false });
  try {
    const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("security@test.local", "Security Test") });
    const denied = await app.inject({ method: "POST", url: "/v1/shifts", headers: { cookie: cookieFrom(registration), origin: "https://other.example" }, payload: {} });
    assert.equal(denied.statusCode, 403);
    assert.equal(denied.json().error.code, "ORIGIN_FORBIDDEN");
    const attempts = await Promise.all(Array.from({ length: 11 }, () => app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "missing@test.local", password: "wrong" } })));
    assert.ok(attempts.some((response) => response.statusCode === 429));
  } finally { await app.close(); }
});

test("remote database connections require TLS and production certificate verification", async () => {
  const priorCa = process.env.DATABASE_CA_CERT;
  const priorNodeEnv = process.env.NODE_ENV;
  delete process.env.DATABASE_CA_CERT;
  try {
    process.env.NODE_ENV = "development";
    assert.throws(() => createDatabaseClient("postgres://user:pass@db.example.test/provider?sslmode=no-verify"), /must use TLS/);
    assert.throws(() => createDatabaseClient("postgres://user:pass@db.example.test/provider"), /CA certificate/);
    const stagingClient = createDatabaseClient("postgres://user:pass@db.example.test/provider?sslmode=require");
    await stagingClient.end();
    process.env.NODE_ENV = "production";
    assert.throws(() => createDatabaseClient("postgres://user:pass@db.example.test/provider?sslmode=require"), /CA certificate/);
  } finally {
    if (priorCa === undefined) delete process.env.DATABASE_CA_CERT; else process.env.DATABASE_CA_CERT = priorCa;
    if (priorNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = priorNodeEnv;
  }
});

test("Better Auth access control keeps worker actions and auditor sync separate", () => {
  assert.equal(can("support_worker", "roster", "perform"), true);
  assert.equal(can("support_worker", "participants", "read"), false);
  assert.equal(can("auditor", "integrations", "sync"), false);
  assert.equal(can("owner", "roster", "perform"), false);
  assert.equal(can("roster_coordinator", "roster", "manage"), true);
});

test("assistant is off without configuration, and its tools propose roster changes without writing", async () => {
  const { buildAssistantTools } = await import("./ai/assistant.js");
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234", logger: false });
  const previous = { enabled: process.env.AI_ASSISTANT_ENABLED, key: process.env.ANTHROPIC_API_KEY, token: process.env.ANTHROPIC_AUTH_TOKEN };
  delete process.env.AI_ASSISTANT_ENABLED; delete process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_AUTH_TOKEN;
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("assistant-owner@test.local", "Assistant Test") });
    const cookie = { cookie: cookieFrom(owner) };
    const principal = owner.json().data;
    const organisationId = principal.organisation.id;

    assert.equal((await app.inject({ method: "GET", url: "/v1/assistant/status" })).statusCode, 401);
    assert.equal((await app.inject({ method: "GET", url: "/v1/assistant/status", headers: cookie })).json().data.enabled, false);
    const off = await app.inject({ method: "POST", url: "/v1/assistant", headers: cookie, payload: { messages: [{ role: "user", content: "Fill my open shifts" }] } });
    assert.equal(off.statusCode, 503);
    assert.equal(off.json().error.code, "AI_NOT_CONFIGURED");

    const [busy, free] = [randomUUID(), randomUUID()];
    repository.employees.push({ id: busy, organisationId, firstName: "Jack", lastName: "Harris", email: "jack@assistant.test", jobTitle: "Support Worker", employmentType: "casual", status: "active", createdAt: new Date().toISOString() });
    repository.employees.push({ id: free, organisationId, firstName: "Ava", lastName: "Williams", email: "ava@assistant.test", jobTitle: "Support Worker", employmentType: "casual", status: "active", createdAt: new Date().toISOString() });
    const participant = await app.inject({ method: "POST", url: "/v1/participants", headers: cookie, payload: { firstName: "Isla", lastName: "Wilson", status: "active" } });
    const participantId = participant.json().data.id;
    const open = await app.inject({ method: "POST", url: "/v1/shifts", headers: cookie, payload: { participantId, startsAt: at(10, 9), endsAt: at(10, 12), status: "published" } });
    await app.inject({ method: "POST", url: "/v1/shifts", headers: cookie, payload: { participantId, employeeId: busy, startsAt: at(10, 10), endsAt: at(10, 13), status: "published" } });
    const shiftId = open.json().data.id;

    const proposals: Parameters<typeof buildAssistantTools>[2] = [];
    const tools = Object.fromEntries(buildAssistantTools(repository, principal, proposals).map((tool) => [tool.name, tool]));
    const call = async (name: string, input: unknown) => JSON.parse(String(await (tools[name] as unknown as { run: (input: unknown) => Promise<string> }).run(input)));

    const available = await call("find_available_workers", { shiftId });
    assert.deepEqual(available.available.map((worker: { employeeId: string }) => worker.employeeId), [free]);
    assert.match((await call("propose_assign_worker", { shiftId, employeeId: busy, reason: "test" })).error, /overlapping shift/);
    assert.equal((await call("propose_assign_worker", { shiftId, employeeId: free, reason: "Free that morning" })).recorded, true);
    assert.equal(proposals.length, 1);
    assert.equal(proposals[0]?.kind, "assign_worker");
    // Proposing never writes: the shift is still open.
    const roster = await app.inject({ method: "GET", url: "/v1/shifts", headers: cookie });
    assert.equal(roster.json().data.find((shift: { id: string }) => shift.id === shiftId).employeeId, undefined);
    // Nothing sensitive leaves through the participant tool.
    assert.deepEqual(Object.keys((await call("get_participants", {})).participants[0]).sort(), ["name", "participantId", "status"]);

    // A role without roster access is told so instead of receiving data.
    const finance = buildAssistantTools(repository, { ...principal, role: "finance_officer" }, []).find((tool) => tool.name === "get_roster");
    assert.match(JSON.parse(String(await (finance as unknown as { run: (input: unknown) => Promise<string> }).run({ daysBack: 0, daysAhead: 7, onlyOpen: false }))).error, /cannot access the roster/);
  } finally {
    for (const [name, value] of [["AI_ASSISTANT_ENABLED", previous.enabled], ["ANTHROPIC_API_KEY", previous.key], ["ANTHROPIC_AUTH_TOKEN", previous.token]] as const) if (value !== undefined) process.env[name] = value;
    await app.close();
  }
});

test("notifications are derived per role, sorted by urgency, and need a session", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    assert.equal((await app.inject({ method: "GET", url: "/v1/notifications" })).statusCode, 401);
    assert.equal((await app.inject({ method: "POST", url: "/v1/notifications/read", payload: { ids: ["open-shifts:1:x"] } })).statusCode, 401);

    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("bell-owner@test.local", "Bell Test") });
    const cookie = { cookie: cookieFrom(owner) };
    const organisationId = owner.json().data.organisation.id;
    const empty = await app.inject({ method: "GET", url: "/v1/notifications", headers: cookie });
    assert.deepEqual(empty.json().data, { items: [], unread: 0 });

    const worker = randomUUID();
    repository.employees.push({ id: worker, organisationId, firstName: "Jack", lastName: "Harris", email: "jack@bell.test", jobTitle: "Support Worker", employmentType: "casual", status: "active", createdAt: fromNow(-30 * DAY) });
    repository.employees.push({ id: randomUUID(), organisationId, firstName: "Amara", lastName: "Okafor", email: "amara@bell.test", jobTitle: "Support Worker", employmentType: "casual", status: "onboarding", createdAt: fromNow(-DAY) });
    const participant = await app.inject({ method: "POST", url: "/v1/participants", headers: cookie, payload: { firstName: "Isla", lastName: "Wilson", status: "active" } });
    const participantId = participant.json().data.id;
    const shift = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/v1/shifts", headers: cookie, payload: { participantId, ...payload } });
    const soon = await shift({ startsAt: fromNow(5 * HOUR), endsAt: fromNow(8 * HOUR), status: "published" });
    await shift({ startsAt: fromNow(4 * DAY), endsAt: fromNow(4 * DAY + 2 * HOUR), status: "published" });
    await shift({ startsAt: fromNow(2 * DAY), endsAt: fromNow(2 * DAY + 2 * HOUR), status: "draft", employeeId: worker });
    await shift({ startsAt: fromNow(20 * DAY), endsAt: fromNow(20 * DAY + 2 * HOUR), status: "published" }); // beyond 7 days: not an open-shift notification
    const cancelled = await shift({ startsAt: fromNow(3 * DAY), endsAt: fromNow(3 * DAY + 2 * HOUR), status: "published", employeeId: worker });
    Object.assign(repository.shifts.find((item) => item.id === cancelled.json().data.id)!, { status: "cancelled", updatedAt: fromNow(-3 * HOUR) });
    repository.getFinanceSnapshot = async () => ({
      invoices: [{ id: "INV-1", participant: "Isla Wilson", payer: "NDIA", period: "Nov", amount: 1200, status: "draft", items: 1 }, { id: "INV-2", participant: "Isla Wilson", payer: "NDIA", period: "Nov", amount: 300, status: "paid", items: 1 }],
      payroll: [{ id: "L1", employee: "Jack Harris", classification: "L2", ordinaryHours: 20, overtimeHours: 0, penaltyHours: 0, allowances: 0, grossPay: 800, tax: 100, superannuation: 90, deductions: 0, netPay: 700, leaveHours: 0, status: "review" }],
      payPeriod: { id: "period-1", periodStart: "2030-01-01", periodEnd: "2030-01-14", paymentDate: "2030-01-18", status: "draft" },
    });

    const list = await app.inject({ method: "GET", url: "/v1/notifications", headers: cookie });
    assert.equal(list.statusCode, 200);
    assert.equal(list.headers["cache-control"], "no-store");
    const items = list.json().data.items as Array<{ id: string; kind: string; severity: string; title: string; detail: string; page: string; at: string; read: boolean }>;
    const ids = items.map((item) => item.id.split(":")[0]);
    assert.deepEqual([...ids].sort(), ["cancelled-shifts", "draft-shifts", "invoices-draft", "onboarding", "open-shifts", "open-urgent", "payroll-review"]);
    assert.equal(items[0]!.id, `open-urgent:1:${soon.json().data.id}`);
    assert.equal(items[0]!.severity, "urgent");
    assert.deepEqual(items.map((item) => item.severity), [...items.map((item) => item.severity)].sort((a, b) => ["urgent", "warning", "info"].indexOf(a) - ["urgent", "warning", "info"].indexOf(b)));
    assert.match(items.find((item) => item.id.startsWith("open-shifts"))!.id, /^open-shifts:2:/);
    assert.equal(items.find((item) => item.id.startsWith("payroll-review"))!.detail, "Pay date 18 Jan");
    assert.equal(items.find((item) => item.id.startsWith("invoices-draft"))!.id, "invoices-draft:1:120000");
    assert.equal(items.find((item) => item.kind === "workforce")!.page, "people");
    assert.ok(items.every((item) => !item.read && !Number.isNaN(Date.parse(item.at)) && item.at.endsWith("Z")));
    assert.equal(list.json().data.unread, 7);

    // A finance officer sees finance items only: no roster, no workforce.
    const finance = await addMember(app, repository, organisationId, "finance@bell.test", "finance_officer");
    const financeItems = (await app.inject({ method: "GET", url: "/v1/notifications", headers: finance })).json().data.items as Array<{ kind: string }>;
    assert.deepEqual([...new Set(financeItems.map((item) => item.kind))], ["finance"]);
    // A roster coordinator sees roster and workforce items, never finance.
    const coordinator = await addMember(app, repository, organisationId, "roster@bell.test", "roster_coordinator");
    const coordinatorKinds = new Set(((await app.inject({ method: "GET", url: "/v1/notifications", headers: coordinator })).json().data.items as Array<{ kind: string }>).map((item) => item.kind));
    assert.deepEqual([...coordinatorKinds].sort(), ["roster", "workforce"]);
    // A support worker only hears about their own upcoming shifts.
    repository.employees.push({ id: randomUUID(), organisationId, firstName: "Team", lastName: "Member", email: "worker@bell.test", jobTitle: "Support Worker", employmentType: "casual", status: "active", createdAt: fromNow(-DAY) });
    const supportWorker = await addMember(app, repository, organisationId, "worker@bell.test", "support_worker");
    assert.deepEqual((await app.inject({ method: "GET", url: "/v1/notifications", headers: supportWorker })).json().data, { items: [], unread: 0 });
  } finally { await app.close(); }
});

test("notification read state is stored per user and organisation and resets when the facts change", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("read-owner@test.local", "Read Test") });
    const cookie = { cookie: cookieFrom(owner) };
    const organisationId = owner.json().data.organisation.id;
    const participant = await app.inject({ method: "POST", url: "/v1/participants", headers: cookie, payload: { firstName: "Grace", lastName: "Martin", status: "active" } });
    const participantId = participant.json().data.id;
    await app.inject({ method: "POST", url: "/v1/shifts", headers: cookie, payload: { participantId, startsAt: fromNow(3 * DAY), endsAt: fromNow(3 * DAY + HOUR), status: "published" } });
    await app.inject({ method: "POST", url: "/v1/shifts", headers: cookie, payload: { participantId, startsAt: fromNow(5 * DAY), endsAt: fromNow(5 * DAY + HOUR), status: "published" } });
    const before = (await app.inject({ method: "GET", url: "/v1/notifications", headers: cookie })).json().data;
    assert.equal(before.unread, 1);
    const id = before.items[0].id as string;
    assert.match(id, /^open-shifts:2:/);

    for (const payload of [{}, { ids: [] }, { ids: Array.from({ length: 51 }, (_, index) => `k:${index}`) }, { ids: ["has spaces"] }, { ids: ["x".repeat(161)] }, { ids: [id], userId: randomUUID() }]) {
      assert.equal((await app.inject({ method: "POST", url: "/v1/notifications/read", headers: cookie, payload })).statusCode, 400);
    }
    assert.equal((await app.inject({ method: "POST", url: "/v1/notifications/read", headers: cookie, payload: { ids: [id] } })).statusCode, 204);
    const after = (await app.inject({ method: "GET", url: "/v1/notifications", headers: cookie })).json().data;
    assert.equal(after.unread, 0);
    assert.equal(after.items[0].read, true);

    // Another member of the same organisation keeps their own read state.
    const colleague = await addMember(app, repository, organisationId, "colleague@read.test", "roster_coordinator");
    assert.equal((await app.inject({ method: "GET", url: "/v1/notifications", headers: colleague })).json().data.unread, 1);
    // Another organisation sees none of this workspace's notifications, and marking this id read there changes nothing here.
    const other = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("read-other@test.local", "Other Read Org") });
    const otherCookie = { cookie: cookieFrom(other) };
    assert.deepEqual((await app.inject({ method: "GET", url: "/v1/notifications", headers: otherCookie })).json().data, { items: [], unread: 0 });
    assert.equal((await app.inject({ method: "POST", url: "/v1/notifications/read", headers: otherCookie, payload: { ids: [id] } })).statusCode, 204);
    assert.equal((await app.inject({ method: "GET", url: "/v1/notifications", headers: colleague })).json().data.unread, 1);

    // The facts change (a third open shift): the fingerprint changes, so the item is unread again.
    await app.inject({ method: "POST", url: "/v1/shifts", headers: cookie, payload: { participantId, startsAt: fromNow(6 * DAY), endsAt: fromNow(6 * DAY + HOUR), status: "published" } });
    const changed = (await app.inject({ method: "GET", url: "/v1/notifications", headers: cookie })).json().data;
    assert.match(changed.items[0].id, /^open-shifts:3:/);
    assert.equal(changed.unread, 1);

    // The stored set is capped, newest kept.
    for (let batch = 0; batch < 5; batch += 1) await repository.markNotificationsRead(organisationId, owner.json().data.id, Array.from({ length: 50 }, (_, index) => `bulk:${batch}:${index}`));
    const stored = await repository.getNotificationReads(organisationId, owner.json().data.id);
    assert.equal(stored.length, 200);
    assert.equal(stored.at(-1), "bulk:4:49");
    assert.equal(stored.includes(id), false);
  } finally { await app.close(); }
});

test("staff, recruitment and invitation routes enforce the caller's role", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("roles-owner@test.local", "Roles Test") });
    const cookie = { cookie: cookieFrom(owner) };
    const organisationId = owner.json().data.organisation.id;
    repository.employees.push({ id: randomUUID(), organisationId, firstName: "Jack", lastName: "Harris", email: "jack@roles.test", jobTitle: "Support Worker", employmentType: "casual", status: "active", createdAt: new Date().toISOString() });
    await app.inject({ method: "POST", url: "/v1/candidates", headers: cookie, payload: { firstName: "Mia", lastName: "Thompson", email: "mia@roles.test", location: "Parramatta, NSW" } });

    for (const url of ["/v1/employees", "/v1/jobs", "/v1/candidates", "/v1/workers", "/v1/finance", "/v1/participants", "/v1/integrations/xero/status"]) assert.equal((await app.inject({ method: "GET", url })).statusCode, 401, `${url} needs a session`);

    const worker = await addMember(app, repository, organisationId, "worker@roles.test", "support_worker");
    for (const url of ["/v1/employees", "/v1/jobs", "/v1/candidates", "/v1/workers", "/v1/finance", "/v1/participants", "/v1/integrations/xero/status"]) assert.equal((await app.inject({ method: "GET", url, headers: worker })).statusCode, 403, `support worker must not read ${url}`);
    assert.equal((await app.inject({ method: "POST", url: "/v1/invitations", headers: worker, payload: { email: "new@roles.test", role: "support_worker" } })).statusCode, 403);

    // Workforce access opens the staff directory but not recruitment records.
    const coordinator = await addMember(app, repository, organisationId, "coordinator@roles.test", "roster_coordinator");
    assert.equal((await app.inject({ method: "GET", url: "/v1/employees", headers: coordinator })).json().data.length, 1);
    assert.equal((await app.inject({ method: "GET", url: "/v1/candidates", headers: coordinator })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: "/v1/jobs", headers: coordinator })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: "/v1/finance", headers: coordinator })).statusCode, 403);

    // An HR manager runs recruitment and may invite support workers, but cannot hand out office or administrator access.
    const hr = await addMember(app, repository, organisationId, "hr@roles.test", "hr_manager");
    assert.equal((await app.inject({ method: "GET", url: "/v1/candidates", headers: hr })).json().data.length, 1);
    assert.equal((await app.inject({ method: "POST", url: "/v1/invitations", headers: hr, payload: { email: "support@roles.test", role: "support_worker" } })).statusCode, 201);
    const escalation = await app.inject({ method: "POST", url: "/v1/invitations", headers: hr, payload: { email: "admin@roles.test", role: "administrator" } });
    assert.equal(escalation.statusCode, 403);
    assert.equal(escalation.json().error.code, "ADMIN_REQUIRED");
    assert.equal((await app.inject({ method: "POST", url: "/v1/invitations", headers: cookie, payload: { email: "admin@roles.test", role: "administrator" } })).statusCode, 201);
    assert.equal((await app.inject({ method: "POST", url: "/v1/invitations", headers: cookie, payload: { email: "owner2@roles.test", role: "owner" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/v1/participants", headers: hr, payload: { firstName: "No", lastName: "Access", status: "active" } })).statusCode, 403);
  } finally { await app.close(); }
});

test("shift reads are windowed, validated and bounded", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("window-owner@test.local", "Window Test") });
    const cookie = { cookie: cookieFrom(owner) };
    const participant = await app.inject({ method: "POST", url: "/v1/participants", headers: cookie, payload: { firstName: "Isla", lastName: "Wilson", status: "active" } });
    const participantId = participant.json().data.id;
    const create = async (startsAt: string) => (await app.inject({ method: "POST", url: "/v1/shifts", headers: cookie, payload: { participantId, startsAt, endsAt: new Date(new Date(startsAt).getTime() + HOUR).toISOString(), status: "published" } })).json().data.id as string;
    const [old, near, far] = [await create(fromNow(-200 * DAY)), await create(fromNow(2 * DAY)), await create(fromNow(300 * DAY))];
    const list = async (query = "") => { const response = await app.inject({ method: "GET", url: `/v1/shifts${query}`, headers: cookie }); return { status: response.statusCode, ids: response.statusCode === 200 ? (response.json().data as Array<{ id: string }>).map((shift) => shift.id) : [] }; };

    assert.deepEqual((await list()).ids, [near]); // default: 60 days back to 120 days ahead
    assert.deepEqual((await list(`?from=${encodeURIComponent(fromNow(-210 * DAY))}&to=${encodeURIComponent(fromNow(-190 * DAY))}`)).ids, [old]);
    assert.deepEqual((await list(`?from=${encodeURIComponent(fromNow(290 * DAY))}`)).ids, [far]);
    assert.equal((await list(`?from=${encodeURIComponent(fromNow(-250 * DAY))}&to=${encodeURIComponent(fromNow(350 * DAY))}`)).status, 400); // wider than 400 days
    assert.equal((await list(`?from=${encodeURIComponent(fromNow(DAY))}&to=${encodeURIComponent(fromNow(-DAY))}`)).status, 400);
    assert.equal((await list("?from=yesterday")).status, 400);
    assert.equal((await list("?from=2026-01-01")).status, 400);

    // The dashboard accepts the viewer's time zone, and ignores one it does not recognise.
    for (const tz of ["Australia/Adelaide", "Not/AZone", "x".repeat(200)]) {
      const dashboard = await app.inject({ method: "GET", url: `/v1/dashboard?tz=${encodeURIComponent(tz)}`, headers: cookie });
      assert.equal(dashboard.statusCode, 200);
      assert.equal(dashboard.json().data.week.length, 7);
      assert.equal(new Set(dashboard.json().data.week.map((day: { date: string }) => day.date)).size, 7);
    }
    const adelaide = (await app.inject({ method: "GET", url: "/v1/dashboard?tz=Australia/Adelaide", headers: cookie })).json().data;
    assert.equal(adelaide.week[0].date, new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Adelaide" }).format(new Date()));
    assert.equal(adelaide.pulse.total, 1);
  } finally { await app.close(); }
});

test("request bodies cannot set columns they were not validated for, and cross-tenant links are refused", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const alpha = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("mass-alpha@test.local", "Mass Alpha") });
    const beta = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("mass-beta@test.local", "Mass Beta") });
    const [alphaCookie, betaCookie] = [{ cookie: cookieFrom(alpha) }, { cookie: cookieFrom(beta) }];
    const betaOrganisation = beta.json().data.organisation.id;
    const forgedId = randomUUID();
    const job = await app.inject({ method: "POST", url: "/v1/jobs", headers: alphaCookie, payload: { title: "Support Worker", location: "Parramatta, NSW", employmentType: "casual", description: "Community access support role.", id: forgedId, organisationId: betaOrganisation, createdBy: randomUUID(), createdAt: "2000-01-01T00:00:00.000Z" } });
    assert.equal(job.statusCode, 201);
    assert.notEqual(job.json().data.id, forgedId);
    assert.equal(job.json().data.organisationId, alpha.json().data.organisation.id);
    assert.equal(job.json().data.createdBy, alpha.json().data.id);
    assert.equal((await app.inject({ method: "GET", url: "/v1/jobs", headers: betaCookie })).json().data.length, 0);

    const candidate = await app.inject({ method: "POST", url: "/v1/candidates", headers: alphaCookie, payload: { firstName: "Mia", lastName: "Thompson", email: "mia@mass.test", location: "Parramatta, NSW", stage: "hired", organisationId: betaOrganisation } });
    assert.equal(candidate.json().data.stage, "applied");
    assert.equal(candidate.json().data.organisationId, alpha.json().data.organisation.id);
    // Another organisation's job cannot be attached to a candidate here.
    const foreignJob = await app.inject({ method: "POST", url: "/v1/candidates", headers: betaCookie, payload: { jobId: job.json().data.id, firstName: "Leo", lastName: "Nguyen", email: "leo@mass.test", location: "Penrith, NSW" } });
    assert.equal(foreignJob.statusCode, 404);
    assert.equal(repository.candidates.length, 1);

    assert.equal((await app.inject({ method: "GET", url: "/v1/participants?limit=5000", headers: alphaCookie })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: `/v1/participants?query=${"a".repeat(121)}`, headers: alphaCookie })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: "/v1/participants/not-a-uuid", headers: alphaCookie })).statusCode, 400);
    assert.equal((await app.inject({ method: "GET", url: "/v1/candidates?limit=1&offset=0", headers: alphaCookie })).json().data.length, 1);
  } finally { await app.close(); }
});

test("server errors reach the client as a fixed message, never SQL, parameters or stack traces", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("errors-owner@test.local", "Errors Test") });
    const cookie = { cookie: cookieFrom(owner) };
    repository.listParticipants = async () => { throw Object.assign(new Error('Failed query: select "ndis_number" from "participants" where "organisation_id" = $1\nparams: 5f0c,430112233'), { query: "select", params: ["430112233"] }); };
    const failed = await app.inject({ method: "GET", url: "/v1/participants", headers: cookie });
    assert.equal(failed.statusCode, 500);
    assert.deepEqual(failed.json(), { error: { code: "INTERNAL_ERROR", message: "Something went wrong on our side. Please try again." } });
    assert.doesNotMatch(failed.body, /select|ndis_number|430112233|params|stack/i);

    // A unique-constraint failure from the database (wrapped by the query builder) becomes a plain 409.
    repository.createJob = async () => { throw Object.assign(new Error("Failed query: insert into jobs"), { cause: Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505", severity: "ERROR", constraint_name: "jobs_pkey" }) }); };
    const conflict = await app.inject({ method: "POST", url: "/v1/jobs", headers: cookie, payload: { title: "Support Worker", location: "Parramatta, NSW", employmentType: "casual", description: "Community access support role." } });
    assert.equal(conflict.statusCode, 409);
    assert.deepEqual(conflict.json(), { error: { code: "CONFLICT", message: "A record with these details already exists" } });

    const missing = await app.inject({ method: "GET", url: "/v1/does-not-exist", headers: cookie });
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, "NOT_FOUND");
    const malformed = await app.inject({ method: "POST", url: "/v1/jobs", headers: { ...cookie, "content-type": "application/json" }, payload: "{not json" });
    assert.equal(malformed.statusCode, 400);
    assert.equal(malformed.json().error.code, "BAD_REQUEST");
    assert.equal(failed.headers["content-security-policy"], "default-src 'none';frame-ancestors 'none';base-uri 'none';form-action 'none'");
  } finally { await app.close(); }
});

type App = ReturnType<typeof buildApp>;
type Cookie = { cookie: string };
const json = (app: App, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, headers: Cookie, payload?: unknown) => app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
/** A multipart/form-data request with optional text fields and one file part, as a browser would send it. */
function upload(app: App, url: string, headers: Partial<Cookie>, file?: { filename: string; type: string; content: Buffer }, fields: Record<string, string> = {}) {
  const boundary = `----providertest${randomUUID()}`;
  const parts: Buffer[] = Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  if (file) parts.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${file.filename}"\r\ncontent-type: ${file.type}\r\n\r\n`), file.content, Buffer.from("\r\n"));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return app.inject({ method: "POST", url, headers: { ...headers, "content-type": `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat(parts) });
}
const samples = {
  pdf: Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"),
  png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("\0\0\0\rIHDR\0\0\0\u0001\0\0\0\u0001", "latin1")]),
  jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]),
  webp: Buffer.concat([Buffer.from("RIFF"), Buffer.from([0x1a, 0, 0, 0]), Buffer.from("WEBPVP8 ")]),
  docx: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("....[Content_Types].xml....word/document.xml....")]),
  xlsx: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("....[Content_Types].xml....xl/workbook.xml....")]),
  xls: Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(32)]),
  csv: Buffer.from("date,support,hours\n2026-03-01,Community access,3\n"),
  executable: Buffer.concat([Buffer.from("MZ"), Buffer.alloc(64)]),
};

test("participant record aggregates plans, contacts, agreements, notes and shifts, and every write is validated, audited and tenant-scoped", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const alphaOwner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("record-alpha@test.local", "Record Alpha") });
    const betaOwner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("record-beta@test.local", "Record Beta") });
    const [alpha, beta] = [{ cookie: cookieFrom(alphaOwner) }, { cookie: cookieFrom(betaOwner) }];
    const organisationId = alphaOwner.json().data.organisation.id as string;
    const id = (await json(app, "POST", "/v1/participants", alpha, { firstName: "Ethan", lastName: "Carter", ndisNumber: "430112233", status: "active" })).json().data.id as string;
    const otherId = (await json(app, "POST", "/v1/participants", alpha, { firstName: "Grace", lastName: "Martin", status: "active" })).json().data.id as string;
    const base = `/v1/participants/${id}`;
    const record = async (headers: Cookie = alpha) => (await json(app, "GET", `${base}/record`, headers)).json().data;

    // A session is required everywhere, and another organisation cannot see or change anything.
    const writes: Array<["POST" | "PATCH" | "DELETE", string, unknown]> = [
      ["PATCH", base, { phone: "0400 000 000" }], ["POST", `${base}/plans`, { management: "plan", startsOn: "2026-01-01", endsOn: "2026-12-31", totalBudget: 1000 }],
      ["POST", `${base}/contacts`, { name: "Sam Carter", relationship: "Parent" }], ["POST", `${base}/agreements`, { version: "1", startsOn: "2026-01-01", endsOn: "2026-12-31" }],
      ["POST", `${base}/notes`, { body: "A note" }],
    ];
    assert.equal((await app.inject({ method: "GET", url: `${base}/record` })).statusCode, 401);
    for (const [method, url, payload] of writes) {
      assert.equal((await app.inject({ method, url, payload: payload as object })).statusCode, 401, `${method} ${url} needs a session`);
      assert.equal((await json(app, method, url, beta, payload)).statusCode, 404, `${method} ${url} is invisible to another organisation`);
    }
    assert.equal((await json(app, "GET", `${base}/record`, beta)).statusCode, 404);
    assert.equal((await json(app, "GET", "/v1/participants/not-a-uuid/record", alpha)).statusCode, 400);

    // The empty record.
    const empty = await record();
    assert.deepEqual([empty.plans, empty.contacts, empty.consents, empty.agreements, empty.documents, empty.notes, empty.shifts], [[], [], [], [], [], [], []]);
    assert.deepEqual(empty.available, { notes: true, documents: true, shifts: true });
    assert.deepEqual(empty.timeline.map((item: { kind: string }) => item.kind), ["record"]);
    assert.equal(repository.audits.filter((event) => event.action === "participant.viewed" && event.entityId === id).length, 1);

    // Details: only the listed fields, each validated; null or "" clears an optional field.
    const edited = await json(app, "PATCH", base, alpha, { preferredName: "Eth", dateOfBirth: "1998-04-12", email: "Ethan@Example.test", phone: "0400 111 222", criticalAlerts: ["Epilepsy support plan", "Allergic to penicillin"], communicationPreferences: { preferredMethod: "phone", interpreterRequired: false } });
    assert.equal(edited.statusCode, 200);
    assert.deepEqual([edited.json().data.preferredName, edited.json().data.dateOfBirth, edited.json().data.email, edited.json().data.criticalAlerts.length], ["Eth", "1998-04-12", "ethan@example.test", 2]);
    assert.equal((await json(app, "PATCH", base, alpha, { email: "", phone: null })).json().data.email, undefined);
    for (const bad of [{}, { firstName: "Renamed" }, { ndisNumber: "999999999" }, { organisationId: randomUUID() }, { dateOfBirth: "2999-01-01" }, { dateOfBirth: "12/04/1998" }, { status: "archived" }, { email: "not-an-email" }, { criticalAlerts: Array.from({ length: 21 }, () => "x") }, { criticalAlerts: ["x".repeat(201)] }, { preferredName: "x".repeat(81) }]) {
      assert.equal((await json(app, "PATCH", base, alpha, bad)).statusCode, 400, `rejects ${JSON.stringify(bad).slice(0, 60)}`);
    }
    assert.equal((await record()).participant.firstName, "Ethan");
    assert.deepEqual(repository.audits.find((event) => event.action === "participant.updated")?.metadata, { fields: ["preferredName", "dateOfBirth", "email", "phone", "criticalAlerts", "communicationPreferences"] });

    // Plans.
    const plan = await json(app, "POST", `${base}/plans`, alpha, { management: "plan", startsOn: "2026-01-01", endsOn: "2026-12-31", totalBudget: 84250.555, planNumber: "PL-1001" });
    assert.equal(plan.statusCode, 201);
    assert.equal(plan.json().data.totalBudget, 84250.56);
    const planId = plan.json().data.id as string;
    const badPlan = await json(app, "POST", `${base}/plans`, alpha, { management: "plan", startsOn: "2026-06-01", endsOn: "2026-06-01", totalBudget: 10 });
    assert.equal(badPlan.statusCode, 400);
    assert.ok(badPlan.json().error.fields.endsOn);
    for (const bad of [{ management: "plan", startsOn: "2026-01-01", endsOn: "2026-12-31", totalBudget: -1 }, { management: "ndia", startsOn: "2026-01-01", endsOn: "2026-12-31", totalBudget: 1 }, { management: "plan", startsOn: "2026-01-01", endsOn: "2026-12-31", totalBudget: "1000" }, { management: "plan", startsOn: "2026-01-01", endsOn: "2026-12-31", totalBudget: 1, organisationId: randomUUID() }]) {
      assert.equal((await json(app, "POST", `${base}/plans`, alpha, bad)).statusCode, 400);
    }
    assert.equal((await json(app, "PATCH", `${base}/plans/${planId}`, alpha, { endsOn: "2025-12-31" })).statusCode, 400); // before the stored start
    assert.equal((await json(app, "PATCH", `${base}/plans/${planId}`, alpha, {})).statusCode, 400);
    const planEdit = await json(app, "PATCH", `${base}/plans/${planId}`, alpha, { totalBudget: 90000, management: "self" });
    assert.deepEqual([planEdit.statusCode, planEdit.json().data.totalBudget, planEdit.json().data.management, planEdit.json().data.endsOn], [200, 90000, "self", "2026-12-31"]);
    assert.equal((await json(app, "PATCH", `${base}/plans/${planId}`, beta, { totalBudget: 1 })).statusCode, 404);
    assert.equal((await json(app, "PATCH", `/v1/participants/${otherId}/plans/${planId}`, alpha, { totalBudget: 1 })).statusCode, 404); // a plan is only reachable through its own participant

    // Contacts: at most one primary.
    const first = await json(app, "POST", `${base}/contacts`, alpha, { name: "Sam Carter", relationship: "Parent", phone: "0400 333 444", isPrimary: true });
    const second = await json(app, "POST", `${base}/contacts`, alpha, { name: "Dr Priya Shah", relationship: "GP", email: "Priya@Clinic.test", isPrimary: true });
    assert.deepEqual([first.statusCode, second.statusCode, second.json().data.email], [201, 201, "priya@clinic.test"]);
    const primaries = async () => ((await record()).contacts as Array<{ name: string; isPrimary: boolean }>).filter((contact) => contact.isPrimary).map((contact) => contact.name);
    assert.deepEqual(await primaries(), ["Dr Priya Shah"]);
    assert.equal((await json(app, "PATCH", `${base}/contacts/${first.json().data.id}`, alpha, { isPrimary: true, relationship: "Mother" })).json().data.relationship, "Mother");
    assert.deepEqual(await primaries(), ["Sam Carter"]);
    assert.equal((await json(app, "POST", `${base}/contacts`, alpha, { name: "", relationship: "Parent" })).statusCode, 400);
    assert.equal((await json(app, "POST", `${base}/contacts`, alpha, { name: "A", relationship: "B", email: "nope" })).statusCode, 400);
    assert.equal((await json(app, "DELETE", `${base}/contacts/${second.json().data.id}`, beta)).statusCode, 404);
    assert.equal((await json(app, "DELETE", `${base}/contacts/${second.json().data.id}`, alpha)).statusCode, 204);
    assert.equal((await json(app, "DELETE", `${base}/contacts/${second.json().data.id}`, alpha)).statusCode, 404);

    // Service agreements: unique version per participant, and status only moves draft → sent → active → ended.
    const agreement = await json(app, "POST", `${base}/agreements`, alpha, { version: "2026.1", startsOn: "2026-01-01", endsOn: "2026-12-31", planId });
    assert.deepEqual([agreement.statusCode, agreement.json().data.status], [201, "draft"]);
    const agreementId = agreement.json().data.id as string;
    const duplicate = await json(app, "POST", `${base}/agreements`, alpha, { version: "2026.1", startsOn: "2026-01-01", endsOn: "2026-12-31" });
    assert.deepEqual([duplicate.statusCode, duplicate.json().error.code], [409, "AGREEMENT_VERSION_EXISTS"]);
    assert.equal((await json(app, "POST", `/v1/participants/${otherId}/agreements`, alpha, { version: "2026.1", startsOn: "2026-01-01", endsOn: "2026-12-31" })).statusCode, 201); // same version, different participant
    assert.equal((await json(app, "POST", `/v1/participants/${otherId}/agreements`, alpha, { version: "2", startsOn: "2026-01-01", endsOn: "2026-12-31", planId })).statusCode, 404); // someone else's plan
    assert.equal((await json(app, "POST", `${base}/agreements`, alpha, { version: "3", startsOn: "2026-05-01", endsOn: "2026-04-01" })).statusCode, 400);
    assert.equal((await json(app, "POST", `${base}/agreements`, alpha, { version: "4", startsOn: "2026-01-01", endsOn: "2026-12-31", status: "active" })).statusCode, 400); // status cannot be set on create
    const move = (status: string, headers: Cookie = alpha) => json(app, "PATCH", `${base}/agreements/${agreementId}/status`, headers, { status, ...(status === "active" ? { signedByName: "Sam Carter" } : {}) });
    assert.deepEqual([(await move("active")).statusCode, (await move("ended")).statusCode, (await move("draft")).statusCode], [409, 409, 400]);
    assert.equal((await move("sent", beta)).statusCode, 404);
    assert.equal((await move("sent")).json().data.status, "sent");
    const active = await move("active");
    assert.deepEqual([active.json().data.status, active.json().data.signedByName, typeof active.json().data.signedAt], ["active", "Sam Carter", "string"]);
    assert.equal((await move("sent")).json().error.code, "INVALID_STATUS_CHANGE");
    assert.equal((await move("ended")).json().data.status, "ended");
    assert.equal((await move("ended")).statusCode, 409);

    // Notes: authors delete their own; administrators delete any.
    const coordinator = await addMember(app, repository, organisationId, "coordinator@record.test", "roster_coordinator");
    const ownerNote = await json(app, "POST", `${base}/notes`, alpha, { category: "health", body: "  Reviewed the seizure management plan with Ethan.  " });
    const coordinatorNote = await json(app, "POST", `${base}/notes`, coordinator, { body: "Prefers morning shifts." });
    assert.deepEqual([ownerNote.statusCode, ownerNote.json().data.body, ownerNote.json().data.authorName, coordinatorNote.json().data.category], [201, "Reviewed the seizure management plan with Ethan.", "Test Owner", "general"]);
    for (const bad of [{ body: "" }, { body: "x".repeat(4001) }, { body: "ok", category: "gossip" }, { body: "ok", authorUserId: randomUUID() }]) assert.equal((await json(app, "POST", `${base}/notes`, alpha, bad)).statusCode, 400);
    const foreignDelete = await json(app, "DELETE", `${base}/notes/${ownerNote.json().data.id}`, coordinator);
    assert.deepEqual([foreignDelete.statusCode, foreignDelete.json().error.code], [403, "NOT_NOTE_AUTHOR"]);
    assert.equal((await json(app, "DELETE", `${base}/notes/${ownerNote.json().data.id}`, beta)).statusCode, 404);
    const secondNote = await json(app, "POST", `${base}/notes`, coordinator, { category: "family", body: "Family meeting booked." });
    assert.equal((await json(app, "DELETE", `${base}/notes/${secondNote.json().data.id}`, coordinator)).statusCode, 204);
    assert.equal((await json(app, "DELETE", `${base}/notes/${coordinatorNote.json().data.id}`, alpha)).statusCode, 204);
    assert.doesNotMatch(JSON.stringify(repository.audits), /seizure management/); // note text never reaches the audit log

    // Shifts: only this participant's, only inside the record window.
    const worker = { id: randomUUID(), organisationId, firstName: "Ava", lastName: "Williams", email: "ava@record.test", jobTitle: "Support Worker", employmentType: "casual", status: "active" as const, createdAt: new Date().toISOString() };
    repository.employees.push(worker);
    const shift = async (participantId: string, startsAt: string) => (await json(app, "POST", "/v1/shifts", alpha, { participantId, employeeId: worker.id, startsAt, endsAt: new Date(new Date(startsAt).getTime() + 2 * HOUR).toISOString(), status: "published", location: "Parramatta" })).json().data.id as string;
    const [soon, , , past] = [await shift(id, fromNow(2 * DAY)), await shift(otherId, fromNow(3 * DAY)), await shift(id, fromNow(90 * DAY)), await shift(id, fromNow(-5 * DAY))];
    repository.shifts.find((item) => item.id === past)!.status = "completed";

    const full = await record();
    assert.deepEqual((full.shifts as Array<{ id: string }>).map((item) => item.id), [past, soon]);
    assert.deepEqual([full.plans.length, full.contacts.length, full.agreements.length, full.notes.length], [1, 1, 1, 1]);
    const kinds = (full.timeline as Array<{ kind: string }>).map((item) => item.kind);
    for (const kind of ["shift_upcoming", "shift_completed", "note", "agreement", "plan", "contact", "record"]) assert.ok(kinds.includes(kind), `timeline has ${kind}`);
    const times = (full.timeline as Array<{ at: string }>).map((item) => new Date(item.at).getTime());
    assert.deepEqual(times, [...times].sort((a, b) => b - a)); // newest first
    assert.ok(full.timeline.length <= 60);
    assert.ok((full.timeline as Array<{ title: string; actor?: string }>).some((item) => item.title === "Service agreement 2026.1 marked active" && item.actor === "Test Owner"));
    assert.ok((full.timeline as Array<{ title: string; detail: string }>).some((item) => item.title === "Details updated" && /Preferred name/.test(item.detail)));

    // Roles: support workers cannot open a record; finance and audit roles read it but change nothing; finance does not get roster data.
    const supportWorker = await addMember(app, repository, organisationId, "worker@record.test", "support_worker");
    const finance = await addMember(app, repository, organisationId, "finance@record.test", "finance_officer");
    const auditor = await addMember(app, repository, organisationId, "auditor@record.test", "auditor");
    assert.equal((await json(app, "GET", `${base}/record`, supportWorker)).statusCode, 403);
    const financeView = await record(finance);
    assert.deepEqual([financeView.plans.length, financeView.shifts.length, financeView.available.shifts], [1, 0, false]);
    assert.ok(!(financeView.timeline as Array<{ kind: string }>).some((item) => item.kind.startsWith("shift")));
    assert.equal((await record(auditor)).shifts.length, 2);
    for (const member of [supportWorker, finance, auditor]) {
      for (const [method, url, payload] of writes) assert.equal((await json(app, method, url, member, payload)).statusCode, 403, `${method} ${url} is refused for a read-only role`);
      assert.equal((await json(app, "PATCH", `${base}/plans/${planId}`, member, { totalBudget: 1 })).statusCode, 403);
      assert.equal((await json(app, "PATCH", `${base}/agreements/${agreementId}/status`, member, { status: "sent" })).statusCode, 403);
      assert.equal((await json(app, "DELETE", `${base}/contacts/${first.json().data.id}`, member)).statusCode, 403);
      assert.equal((await json(app, "DELETE", `${base}/notes/${ownerNote.json().data.id}`, member)).statusCode, 403);
    }

    // Directory: unchanged unless asked; `include=summary` adds the current plan and next shift, and survives a failed enrichment.
    const plain = (await json(app, "GET", "/v1/participants", alpha)).json().data as Array<Record<string, unknown>>;
    assert.ok(plain.every((row) => !("currentPlan" in row) && !("nextShiftAt" in row)));
    const enriched = (await json(app, "GET", "/v1/participants?include=summary", alpha)).json().data as Array<{ id: string; currentPlan?: { management: string; endsOn: string; totalBudget: number }; nextShiftAt?: string }>;
    const row = enriched.find((item) => item.id === id)!;
    assert.deepEqual([row.currentPlan, row.nextShiftAt], [{ management: "self", startsOn: "2026-01-01", endsOn: "2026-12-31", totalBudget: 90000 }, full.shifts[1].startsAt]);
    assert.equal(enriched.find((item) => item.id === otherId)!.currentPlan, undefined);
    const financeRow = ((await json(app, "GET", "/v1/participants?include=summary", finance)).json().data as typeof enriched).find((item) => item.id === id)!;
    assert.deepEqual([financeRow.currentPlan?.totalBudget, financeRow.nextShiftAt], [90000, undefined]);
    assert.equal((await json(app, "GET", "/v1/participants?include=everything", alpha)).statusCode, 400);
    assert.equal((await json(app, "GET", "/v1/participants?include=summary", beta)).json().data.length, 0);
    repository.getParticipantSummaries = async () => { throw new Error("relation \"participant_plans\" does not exist"); };
    const degraded = await json(app, "GET", "/v1/participants?include=summary", alpha);
    assert.deepEqual([degraded.statusCode, degraded.json().data.length], [200, 2]);
  } finally { await app.close(); }
});

test("participant documents: type, signature and size are enforced, names are sanitised, and downloads round-trip within the tenant", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const alphaOwner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("docs-alpha@test.local", "Docs Alpha") });
    const betaOwner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("docs-beta@test.local", "Docs Beta") });
    const [alpha, beta] = [{ cookie: cookieFrom(alphaOwner) }, { cookie: cookieFrom(betaOwner) }];
    const organisationId = alphaOwner.json().data.organisation.id as string;
    const id = (await json(app, "POST", "/v1/participants", alpha, { firstName: "Isla", lastName: "Wilson", status: "active" })).json().data.id as string;
    const otherId = (await json(app, "POST", "/v1/participants", alpha, { firstName: "Noah", lastName: "Nguyen", status: "active" })).json().data.id as string;
    const url = `/v1/participants/${id}/documents`;
    const pdf = { filename: "Support plan.pdf", type: "application/pdf", content: samples.pdf };

    assert.equal((await upload(app, url, {}, pdf)).statusCode, 401);
    assert.equal((await upload(app, url, beta, pdf)).statusCode, 404);
    assert.equal(repository.documents.length, 0);

    // A real PDF with an awkward name: the path is dropped and the name comes back safely encoded.
    const stored = await upload(app, url, alpha, { filename: "../../Plan – résumé (2026).pdf", type: "application/pdf", content: samples.pdf }, { category: "plan" });
    assert.equal(stored.statusCode, 201);
    const document = stored.json().data;
    assert.deepEqual([document.name, document.category, document.contentType, document.sizeBytes, document.uploadedByName], ["Plan – résumé (2026).pdf", "plan", "application/pdf", samples.pdf.length, "Test Owner"]);
    assert.equal("content" in document, false);

    const record = (await json(app, "GET", `/v1/participants/${id}/record`, alpha)).json().data;
    assert.deepEqual(record.documents, [document]);
    assert.ok(record.timeline.some((item: { kind: string; detail: string }) => item.kind === "document" && item.detail.startsWith("Plan – résumé (2026).pdf")));
    assert.doesNotMatch(JSON.stringify(record), /%PDF|"content"/); // metadata only

    const download = await json(app, "GET", `${url}/${document.id}/download`, alpha);
    assert.equal(download.statusCode, 200);
    assert.ok(download.rawPayload.equals(samples.pdf));
    assert.equal(download.headers["content-type"], "application/pdf");
    assert.equal(download.headers["content-disposition"], "attachment; filename=\"Plan _ r_sum_ _2026_.pdf\"; filename*=UTF-8''Plan%20%E2%80%93%20r%C3%A9sum%C3%A9%20%282026%29.pdf");
    assert.equal(download.headers["x-content-type-options"], "nosniff");
    assert.equal(download.headers["content-security-policy"], "default-src 'none'; sandbox");
    assert.equal(download.headers["cache-control"], "no-store");

    // Every allowed format, checked against its signature.
    for (const [filename, type, content] of [["photo.PNG", "image/png", samples.png], ["scan.jpeg", "image/jpeg", samples.jpeg], ["card.webp", "image/webp", samples.webp], ["letter.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", samples.docx], ["budget.xlsx", "application/octet-stream", samples.xlsx], ["old.xls", "application/vnd.ms-excel", samples.xls], ["hours.csv", "application/vnd.ms-excel", samples.csv], ["notes.txt", "text/plain", Buffer.from("Meeting notes — café visit went well.\n")]] as const) {
      assert.equal((await upload(app, url, alpha, { filename, type, content })).statusCode, 201, `${filename} is accepted`);
    }
    assert.equal(repository.documents.find((item) => item.name === "hours.csv")?.contentType, "text/csv"); // the stored type comes from the allow-list, not the browser

    // Refused: wrong type, disguised content, or nothing usable.
    const refused: Array<[string, string, Buffer, number, string]> = [
      ["setup.exe", "application/x-msdownload", samples.executable, 415, "DOCUMENT_TYPE_NOT_ALLOWED"],
      ["page.html", "text/html", Buffer.from("<script>alert(1)</script>"), 415, "DOCUMENT_TYPE_NOT_ALLOWED"],
      ["diagram.svg", "image/svg+xml", Buffer.from("<svg onload=alert(1)/>"), 415, "DOCUMENT_TYPE_NOT_ALLOWED"],
      ["no-extension", "application/pdf", samples.pdf, 415, "DOCUMENT_TYPE_NOT_ALLOWED"],
      ["report.pdf", "text/html", samples.pdf, 415, "DOCUMENT_TYPE_NOT_ALLOWED"], // declared type disagrees with the extension
      ["report.pdf", "application/pdf", samples.executable, 415, "DOCUMENT_CONTENT_MISMATCH"], // an executable renamed to .pdf
      ["photo.png", "image/png", samples.pdf, 415, "DOCUMENT_CONTENT_MISMATCH"],
      ["letter.docx", "application/octet-stream", samples.xlsx, 415, "DOCUMENT_CONTENT_MISMATCH"],
      ["notes.txt", "text/plain", samples.executable, 415, "DOCUMENT_CONTENT_MISMATCH"], // binary content in a "text" file
      ["empty.pdf", "application/pdf", Buffer.alloc(0), 400, "VALIDATION_FAILED"],
    ];
    for (const [filename, type, content, status, code] of refused) {
      const response = await upload(app, url, alpha, { filename, type, content });
      assert.deepEqual([response.statusCode, response.json().error.code], [status, code], `${filename} (${type})`);
    }
    assert.equal((await upload(app, url, alpha, undefined, { category: "plan" })).statusCode, 400); // no file
    assert.equal((await upload(app, url, alpha, pdf, { category: "secret" })).statusCode, 400);
    assert.equal((await json(app, "POST", url, alpha, { name: "x.pdf", content: "JVBERi0=" })).statusCode, 415); // JSON is not an upload
    assert.equal((await upload(app, "/v1/participants/not-a-uuid/documents", alpha, pdf)).statusCode, 400);

    // Size: one byte over the cap is cut off while streaming; a far larger request is refused on its declared length.
    const limit = 10 * 1024 * 1024;
    const exact = Buffer.concat([samples.pdf, Buffer.alloc(limit - samples.pdf.length, 0x20)]);
    const over = await upload(app, url, alpha, { filename: "big.pdf", type: "application/pdf", content: Buffer.concat([exact, Buffer.from(" ")]) });
    assert.deepEqual([over.statusCode, over.json().error.code], [413, "DOCUMENT_TOO_LARGE"]);
    const huge = await upload(app, url, alpha, { filename: "huge.pdf", type: "application/pdf", content: Buffer.alloc(limit + 200_000, 0x20) });
    assert.deepEqual([huge.statusCode, huge.json().error.code], [413, "DOCUMENT_TOO_LARGE"]);
    const atLimit = await upload(app, url, alpha, { filename: "limit.pdf", type: "application/pdf", content: exact });
    assert.deepEqual([atLimit.statusCode, atLimit.json().data.sizeBytes], [201, limit]);
    assert.equal(repository.documents.length, 10);

    // Tenant and participant scoping on read and delete.
    assert.equal((await json(app, "GET", `${url}/${document.id}/download`, beta)).statusCode, 404);
    assert.equal((await json(app, "DELETE", `${url}/${document.id}`, beta)).statusCode, 404);
    assert.equal((await json(app, "GET", `/v1/participants/${otherId}/documents/${document.id}/download`, alpha)).statusCode, 404);
    assert.equal((await json(app, "DELETE", `/v1/participants/${otherId}/documents/${document.id}`, alpha)).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: `${url}/${document.id}/download` })).statusCode, 401);
    assert.equal((await json(app, "GET", `${url}/not-a-uuid/download`, alpha)).statusCode, 400);

    // Roles: read-only roles may download (audited) but not upload or delete; support workers get nothing.
    const finance = await addMember(app, repository, organisationId, "finance@docs.test", "finance_officer");
    const supportWorker = await addMember(app, repository, organisationId, "worker@docs.test", "support_worker");
    assert.equal((await json(app, "GET", `${url}/${document.id}/download`, finance)).statusCode, 200);
    assert.equal((await upload(app, url, finance, pdf)).statusCode, 403);
    assert.equal((await json(app, "DELETE", `${url}/${document.id}`, finance)).statusCode, 403);
    assert.equal((await json(app, "GET", `${url}/${document.id}/download`, supportWorker)).statusCode, 403);
    assert.equal((await upload(app, url, supportWorker, pdf)).statusCode, 403);

    assert.equal((await json(app, "DELETE", `${url}/${document.id}`, alpha)).statusCode, 204);
    assert.equal((await json(app, "GET", `${url}/${document.id}/download`, alpha)).statusCode, 404);
    assert.equal((await json(app, "DELETE", `${url}/${document.id}`, alpha)).statusCode, 404);
    for (const action of ["participant.document_uploaded", "participant.document_downloaded", "participant.document_deleted"]) assert.ok(repository.audits.some((event) => event.action === action && event.entityId === id && event.metadata?.documentId === document.id), `${action} is audited`);
    assert.equal(repository.audits.filter((event) => event.action === "participant.document_downloaded").length, 2);
  } finally { await app.close(); }
});

test("document uploads are rate limited and a participant's document count is capped", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("docs-limit@test.local", "Docs Limit") });
    const cookie = { cookie: cookieFrom(owner) };
    const id = (await json(app, "POST", "/v1/participants", cookie, { firstName: "Mia", lastName: "Robinson", status: "active" })).json().data.id as string;
    const url = `/v1/participants/${id}/documents`;
    const pdf = { filename: "plan.pdf", type: "application/pdf", content: samples.pdf };
    for (let index = 0; index < 199; index += 1) repository.documents.push({ id: randomUUID(), organisationId: owner.json().data.organisation.id, participantId: id, name: `seed-${index}.pdf`, category: "other", contentType: "application/pdf", sizeBytes: 1, createdAt: new Date().toISOString(), content: Buffer.from("x") });
    assert.equal((await upload(app, url, cookie, pdf)).statusCode, 201);
    const full = await upload(app, url, cookie, pdf);
    assert.deepEqual([full.statusCode, full.json().error.code], [409, "DOCUMENT_LIMIT_REACHED"]);
    const statuses = [];
    for (let index = 0; index < 30; index += 1) statuses.push((await upload(app, url, cookie, pdf)).statusCode);
    assert.equal(statuses.at(-1), 429);
    assert.equal(statuses.filter((status) => status === 429).length, 2); // 30 attempts are allowed in the window, the rest are turned away
  } finally { await app.close(); }
});

test("people can be added to the workforce directly by roles that manage recruitment", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const alphaOwner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("staff-alpha@test.local", "Staff Alpha") });
    const betaOwner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("staff-beta@test.local", "Staff Beta") });
    const [alpha, beta] = [{ cookie: cookieFrom(alphaOwner) }, { cookie: cookieFrom(betaOwner) }];
    const organisationId = alphaOwner.json().data.organisation.id as string;
    const person = { firstName: " Jack ", lastName: "Harris", email: "Jack.Harris@Staff.test", phone: "0400 555 666", jobTitle: "Support Worker", employmentType: "casual" };

    assert.equal((await app.inject({ method: "POST", url: "/v1/employees", payload: person })).statusCode, 401);
    const created = await json(app, "POST", "/v1/employees", alpha, { ...person, id: randomUUID(), organisationId: betaOwner.json().data.organisation.id, candidateId: randomUUID() });
    assert.equal(created.statusCode, 201);
    assert.deepEqual([created.json().data.firstName, created.json().data.email, created.json().data.status, created.json().data.organisationId, created.json().data.candidateId], ["Jack", "jack.harris@staff.test", "onboarding", organisationId, undefined]);
    assert.ok(repository.audits.some((event) => event.action === "employee.created" && event.entityId === created.json().data.id));

    const duplicate = await json(app, "POST", "/v1/employees", alpha, { ...person, email: "JACK.HARRIS@staff.test", status: "active" });
    assert.deepEqual([duplicate.statusCode, duplicate.json().error.code], [409, "EMPLOYEE_EXISTS"]);
    // The same email in another organisation is a different person on a different team.
    assert.equal((await json(app, "POST", "/v1/employees", beta, { ...person, status: "active" })).json().data.status, "active");
    assert.deepEqual([(await json(app, "GET", "/v1/employees", alpha)).json().data.length, (await json(app, "GET", "/v1/employees", beta)).json().data.length], [1, 1]);

    for (const bad of [{ ...person, email: "nope" }, { ...person, firstName: "" }, { ...person, jobTitle: "x".repeat(121) }, { ...person, employmentType: "" }, { ...person, status: "terminated" }, { ...person, phone: "0".repeat(41) }]) {
      assert.equal((await json(app, "POST", "/v1/employees", alpha, { ...bad, email: bad.email === "nope" ? "nope" : `other-${randomUUID()}@staff.test` })).statusCode, 400);
    }
    const hr = await addMember(app, repository, organisationId, "hr@staff.test", "hr_manager");
    assert.equal((await json(app, "POST", "/v1/employees", hr, { ...person, email: "amelia@staff.test", firstName: "Amelia" })).statusCode, 201);
    for (const role of ["roster_coordinator", "support_worker", "finance_officer", "auditor"] as const) {
      const member = await addMember(app, repository, organisationId, `${role}@staff.test`, role);
      assert.equal((await json(app, "POST", "/v1/employees", member, { ...person, email: `${role}-new@staff.test` })).statusCode, 403, `${role} cannot add people`);
    }
    assert.equal(repository.employees.filter((employee) => employee.organisationId === organisationId).length, 2);
  } finally { await app.close(); }
});

test("Indeed: the feed lists only roles switched on for Indeed, each with a readable public page that leads to Apply", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234", logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("indeed-owner@test.local", "Harbour & Co <Care>") });
    const cookie = { cookie: cookieFrom(owner) };
    const slug = owner.json().data.organisation.slug;
    const role = { title: "Disability Support Worker", location: "Parramatta, NSW 2150", employmentType: "casual", description: "Support participants in the community.\n\n- Driver licence\n- NDIS worker screening\n\nTricky ]]> <b>text</b> & more" };
    const indeed = (await app.inject({ method: "POST", url: "/v1/jobs", headers: cookie, payload: { ...role, status: "open", channels: ["Indeed"] } })).json().data.id;
    await app.inject({ method: "POST", url: "/v1/jobs", headers: cookie, payload: { ...role, title: "Careers only", status: "open", channels: ["Careers page"] } });
    await app.inject({ method: "POST", url: "/v1/jobs", headers: cookie, payload: { ...role, title: "No channels recorded", status: "open", channels: [] } });
    const paused = (await app.inject({ method: "POST", url: "/v1/jobs", headers: cookie, payload: { ...role, title: "Paused later", status: "open", channels: ["Indeed", "Careers page"] } })).json().data.id;
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/jobs/${paused}`, headers: cookie, payload: { ...role, title: "Paused later", status: "paused" } })).statusCode, 200);

    const feed = await app.inject({ method: "GET", url: "/v1/public/feeds/indeed.xml" });
    assert.equal(feed.statusCode, 200);
    assert.match(feed.headers["content-type"] as string, /application\/xml/);
    const xml = feed.body;
    assert.equal((xml.match(/<job>/g) ?? []).length, 1, "only the open role switched on for Indeed");
    assert.match(xml, new RegExp(`<referencenumber>${indeed}</referencenumber>`));
    assert.match(xml, /<company>Harbour &amp; Co &lt;Care&gt;<\/company>/);
    assert.match(xml, /<city>Parramatta<\/city>\s*<state>NSW<\/state>\s*<country>AU<\/country>\s*<postalcode>2150<\/postalcode>/);
    assert.match(xml, /<jobtype>casual<\/jobtype>/);
    assert.match(xml, /<url>[^<]*\/v1\/public\/jobs\/[0-9a-f-]+\/page\?source=Indeed<\/url>/);
    // The description is HTML inside CDATA, with the typed list kept and anything typed as markup escaped.
    assert.match(xml, /<description><!\[CDATA\[<p>Support participants in the community\.<\/p>\n<ul><li>Driver licence<\/li><li>NDIS worker screening<\/li><\/ul>/);
    assert.match(xml, /Tricky \]\]&gt; &lt;b&gt;text&lt;\/b&gt; &amp; more/);
    assert.equal((xml.match(/\]\]>/g) ?? []).length, 1, "nothing typed can end the CDATA section early");
    assert.doesNotMatch(xml, /Careers only|No channels recorded|Paused later/);

    const page = await app.inject({ method: "GET", url: `/v1/public/jobs/${indeed}/page` });
    assert.equal(page.statusCode, 200);
    assert.match(page.headers["content-type"] as string, /text\/html/);
    assert.match(page.headers["content-security-policy"] as string, /script-src|default-src 'none'/);
    assert.match(page.body, /<h1>Disability Support Worker<\/h1>/);
    assert.match(page.body, /"@type":"JobPosting"/);
    assert.match(page.body, /"addressRegion":"NSW"/);
    assert.doesNotMatch(page.body, /<b>text<\/b>/, "typed markup is shown as text");
    assert.match(page.body, new RegExp(`href="[^"]*#/careers/${slug}\\?job=${indeed}"`));
    assert.equal((await app.inject({ method: "GET", url: `/v1/public/jobs/${paused}/page` })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: "/v1/public/jobs/not-a-uuid/page" })).statusCode, 404);

    // Indeed sends applicants to the role on the careers page: it opens there by link only, and takes applications.
    const listed = await app.inject({ method: "GET", url: `/v1/public/careers/${slug}` });
    assert.deepEqual(listed.json().data.jobs.map((job: { title: string }) => job.title), ["Careers only", "No channels recorded"].filter((title) => listed.json().data.jobs.some((job: { title: string }) => job.title === title)));
    assert.equal(listed.json().data.jobs.some((job: { id: string }) => job.id === indeed), false);
    const linked = await app.inject({ method: "GET", url: `/v1/public/careers/${slug}?job=${indeed}` });
    assert.equal(linked.json().data.jobs.some((job: { id: string }) => job.id === indeed), true);
    const person = { firstName: "Ana", lastName: "Silva", email: "ana@example.com", location: "Penrith, NSW" };
    assert.equal((await app.inject({ method: "POST", url: `/v1/public/careers/${slug}/jobs/${indeed}/apply`, payload: person })).statusCode, 201);
  } finally {
    await app.close();
  }
});

test("public careers page lists only advertised open roles and takes applications into the pipeline", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234", logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("careers-owner@test.local", "Careers Test") });
    const cookie = { cookie: cookieFrom(owner) };
    const slug = owner.json().data.organisation.slug;
    const role = { title: "Disability Support Worker", location: "Parramatta, NSW", employmentType: "casual", description: "Support participants in the community." };
    const open = await app.inject({ method: "POST", url: "/v1/jobs", headers: cookie, payload: { ...role, status: "open", channels: ["SEEK", "Careers page"] } });
    await app.inject({ method: "POST", url: "/v1/jobs", headers: cookie, payload: { ...role, title: "Draft role", status: "draft", channels: ["Careers page"] } });
    await app.inject({ method: "POST", url: "/v1/jobs", headers: cookie, payload: { ...role, title: "SEEK only role", status: "open", channels: ["SEEK"] } });
    // A role saved before the label was renamed still counts as on the careers page.
    await app.inject({ method: "POST", url: "/v1/jobs", headers: cookie, payload: { ...role, title: "Team Leader", status: "open", channels: ["Provider careers page"] } });
    const jobId = open.json().data.id;

    const page = await app.inject({ method: "GET", url: `/v1/public/careers/${slug}` });
    assert.equal(page.statusCode, 200);
    assert.deepEqual(page.json().data.jobs.map((job: { title: string }) => job.title).sort(), ["Disability Support Worker", "Team Leader"]);
    assert.deepEqual(Object.keys(page.json().data.organisation).sort(), ["name", "slug"]);
    assert.equal((await app.inject({ method: "GET", url: "/v1/public/careers/no-such-provider" })).statusCode, 404);

    const person = { firstName: "Sam", lastName: "Lee", email: "Sam.Lee@example.com", location: "Ryde, NSW", message: "Five years in community support." };
    assert.equal((await app.inject({ method: "POST", url: `/v1/public/careers/${slug}/jobs/${jobId}/apply`, payload: { ...person, email: "not-an-email" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: `/v1/public/careers/${slug}/jobs/${jobId}/apply`, payload: { ...person, website: "http://spam.example" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: `/v1/public/careers/${slug}/jobs/${jobId}/apply`, payload: { ...person, score: 100 } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: `/v1/public/careers/${slug}/jobs/${jobId}/apply`, payload: person })).statusCode, 201);
    assert.equal((await app.inject({ method: "POST", url: `/v1/public/careers/${slug}/jobs/${jobId}/apply`, payload: person })).statusCode, 201);

    const pipeline = await app.inject({ method: "GET", url: "/v1/candidates", headers: cookie });
    const applied = pipeline.json().data.filter((candidate: { email: string }) => candidate.email === "sam.lee@example.com");
    assert.equal(applied.length, 1);
    assert.equal(applied[0].stage, "applied");
    assert.equal(applied[0].source, "careers");
    assert.equal(applied[0].jobId, jobId);
  } finally {
    await app.close();
  }
});

test("shared job board lists opted-in roles from every business and public endpoints allow any website", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: "test-secret-that-is-long-enough-1234", logger: false });
  try {
    const role = { location: "Sydney, NSW", employmentType: "casual", description: "Support participants in the community.", status: "open" };
    const first = { cookie: cookieFrom(await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("board-a@test.local", "Board Alpha") })) };
    const second = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("board-b@test.local", "Board Beta") });
    await app.inject({ method: "POST", url: "/v1/jobs", headers: first, payload: { ...role, title: "Support Worker", channels: ["VivaWorkbench job board"] } });
    await app.inject({ method: "POST", url: "/v1/jobs", headers: first, payload: { ...role, title: "Careers page only", channels: ["Provider careers page"] } });
    const beta = await app.inject({ method: "POST", url: "/v1/jobs", headers: { cookie: cookieFrom(second) }, payload: { ...role, title: "Team Leader", channels: ["VivaWorkbench job board", "SEEK"] } });

    const board = await app.inject({ method: "GET", url: "/v1/public/jobs" });
    assert.equal(board.statusCode, 200);
    assert.deepEqual(board.json().data.jobs.map((job: { title: string }) => job.title).sort(), ["Support Worker", "Team Leader"]);
    assert.equal(board.json().data.hasMore, false);
    const searched = await app.inject({ method: "GET", url: "/v1/public/jobs?search=beta" });
    assert.deepEqual(searched.json().data.jobs.map((job: { organisation: { name: string } }) => job.organisation.name), ["Board Beta"]);
    assert.equal((await app.inject({ method: "GET", url: "/v1/public/jobs?limit=500" })).statusCode, 400);
    const paged = await app.inject({ method: "GET", url: "/v1/public/jobs?limit=1" });
    assert.equal(paged.json().data.jobs.length, 1);
    assert.equal(paged.json().data.hasMore, true);

    // A role on the shared board accepts applications through its organisation.
    const slug = second.json().data.organisation.slug;
    const applied = await app.inject({ method: "POST", url: `/v1/public/careers/${slug}/jobs/${beta.json().data.id}/apply`, headers: { origin: "https://www.a-providers-own-site.example" }, payload: { firstName: "Riley", lastName: "Chen", email: "riley@example.com", location: "Ryde, NSW" } });
    assert.equal(applied.statusCode, 201);
    // Public endpoints answer any website; the workspace API does not.
    assert.equal(applied.headers["access-control-allow-origin"], "https://www.a-providers-own-site.example");
    assert.equal(applied.headers["access-control-allow-credentials"], undefined);
    const preflight = await app.inject({ method: "OPTIONS", url: `/v1/public/careers/${slug}/jobs/${beta.json().data.id}/apply`, headers: { origin: "https://www.a-providers-own-site.example", "access-control-request-method": "POST", "access-control-request-headers": "content-type" } });
    assert.equal(preflight.headers["access-control-allow-origin"], "https://www.a-providers-own-site.example");
    const privateCall = await app.inject({ method: "GET", url: "/v1/jobs", headers: { origin: "https://www.a-providers-own-site.example" } });
    assert.equal(privateCall.headers["access-control-allow-origin"], undefined);
  } finally {
    await app.close();
  }
});

test("a placeholder assistant key counts as not configured", async () => {
  const { assistantConfigured, looksLikePlaceholder } = await import("./ai/assistant.js");
  assert.equal(looksLikePlaceholder("your-key-here"), true);
  assert.equal(looksLikePlaceholder("changeme-changeme-changeme"), true);
  assert.equal(looksLikePlaceholder("sk-ant-api03-abcdefghijklmnopqrstuvwxyz"), false);
  const before = { enabled: process.env.AI_ASSISTANT_ENABLED, key: process.env.ANTHROPIC_API_KEY, token: process.env.ANTHROPIC_AUTH_TOKEN };
  try {
    process.env.AI_ASSISTANT_ENABLED = "true"; delete process.env.ANTHROPIC_AUTH_TOKEN;
    process.env.ANTHROPIC_API_KEY = "your-key-here";
    assert.equal(assistantConfigured(), false);
    process.env.ANTHROPIC_API_KEY = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz";
    assert.equal(assistantConfigured(), true);
  } finally {
    for (const [name, value] of [["AI_ASSISTANT_ENABLED", before.enabled], ["ANTHROPIC_API_KEY", before.key], ["ANTHROPIC_AUTH_TOKEN", before.token]] as const) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

test("each rate-limited route counts separately in the database store", async () => {
  const { routeNamespace } = await import("./security/rate-limit-store.js");
  // The shape @fastify/rate-limit passes to store.child(): limit settings at the top, the route under routeInfo.
  const login = routeNamespace("global", { routeInfo: { method: "POST", url: "/v1/auth/login" } });
  const apply = routeNamespace("global", { routeInfo: { method: "POST", url: "/v1/public/careers/:slug/jobs/:jobId/apply" } });
  assert.notEqual(login, apply);
  assert.equal(login, "global:POST:/v1/auth/login");
  // A route the store cannot identify must fail loudly instead of silently sharing one counter.
  assert.throws(() => routeNamespace("global", {}));
});

// ── Roles, permissions and invitations ─────────────────────────────────────────
/** A multipart body with one file in `field` (default `audio`) plus text fields. */
function audioUpload(app: ReturnType<typeof buildApp>, method: "POST" | "PUT", url: string, headers: Record<string, string>, content: Buffer, fields: Record<string, string> = {}, field = "audio") {
  const boundary = `----providertest${randomUUID()}`;
  const parts: Buffer[] = Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${field}"; filename="note.webm"\r\ncontent-type: audio/webm\r\n\r\n`), content, Buffer.from("\r\n"), Buffer.from(`--${boundary}--\r\n`));
  return app.inject({ method, url, headers: { ...headers, "content-type": `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat(parts) });
}
/** Smallest buffer that carries the WebM (EBML) signature. */
const webmSample = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(60, 7)]);

test("admins manage custom roles, invitations and member access without escalating privileges", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  const origin = { origin: "http://localhost:5173" };
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("access-owner@test.local", "Access Test") });
    const ownerCookie = { cookie: cookieFrom(owner), ...origin };
    const organisationId = owner.json().data.organisation.id;
    assert.deepEqual(owner.json().data.permissions.access, ["read", "manage"]);
    assert.equal(owner.json().data.roleName, "Owner");

    const catalogue = await app.inject({ method: "GET", url: "/v1/access/catalogue", headers: ownerCookie });
    assert.equal(catalogue.statusCode, 200);
    assert.ok(catalogue.json().data.resources.some((resource: { key: string }) => resource.key === "shift_notes"));
    assert.equal(catalogue.json().data.builtInRoles.length, 8);

    // Validation: unknown permissions, empty permission sets and an owner/administrator base are all refused.
    assert.equal((await app.inject({ method: "POST", url: "/v1/access/roles", headers: ownerCookie, payload: { name: "Typo", baseRole: "roster_coordinator", permissions: { roster: ["fly"] } } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/v1/access/roles", headers: ownerCookie, payload: { name: "Empty", baseRole: "roster_coordinator", permissions: {} } })).statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: "/v1/access/roles", headers: ownerCookie, payload: { name: "Sneaky", baseRole: "administrator", permissions: { roster: ["read"] } } })).statusCode, 400);

    const created = await app.inject({ method: "POST", url: "/v1/access/roles", headers: ownerCookie, payload: { name: "Team leader", description: "Rosters and reviews notes", baseRole: "roster_coordinator", permissions: { roster: ["manage", "read"], shift_notes: ["read", "review"], access: ["read", "manage"], participants: ["read"] } } });
    assert.equal(created.statusCode, 201);
    const teamLeader = created.json().data;
    assert.deepEqual(teamLeader.permissions.roster, ["read", "manage"], "actions are stored in catalogue order");
    assert.equal((await app.inject({ method: "POST", url: "/v1/access/roles", headers: ownerCookie, payload: { name: "team LEADER", baseRole: "auditor", permissions: { reports: ["read"] } } })).statusCode, 409, "role names are unique, case-insensitively");

    // Invite with the custom role and accept through the public link.
    const invite = await app.inject({ method: "POST", url: "/v1/access/invitations", headers: ownerCookie, payload: { email: "leader@test.local", customRoleId: teamLeader.id } });
    assert.equal(invite.statusCode, 201);
    const token = new URL(invite.json().data.acceptUrl.replace("/#/", "/")).searchParams.get("token")!;
    assert.ok(token.length >= 40);
    assert.equal((await app.inject({ method: "POST", url: "/v1/access/invitations", headers: ownerCookie, payload: { email: "leader@test.local", role: "auditor" } })).statusCode, 409, "one pending invitation per email");
    const preview = await app.inject({ method: "GET", url: `/v1/auth/invitations/${token}` });
    assert.equal(preview.statusCode, 200);
    assert.deepEqual(preview.json().data.roleName, "Team leader");
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/accept-invitation", payload: { token, firstName: "Lee", lastName: "Leader", password: "short" } })).statusCode, 400);
    const accepted = await app.inject({ method: "POST", url: "/v1/auth/accept-invitation", payload: { token, firstName: "Lee", lastName: "Leader", password: "LeaderSecure123!" } });
    assert.equal(accepted.statusCode, 201);
    assert.equal(accepted.json().data.roleName, "Team leader");
    assert.equal(accepted.json().data.role, "roster_coordinator");
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/accept-invitation", payload: { token, firstName: "Lee", lastName: "Again", password: "LeaderSecure123!" } })).statusCode, 404, "an invitation works once");
    const leaderId = accepted.json().data.id;
    const leaderCookie = { cookie: cookieFrom(accepted), ...origin };

    // The custom role's permissions are what the API enforces.
    assert.equal((await app.inject({ method: "GET", url: "/v1/shifts", headers: leaderCookie })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: "/v1/finance", headers: leaderCookie })).statusCode, 403);
    assert.equal((await app.inject({ method: "GET", url: "/v1/shift-notes", headers: leaderCookie })).statusCode, 200);

    // No escalation: the leader holds access.manage but cannot grant finance, make administrators, or edit their own role.
    assert.equal((await app.inject({ method: "POST", url: "/v1/access/roles", headers: leaderCookie, payload: { name: "Money", baseRole: "finance_officer", permissions: { finance: ["read"] } } })).json().error.code, "PERMISSION_ESCALATION");
    assert.equal((await app.inject({ method: "POST", url: "/v1/access/invitations", headers: leaderCookie, payload: { email: "admin2@test.local", role: "administrator" } })).statusCode, 403);
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/access/roles/${teamLeader.id}`, headers: leaderCookie, payload: { name: "Team leader", baseRole: "roster_coordinator", permissions: { roster: ["read"] } } })).json().error.code, "SELF_CHANGE");
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/access/members/${owner.json().data.id}`, headers: leaderCookie, payload: { role: "auditor" } })).json().error.code, "OWNER_REQUIRED");
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/access/members/${leaderId}`, headers: leaderCookie, payload: { role: "auditor" } })).json().error.code, "SELF_CHANGE");
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/access/members/${owner.json().data.id}`, headers: ownerCookie, payload: { role: "auditor" } })).json().error.code, "SELF_CHANGE", "the owner cannot demote themselves either");

    // Roles in use cannot be deleted; members can be moved, suspended (blocked at once) and reactivated.
    assert.equal((await app.inject({ method: "DELETE", url: `/v1/access/roles/${teamLeader.id}`, headers: ownerCookie })).statusCode, 409);
    const members = await app.inject({ method: "GET", url: "/v1/access/members", headers: ownerCookie });
    assert.equal(members.json().data.find((member: { userId: string }) => member.userId === leaderId).customRole.name, "Team leader");
    const suspended = await app.inject({ method: "POST", url: `/v1/access/members/${leaderId}/suspend`, headers: ownerCookie });
    assert.equal(suspended.json().data.status, "suspended");
    const blocked = await app.inject({ method: "GET", url: "/v1/shifts", headers: leaderCookie });
    assert.equal(blocked.statusCode, 403);
    assert.equal(blocked.json().error.code, "ACCESS_SUSPENDED");
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "leader@test.local", password: "LeaderSecure123!" } })).json().error.code, "ACCESS_SUSPENDED");
    assert.equal((await app.inject({ method: "POST", url: `/v1/access/members/${leaderId}/reactivate`, headers: ownerCookie })).json().data.status, "active");
    const moved = await app.inject({ method: "PATCH", url: `/v1/access/members/${leaderId}`, headers: ownerCookie, payload: { role: "auditor" } });
    assert.equal(moved.statusCode, 200);
    assert.equal(moved.json().data.customRole, undefined);
    assert.equal((await app.inject({ method: "GET", url: "/v1/auth/me", headers: leaderCookie })).json().data.roleName, "Auditor", "role changes apply to existing sessions");
    assert.equal((await app.inject({ method: "DELETE", url: `/v1/access/roles/${teamLeader.id}`, headers: ownerCookie })).statusCode, 204);

    // Invitations can be revoked, and revoked links stop working.
    const second = await app.inject({ method: "POST", url: "/v1/access/invitations", headers: ownerCookie, payload: { email: "worker@test.local", role: "support_worker" } });
    const secondToken = new URL(second.json().data.acceptUrl.replace("/#/", "/")).searchParams.get("token")!;
    assert.equal((await app.inject({ method: "GET", url: "/v1/access/invitations", headers: ownerCookie })).json().data.length, 1);
    assert.equal((await app.inject({ method: "DELETE", url: `/v1/access/invitations/${second.json().data.id}`, headers: ownerCookie })).statusCode, 204);
    assert.equal((await app.inject({ method: "GET", url: `/v1/auth/invitations/${secondToken}` })).statusCode, 404);

    // Another organisation cannot see or touch these members or roles.
    const other = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("other-owner@test.local", "Other Org") });
    const otherCookie = { cookie: cookieFrom(other), ...origin };
    assert.ok(!(await app.inject({ method: "GET", url: "/v1/access/members", headers: otherCookie })).json().data.some((member: { userId: string }) => member.userId === leaderId));
    assert.equal((await app.inject({ method: "POST", url: `/v1/access/members/${leaderId}/suspend`, headers: otherCookie })).statusCode, 404);
    assert.ok(repository.audits.some((event) => event.action === "member.role_changed" && event.organisationId === organisationId));
    assert.ok(repository.audits.some((event) => event.action === "invitation.accepted"));
  } finally { await app.close(); }
});

test("support workers submit, revise and attach audio to shift notes; reviewers approve or return them", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  const origin = { origin: "http://localhost:5173" };
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("notes-owner@test.local", "Notes Test") });
    const ownerCookie = { cookie: cookieFrom(owner), ...origin };
    const organisationId = owner.json().data.organisation.id;
    const workerEmail = "notes-worker@test.local";
    const { cookie: workerCookieValue } = await addMember(app, repository, organisationId, workerEmail, "support_worker");
    const workerCookie = { cookie: workerCookieValue, ...origin };
    const employeeId = randomUUID();
    repository.employees.push({ id: employeeId, organisationId, firstName: "Team", lastName: "Member", email: workerEmail, jobTitle: "Support Worker", employmentType: "casual", status: "active", createdAt: new Date().toISOString() });
    const participant = await app.inject({ method: "POST", url: "/v1/participants", headers: ownerCookie, payload: { firstName: "Grace", lastName: "Martin", status: "active" } });
    const shift = await app.inject({ method: "POST", url: "/v1/shifts", headers: ownerCookie, payload: { participantId: participant.json().data.id, employeeId, startsAt: fromNow(-10 * 60_000), endsAt: fromNow(HOUR), status: "published" } });
    const shiftId = shift.json().data.id;
    const notesUrl = `/v1/shifts/${shiftId}/notes`;
    const note = { body: "Grace enjoyed a walk to the park and chose lunch independently.", wellbeing: "good", goals: "Practised road safety at two crossings.", incidentOccurred: false };

    assert.equal((await app.inject({ method: "POST", url: notesUrl, headers: workerCookie, payload: note })).json().error.code, "SHIFT_NOT_ACTIONABLE", "notes need a started shift");
    assert.equal((await app.inject({ method: "POST", url: `/v1/shifts/${shiftId}/clock-in`, headers: workerCookie })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: notesUrl, headers: workerCookie, payload: { ...note, body: "short" } })).statusCode, 400);
    const created = await app.inject({ method: "POST", url: notesUrl, headers: workerCookie, payload: note });
    assert.equal(created.statusCode, 201);
    const noteId = created.json().data.id;
    assert.equal(created.json().data.status, "submitted");
    assert.equal(created.json().data.participantName, "Grace Martin");

    // Voice recording: signature-checked, stored, and played back to the author and reviewers only.
    assert.equal((await audioUpload(app, "PUT", `/v1/shift-notes/${noteId}/audio`, workerCookie, Buffer.from("not really audio, just text"))).statusCode, 415);
    const attached = await audioUpload(app, "PUT", `/v1/shift-notes/${noteId}/audio`, workerCookie, webmSample, { durationSeconds: "42" });
    assert.equal(attached.statusCode, 200);
    assert.equal(attached.json().data.hasAudio, true);
    assert.equal(attached.json().data.audioContentType, "audio/webm");
    assert.equal(attached.json().data.audioDurationSeconds, 42);
    const played = await app.inject({ method: "GET", url: `/v1/shift-notes/${noteId}/audio`, headers: ownerCookie });
    assert.equal(played.statusCode, 200);
    assert.ok(played.rawPayload.equals(webmSample));
    assert.equal(played.headers["content-type"], "audio/webm");
    assert.doesNotMatch(JSON.stringify((await app.inject({ method: "GET", url: "/v1/shift-notes", headers: ownerCookie })).json()), /"audio":/, "lists never carry recording bytes");

    // Transcription is off unless the deployment enables external AI for this organisation.
    assert.equal((await audioUpload(app, "POST", `/v1/shifts/${shiftId}/transcribe`, workerCookie, webmSample)).json().error.code, "AI_NOT_CONFIGURED");

    // Review: the worker cannot review; a return needs a reason; the worker revises; then approval is final.
    assert.equal((await app.inject({ method: "POST", url: `/v1/shift-notes/${noteId}/review`, headers: workerCookie, payload: { decision: "approved" } })).statusCode, 403);
    assert.equal((await app.inject({ method: "POST", url: `/v1/shift-notes/${noteId}/review`, headers: ownerCookie, payload: { decision: "returned" } })).statusCode, 400);
    const returned = await app.inject({ method: "POST", url: `/v1/shift-notes/${noteId}/review`, headers: ownerCookie, payload: { decision: "returned", comment: "Please add how long the walk took." } });
    assert.equal(returned.json().data.status, "returned");
    assert.equal(returned.json().data.reviewedByName, "Test Owner");
    const workerQueue = await app.inject({ method: "GET", url: "/v1/shift-notes?status=returned", headers: workerCookie });
    assert.equal(workerQueue.json().data.length, 1);
    assert.equal(workerQueue.json().meta.total, 1);
    const revised = await app.inject({ method: "PATCH", url: `/v1/shift-notes/${noteId}`, headers: workerCookie, payload: { body: `${note.body} The walk took about 40 minutes.` } });
    assert.equal(revised.json().data.status, "submitted");
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/shift-notes/${noteId}`, headers: ownerCookie, payload: { body: "Rewritten by someone else entirely." } })).statusCode, 403, "only the author edits a note");
    const approved = await app.inject({ method: "POST", url: `/v1/shift-notes/${noteId}/review`, headers: ownerCookie, payload: { decision: "approved" } });
    assert.equal(approved.json().data.status, "approved");
    assert.equal((await app.inject({ method: "POST", url: `/v1/shift-notes/${noteId}/review`, headers: ownerCookie, payload: { decision: "approved" } })).statusCode, 409);
    assert.equal((await app.inject({ method: "PATCH", url: `/v1/shift-notes/${noteId}`, headers: workerCookie, payload: { body: "Trying to change an approved note." } })).statusCode, 409);

    // Clock-out puts the completion note in the same review queue.
    assert.equal((await app.inject({ method: "POST", url: `/v1/shifts/${shiftId}/clock-out`, headers: workerCookie, payload: { completionNote: "Shift finished; Grace is settled at home." } })).statusCode, 200);
    const shiftNotes = await app.inject({ method: "GET", url: notesUrl, headers: workerCookie });
    assert.deepEqual(shiftNotes.json().data.map((item: { kind: string }) => item.kind), ["progress", "completion"]);
    assert.equal((await app.inject({ method: "GET", url: "/v1/shift-notes?status=submitted", headers: ownerCookie })).json().meta.total, 1);
    assert.equal((await app.inject({ method: "POST", url: notesUrl, headers: workerCookie, payload: { ...note, body: "A late note added after the shift finished." } })).statusCode, 201, "late notes are allowed within a week");

    // Other workers and other organisations see nothing.
    const { cookie: otherWorker } = await addMember(app, repository, organisationId, "other-worker@test.local", "support_worker");
    assert.equal((await app.inject({ method: "GET", url: notesUrl, headers: { cookie: otherWorker } })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: `/v1/shift-notes/${noteId}`, headers: { cookie: otherWorker } })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: `/v1/shift-notes/${noteId}/audio`, headers: { cookie: otherWorker } })).statusCode, 404);
    const stranger = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("stranger@test.local", "Elsewhere") });
    assert.equal((await app.inject({ method: "GET", url: `/v1/shift-notes/${noteId}`, headers: { cookie: cookieFrom(stranger) } })).statusCode, 404);
    assert.ok(repository.audits.some((event) => event.action === "shift_note.approved" && event.entityId === noteId));
    // Recorded last so the counts above stay about the worker's own notes.
    // A supervisor may add a note for a shift (for example a handover taken by phone). It is saved under their own name, never the worker's.
    const supervised = await app.inject({ method: "POST", url: notesUrl, headers: ownerCookie, payload: { ...note, body: "Handover taken by phone: support delivered as planned." } });
    assert.equal(supervised.statusCode, 201, "someone who can review notes can add one");
    assert.notEqual(supervised.json().data.authorUserId, created.json().data.authorUserId, "and it is recorded as theirs");
  } finally { await app.close(); }
});

test("shift-note queues raise notifications for reviewers and for the worker whose note was returned", async () => {
  const { buildNotifications } = await import("./routes/notifications.js");
  const now = new Date("2026-11-21T00:00:00Z");
  const reviewer = buildNotifications({ role: "roster_coordinator", shifts: [], notesAwaitingReview: { count: 3, latestId: "n3", latestAt: "2026-11-20T23:00:00Z", oldestPendingAt: "2026-11-19T10:00:00Z" } }, now);
  assert.equal(reviewer[0]?.page, "notes");
  assert.equal(reviewer[0]?.severity, "warning", "notes waiting over a day are a warning");
  assert.match(reviewer[0]!.title, /3 shift notes awaiting review/);
  const worker = buildNotifications({ role: "support_worker", shifts: [], notesReturnedToMe: { count: 1, latestId: "n1", latestAt: "2026-11-20T22:00:00Z" } }, now);
  assert.equal(worker[0]?.page, "shifts");
  assert.equal(worker[0]?.title, "A shift note was returned to you");
  assert.equal(buildNotifications({ role: "roster_coordinator", shifts: [], notesAwaitingReview: { count: 0 } }, now).length, 0);
});

test("cached repository: reads are reused, kept per organisation, and cleared by writes", async () => {
  const { MemoryCache } = await import("./cache/cache.js");
  const { withCache } = await import("./cache/cached-repository.js");
  const calls: string[] = [];
  const jobs: Record<string, string[]> = { a: ["Support Worker"], b: ["Nurse"] };
  const fake = {
    listJobs: async (organisationId: string) => { calls.push(`listJobs:${organisationId}`); return (jobs[organisationId] ?? []).map((title) => ({ title })); },
    createJob: async (organisationId: string, _actor: string, input: { title: string }) => { calls.push("createJob"); (jobs[organisationId] ??= []).push(input.title); return { title: input.title }; },
    getPrincipal: async (userId: string) => { calls.push("getPrincipal"); return { userId }; },
    getParticipant: async (_organisationId: string, id: string) => { calls.push("getParticipant"); return id === "known" ? { id } : undefined; },
    appendAudit: async () => { calls.push("appendAudit"); },
    close: async () => {},
  };
  const repository = withCache(fake as never, new MemoryCache());
  const count = (name: string) => calls.filter((call) => call === name).length;

  assert.deepEqual(await repository.listJobs("a"), [{ title: "Support Worker" }]);
  assert.deepEqual(await repository.listJobs("a"), [{ title: "Support Worker" }]);
  assert.equal(count("listJobs:a"), 1, "second read is served from the cache");
  assert.deepEqual(await repository.listJobs("b"), [{ title: "Nurse" }], "another organisation never sees organisation a's entry");

  await repository.appendAudit({} as never);
  await repository.listJobs("a");
  assert.equal(count("listJobs:a"), 1, "writing an audit event does not clear the cache");

  await repository.createJob("a", "user", { title: "Coordinator" } as never);
  assert.equal((await repository.listJobs("a")).length, 2, "a write clears its organisation, so the next read is fresh");
  await repository.listJobs("b");
  assert.equal(count("listJobs:b"), 1, "and leaves other organisations cached");

  await repository.getPrincipal("u", "a"); await repository.getPrincipal("u", "a");
  assert.equal(count("getPrincipal"), 2, "sign-in and permission lookups are never cached");

  assert.equal(await repository.getParticipant("a", "missing"), undefined);
  assert.equal(await repository.getParticipant("a", "missing"), undefined);
  assert.equal(count("getParticipant"), 1, "a not-found answer is cached too");
  assert.equal(repository.cacheStats().hits >= 3, true);

  // Time windows a few seconds apart are the same question; a different minute is not.
  let shiftCalls = 0;
  const shifts = withCache({ listShifts: async () => { shiftCalls += 1; return []; }, close: async () => {} } as never, new MemoryCache());
  await shifts.listShifts("a", { from: new Date("2026-11-21T02:00:05Z"), to: new Date("2026-11-28T02:00:05Z") } as never);
  await shifts.listShifts("a", { to: new Date("2026-11-28T02:00:40Z"), from: new Date("2026-11-21T02:00:40Z") } as never);
  assert.equal(shiftCalls, 1);
  await shifts.listShifts("a", { from: new Date("2026-11-21T02:03:00Z"), to: new Date("2026-11-28T02:03:00Z") } as never);
  assert.equal(shiftCalls, 2);
});

test("cached repository: a failing cache never breaks a request", async () => {
  const { withCache } = await import("./cache/cached-repository.js");
  const { RedisCache } = await import("./cache/cache.js");
  // Nothing listens on this port: every cache command fails, and each read must still be answered by the repository.
  const cache = new RedisCache("redis://127.0.0.1:1");
  const repository = withCache({ listJobs: async () => [{ title: "Support Worker" }], createJob: async () => ({ title: "x" }), close: async () => {} } as never, cache);
  assert.deepEqual(await repository.listJobs("a"), [{ title: "Support Worker" }]);
  assert.deepEqual(await repository.createJob("a", "user", {} as never), { title: "x" });
  await repository.close();
});

test("shift offers: accepting assigns the shift, closes other offers, and refuses clashes", async () => {
  const repository = new MemoryRepository();
  const organisationId = randomUUID();
  const person = (firstName: string, email: string) => { const employee = { id: randomUUID(), organisationId, firstName, lastName: "Worker", email, jobTitle: "Support Worker", status: "active" }; repository.employees.push(employee as never); return employee; };
  const shift = (startsIn: number, hours: number, employeeId?: string) => { const starts = Date.now() + startsIn * 3_600_000; const stored = { id: randomUUID(), organisationId, participantId: randomUUID(), participantName: "Mia Chen", employeeId, startsAt: new Date(starts).toISOString(), endsAt: new Date(starts + hours * 3_600_000).toISOString(), status: "published", location: "Parramatta", notes: "" }; repository.shifts.push(stored as never); return stored; };
  const ava = person("Ava", "ava@example.com"), priya = person("Priya", "priya@example.com");
  const open = shift(24, 3);
  const expiresAt = new Date(Date.now() + 3_600_000);

  const toAva = await repository.createShiftOffer(organisationId, "manager", { shiftId: open.id, employeeId: ava.id, message: "Can you take this one?", expiresAt });
  const toPriya = await repository.createShiftOffer(organisationId, "manager", { shiftId: open.id, employeeId: priya.id, message: "", expiresAt });
  assert.equal(toAva.ok && toPriya.ok, true);
  assert.deepEqual(await repository.createShiftOffer(organisationId, "manager", { shiftId: open.id, employeeId: ava.id, message: "", expiresAt }), { ok: false, reason: "already_offered" });
  assert.equal((await repository.listShiftOffers(organisationId, { workerEmail: "ava@example.com", status: "pending" })).length, 1);

  // Nobody can answer an offer made to someone else.
  assert.deepEqual(await repository.respondShiftOffer(organisationId, toAva.ok ? toAva.offer.id : "", "priya@example.com", "accept"), { ok: false, reason: "not_found" });

  const accepted = await repository.respondShiftOffer(organisationId, toAva.ok ? toAva.offer.id : "", "ava@example.com", "accept");
  assert.equal(accepted.ok && accepted.offer.status, "accepted");
  assert.equal(repository.shifts.find((item) => item.id === open.id)?.employeeId, ava.id, "the shift now belongs to the worker who accepted");
  assert.deepEqual(await repository.respondShiftOffer(organisationId, toPriya.ok ? toPriya.offer.id : "", "priya@example.com", "accept"), { ok: false, reason: "not_pending" }, "the other offer was withdrawn");
  assert.deepEqual(await repository.createShiftOffer(organisationId, "manager", { shiftId: open.id, employeeId: priya.id, message: "", expiresAt }), { ok: false, reason: "shift_unavailable" }, "a filled shift cannot be offered again");

  // A worker already rostered at that time is not offered an overlapping shift.
  const overlapping = shift(25, 2);
  assert.deepEqual(await repository.createShiftOffer(organisationId, "manager", { shiftId: overlapping.id, employeeId: ava.id, message: "", expiresAt }), { ok: false, reason: "clash" });

  // An offer that has run out cannot be accepted.
  const later = shift(72, 2);
  const stale = await repository.createShiftOffer(organisationId, "manager", { shiftId: later.id, employeeId: priya.id, message: "", expiresAt: new Date(Date.now() - 1000) });
  assert.deepEqual(await repository.respondShiftOffer(organisationId, stale.ok ? stale.offer.id : "", "priya@example.com", "accept"), { ok: false, reason: "expired" });
  assert.equal(repository.shifts.find((item) => item.id === later.id)?.employeeId, undefined);
});

test("business selector: the cookie is only a preference, and a person only reaches businesses they belong to", async () => {
  const { chosenWorkspace, workspaceCookie, WORKSPACE_COOKIE } = await import("./auth/plugin.js");
  const id = randomUUID();
  assert.equal(chosenWorkspace(`other=1; ${WORKSPACE_COOKIE}=${id}; theme=dark`), id);
  assert.equal(chosenWorkspace(`${WORKSPACE_COOKIE}=not-a-uuid`), undefined, "anything that is not an id is ignored");
  assert.equal(chosenWorkspace(undefined), undefined);
  assert.match(workspaceCookie(id), /HttpOnly; SameSite=Strict/);
  assert.match(workspaceCookie(null), /Max-Age=0/, "signing out clears the choice");

  const repository = new MemoryRepository();
  const first = await repository.registerWorkspace({ authUserId: randomUUID(), email: "owner@one.example", firstName: "Olivia", lastName: "Owner", organisationName: "First Care" } as never);
  const stranger = await repository.registerWorkspace({ authUserId: randomUUID(), email: "owner@two.example", firstName: "Sam", lastName: "Stranger", organisationName: "Other Care" } as never);
  const second = await repository.createWorkspaceForUser(first.user.id, "Second Care");
  assert.deepEqual((await repository.listUserWorkspaces(first.user.id)).map((item) => [item.organisation.name, item.role]), [["First Care", "owner"], ["Second Care", "owner"]]);
  assert.equal((await repository.getPrincipal(first.user.id, second.id))?.organisation.name, "Second Care");
  assert.equal(await repository.getPrincipal(first.user.id, stranger.organisation.id), undefined, "asking for a business you are not in finds nothing");
  assert.equal((await repository.listUserWorkspaces(stranger.user.id)).length, 1);
});

test("finance arithmetic: hours, line totals, GST and CSV cells", async () => {
  const { minutesBetween, hoursFromMinutes, lineTotal, invoiceTotals, invoiceReference, paidMinutes, csvCell } = await import("./finance/money.js");
  assert.equal(hoursFromMinutes(minutesBetween("2026-11-21T09:00:00Z", "2026-11-21T10:30:00Z")), 1.5);
  assert.equal(hoursFromMinutes(100), 1.67);
  assert.equal(lineTotal(1.67, 67.56), 112.83, "rounded once, to the cent");
  assert.equal(lineTotal(3, 0.1), 0.3, "no floating-point drift");
  // Most supports are GST-free: no GST even for a registered provider.
  assert.deepEqual(invoiceTotals([{ lineTotal: 202.68, gstFree: true }, { lineTotal: 101.34, gstFree: true }], true), { subtotal: 304.02, tax: 0, total: 304.02 });
  assert.deepEqual(invoiceTotals([{ lineTotal: 100, gstFree: false }, { lineTotal: 50, gstFree: true }], true), { subtotal: 150, tax: 10, total: 160 });
  assert.deepEqual(invoiceTotals([{ lineTotal: 100, gstFree: false }], false), { subtotal: 100, tax: 0, total: 100 }, "a provider not registered for GST never charges it");
  assert.equal(invoiceReference("INV-", 1001), "INV-1001");
  assert.equal(invoiceReference("HC", 7), "HC0007");
  assert.equal(paidMinutes({ startsAt: "2026-11-21T09:00:00Z", endsAt: "2026-11-21T12:00:00Z", clockedInAt: "2026-11-21T08:58:00Z", clockedOutAt: "2026-11-21T12:02:00Z" }), 184, "clocked time when both ends were recorded");
  assert.equal(paidMinutes({ startsAt: "2026-11-21T09:00:00Z", endsAt: "2026-11-21T12:00:00Z", clockedInAt: "2026-11-21T08:58:00Z" }), 180, "otherwise the rostered time");
  assert.equal(csvCell("=SUM(A1)"), "'=SUM(A1)", "a cell can never run as a formula");
  assert.equal(csvCell('Smith, "Jo"'), '"Smith, ""Jo"""');
  assert.equal(csvCell(-12.5), "-12.5", "negative numbers are left as numbers");
});

test("bots: the next run lands on the right hour and day in the organisation's time zone", async () => {
  const { nextRun } = await import("./bots/store.js");
  const zone = "Australia/Adelaide";
  const local = (date: Date) => new Intl.DateTimeFormat("en-AU", { timeZone: zone, weekday: "short", hour: "numeric", hourCycle: "h23" }).format(date);
  const from = new Date("2026-11-21T03:10:00Z"); // Saturday afternoon in Adelaide
  assert.equal(nextRun("manual", 7, zone, from), undefined);
  const daily = nextRun("daily", 7, zone, from)!;
  assert.match(local(daily), /Sun.*07/, "tomorrow at 7 am local time");
  assert.equal(daily.getTime() > from.getTime(), true);
  assert.match(local(nextRun("weekdays", 9, zone, from)!), /Mon.*09/, "skips the weekend");
  assert.match(local(nextRun("weekly", 8, zone, from)!), /Mon.*08/);
  const fortnight = nextRun("fortnightly", 8, zone, from)!;
  assert.match(local(fortnight), /Mon.*08/);
  const following = nextRun("fortnightly", 8, zone, fortnight)!;
  assert.equal(Math.round((following.getTime() - fortnight.getTime()) / 86_400_000), 14, "two weeks apart");
});

test("integrations: a spreadsheet is read, matched to our fields and checked for duplicates", async () => {
  const { parseCsv, readDate, readSpreadsheet } = await import("./integrations/providers/spreadsheet.js");
  const { classify, employmentType } = await import("./integrations/importer.js");
  assert.deepEqual(parseCsv('﻿Name,Note\r\n"Lee, Jordan","said ""hi""\nthen left"\r\n\r\n'), [["Name", "Note"], ["Lee, Jordan", 'said "hi"\nthen left']], "quotes, doubled quotes, line breaks and blank lines");
  assert.deepEqual(parseCsv("a;b\n1;2"), [["a", "b"], ["1", "2"]], "semicolon files");
  assert.equal(readDate("3/2/1987"), "1987-02-03", "day first, as written in Australia");
  assert.equal(readDate("12 Mar 1990"), "1990-03-12");
  assert.equal(readDate("2001-07-09"), "2001-07-09");
  assert.equal(readDate("31/02/1990"), undefined, "not a real date");
  assert.equal(readDate("01/01/2999"), undefined, "nobody is born in the future");

  const file = ["Client ID,Client Name,NDIS Number,DOB,Email Address,Mobile", "C1,Ava Nguyen,430 123 456,3/2/1987,AVA@example.com,0400 111 222", "C2,Sam Brown,12345,,not-an-email,", "C3,Cher,,,,", "C4,Ava Nguyen,,3/2/1987,,", "C5,Noah Wilson,,,,", "C6,Mia Chen,999888777,,,", "C7,Liam Patel,,,,"].join("\n");
  const reading = readSpreadsheet("participants", file);
  assert.deepEqual(reading.mapping, { firstName: null, lastName: null, fullName: "Client Name", ndisNumber: "NDIS Number", dateOfBirth: "DOB", email: "Email Address", phone: "Mobile", externalId: "Client ID" });
  assert.deepEqual(reading.people[0], { externalId: "C1", firstName: "Ava", lastName: "Nguyen", email: "ava@example.com", phone: "0400 111 222", dateOfBirth: "1987-02-03", ndisNumber: "430123456", jobTitle: undefined, employmentType: undefined });
  // The person can correct a wrong match; a column that is not in the file is ignored.
  assert.equal(readSpreadsheet("participants", file, { phone: null, email: "Nope" }).mapping.phone, null);
  assert.equal(readSpreadsheet("participants", file, { email: "Nope" }).mapping.email, null);
  assert.throws(() => readSpreadsheet("participants", "Name\n"), /no rows/);

  const rows = classify("participants", reading.people, { participants: [{ firstName: "noah", lastName: "wilson" }, { firstName: "zed", lastName: "other", ndisNumber: "999888777" }], workerEmails: [], linked: ["C7"] });
  assert.deepEqual(rows.map((row) => row.state), ["new", "new", "incomplete", "new", "possible", "exists", "imported"]);
  assert.equal(rows[1]!.ndisNumber, undefined, "an NDIS number that is not 9 digits is left out, not imported wrong");
  assert.match(rows[1]!.note ?? "", /NDIS number left out.*Email left out|Email left out.*NDIS number left out/);
  assert.equal(rows[2]!.reason, "Needs a first and last name");
  // Same name and date of birth twice in one file: the second is not created again.
  assert.equal(classify("participants", [reading.people[0]!, { ...reading.people[0]!, externalId: "C9" }], { participants: [], workerEmails: [], linked: [] })[1]!.state, "exists");

  const staff = readSpreadsheet("workers", "First Name,Surname,Email,Position,Employment Type\nKai,Reid,kai@example.com,Support Worker,Part Time\nJo,Lane,,Cleaner,Casual\nTess,Moor,tess@example.com,,");
  const team = classify("workers", staff.people, { participants: [], workerEmails: ["tess@example.com"], linked: [] });
  assert.deepEqual(team.map((row) => [row.state, row.reason]), [["new", undefined], ["incomplete", "Needs an email address"], ["exists", "Already on your team"]]);
  assert.deepEqual(classify("participants", [{ externalId: "b1", firstName: "Plan Partners Pty", lastName: "Ltd" }, { externalId: "b2", firstName: "Grace", lastName: "Holdsworth" }], { participants: [], workerEmails: [], linked: [] }).map((row) => row.state), ["possible", "new"], "a business in a contact list is offered but not ticked");
  assert.equal(employmentType("Part Time"), "Permanent part-time");
  assert.equal(employmentType("zero hours"), "To be confirmed", "an unknown type is not guessed");
});

test("integrations: each service's records are translated into our fields, and the catalogue hides credentials", async () => {
  const xero = await import("./integrations/providers/xero.js");
  const hero = await import("./integrations/providers/employment-hero.js");
  assert.deepEqual(xero.contactToPerson({ ContactID: "x1", Name: "Jordan Lee", EmailAddress: " j@example.com ", Phones: [{ PhoneType: "DEFAULT", PhoneNumber: "9999 0000", PhoneAreaCode: "02" }, { PhoneType: "MOBILE", PhoneNumber: "0400 000 111" }] }), { externalId: "x1", firstName: "Jordan", lastName: "Lee", email: "j@example.com", phone: "0400 000 111" });
  assert.deepEqual(xero.employeeToPerson({ EmployeeID: "e1", FirstName: "Kai", LastName: "Reid", Email: "kai@example.com", Phone: "02 1111 2222", JobTitle: "Support Worker" }), { externalId: "e1", firstName: "Kai", lastName: "Reid", email: "kai@example.com", phone: "02 1111 2222", jobTitle: "Support Worker" });
  assert.deepEqual(hero.employeeToPerson({ id: 42, firstName: "Mia", surname: "Chen", emailAddress: "mia@example.com", mobilePhone: "0400 222 333", jobTitle: "Coordinator", employmentType: "Full Time" }), { externalId: "42", firstName: "Mia", lastName: "Chen", email: "mia@example.com", phone: "0400 222 333", jobTitle: "Coordinator", employmentType: "Full Time" });

  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret });
  const owner = cookieFrom(await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("integrations-owner@test.local", "Connected Supports") }));
  const list = await app.inject({ method: "GET", url: "/v1/integrations", headers: { cookie: owner } });
  assert.equal(list.statusCode, 200);
  const offered = list.json().data.integrations as Array<{ id: string; connect: { kind: string }; available: boolean; connection: { status: string }; imports: Array<{ entity: string }> }>;
  assert.deepEqual(offered.map((item) => [item.id, item.connect.kind]), [["spreadsheet", "file"], ["xero", "oauth"], ["employment-hero", "key"]]);
  assert.equal(offered[0]!.available, true, "a file upload needs no set-up");
  assert.equal(offered.every((item) => item.connection.status === "disconnected"), true);
  assert.equal(/token|encrypted/i.test(JSON.stringify(list.json().data)), false, "no stored credential is ever listed");
  assert.equal((await app.inject({ method: "GET", url: "/v1/integrations/nope/status", headers: { cookie: owner } })).statusCode, 404);
  // Connecting and importing are for administrators, and a key is never accepted where it cannot be stored encrypted.
  const worker = (await addMember(app, repository, repository.organisations[0]!.id, "integrations-worker@test.local", "support_worker")).cookie;
  for (const [method, url] of [["GET", "/v1/integrations"], ["POST", "/v1/integrations/employment-hero/connect"], ["POST", "/v1/integrations/spreadsheet/import/preview"], ["POST", "/v1/integrations/spreadsheet/import"], ["DELETE", "/v1/integrations/xero"]] as const) assert.equal((await app.inject({ method, url, headers: { cookie: worker }, payload: method === "POST" ? {} : undefined })).statusCode, 403, `a support worker must not ${method} ${url}`);
  const savedKey = process.env.INTEGRATION_ENCRYPTION_KEY; delete process.env.INTEGRATION_ENCRYPTION_KEY;
  const connect = await app.inject({ method: "POST", url: "/v1/integrations/employment-hero/connect", headers: { cookie: owner }, payload: { values: { apiKey: "a-key-that-is-long-enough" } } });
  if (savedKey) process.env.INTEGRATION_ENCRYPTION_KEY = savedKey;
  assert.equal(connect.statusCode, 503);
  assert.equal(connect.json().error.code, "EMPLOYMENT_HERO_NOT_CONFIGURED");
  await app.close();
});

test("imports: our template comes in with nothing to match, and shifts and rates are checked before anything is created", async () => {
  const { readTable, templateFor, sheets } = await import("./integrations/sheets.js");
  const { classifyShifts, readTime, zonedToUtc } = await import("./integrations/import-shifts.js");
  const { classifySupportRates, classifyPayRates, readMoney } = await import("./integrations/import-rates.js");
  // The template and the importer read the same field list: every template column is matched, and its two made-up rows are recognised.
  for (const entity of ["participants", "workers", "shifts", "support_rates", "pay_rates"] as const) {
    const template = templateFor(entity);
    const reading = readTable(entity, template.csv);
    assert.deepEqual(sheets[entity].fields.filter((field) => field.heading && !reading.mapping[field.name]), [], `${entity}: every template column is matched`);
    assert.deepEqual(reading.example, [true, true], `${entity}: example rows are recognised`);
    assert.equal(template.columns.some((column) => column.required), true);
  }
  assert.equal(readTime("9:00 am"), 540); assert.equal(readTime("0930"), 570); assert.equal(readTime("12am"), 0); assert.equal(readTime("5.30 p.m."), 1050); assert.equal(readTime("25:00"), undefined);
  assert.equal(zonedToUtc("2026-11-24", 540, "Australia/Sydney").toISOString(), "2026-11-23T22:00:00.000Z", "daylight time");
  assert.equal(zonedToUtc("2026-06-24", 540, "Australia/Sydney").toISOString(), "2026-06-23T23:00:00.000Z", "standard time");
  assert.equal(readMoney("$1,065.47"), 1065.47); assert.equal(readMoney("65.4 / hr"), 65.4); assert.equal(readMoney("lots"), undefined);

  const now = new Date("2026-11-20T00:00:00Z");
  const roster = { timeZone: "Australia/Sydney", now,
    participants: [{ id: "p1", firstName: "Maria", lastName: "Santos", ndisNumber: "431111111" }, { id: "p2", firstName: "Sam", lastName: "Lee" }, { id: "p3", firstName: "Sam", lastName: "Lee", ndisNumber: "432222222" }],
    workers: [{ id: "w1", firstName: "Ava", lastName: "Williams", email: "ava@example.com" }],
    shifts: [{ participantId: "p1", employeeId: "w1", startsAt: "2026-11-24T22:00:00.000Z", endsAt: "2026-11-25T02:00:00.000Z" }] };
  const file = ["Participant,NDIS number,Date,Start time,End time,Worker,Worker email,Location",
    "Maria Santos,,24/11/2026,9:00 am,1:00 pm,Ava Williams,,Home",        // new, with Ava
    "maria santos,,25/11/2026,9am,13:00,,,",                                // already on the roster (same participant, same start)
    "Nobody Here,,24/11/2026,9:00,10:00,,,",                                // unknown participant
    "Sam Lee,,24/11/2026,9:00,10:00,,,",                                    // two people share the name
    ",432222222,24/11/2026,10:00,11:00,,ava@example.com,",                  // found by NDIS number, but Ava is busy (row 1)
    "Maria Santos,,26/11/2026,22:00,06:00,Ghost Worker,,",                  // overnight, worker not on the team
    "Maria Santos,,31/02/2026,9:00,10:00,,,"].join("\n");
  const reading = readTable("shifts", file);
  const shifts = classifyShifts(reading.records, reading.example, roster);
  assert.deepEqual(shifts.map((row) => row.state), ["new", "exists", "incomplete", "incomplete", "possible", "possible", "incomplete"]);
  assert.equal(shifts[0]!.plan!.startsAt, "2026-11-23T22:00:00.000Z"); assert.equal(shifts[0]!.plan!.employeeId, "w1");
  assert.match(shifts[3]!.reason!, /NDIS number/);
  assert.equal(shifts[4]!.plan!.participantId, "p3"); assert.equal(shifts[4]!.plan!.employeeId, undefined, "a busy worker is never double-booked");
  assert.equal(shifts[5]!.plan!.endsAt, "2026-11-26T19:00:00.000Z", "an end before the start runs past midnight"); assert.equal(shifts[5]!.note, "Ends the next day");

  const existing = [{ id: "r1", code: "01_011", name: "Daily support", unit: "hour" as const, rate: 65.47, gstFree: true, active: true }, { id: "r2", code: "", name: "Travel", unit: "km" as const, rate: 0.99, gstFree: true, active: true }];
  const prices = readTable("support_rates", "Name,Support item number,Unit,Rate,GST free\nDaily support,01_011,hour,65.47,yes\nDaily support (renamed),01_011,hour,67.56,yes\nTravel,,km,0.99,\nNew thing,09_001,each,$20,no\nBroken,,fortnight,5,yes\nNo rate,,,,");
  assert.deepEqual(classifySupportRates(prices.records, prices.example, existing).map((row) => row.state), ["exists", "exists", "exists", "new", "incomplete", "incomplete"], "the second row repeats the first one's item number");
  const changed = classifySupportRates(readTable("support_rates", "Name,Rate\nTravel,1.05").records, [false], existing)[0]!;
  assert.equal(changed.state, "update"); assert.match(changed.reason!, /\$0\.99 → \$1\.05/); assert.equal(changed.plan!.id, "r2");
  const pay = readTable("pay_rates", "Worker email,Hourly rate,Classification\nava@example.com,34.50,Level 2\nAVA@example.com,36,\nnobody@example.com,30,");
  assert.deepEqual(classifyPayRates(pay.records, pay.example, roster.workers, [{ employeeId: "w1", employeeName: "Ava Williams", jobTitle: "Support worker", status: "active", hourlyRate: 34.5, classification: "Level 2" }]).map((row) => row.state), ["exists", "exists", "incomplete"]);
  assert.equal(classifyPayRates(pay.records.slice(1, 2), [false], roster.workers, [{ employeeId: "w1", employeeName: "Ava Williams", jobTitle: "Support worker", status: "active", hourlyRate: 34.5, classification: "Level 2" }])[0]!.state, "update");
  assert.equal(classifyPayRates(pay.records.slice(0, 1), [false], roster.workers, [])[0]!.state, "new");
});

test("imports: arranging columns with the assistant sends headings and shapes only, and its answer is checked", async () => {
  const { arrangeColumns, describeColumns, shapeOf } = await import("./integrations/arrange.js");
  assert.equal(shapeOf("12/03/1990"), "dd/dd/dddd"); assert.equal(shapeOf("ava.w@harbour.com.au"), "text.text@text.text.text"); assert.equal(shapeOf("431234567"), "9 digits"); assert.equal(shapeOf(""), "empty"); assert.equal(shapeOf("Ava Williams"), "text text");
  const secrets = ["Zephyrine", "Quillfeather", "431234567", "zeph@harbourcare.example", "0412 345 678", "07/09/1984", "Bartholomew", "Okonkwo-Reyes", "439876543", "barty@elsewhere.example", "0498 765 432", "23/01/1971"];
  const file = `Klient Vorname,Klient Nachname,Kennzahl,Kontakt,Mob,Geboren\n${secrets.slice(0, 6).join(",")}\n${secrets.slice(6).join(",")}`;
  const sent: unknown[] = [];
  const reply = (text: string) => ({ messages: { create: async (params: unknown) => { sent.push(params); return { stop_reason: "end_turn", content: [{ type: "text", text }] } as never; } } });
  const result = await arrangeColumns("participants", file, reply('Here you go: {"firstName":"Klient Vorname","lastName":"Klient Nachname","ndisNumber":"Kennzahl","email":"Kontakt","phone":"Kontakt","dateOfBirth":"Made Up Column","favouriteColour":"Mob"}'));
  const request = JSON.stringify(sent[0]);
  for (const secret of secrets) assert.equal(request.includes(secret), false, `the request must not contain the cell "${secret}"`);
  for (const part of ["Zephyrine", "harbourcare", "Okonkwo"]) assert.equal(request.toLowerCase().includes(part.toLowerCase()), false);
  assert.match(request, /Klient Vorname/); assert.match(request, /dd\/dd\/dddd/); assert.match(request, /9 digits/);
  assert.deepEqual({ firstName: result.mapping.firstName, lastName: result.mapping.lastName, ndisNumber: result.mapping.ndisNumber, email: result.mapping.email }, { firstName: "Klient Vorname", lastName: "Klient Nachname", ndisNumber: "Kennzahl", email: "Kontakt" });
  assert.equal(result.mapping.phone, null, "a column already used is not given to a second field");
  assert.equal(result.mapping.dateOfBirth, null, "a column that does not exist is dropped");
  assert.equal("favouriteColour" in result.mapping, false, "a field that does not exist is dropped");
  assert.equal(result.suggested, 4);
  // An answer that is not JSON falls back to matching by heading, and never throws.
  assert.equal((await arrangeColumns("participants", "First name,Surname\nAva,Lee", reply("I cannot help with that."))).mapping.lastName, "Surname");
  // A file with no heading row would put a person's details where the headings go: it is refused before anything is sent.
  const before = sent.length;
  await assert.rejects(arrangeColumns("participants", "Zephyrine,Quillfeather,431234567,zeph@harbourcare.example\nBartholomew,Okonkwo,439876543,barty@elsewhere.example", reply("{}")), /looks like data/);
  await assert.rejects(arrangeColumns("participants", "Zephyrine,Quillfeather\nBartholomew,Okonkwo", reply("{}")), /looks like data/, "all-word columns need at least one heading we recognise");
  await assert.rejects(arrangeColumns("shifts", "Maria Santos,24/11/26,9:00\nSam Lee,25/11/26,10:00", reply("{}")), /looks like data/);
  assert.equal(sent.length, before, "nothing was sent for a refused file");
  assert.equal(describeColumns("Name,Rate 2026\nDaily support,65.47").length, 2, "a year in a heading is still a heading");

  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret });
  const owner = cookieFrom(await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("imports-owner@test.local", "Template Supports") }));
  const template = await app.inject({ method: "GET", url: "/v1/integrations/spreadsheet/template?entity=shifts", headers: { cookie: owner } });
  assert.equal(template.statusCode, 200);
  assert.match(template.json().data.csv, /^Participant,NDIS number,Date,Start time,End time,Worker,Worker email,Location,Notes\r\n/);
  assert.equal(template.json().data.filename, "provider-ai-shifts-template.csv");
  assert.equal((await app.inject({ method: "GET", url: "/v1/integrations/xero/template?entity=shifts", headers: { cookie: owner } })).statusCode, 404, "only a file upload has a template");
  assert.equal((await app.inject({ method: "GET", url: "/v1/integrations/spreadsheet/template?entity=invoices", headers: { cookie: owner } })).statusCode, 400);
  const offered = (await app.inject({ method: "GET", url: "/v1/integrations", headers: { cookie: owner } })).json().data.integrations as Array<{ id: string; arrange: boolean; imports: Array<{ entity: string }> }>;
  assert.deepEqual(offered[0]!.imports.map((item) => item.entity), ["participants", "workers", "shifts", "support_rates", "pay_rates"]);
  assert.deepEqual(offered[1]!.imports.map((item) => item.entity), ["participants", "workers"], "connected services still bring in people only");
  const savedFlag = process.env.AI_ASSISTANT_ENABLED; delete process.env.AI_ASSISTANT_ENABLED;
  const arrange = await app.inject({ method: "POST", url: "/v1/integrations/spreadsheet/import/arrange", headers: { cookie: owner }, payload: { entity: "participants", file: { name: "a.csv", text: "First name,Surname\nAva,Lee" } } });
  if (savedFlag) process.env.AI_ASSISTANT_ENABLED = savedFlag;
  assert.equal(arrange.statusCode, 503); assert.equal(arrange.json().error.code, "ASSISTANT_UNAVAILABLE");
  const worker = (await addMember(app, repository, repository.organisations[0]!.id, "imports-worker@test.local", "support_worker")).cookie;
  assert.equal((await app.inject({ method: "POST", url: "/v1/integrations/spreadsheet/import/arrange", headers: { cookie: worker }, payload: { entity: "participants", file: { name: "a.csv", text: "First name,Surname\nAva,Lee" } } })).statusCode, 403);
  // Importing needs the integrations permission as well as the record's own: a finance officer may change rates by hand but cannot import.
  const finance = (await addMember(app, repository, repository.organisations[0]!.id, "imports-finance@test.local", "finance_officer")).cookie;
  const shiftsAsFinance = await app.inject({ method: "POST", url: "/v1/integrations/spreadsheet/import/preview", headers: { cookie: finance }, payload: { entity: "shifts", file: { name: "a.csv", text: "Participant,Date\nA B,1/1/2026" } } });
  assert.equal(shiftsAsFinance.statusCode, 403);
  await app.close();
});

test("email: messages are built safely, Zoho's region is checked, and nothing works without a database", async () => {
  const { buildMime } = await import("./mail/mime.js");
  const { zohoRegion } = await import("./mail/providers/zoho.js");
  const { parseAddressList, htmlToText } = await import("./mail/types.js");
  const { compose } = await import("./routes/mail.js");

  const raw = buildMime({ to: ["a@example.com"], cc: ["b@example.com"], subject: "Café roster\r\nBcc: sneaky@example.com", text: "Hello", html: "<div>Hello</div>", inReplyTo: "<one@mail.example>\r\nX-Injected: yes", references: "<zero@mail.example> <one@mail.example>", attachments: [{ name: 'ro"ster\r\n.pdf', type: "application/pdf", data: Buffer.from("file") }, { name: "résumé.pdf", type: "not a type", data: Buffer.from("x") }] });
  const [head] = raw.split("\r\n\r\n");
  assert.ok(!/^Bcc:/m.test(head!) && !/^X-Injected:/m.test(head!), "a line break in a subject or an ID cannot add a header");
  assert.match(head!, /^Subject: =\?UTF-8\?B\?/m, "a subject with accents is encoded");
  assert.match(head!, /^In-Reply-To: <one@mail\.example>$/m);
  assert.match(head!, /^References: <zero@mail\.example> <one@mail\.example>$/m);
  assert.ok(raw.includes('filename="ro_ster .pdf"'), "quotes and line breaks are taken out of file names");
  assert.ok(raw.includes("filename*=UTF-8''r%C3%A9sum%C3%A9.pdf") && raw.includes("Content-Type: application/octet-stream;"), "accented names keep their letters; an odd type becomes a plain download");
  assert.ok(raw.includes(Buffer.from("Hello").toString("base64")) && raw.includes(Buffer.from("file").toString("base64")));

  assert.deepEqual(zohoRegion("https://accounts.zoho.com.au"), { accounts: "https://accounts.zoho.com.au", mail: "https://mail.zoho.com.au" });
  assert.deepEqual(zohoRegion(undefined), { accounts: "https://accounts.zoho.com", mail: "https://mail.zoho.com" });
  for (const fake of ["https://accounts.zoho.com.evil.example", "http://accounts.zoho.com", "https://evil.example/accounts.zoho.com", "https://accounts.zoho.com@evil.example"]) assert.throws(() => zohoRegion(fake), /region/, fake);

  assert.deepEqual(parseAddressList('"Lee, Jordan" <Jordan@Example.com>, plain@example.com; not-an-address, <x@y.z>'), [{ name: "Lee, Jordan", address: "jordan@example.com" }, { address: "plain@example.com" }, { address: "x@y.z" }]);
  assert.equal(htmlToText("<style>p{}</style><p>Hi &amp; welcome</p><script>alert(1)</script><div>Second<br>line</div>"), "Hi & welcome\nSecond\nline");
  const reply = compose("Thanks <b>all</b>", { id: "1", from: { name: "Maria", address: "maria@example.com" }, to: [], cc: [], subject: "Roster", snippet: "", date: "2026-11-20T01:00:00.000Z", unread: false, starred: false, attachments: [], html: "<p>See <b>this</b></p><script>steal()</script>" }, "reply");
  assert.ok(reply.html.includes("Thanks &lt;b&gt;all&lt;/b&gt;") && reply.html.includes("<blockquote") && !reply.html.includes("<script") && !reply.html.includes("steal()"), "what the person typed and the quoted email are both escaped; scripts are dropped");
  assert.match(reply.text, /On .*Maria <maria@example\.com> wrote:\n> See this/);

  const app = buildApp({ repository: new MemoryRepository(), authSecret: secret, logger: false });
  const cookie = cookieFrom(await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("mail-owner@test.local", "Mail Test Care") }));
  assert.equal((await app.inject({ method: "GET", url: "/v1/mail" })).statusCode, 401, "signed out");
  const list = await app.inject({ method: "GET", url: "/v1/mail", headers: { cookie } });
  assert.equal(list.statusCode, 503); assert.equal(list.json().error.code, "FEATURE_UNAVAILABLE");
  assert.equal((await app.inject({ method: "POST", url: "/v1/mail/google/authorize", headers: { cookie, origin: "http://localhost:5173" } })).statusCode, 503);
  assert.equal((await app.inject({ method: "POST", url: "/v1/mail/yahoo/authorize", headers: { cookie, origin: "http://localhost:5173" } })).statusCode, 404);
  assert.equal((await app.inject({ method: "GET", url: `/v1/mail/mailboxes/${randomUUID()}/messages`, headers: { cookie } })).statusCode, 503);
  assert.equal((await app.inject({ method: "GET", url: "/v1/mail/google/callback?code=x&state=y" })).statusCode, 302, "the return address always sends the browser back, even when refused");
  await app.close();
});

// ── Integration sign-in return ─────────────────────────────────────────────────
test("a failed integration sign-in goes back to the Integrations screen it started on, saying why", async () => {
  const prior = { secret: process.env.AUTH_SECRET, origins: process.env.WEB_ORIGINS, app: process.env.WEB_APP_URL };
  process.env.AUTH_SECRET = secret; process.env.WEB_ORIGINS = "https://example.test,https://www.example.test"; delete process.env.WEB_APP_URL;
  const { signOAuthState } = await import("./integrations/crypto.js");
  const app = buildApp({ repository: new MemoryRepository(), authSecret: secret, logger: false });
  try {
    const state = (fields: Record<string, string>) => signOAuthState({ integration: "xero", organisationId: randomUUID(), userId: randomUUID(), nonce: randomUUID(), expiresAt: String(Date.now() + 60_000), ...fields });
    const go = async (query: string) => { const response = await app.inject({ method: "GET", url: `/v1/integrations/xero/callback?${query}` }); assert.equal(response.statusCode, 302); return response.headers.location; };
    assert.equal(await go(`error=access_denied&state=${state({ from: "https://www.example.test" })}`), "https://www.example.test/#/integrations?integration=xero&status=error&reason=denied", "cancelled at Xero: back to the www address it started on");
    assert.equal(await go(`code=x&state=${state({ from: "https://example.test", expiresAt: "1" })}`), "https://example.test/#/integrations?integration=xero&status=error&reason=expired");
    assert.equal(await go(`code=x&state=${state({})}`), "https://example.test/#/integrations?integration=xero&status=error&reason=forbidden", "a person who is not a member any more");
    assert.equal(await go(`error=access_denied&state=${state({ from: "https://evil.example" })}`), "https://example.test/#/integrations?integration=xero&status=error&reason=denied", "an address that is not ours is never followed");
    assert.equal(await go("code=x&state=forged"), "https://example.test/#/integrations?integration=xero&status=error&reason=expired", "an unreadable state still lands on Integrations");
  } finally {
    await app.close();
    for (const [key, value] of [["AUTH_SECRET", prior.secret], ["WEB_ORIGINS", prior.origins], ["WEB_APP_URL", prior.app]] as const) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

// ── Two-step sign-in by email ──────────────────────────────────────────────────
test("two-step sign-in holds the session until the emailed code is entered", async () => {
  const priorFetch = globalThis.fetch;
  const priorKey = process.env.RESEND_API_KEY;
  const priorFrom = process.env.EMAIL_FROM;
  const sent: Array<{ to: string[]; subject: string }> = [];
  process.env.RESEND_API_KEY = "test-key";
  process.env.EMAIL_FROM = "VivaWorkbench <test@provider.test>";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).includes("resend")) { sent.push(JSON.parse(String(init?.body))); return new Response("{}", { status: 200 }); }
    return priorFetch(input, init);
  }) as typeof fetch;
  const latestCode = () => /^(\d{6}) is your/.exec(sent.at(-1)?.subject ?? "")?.[1] ?? "";
  const app = buildApp({ repository: new MemoryRepository(), authSecret: secret, logger: false });
  try {
    const registered = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("two.step@test.local", "Two Step Care") });
    const cookie = cookieFrom(registered);
    const before = await app.inject({ method: "GET", url: "/v1/auth/security", headers: { cookie } });
    assert.equal(before.json().data.emailCode, false);
    assert.equal((await app.inject({ method: "PUT", url: "/v1/auth/security", headers: { cookie }, payload: { emailCode: true } })).statusCode, 200);

    // The password alone no longer opens a session.
    const first = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "two.step@test.local", password: "SecurePass123!" } });
    assert.equal(first.statusCode, 202);
    assert.equal(first.headers["set-cookie"], undefined);
    const { challengeId, email } = first.json().data.twoStep;
    assert.match(email, /•/);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]!.to, ["two.step@test.local"]);

    const wrong = await app.inject({ method: "POST", url: "/v1/auth/login/verify", payload: { challengeId, code: latestCode() === "000000" ? "111111" : "000000" } });
    assert.equal(wrong.statusCode, 400);
    assert.equal(wrong.json().error.attemptsLeft, 4);

    // Asking again straight away is refused; the first code still works.
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/login/resend", payload: { challengeId } })).statusCode, 429);
    const right = await app.inject({ method: "POST", url: "/v1/auth/login/verify", payload: { challengeId, code: latestCode() } });
    assert.equal(right.statusCode, 200);
    assert.equal(right.json().data.email, "two.step@test.local");
    const session = cookieFrom(right);
    assert.equal((await app.inject({ method: "GET", url: "/v1/auth/me", headers: { cookie: session } })).statusCode, 200);
    // A code works once.
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/login/verify", payload: { challengeId, code: latestCode() } })).statusCode, 410);

    // Five wrong codes end the sign-in.
    const second = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "two.step@test.local", password: "SecurePass123!" } });
    const lockId = second.json().data.twoStep.challengeId;
    const good = latestCode();
    const bad = good === "123456" ? "654321" : "123456";
    const tries = [];
    for (let attempt = 0; attempt < 5; attempt += 1) tries.push(await app.inject({ method: "POST", url: "/v1/auth/login/verify", payload: { challengeId: lockId, code: bad } }));
    assert.equal(tries.at(-1)!.statusCode, 429);
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/login/verify", payload: { challengeId: lockId, code: good } })).statusCode, 410);

    // Switching it off asks for the password.
    assert.equal((await app.inject({ method: "PUT", url: "/v1/auth/security", headers: { cookie: session }, payload: { emailCode: false } })).statusCode, 400);
    assert.equal((await app.inject({ method: "PUT", url: "/v1/auth/security", headers: { cookie: session }, payload: { emailCode: false, password: "wrong-password" } })).statusCode, 401);
    { const off = await app.inject({ method: "PUT", url: "/v1/auth/security", headers: { cookie: session }, payload: { emailCode: false, password: "SecurePass123!" } }); assert.equal(off.statusCode, 200, off.body); }
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "two.step@test.local", password: "SecurePass123!" } })).statusCode, 200);

    // An owner can require it for the whole business.
    assert.equal((await app.inject({ method: "PUT", url: "/v1/auth/security/organisation", headers: { cookie: session }, payload: { requireTwoStep: true } })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: "/v1/auth/login", payload: { email: "two.step@test.local", password: "SecurePass123!" } })).statusCode, 202);
  } finally {
    globalThis.fetch = priorFetch;
    if (priorKey === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = priorKey;
    if (priorFrom === undefined) delete process.env.EMAIL_FROM; else process.env.EMAIL_FROM = priorFrom;
    await app.close();
  }
});

// ── Dashboard widgets: credentials, compliance, celebrations, layout, announcements ──
test("dashboard widgets report worker compliance, expiring documents and birthdays from records", async () => {
  const { buildInsights } = await import("./dashboard/store.js");
  const today = "2026-11-25";
  const insights = buildInsights({
    workers: [
      { id: "w1", name: "Ava Williams", status: "active", dateOfBirth: "1997-11-26", startDate: "2023-12-01" },
      { id: "w2", name: "Liam Smith", status: "onboarding", nextReviewOn: "2026-11-20" },
      { id: "w3", name: "Gone Person", status: "terminated" },
    ],
    participants: [{ id: "p1", name: "Marisa Valente", status: "active", ndisNumber: true, dateOfBirth: "1990-02-29", planEndsOn: "2026-12-10", agreementActive: true, consent: false, contact: true }],
    credentials: [
      { id: "c1", employeeId: "w1", kind: "ndis_worker_screening", label: "", expiresOn: "2029-01-01", createdAt: today },
      { id: "c2", employeeId: "w1", kind: "first_aid", label: "", expiresOn: "2026-11-01", createdAt: today },
      { id: "c3", employeeId: "w1", kind: "cpr", label: "", expiresOn: "2026-12-20", createdAt: today },
      { id: "c4", employeeId: "w1", kind: "ndis_orientation", label: "", createdAt: today },
    ],
    incidents: [{ occurredAt: "2026-11-24T03:00:00Z", status: "reviewing", reportable: "not_assessed" }],
    announcements: [],
  }, today);
  // Ava: three of four current (first aid expired) = 75%. Liam: none = 0%, listed first.
  assert.deepEqual(insights.workerCompliance.people.map((person) => [person.name, person.percent]), [["Liam Smith", 0], ["Ava Williams", 75]]);
  assert.deepEqual(insights.expiring.map((item) => [item.document, item.expired]), [["First aid certificate", true], ["CPR certificate", false]]);
  assert.deepEqual(insights.celebrations.map((item) => [item.kind, item.name, item.on]), [["birthday", "Ava Williams", "2026-11-26"], ["anniversary", "Ava Williams", "2026-12-01"]]);
  assert.equal((insights.celebrations[1] as { years?: number }).years, 3);
  assert.deepEqual(insights.reviews.map((item) => [item.name, item.overdue]), [["Liam Smith", true]]);
  assert.deepEqual(insights.participantCompliance.people[0]!.missing, ["Consent on file"]);
  assert.deepEqual(insights.plansEnding.map((item) => item.what), ["NDIS plan"]);
  assert.deepEqual([insights.counts.activeStaff, insights.counts.onboardingStaff, insights.counts.incidentsThisWeek, insights.counts.expiredDocuments], [1, 1, 1, 1]);
});

test("dashboard keeps each person's layout, and managers keep credentials and announcements", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("widgets@test.local", "Widget Care") });
    const headers = { cookie: cookieFrom(owner) };
    const worker = await app.inject({ method: "POST", url: "/v1/employees", headers, payload: { firstName: "Ava", lastName: "Williams", email: "ava@widget.test", jobTitle: "Support Worker", employmentType: "casual" } });
    const employeeId = worker.json().data.id as string;

    const added = await app.inject({ method: "POST", url: `/v1/employees/${employeeId}/credentials`, headers, payload: { kind: "first_aid", issuedOn: "2025-01-01", expiresOn: "2025-12-31" } });
    assert.equal(added.statusCode, 201);
    assert.equal((await app.inject({ method: "POST", url: `/v1/employees/${employeeId}/credentials`, headers, payload: { kind: "cpr", issuedOn: "2026-02-01", expiresOn: "2025-01-01" } })).statusCode, 400);
    assert.equal((await app.inject({ method: "PUT", url: `/v1/employees/${employeeId}/dates`, headers, payload: { dateOfBirth: "1997-01-02", nextReviewOn: "2027-01-01" } })).statusCode, 200);
    const listed = await app.inject({ method: "GET", url: `/v1/employees/${employeeId}/credentials`, headers });
    assert.deepEqual([listed.json().data.credentials.length, listed.json().data.dates.dateOfBirth], [1, "1997-01-02"]);

    const posted = await app.inject({ method: "POST", url: "/v1/dashboard/announcements", headers, payload: { title: "Timesheets due", body: "Please submit by 5pm Friday.", pinned: true } });
    assert.equal(posted.statusCode, 201);
    assert.equal((await app.inject({ method: "PUT", url: "/v1/dashboard/layout", headers, payload: { widgets: [{ id: "announcements", size: "large" }, { id: "expiring", size: "medium" }, { id: "expiring" }] } })).statusCode, 200);

    const dashboard = (await app.inject({ method: "GET", url: "/v1/dashboard", headers })).json().data;
    assert.deepEqual(dashboard.layout, [{ id: "announcements", size: "large" }, { id: "expiring", size: "medium" }]);
    assert.equal(dashboard.insights.announcements[0].title, "Timesheets due");
    assert.equal(dashboard.insights.expiring[0].document, "First aid certificate");
    assert.equal(dashboard.insights.workerCompliance.people[0].name, "Ava Williams");
    assert.equal(dashboard.canAnnounce, true);

    // Another business sees none of it.
    const other = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("other-widgets@test.local", "Other Care") });
    const otherHeaders = { cookie: cookieFrom(other) };
    assert.equal((await app.inject({ method: "GET", url: `/v1/employees/${employeeId}/credentials`, headers: otherHeaders })).statusCode, 404);
    assert.equal((await app.inject({ method: "DELETE", url: `/v1/credentials/${added.json().data.id}`, headers: otherHeaders })).statusCode, 404);
    const otherDashboard = (await app.inject({ method: "GET", url: "/v1/dashboard", headers: otherHeaders })).json().data;
    assert.deepEqual([otherDashboard.insights.announcements.length, otherDashboard.layout], [0, undefined]);
  } finally { await app.close(); }
});

// ── Recruitment: criteria, screening questions, scoring and job analysis ─────────
test("applicant scores come from findings: must-haves weigh most and a failed must-have caps the score", async () => {
  const { scoreFindings, applyKnockouts, assessWithoutAi } = await import("./recruitment/scoring.js");
  const finding = (kind: "must" | "nice", verdict: "met" | "partly" | "not_met" | "unknown") => ({ criterionId: randomUUID(), label: "x", kind, verdict, evidence: "" });
  assert.deepEqual(scoreFindings([finding("must", "met"), finding("must", "met"), finding("nice", "met")]), { score: 100, recommendation: "strong" });
  assert.deepEqual(scoreFindings([finding("must", "met"), finding("must", "partly"), finding("nice", "unknown")]), { score: 53, recommendation: "unlikely" });
  assert.deepEqual(scoreFindings([finding("must", "not_met"), finding("must", "met"), finding("nice", "met"), finding("nice", "met")]), { score: 45, recommendation: "unlikely" });
  assert.equal(scoreFindings([finding("must", "unknown"), finding("must", "unknown"), finding("nice", "met")]).recommendation, "not_enough_information");

  const screeningCheck = { id: randomUUID(), label: "NDIS Worker Screening Check", kind: "must" as const };
  const question = { id: randomUUID(), prompt: "Do you hold a screening check?", kind: "yes_no" as const, required: true, knockout: "yes" as const, criterionId: screeningCheck.id };
  const failed = applyKnockouts([{ criterionId: screeningCheck.id, label: screeningCheck.label, kind: "must", verdict: "met", evidence: "Says so in resume." }], [question], [{ questionId: question.id, answer: "no" }]);
  assert.equal(failed[0]!.verdict, "not_met");
  const rules = assessWithoutAi([screeningCheck], [question], [{ questionId: question.id, answer: "yes" }]);
  assert.deepEqual([rules.source, rules.score, rules.findings[0]!.verdict], ["rules", 100, "met"]);
});

test("jobs take criteria and questions; the careers form asks them and new applicants are scored and analysed", async () => {
  const priorAi = process.env.AI_ASSISTANT_ENABLED;
  delete process.env.AI_ASSISTANT_ENABLED;
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("hiring@test.local", "Hiring Care") });
    const headers = { cookie: cookieFrom(owner) };
    const slug = owner.json().data.organisation.slug as string;
    const job = await app.inject({ method: "POST", url: "/v1/jobs", headers, payload: { title: "Disability Support Worker", location: "Penrith, NSW", employmentType: "casual", description: "Support participants at home and in the community.", status: "open", channels: ["Provider careers page"] } });
    const jobId = job.json().data.id as string;

    const suggestion = await app.inject({ method: "POST", url: `/v1/jobs/${jobId}/screening/suggest`, headers });
    assert.equal(suggestion.json().data.source, "standard");
    assert.ok(suggestion.json().data.criteria.some((item: { label: string }) => /Worker Screening/.test(item.label)));

    const mustId = randomUUID();
    const saved = await app.inject({ method: "PUT", url: `/v1/jobs/${jobId}/screening`, headers, payload: {
      criteria: [{ id: mustId, label: "NDIS Worker Screening Check", kind: "must" }, { label: "Driver’s licence and own car", kind: "nice" }],
      questions: [
        { prompt: "Do you hold an NDIS Worker Screening Check?", kind: "yes_no", knockout: "yes", criterionId: mustId },
        { prompt: "When are you available?", kind: "text", required: false },
        // A knock-out on a text question is dropped.
        { prompt: "Tell us about yourself", kind: "text", knockout: "yes", criterionId: mustId },
      ],
    } });
    assert.equal(saved.statusCode, 200);
    const [knockout, , textQuestion] = saved.json().data.questions;
    assert.deepEqual([knockout.required, knockout.knockout, textQuestion.knockout], [true, "yes", undefined]);

    // The public page shows the questions, but never the required answer.
    const page = (await app.inject({ method: "GET", url: `/v1/public/careers/${slug}` })).json().data;
    assert.equal(page.jobs[0].questions.length, 3);
    assert.equal(page.jobs[0].questions[0].knockout, undefined);

    const person = { firstName: "Ava", lastName: "Williams", email: "ava@apply.test", location: "Penrith, NSW" };
    const missingAnswer = await app.inject({ method: "POST", url: `/v1/public/careers/${slug}/jobs/${jobId}/apply`, payload: person });
    assert.equal(missingAnswer.statusCode, 400);
    assert.equal((await app.inject({ method: "POST", url: `/v1/public/careers/${slug}/jobs/${jobId}/apply`, payload: { ...person, answers: [{ questionId: knockout.id, answer: "Yes" }, { questionId: textQuestion.id, answer: "I love helping people." }] } })).statusCode, 201);
    assert.equal((await app.inject({ method: "POST", url: `/v1/public/careers/${slug}/jobs/${jobId}/apply`, payload: { ...person, email: "ben@apply.test", firstName: "Ben", answers: JSON.stringify([{ questionId: knockout.id, answer: "no" }]) } })).statusCode, 201);
    await new Promise((resolve) => setTimeout(resolve, 50)); // Scoring runs just after the reply.

    const ava = repository.candidates.find((candidate) => candidate.email === "ava@apply.test")!;
    const ben = repository.candidates.find((candidate) => candidate.email === "ben@apply.test")!;
    const avaAssessment = (await app.inject({ method: "GET", url: `/v1/candidates/${ava.id}/assessment`, headers })).json().data;
    assert.deepEqual([avaAssessment.assessment.source, avaAssessment.assessment.findings[0].verdict, avaAssessment.stale], ["rules", "met", false]);
    assert.equal(avaAssessment.answers.find((answer: { prompt: string }) => answer.prompt === "Tell us about yourself").answer, "I love helping people.");
    assert.equal(ben.score, 0);
    assert.equal((await app.inject({ method: "GET", url: `/v1/candidates/${ben.id}/assessment`, headers })).json().data.assessment.recommendation, "unlikely");

    const analysis = (await app.inject({ method: "GET", url: `/v1/jobs/${jobId}/analysis`, headers })).json().data;
    assert.deepEqual([analysis.totals.applicants, analysis.scores.assessed, analysis.ranked[0].name], [2, 2, "Ava Williams"]);
    assert.deepEqual(analysis.criteria.find((item: { id: string }) => item.id === mustId), { id: mustId, label: "NDIS Worker Screening Check", kind: "must", met: 1, partly: 0, notMet: 1, unknown: 0 });
    assert.equal(analysis.daily.at(-1).count, 2);

    // Changing the criteria marks old assessments out of date until rescored.
    await app.inject({ method: "PUT", url: `/v1/jobs/${jobId}/screening`, headers, payload: { criteria: [{ id: mustId, label: "NDIS Worker Screening Check", kind: "must" }], questions: [], rescore: false } });
    assert.equal((await app.inject({ method: "GET", url: `/v1/candidates/${ava.id}/assessment`, headers })).json().data.stale, true);
    assert.equal((await app.inject({ method: "POST", url: `/v1/candidates/${ava.id}/assess`, headers })).statusCode, 200);
    assert.equal((await app.inject({ method: "GET", url: `/v1/candidates/${ava.id}/assessment`, headers })).json().data.stale, false);

    // Another business can't see or change any of it.
    const other = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("other-hiring@test.local", "Other Hiring") });
    const otherHeaders = { cookie: cookieFrom(other) };
    assert.equal((await app.inject({ method: "GET", url: `/v1/jobs/${jobId}/analysis`, headers: otherHeaders })).statusCode, 404);
    assert.equal((await app.inject({ method: "GET", url: `/v1/candidates/${ava.id}/assessment`, headers: otherHeaders })).statusCode, 404);
    assert.equal((await app.inject({ method: "PUT", url: `/v1/jobs/${jobId}/screening`, headers: otherHeaders, payload: { criteria: [], questions: [] } })).statusCode, 404);
  } finally {
    if (priorAi === undefined) delete process.env.AI_ASSISTANT_ENABLED; else process.env.AI_ASSISTANT_ENABLED = priorAi;
    await app.close();
  }
});

test("a Word resume's text can be read without a library", async () => {
  const { docxText } = await import("./recruitment/scoring.js");
  const { deflateRawSync } = await import("node:zlib");
  // A minimal zip with word/document.xml, built by hand.
  const xml = Buffer.from('<w:document><w:body><w:p><w:r><w:t>First aid &amp; CPR</w:t></w:r></w:p><w:p><w:r><w:t>Cert III</w:t></w:r></w:p></w:body></w:document>');
  const data = deflateRawSync(xml);
  const name = Buffer.from("word/document.xml");
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(xml.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(8, 10); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(xml.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(0, 42);
  const centralStart = local.length + name.length + data.length;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(centralStart, 16);
  assert.equal(docxText(Buffer.concat([local, name, data, central, name, end])), "First aid & CPR\nCert III");
});

test("Sage can look up compliance dates and recruitment rankings, within the person's role", async () => {
  const { buildAssistantTools } = await import("./ai/assistant.js");
  const { createMemoryDashboardStore } = await import("./dashboard/store.js");
  const { createMemoryScreeningStore } = await import("./recruitment/screening-store.js");
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const owner = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("sage-tools@test.local", "Sage Tools Care") });
    const principal = owner.json().data;
    const headers = { cookie: cookieFrom(owner) };
    const worker = await app.inject({ method: "POST", url: "/v1/employees", headers, payload: { firstName: "Ava", lastName: "Williams", email: "ava@sage.test", jobTitle: "Support Worker", employmentType: "casual" } });
    const dashboard = createMemoryDashboardStore(repository);
    await dashboard.addCredential(principal.organisation.id, worker.json().data.id, { kind: "first_aid", expiresOn: "2020-01-01" }, principal.id);
    const screening = createMemoryScreeningStore(repository);
    const tools = (role = principal.role) => Object.fromEntries(buildAssistantTools(repository, { ...principal, role }, [], undefined, { dashboard, screening }).map((tool) => [tool.name, tool]));
    const call = async (name: string, input: unknown, role?: string) => JSON.parse(String(await (tools(role)[name] as unknown as { run: (input: unknown) => Promise<string> }).run(input)));

    const compliance = await call("get_compliance", {});
    assert.deepEqual(compliance.expiringDocuments.map((item: { worker: string; expired: boolean }) => [item.worker, item.expired]), [["Ava Williams", true]]);
    assert.ok(compliance.workerCompliance.behind[0].missing.includes("First aid certificate"));

    const job = await app.inject({ method: "POST", url: "/v1/jobs", headers, payload: { title: "Support Worker", location: "Ryde, NSW", employmentType: "casual", description: "Supporting people at home." } });
    await app.inject({ method: "POST", url: "/v1/candidates", headers, payload: { jobId: job.json().data.id, firstName: "Ben", lastName: "Lee", email: "ben@sage.test", location: "Ryde, NSW" } });
    const recruitment = await call("get_recruitment", {});
    assert.deepEqual([recruitment.jobs[0].title, recruitment.jobs[0].applicants, recruitment.jobs[0].unscored], ["Support Worker", 1, 1]);
    // A support worker's role reaches neither.
    assert.match((await call("get_recruitment", {}, "support_worker")).error, /cannot access recruitment/);
    assert.match((await call("get_compliance", {}, "support_worker")).error, /cannot access/);
  } finally { await app.close(); }
});

test("connecting another service only finishes for the person who started it, once", async () => {
  const savedKey = process.env.INTEGRATION_ENCRYPTION_KEY;
  process.env.INTEGRATION_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  const { holdSignIn } = await import("./integrations/sign-in-hold.js");
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  try {
    const first = cookieFrom(await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("hold-a@test.local", "First Provider") }));
    const second = cookieFrom(await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("hold-b@test.local", "Second Provider") }));
    const [orgA, orgB] = repository.organisations;
    const ownerA = repository.memberships.find((item) => item.organisationId === orgA!.id)!.userId;
    const credentials = { accessToken: "access-from-the-other-service", refreshToken: "refresh", accountId: "xero-tenant-1", accountName: "First Provider Pty Ltd", expiresAt: fromNow(HOUR) };
    const complete = (cookie: string, hold: unknown) => app.inject({ method: "POST", url: "/v1/integrations/xero/complete", headers: { cookie }, payload: { hold } });

    // Someone at another provider brings back a sign-in that the first owner started: refused, and it is used up.
    const caught = await holdSignIn(repository, "integration:xero", { organisationId: orgA!.id, userId: ownerA }, credentials);
    const stranger = await complete(second, caught);
    assert.equal(stranger.statusCode, 403); assert.equal(stranger.json().error.code, "SIGN_IN_NOT_YOURS");
    assert.equal(await repository.getIntegration(orgB!.id, "xero"), undefined, "nothing lands in the other provider's workspace");
    assert.equal((await complete(first, caught)).statusCode, 410, "a hold can be used once");

    // Held for another purpose, made up, or expired: refused.
    const forMail = await holdSignIn(repository, "mail:google", { organisationId: orgA!.id, userId: ownerA }, credentials);
    assert.equal((await complete(first, forMail)).statusCode, 410);
    assert.equal((await complete(first, "x".repeat(43))).statusCode, 410);
    assert.equal((await complete(first, { not: "a hold" })).statusCode, 410);
    const late = await holdSignIn(repository, "integration:xero", { organisationId: orgA!.id, userId: ownerA }, credentials);
    repository.signInHolds.get(late)!.expiresAt = fromNow(-60_000);
    assert.equal((await complete(first, late)).statusCode, 410);

    // The person who started it, signed in to the same workspace: connected.
    const own = await holdSignIn(repository, "integration:xero", { organisationId: orgA!.id, userId: ownerA }, credentials);
    const done = await complete(first, own);
    assert.equal(done.statusCode, 200);
    assert.equal((await repository.getIntegration(orgA!.id, "xero"))?.externalTenantName, "First Provider Pty Ltd");
    assert.equal(JSON.stringify(done.json()).includes("access-from-the-other-service"), false, "tokens never go back to the browser");
    assert.equal([...repository.signInHolds.values()].some((hold) => hold.payload.includes("access-from-the-other-service")), false, "held tokens are encrypted");

    // A support worker in the same workspace can't finish a connection at all.
    const worker = (await addMember(app, repository, orgA!.id, "hold-worker@test.local", "support_worker")).cookie;
    assert.equal((await complete(worker, await holdSignIn(repository, "integration:xero", { organisationId: orgA!.id, userId: ownerA }, credentials))).statusCode, 403);
    // Mail and Facebook confirm the same way.
    assert.equal((await app.inject({ method: "POST", url: "/v1/mail/google/complete", headers: { cookie: first }, payload: { hold: "y".repeat(43) } })).statusCode, 503, "mail needs its database; the route exists and asks for a session");
    assert.equal((await app.inject({ method: "POST", url: "/v1/mail/google/complete", payload: { hold: "y".repeat(43) } })).statusCode, 401);
  } finally {
    await app.close();
    if (savedKey) process.env.INTEGRATION_ENCRYPTION_KEY = savedKey; else delete process.env.INTEGRATION_ENCRYPTION_KEY;
  }
});

test("live updates reach only the signed-in business, and only name what changed", async () => {
  const repository = new MemoryRepository();
  const app = buildApp({ repository, authSecret: secret, logger: false });
  const streams: AbortController[] = [];
  try {
    const first = cookieFrom(await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("live-a@test.local", "Live Provider A") }));
    await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("live-b@test.local", "Live Provider B") });
    const [orgA, orgB] = repository.organisations;
    assert.equal((await app.inject({ method: "GET", url: "/v1/events" })).statusCode, 401, "no stream without a session");

    const address = await app.listen({ port: 0, host: "127.0.0.1" });
    const open = async (cookie: string) => {
      const abort = new AbortController();
      streams.push(abort);
      const response = await fetch(`${address}/v1/events`, { headers: { cookie }, signal: abort.signal });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
      assert.equal(response.headers.get("cache-control"), "no-store, no-transform");
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      // One read at a time: a read left waiting after a timeout must still hand its chunk to the next call.
      let pending: ReturnType<typeof reader.read> | undefined;
      /** The next named event, or undefined if none arrives within `ms`. */
      return async (ms = 1500): Promise<{ event: string; data: unknown } | undefined> => {
        const deadline = Date.now() + ms;
        for (;;) {
          const end = buffer.indexOf("\n\n");
          if (end >= 0) {
            const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
            const event = /^event: (.+)$/m.exec(block)?.[1]; const data = /^data: (.+)$/m.exec(block)?.[1];
            if (event && data) return { event, data: JSON.parse(data) };
            continue;
          }
          const left = deadline - Date.now();
          if (left <= 0) return undefined;
          pending ??= reader.read();
          const chunk = await Promise.race([pending, new Promise<"late">((resolve) => setTimeout(() => resolve("late"), left))]);
          if (chunk === "late") return undefined;
          pending = undefined;
          if (chunk.done) return undefined;
          buffer += decoder.decode(chunk.value, { stream: true });
        }
      };
    };

    const next = await open(first);
    assert.deepEqual(await next(), { event: "ready", data: { live: false } });
    // Another business's change never reaches this stream.
    app.changes.publish(orgB!.id, "leads");
    assert.equal(await next(600), undefined);
    // A burst of changes in this business arrives as one message naming the tables, nothing else.
    app.changes.publish(orgA!.id, "leads");
    app.changes.publish(orgA!.id, "lead_messages");
    app.changes.publish(orgA!.id, "leads");
    assert.deepEqual(await next(), { event: "change", data: { tables: ["lead_messages", "leads"] } });
    app.changes.publish(orgA!.id, "not a table; drop");
    assert.equal(await next(600), undefined, "only plain table names are passed on");
  } finally {
    for (const abort of streams) abort.abort();
    await app.close();
  }
});

test("a database that cannot be reached asks people to try again instead of signing them out", async () => {
  const tooMany = Object.assign(new Error("sorry, too many clients already"), { code: "53300" });
  assert.equal(isDatabaseUnavailable(tooMany), true);
  assert.equal(isDatabaseUnavailable(Object.assign(new Error("Failed query"), { cause: tooMany })), true);
  assert.equal(isDatabaseUnavailable(Object.assign(new Error("duplicate"), { code: "23505" })), false);
  assert.equal(isDatabaseUnavailable(new Error("plain")), false);

  const repository = new MemoryRepository();
  const app = buildApp({ repository, logger: false });
  try {
    const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("busy@harbour.test", "Busy Care") });
    const cookie = cookieFrom(registration);
    const original = repository.getPrincipal.bind(repository);
    repository.getPrincipal = async () => { throw tooMany; };
    const busy = await app.inject({ method: "GET", url: "/v1/dashboard", headers: { cookie } });
    assert.equal(busy.statusCode, 503);
    assert.equal(busy.json().error.code, "DATABASE_BUSY");
    repository.getPrincipal = original;
    assert.equal((await app.inject({ method: "GET", url: "/v1/dashboard", headers: { cookie } })).statusCode, 200);
  } finally { await app.close(); }
});
