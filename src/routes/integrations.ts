/**
 * Integrations: an organisation connects its own account at another service and brings its records in.
 *
 * These routes are the same for every integration. What differs — how to connect, what can be read — lives in
 * one file per integration under `src/integrations/providers/`, listed in `src/integrations/registry.ts`.
 */
import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { can, effectivePermissions, requirePermission } from "../auth/permissions.js";
import type { IntegrationConnection } from "../domain.js";
import type { SessionPrincipal as Principal } from "../domain.js";
import { decryptSecret, encryptSecret, signOAuthState, verifyOAuthState } from "../integrations/crypto.js";
import { holdSignIn, takeSignIn } from "../integrations/sign-in-hold.js";
import { returnOrigin, webOrigin } from "../leads/present.js";
import { assistantConfigured } from "../ai/assistant.js";
import { createFinanceStore, type FinanceStore } from "../finance/store.js";
import { arrangeColumns } from "../integrations/arrange.js";
import { classifyPayRates, classifySupportRates, importPayRates, importSupportRates } from "../integrations/import-rates.js";
import { classifyShifts, importShifts } from "../integrations/import-shifts.js";
import { classify, EXAMPLE_ROW, importPeople, loadExisting, rowStates, type ImportResult, type PreviewRow, type RowState, type SheetRow } from "../integrations/importer.js";
import { templateFor } from "../integrations/sheets.js";
import { findIntegration, integrations } from "../integrations/registry.js";
import { createIntegrationStore, type IntegrationStore } from "../integrations/store.js";
import { importEntities, IntegrationError, isPeople, type Credentials, type ImportEntity, type Integration, type Session } from "../integrations/types.js";
import { MemoryRepository } from "../repositories/index.js";
import { usageFor } from "../ai-usage/shared.js";
import { isCreditsRefusal, refusalMessage } from "../ai-usage/meter.js";

/** A key that never expires is stored with this date, so the same column serves both kinds of connection. */
const NEVER = "9999-12-31T00:00:00.000Z";
const MAX_FILE_CHARACTERS = 2_000_000;
const callbackQuery = z.object({ code: z.string().min(1).max(2048), state: z.string().min(1).max(2048) });
/** Why a sign-in at another service did not finish, sent back to the app so it can say what to do next. */
const callbackReason = (message: string) => message === "OAUTH_DENIED" ? "denied" : message === "OAUTH_STATE_EXPIRED" ? "expired" : message === "OAUTH_STATE_FORBIDDEN" ? "forbidden" : "failed";
const source = { entity: z.enum(importEntities), file: z.object({ name: z.string().trim().min(1).max(200), text: z.string().min(1).max(MAX_FILE_CHARACTERS) }).strict().optional(), mapping: z.record(z.string().max(40), z.string().max(200).nullable()).optional() };
const previewBody = z.object(source).strict();
const importBody = z.object({ ...source, selected: z.array(z.string().min(1).max(200)).min(1).max(2000) }).strict();
/** Bringing records in creates them, so the person also needs the permission to create that kind of record by hand. */
const needs: Record<ImportEntity, { resource: "participants" | "recruitment" | "roster" | "finance"; what: string }> = {
  participants: { resource: "participants", what: "add participants" }, workers: { resource: "recruitment", what: "add team members" },
  shifts: { resource: "roster", what: "build the roster" }, support_rates: { resource: "finance", what: "change rates" }, pay_rates: { resource: "finance", what: "change pay rates" },
};
const mayAdd = (principal: Principal, entity: ImportEntity) => can(principal, needs[entity].resource, "manage");
type AnyRow = (PreviewRow | SheetRow) & { plan?: unknown };

const canEncrypt = () => { try { encryptSecret("check"); return true; } catch { return false; } };
/** Whether this deployment can offer the integration at all. A file upload needs nothing; the others need somewhere safe to keep the credential. */
const available = (integration: Integration) => integration.connect.kind === "file" || (canEncrypt() && (integration.connect.kind !== "oauth" || (integration.connect.configured() && (process.env.AUTH_SECRET ?? "").length >= 32)));
const code = (integration: Integration, suffix: string) => `${integration.id.toUpperCase().replace(/-/g, "_")}_${suffix}`;

