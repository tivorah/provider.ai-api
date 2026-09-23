import assert from "node:assert/strict";
import { test } from "node:test";
import type { LightMyRequestResponse } from "fastify";
import { buildApp } from "./app.js";
import { MemoryRepository } from "./repositories/index.js";

const workspace = (email: string, organisationName: string) => ({ organisationName, firstName: "Test", lastName: "Owner", email, password: "SecurePass123!" });
const cookieFrom = (response: LightMyRequestResponse) => response.headers["set-cookie"]?.toString().split(";")[0] ?? "";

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
  await app.close();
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

test("dashboard requires authentication and never returns prototype operational data", async () => {
  const app = buildApp({ repository: new MemoryRepository(), authSecret: "test-secret-that-is-long-enough-1234" });
  try {
    const anonymous = await app.inject({ method: "GET", url: "/v1/dashboard" });
    assert.equal(anonymous.statusCode, 401);
    const registration = await app.inject({ method: "POST", url: "/v1/auth/register", payload: workspace("overview@example.test", "Overview Test") });
    const response = await app.inject({ method: "GET", url: "/v1/dashboard", headers: { cookie: cookieFrom(registration) } });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json().data.widgets, []);
    assert.deepEqual(response.json().data.roster, []);
    assert.deepEqual(response.json().data.attention, []);
    assert.match(response.json().data.summary, /not connected/);
  } finally {
    await app.close();
  }
});
