import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { decryptSecret, encryptSecret, signOAuthState, verifyOAuthState } from "../integrations/crypto.js";
import { requireAnyRole, roleGroups } from "../auth/permissions.js";

const publicConnection = (connection: Awaited<ReturnType<typeof getConnection>>) => connection ? ({
  status: connection.status, organisationName: connection.externalTenantName, lastSyncAt: connection.lastSyncAt,
  lastSyncStatus: connection.lastSyncStatus, lastError: connection.lastError,
  settings: connection.settings,
}) : ({ status: "disconnected" as const, settings: {} });
const getConnection = (repository: Parameters<FastifyPluginAsync>[0]["repository"], organisationId: string) => repository.getIntegration(organisationId, "xero");
const administrators = new Set(["owner", "administrator"]);

export const integrationRoutes: FastifyPluginAsync = async (app) => {
  app.get("/integrations/xero/status", { preHandler: [app.requireAuth, requireAnyRole(roleGroups.finance)] }, async (request, reply) => {
    if (!request.principal) return reply.code(401).send();
    return { data: publicConnection(await app.repository.getIntegration(request.principal.organisation.id, "xero")) };
  });

  app.post("/integrations/xero/authorize", { preHandler: app.requireAuth }, async (request, reply) => {
    const principal = request.principal;
    if (!principal) return reply.code(401).send();
    if (!administrators.has(principal.role)) return reply.code(403).send({ error: { code: "ADMIN_REQUIRED", message: "Only an organisation owner or administrator can connect Xero" } });
    const clientId = process.env.XERO_CLIENT_ID; const redirectUri = process.env.XERO_REDIRECT_URI;
    if (!clientId || !redirectUri || !process.env.XERO_CLIENT_SECRET || !process.env.INTEGRATION_ENCRYPTION_KEY) return reply.code(503).send({ error: { code: "XERO_NOT_CONFIGURED", message: "Xero is not configured for this deployment" } });
    const state = signOAuthState({ organisationId: principal.organisation.id, userId: principal.id, nonce: randomUUID(), expiresAt: String(Date.now() + 10 * 60_000) });
    const params = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "openid profile email accounting.transactions accounting.contacts accounting.settings payroll.employees payroll.timesheets payroll.payruns payroll.payslip payroll.settings offline_access", state });
    return { data: { authorizeUrl: `https://login.xero.com/identity/connect/authorize?${params}` } };
  });

  app.get<{ Querystring: { code?: string; state?: string } }>("/integrations/xero/callback", async (request, reply) => {
    try {
      if (!request.query.code || !request.query.state) throw new Error("OAUTH_CALLBACK_INVALID");
      const state = verifyOAuthState(request.query.state);
      if (Number(state.expiresAt) < Date.now() || !state.organisationId || !state.userId) throw new Error("OAUTH_STATE_EXPIRED");
      const basic = Buffer.from(`${process.env.XERO_CLIENT_ID}:${process.env.XERO_CLIENT_SECRET}`).toString("base64");
      const tokenResponse = await fetch("https://identity.xero.com/connect/token", { method: "POST", headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", code: request.query.code, redirect_uri: process.env.XERO_REDIRECT_URI ?? "" }) });
      if (!tokenResponse.ok) throw new Error("XERO_TOKEN_EXCHANGE_FAILED");
      const token = await tokenResponse.json() as { access_token: string; refresh_token: string; expires_in: number; scope?: string };
      const connectionsResponse = await fetch("https://api.xero.com/connections", { headers: { authorization: `Bearer ${token.access_token}`, accept: "application/json" } });
      const connections = await connectionsResponse.json() as Array<{ tenantId: string; tenantName?: string }>;
      const tenant = connections[0];
      if (!connectionsResponse.ok || !tenant) throw new Error("XERO_TENANT_NOT_FOUND");
      const connection = await app.repository.saveIntegration({ id: randomUUID(), organisationId: state.organisationId, provider: "xero", status: "connected", externalTenantId: tenant.tenantId, externalTenantName: tenant.tenantName, accessTokenEncrypted: encryptSecret(token.access_token), refreshTokenEncrypted: encryptSecret(token.refresh_token), accessTokenExpiresAt: new Date(Date.now() + token.expires_in * 1000).toISOString(), scopes: token.scope?.split(" ") ?? [], settings: { syncInvoices: true, createContacts: true, importPayments: true }, lastSyncStatus: "connected" });
      await app.repository.appendAudit({ organisationId: state.organisationId, actorUserId: state.userId, action: "integration.xero.connected", entityType: "integration_connection", entityId: connection.id, requestId: request.id, ipAddress: request.ip, metadata: { tenantId: tenant.tenantId } });
      return reply.redirect(`${process.env.WEB_ORIGIN ?? "http://localhost:5173"}/#/settings?integration=xero&status=connected`);
    } catch (error) {
      request.log.error(error);
      return reply.redirect(`${process.env.WEB_ORIGIN ?? "http://localhost:5173"}/#/settings?integration=xero&status=error`);
    }
  });

  app.post("/integrations/xero/sync", { preHandler: [app.requireAuth, requireAnyRole(roleGroups.finance)] }, async (request, reply) => {
    const principal = request.principal; if (!principal) return reply.code(401).send();
    const connection = await app.repository.getIntegration(principal.organisation.id, "xero");
    if (!connection) return reply.code(409).send({ error: { code: "XERO_NOT_CONNECTED", message: "Connect a Xero organisation first" } });
    // Decrypting here validates that deployment keys can read the stored credential. Domain invoice export follows the same boundary.
    decryptSecret(connection.refreshTokenEncrypted);
    const updated = await app.repository.saveIntegration({ ...connection, lastSyncAt: new Date().toISOString(), lastSyncStatus: "queued", lastError: undefined });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "integration.xero.sync_requested", entityType: "integration_connection", entityId: connection.id, requestId: request.id, ipAddress: request.ip });
    return reply.code(202).send({ data: publicConnection(updated) });
  });

  app.delete("/integrations/xero", { preHandler: app.requireAuth }, async (request, reply) => {
    const principal = request.principal; if (!principal) return reply.code(401).send();
    if (!administrators.has(principal.role)) return reply.code(403).send({ error: { code: "ADMIN_REQUIRED", message: "Only an organisation owner or administrator can disconnect Xero" } });
    await app.repository.deleteIntegration(principal.organisation.id, "xero");
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "integration.xero.disconnected", entityType: "integration_connection", requestId: request.id, ipAddress: request.ip });
    return reply.code(204).send();
  });
};