/** The connection as the screen may see it: never a token. */
const publicConnection = (connection?: IntegrationConnection) => connection
  ? { status: connection.status, organisationName: connection.externalTenantName, lastSyncAt: connection.lastSyncAt, lastSyncStatus: connection.lastSyncStatus, lastError: connection.lastError, settings: connection.settings }
  : { status: "disconnected" as const, settings: {} };

export const integrationRoutes: FastifyPluginAsync = async (app) => {
  const store: IntegrationStore | undefined = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createIntegrationStore(process.env.DATABASE_URL) : undefined;
  // Rates are saved through the finance store, so an imported rate passes through the same statements as one typed in.
  const finance: FinanceStore | undefined = store ? createFinanceStore(process.env.DATABASE_URL!) : undefined;
  app.addHook("onClose", async () => { await store?.close(); await finance?.close(); });
  const read = [app.requireAuth, requirePermission("integrations", "read")];
  const manage = [app.requireAuth, requirePermission("integrations", "manage")];
  const limited = (max: number) => ({ rateLimit: { max, timeWindow: "1 minute" } });

  const unknown = (reply: FastifyReply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "That integration is not offered" } });
  const refuse = (reply: FastifyReply, error: unknown, integration: Integration) => {
    if (error instanceof IntegrationError) return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    app.log.error({ integration: integration.id, reason: error instanceof Error ? error.message : "unknown" }, "integration request failed");
    return reply.code(502).send({ error: { code: "INTEGRATION_FAILED", message: `${integration.name} could not be reached. Try again in a minute.` } });
  };
  const audit = (principal: Principal, request: { id: string; ip: string }, integration: Integration, action: string, metadata?: Record<string, unknown>, entityId?: string) =>
    app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: `integration.${integration.id}.${action}`, entityType: "integration_connection", entityId, requestId: request.id, ipAddress: request.ip, metadata });

  /** A token that works right now. A sign-in token that has run out is renewed first; if that fails the person is asked to connect again. */
  const sessionFor = async (integration: Integration, connection: IntegrationConnection): Promise<Session> => {
    if (integration.connect.kind !== "oauth" || new Date(connection.accessTokenExpiresAt).getTime() > Date.now() + 60_000) return { accessToken: decryptSecret(connection.accessTokenEncrypted), accountId: connection.externalTenantId };
    try {
      const fresh = await integration.connect.refresh(decryptSecret(connection.refreshTokenEncrypted));
      // Some services issue a new renewal token every time; keep whichever is current.
      await app.repository.saveIntegration({ ...connection, status: "connected", accessTokenEncrypted: encryptSecret(fresh.accessToken), refreshTokenEncrypted: fresh.refreshToken ? encryptSecret(fresh.refreshToken) : connection.refreshTokenEncrypted, accessTokenExpiresAt: fresh.expiresAt ?? NEVER, lastError: undefined });
      return { accessToken: fresh.accessToken, accountId: connection.externalTenantId };
    } catch {
      await app.repository.saveIntegration({ ...connection, status: "error", lastError: `${integration.name} needs you to connect again.` });
      throw new IntegrationError("RECONNECT_NEEDED", `${integration.name} needs you to connect again.`, 409);
    }
  };

  /** Read the records from the source — an uploaded file or the connected account — and work out what can happen to each. */
  const prepare = async (integration: Integration, principal: Principal, body: z.infer<typeof previewBody>) => {
    const entity = body.entity; const organisationId = principal.organisation.id;
    if (!integration.imports[entity]) throw new IntegrationError("NOT_OFFERED", `${integration.name} cannot bring in ${entity.replace("_", " ")}.`, 400);
    let people; let reading; let connection: IntegrationConnection | undefined;
    if (integration.connect.kind === "file") {
      if (!body.file || !integration.readFile) throw new IntegrationError("FILE_REQUIRED", "Choose a file to upload.", 400);
      reading = integration.readFile(entity, body.file.text, body.mapping);
      people = reading.people;
    } else {
      connection = await app.repository.getIntegration(organisationId, integration.id);
      if (!connection || !integration.read || !isPeople(entity)) throw new IntegrationError(code(integration, "NOT_CONNECTED"), `Connect ${integration.name} first.`, 409);
      people = await integration.read(entity, await sessionFor(integration, connection));
    }
    let rows: AnyRow[];
    if (isPeople(entity)) {
      rows = classify(entity, people, await loadExisting(store!, organisationId, integration.id, entity));
      // The two made-up rows in our template are never brought in, even when the file is uploaded untouched.
      reading?.example.forEach((example, index) => { if (example && rows[index]) rows[index] = { ...rows[index]!, state: "incomplete", reason: EXAMPLE_ROW }; });
    } else if (!reading) throw new IntegrationError("FILE_REQUIRED", "Choose a file to upload.", 400);
    else if (entity === "shifts") {
      const roster = await store!.rosterPeople(organisationId);
      const now = Date.now(); const span = 401 * 86_400_000;
      rows = classifyShifts(reading.records, reading.example, { ...roster, shifts: await store!.shiftTimes(organisationId, new Date(now - span), new Date(now + span)) });
    } else if (entity === "support_rates") rows = classifySupportRates(reading.records, reading.example, await finance!.listRates(organisationId));
    else rows = classifyPayRates(reading.records, reading.example, (await store!.rosterPeople(organisationId)).workers, await finance!.listPay(organisationId));
    return { rows, reading, connection };
  };
  const counts = (rows: AnyRow[]) => rows.reduce((total, row) => ({ ...total, [row.state]: total[row.state] + 1 }), Object.fromEntries(rowStates.map((state) => [state, 0])) as Record<RowState, number>);
  /** Everything an import route checks before doing any work. Returns the integration, or sends the refusal itself. */
  const guard = async (request: { principal?: Principal; params: unknown }, reply: FastifyReply, entity: ImportEntity) => {
    const integration = findIntegration((request.params as { id: string }).id);
    if (!integration) { unknown(reply); return undefined; }
    if (!mayAdd(request.principal!, entity)) { reply.code(403).send({ error: { code: "FORBIDDEN", message: `You need permission to ${needs[entity].what} before you can bring them in.` } }); return undefined; }
    if (!store) { reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Bringing data in needs the database to be set up." } }); return undefined; }
    if (!(await store.ready())) { reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Bringing data in needs a database update first. Ask whoever runs your VivaWorkbench to apply it." } }); return undefined; }
    return integration;
  };

  // Everything on offer, with this organisation's connection and what it has already brought in.
  app.get("/integrations", { preHandler: read }, async (request) => {
    const organisationId = request.principal!.organisation.id;
    const history = store ? await store.runs(organisationId) : [];
    const list = await Promise.all(integrations.map(async (integration) => {
      const connection = integration.connect.kind === "file" ? undefined : await app.repository.getIntegration(organisationId, integration.id);
      return {
        id: integration.id, name: integration.name, category: integration.category, summary: integration.summary, dataUsed: integration.dataUsed, mark: integration.mark, colour: integration.colour,
        connect: { kind: integration.connect.kind, fields: integration.connect.kind === "key" ? integration.connect.fields : undefined, accepts: integration.connect.kind === "file" ? integration.connect.accepts : undefined },
        // Whether "Arrange with Sage" can be offered for an uploaded file.
        arrange: integration.connect.kind === "file" && assistantConfigured(),
        available: available(integration),
        imports: importEntities.filter((entity) => integration.imports[entity]).map((entity) => ({ entity, from: integration.imports[entity]!.from })),
        connection: connection ? { status: connection.status, accountName: connection.externalTenantName, lastError: connection.lastError } : { status: "disconnected" as const },
        history: history.filter((run) => run.provider === integration.id).slice(0, 5).map(({ provider: _provider, ...run }) => run),
      };
    }));
    return { data: { integrations: list } };
  });

  // Ask for an integration that is not offered yet. Kept in the audit trail, where whoever runs VivaWorkbench can read the requests.
  app.post("/integrations/requests", { preHandler: read, config: limited(5) }, async (request, reply) => {
    const parsed = z.object({ name: z.string().trim().min(2).max(80), need: z.string().trim().min(10).max(1000) }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Name the app and say what it should help your team do" } });
    const principal = request.principal!;
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "integration.requested", entityType: "integration_request", requestId: request.id, ipAddress: request.ip, metadata: parsed.data });
    return reply.code(201).send({ data: { recorded: true } });
  });

  app.get("/integrations/:id/status", { preHandler: read }, async (request, reply) => {
    const integration = findIntegration((request.params as { id: string }).id);
    if (!integration) return unknown(reply);
    return { data: publicConnection(await app.repository.getIntegration(request.principal!.organisation.id, integration.id)) };
  });

  // Step one of signing in at the other service: where to send the browser.
  app.post("/integrations/:id/authorize", { preHandler: app.requireAuth, config: limited(10) }, async (request, reply) => {
    const principal = request.principal!; const integration = findIntegration((request.params as { id: string }).id);
    if (!integration || integration.connect.kind !== "oauth") return unknown(reply);
    if (!can(principal, "integrations", "manage")) return reply.code(403).send({ error: { code: "ADMIN_REQUIRED", message: `Only an organisation owner or administrator can connect ${integration.name}` } });
    if (!available(integration)) return reply.code(503).send({ error: { code: code(integration, "NOT_CONFIGURED"), message: `${integration.name} is not switched on for this VivaWorkbench yet` } });
    // `from` is the web address the person started on (e.g. with or without www), so the callback returns them there.
    const state = signOAuthState({ integration: integration.id, organisationId: principal.organisation.id, userId: principal.id, nonce: randomUUID(), expiresAt: String(Date.now() + 10 * 60_000), from: returnOrigin(request.headers.origin) });
    return { data: { authorizeUrl: integration.connect.authorizeUrl(state) } };
  });

  // Reached by the browser returning from the other service, so there is no session to check: the signed, 10-minute state
  // carries the organisation and user, and the user must still be an administrator of that organisation when it lands.
  // Nothing is saved here: the tokens are held until the same person confirms from the app (see sign-in-hold.ts).
  app.get("/integrations/:id/callback", { config: limited(10) }, async (request, reply) => {
    const integration = findIntegration((request.params as { id: string }).id);
    if (!integration || integration.connect.kind !== "oauth") return unknown(reply);
    // Wherever it ends, the browser goes back to the Integrations screen it started on, with this integration open.
    let origin = webOrigin();
    const back = (status: string, extra = "") => reply.redirect(`${origin}/#/integrations?integration=${integration.id}&status=${status}${extra}`);
    try {
      const raw = request.query as Record<string, unknown>;
      // Read the state first, even when the service refused, so the person lands on the address they started from.
      let state: Record<string, string> | undefined;
      try { state = typeof raw.state === "string" ? verifyOAuthState(raw.state) : undefined; } catch { state = undefined; }
      if (state?.integration === integration.id) origin = returnOrigin(state.from);
      // The person said no (or cancelled) at the other service.
      if (typeof raw.error === "string") throw new Error("OAUTH_DENIED");
      const query = callbackQuery.safeParse(raw);
      if (!query.success) throw new Error("OAUTH_CALLBACK_INVALID");
      if (!state || state.integration !== integration.id || !(Number(state.expiresAt) >= Date.now()) || !state.organisationId || !state.userId) throw new Error("OAUTH_STATE_EXPIRED");
      const member = await app.repository.getPrincipal(state.userId, state.organisationId);
      if (!member || member.membership.status === "suspended" || !can({ role: member.membership.role, permissions: effectivePermissions(member.membership) }, "integrations", "manage")) throw new Error("OAUTH_STATE_FORBIDDEN");
      const granted = await integration.connect.exchange(query.data.code);
      const hold = await holdSignIn(app.repository, `integration:${integration.id}`, { organisationId: state.organisationId, userId: state.userId }, granted);
      return back("confirm", `&hold=${hold}`);
    } catch (error) {
      // Only the reason is logged: the request carries a one-time code and the service's replies carry tokens.
      const reason = error instanceof Error ? error.message : "unknown";
      request.log.error({ integration: integration.id, reason }, "integration callback failed");
      return back("error", `&reason=${callbackReason(reason)}`);
    }
  });

  // From the app with the person's own session: save the connection, if they are the one who started it.
  app.post("/integrations/:id/complete", { preHandler: manage, config: limited(10) }, async (request, reply) => {
    const integration = findIntegration((request.params as { id: string }).id);
    if (!integration || integration.connect.kind !== "oauth") return unknown(reply);
    const principal = request.principal!;
    const taken = await takeSignIn<Credentials>(app.repository, `integration:${integration.id}`, (request.body as { hold?: unknown } | undefined)?.hold, principal);
    if (!taken.ok) {
      if (taken.code === "SIGN_IN_NOT_YOURS") request.log.warn({ integration: integration.id }, "an integration sign-in was brought back by someone other than who started it");
      return reply.code(taken.status).send({ error: { code: taken.code, message: taken.message } });
    }
    const granted = taken.payload;
    const connection = await app.repository.saveIntegration({ id: randomUUID(), organisationId: principal.organisation.id, provider: integration.id, status: "connected", externalTenantId: granted.accountId, externalTenantName: granted.accountName, accessTokenEncrypted: encryptSecret(granted.accessToken), refreshTokenEncrypted: granted.refreshToken ? encryptSecret(granted.refreshToken) : "", accessTokenExpiresAt: granted.expiresAt ?? NEVER, scopes: granted.scopes ?? [], settings: {}, lastSyncStatus: "connected" });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: `integration.${integration.id}.connected`, entityType: "integration_connection", entityId: connection.id, requestId: request.id, ipAddress: request.ip, metadata: { accountId: granted.accountId } });
    return { data: { connected: true, organisationName: granted.accountName } };
  });

  // Connect with a key the person created in the other service. It is proved to work before it is stored, and stored encrypted.
  app.post("/integrations/:id/connect", { preHandler: manage, config: limited(10) }, async (request, reply) => {
    const principal = request.principal!; const integration = findIntegration((request.params as { id: string }).id);
    if (!integration || integration.connect.kind !== "key") return unknown(reply);
    if (!available(integration)) return reply.code(503).send({ error: { code: code(integration, "NOT_CONFIGURED"), message: `${integration.name} is not switched on for this VivaWorkbench yet` } });
    const names = integration.connect.fields.map((field) => field.name);
    const parsed = z.object({ values: z.record(z.string().max(40), z.string().trim().max(500)) }).strict().safeParse(request.body);
    if (!parsed.success || Object.keys(parsed.data.values).some((name) => !names.includes(name))) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the details and try again" } });
    try {
      const granted = await integration.connect.verify(parsed.data.values);
      const connection = await app.repository.saveIntegration({ id: randomUUID(), organisationId: principal.organisation.id, provider: integration.id, status: "connected", externalTenantId: granted.accountId, externalTenantName: granted.accountName, accessTokenEncrypted: encryptSecret(granted.accessToken), refreshTokenEncrypted: "", accessTokenExpiresAt: granted.expiresAt ?? NEVER, scopes: granted.scopes ?? [], settings: {}, lastSyncStatus: "connected" });
      await audit(principal, request, integration, "connected", { accountId: granted.accountId }, connection.id);
      return reply.code(201).send({ data: { status: connection.status, accountName: connection.externalTenantName } });
    } catch (error) { return refuse(reply, error, integration); }
  });

  app.delete("/integrations/:id", { preHandler: app.requireAuth }, async (request, reply) => {
    const principal = request.principal!; const integration = findIntegration((request.params as { id: string }).id);
    if (!integration) return unknown(reply);
    if (!can(principal, "integrations", "manage")) return reply.code(403).send({ error: { code: "ADMIN_REQUIRED", message: `Only an organisation owner or administrator can disconnect ${integration.name}` } });
    // The stored credential is deleted. Records already brought in stay: they belong to the organisation.
    await app.repository.deleteIntegration(principal.organisation.id, integration.id);
    await audit(principal, request, integration, "disconnected");
    return reply.code(204).send();
  });

  // Our own file format for one kind of record: the headings, two made-up rows, and what is required.
  app.get("/integrations/:id/template", { preHandler: read }, async (request, reply) => {
    const integration = findIntegration((request.params as { id: string }).id);
    const query = z.object({ entity: z.enum(importEntities) }).safeParse(request.query);
    if (!integration || integration.connect.kind !== "file") return unknown(reply);
    if (!query.success || !integration.imports[query.data.entity]) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose what you want to bring in" } });
    return { data: templateFor(query.data.entity) };
  });

  // "Arrange with Sage": suggest which column is which. Only headings and the shape of the values are sent, never a cell.
  // Nothing is saved: the answer pre-fills the matching screen and the person still checks the preview.
  app.post("/integrations/:id/import/arrange", { preHandler: manage, config: { rateLimit: { max: 30, timeWindow: "1 hour" } }, bodyLimit: MAX_FILE_CHARACTERS * 4 + 65_536 }, async (request, reply) => {
    const parsed = z.object({ entity: z.enum(importEntities), file: source.file.unwrap() }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the file and try again. Files up to about 2 MB can be read." } });
    const integration = findIntegration((request.params as { id: string }).id);
    if (!integration || integration.connect.kind !== "file" || !integration.imports[parsed.data.entity]) return unknown(reply);
    if (!mayAdd(request.principal!, parsed.data.entity)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: `You need permission to ${needs[parsed.data.entity].what} before you can bring them in.` } });
    if (!assistantConfigured()) return reply.code(503).send({ error: { code: "ASSISTANT_UNAVAILABLE", message: "Sage is not switched on for this workspace. Match the columns yourself below." } });
    try { return { data: await usageFor(app).run({ organisationId: request.principal!.organisation.id, feature: "imports", userId: request.principal!.id }, () => arrangeColumns(parsed.data.entity, parsed.data.file.text)) }; }
    catch (error) {
      if (isCreditsRefusal(error)) return reply.code(402).send({ error: { code: "AI_CREDITS_UNAVAILABLE", message: `${refusalMessage(error)} Match the columns yourself below.` } });
      if (error instanceof IntegrationError) return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
      request.log.error({ reason: error instanceof Error ? error.message.slice(0, 200) : "unknown" }, "arrange request failed");
      return reply.code(502).send({ error: { code: "ASSISTANT_UNAVAILABLE", message: "Sage could not arrange the columns just now. Match them yourself below, or try again." } });
    }
  });

  // Look before you leap: who would come across, who is already here, and who cannot. Nothing is saved.
  app.post("/integrations/:id/import/preview", { preHandler: manage, config: limited(20), bodyLimit: MAX_FILE_CHARACTERS * 4 + 65_536 }, async (request, reply) => {
    const parsed = previewBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the file and try again. Files up to about 2 MB can be read." } });
    const integration = await guard(request, reply, parsed.data.entity);
    if (!integration) return reply;
    try {
      const { rows, reading } = await prepare(integration, request.principal!, parsed.data);
      // What would be created stays on the server; the screen gets what to show.
      return { data: { rows: rows.map(({ plan: _plan, ...row }) => row), counts: counts(rows), file: reading ? { columns: reading.columns, fields: reading.fields, mapping: reading.mapping } : undefined } };
    } catch (error) { return refuse(reply, error, integration); }
  });

  // Bring the chosen people in. The source is read again here, so only what is really there — and still new — is created.
  app.post("/integrations/:id/import", { preHandler: manage, config: limited(10), bodyLimit: MAX_FILE_CHARACTERS * 4 + 262_144 }, async (request, reply) => {
    const parsed = importBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose at least one person to bring in" } });
    const integration = await guard(request, reply, parsed.data.entity);
    if (!integration) return reply;
    const principal = request.principal!;
    try {
      const { rows, connection } = await prepare(integration, principal, parsed.data);
      const entity = parsed.data.entity; const chosen = new Set(parsed.data.selected); const organisationId = principal.organisation.id;
      let result: ImportResult;
      if (isPeople(entity)) result = await importPeople({ repository: app.repository, store: store! }, organisationId, integration.id, entity, rows as PreviewRow[], chosen);
      else if (entity === "shifts") result = await importShifts(app.repository, organisationId, principal.id, rows as SheetRow[], chosen);
      else if (entity === "support_rates") result = await importSupportRates(finance!, organisationId, rows as SheetRow[], chosen);
      else result = await importPayRates(finance!, organisationId, rows as SheetRow[], chosen);
      await store!.recordRun(principal.organisation.id, integration.id, parsed.data.entity, { ...result, sourceName: parsed.data.file?.name ?? connection?.externalTenantName, actorUserId: principal.id });
      if (connection) await app.repository.saveIntegration({ ...(await app.repository.getIntegration(principal.organisation.id, integration.id) ?? connection), lastSyncAt: new Date().toISOString(), lastSyncStatus: "imported", lastError: undefined });
      // Counts only: no names or contact details go into the audit trail.
      await audit(principal, request, integration, "imported", { entity: parsed.data.entity, ...result }, connection?.id);
      return { data: result };
    } catch (error) { return refuse(reply, error, integration); }
  });
};
