/**
 * Connecting a business's own accounts to Leads: its Facebook (pages, lead forms, ad spend), ad spend typed in for
 * Google Ads and anything else, and what has stopped working.
 *
 * Connecting Facebook works like connecting a mailbox: the person is sent to Facebook to sign in and allow access,
 * comes back here with a one-time code, and picks which pages to take leads from. In sample mode (before VivaWorkbench's
 * Meta app is approved) the same screens run on a sample account, so the flow can be built and shown end to end.
 */
import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can, effectivePermissions, requirePermission } from "../auth/permissions.js";
import { encryptSecret, decryptSecret, signOAuthState, verifyOAuthState } from "../integrations/crypto.js";
import { holdSignIn, takeSignIn } from "../integrations/sign-in-hold.js";
import { demoPages, DEMO_ACCOUNT } from "../leads/meta-demo.js";
import { liveMeta, MetaError, metaMissing, metaMode, type MetaPage } from "../leads/meta.js";
import { apiOrigin, publicSource, webOrigin } from "../leads/present.js";
import { leadsFor } from "../leads/shared.js";
import { LEAD_SOURCES_MAX, LeadsUpdateNeeded } from "../leads/store.js";

const id = z.string().uuid();
/** What Facebook gave on the way back, held until the person who started connecting confirms it. */
interface FacebookHold { granted: { accountId: string; accountName: string; userToken: string; expiresAt?: string }; pages: MetaPage[]; adAccounts: Array<{ id: string; name: string; currency?: string }> }
/** Connecting needs somewhere safe to keep tokens, and a key to sign the round trip with. */
const canKeepSecrets = () => { try { encryptSecret("check"); return (process.env.AUTH_SECRET ?? "").length >= 32; } catch { return false; } };

export const leadConnectionRoutes: FastifyPluginAsync = async (app) => {
  const engine = leadsFor(app);
  const store = engine?.store;
  const read = { preHandler: [app.requireAuth, requirePermission("leads", "read")] };
  const manage = { preHandler: [app.requireAuth, requirePermission("leads", "manage")] };
  // Linking (or unlinking) the business's Facebook account is an integration decision as well: it needs both, which by
  // default means owners and administrators. Someone who works the leads can't connect an outside account on their own.
  const link = { preHandler: [app.requireAuth, requirePermission("leads", "manage"), requirePermission("integrations", "manage")] };
  const limited = (max: number) => ({ config: { rateLimit: { max, timeWindow: "1 minute" } } });
  const org = (request: FastifyRequest) => request.principal!.organisation.id;
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Leads need the database to be set up." } });
  const invalid = (reply: FastifyReply, message: string) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message } });
  const notFound = (reply: FastifyReply, what: string) => reply.code(404).send({ error: { code: "NOT_FOUND", message: `${what} not found` } });
  const audit = (request: FastifyRequest, action: string, entityId: string, metadata: Record<string, unknown> = {}) =>
    app.repository.appendAudit({ organisationId: org(request), actorUserId: request.principal!.id, action, entityType: "lead_source", entityId, requestId: request.id, ipAddress: request.ip, metadata }).catch(() => undefined);
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof LeadsUpdateNeeded) return reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Leads need a database update first. Ask whoever runs your VivaWorkbench to apply it." } });
    if (error instanceof MetaError) return reply.code(error.expired ? 409 : 502).send({ error: { code: error.expired ? "FACEBOOK_EXPIRED" : "FACEBOOK_REFUSED", message: error.message } });
    throw error;
  });
  const back = (reply: FastifyReply, status: string) => reply.redirect(`${webOrigin()}/#/leads?tab=sources&facebook=${status}`);

  // ---- What is connected and what has stopped working

  app.get("/leads/health", read, async (request, reply) => {
    if (!store) return unavailable(reply);
    const [health, ai] = await Promise.all([store.health(org(request)), store.aiUsage(org(request))]);
    return { data: { ...health, ai } };
  });

  app.get("/leads/meta", read, async (request, reply) => {
    if (!store) return unavailable(reply);
    const mode = metaMode();
    const [connection, sources] = await Promise.all([store.metaConnection(org(request)).catch((error) => { if (error instanceof LeadsUpdateNeeded) return undefined; throw error; }), store.metaSources(org(request)).catch(() => [])]);
    return { data: {
      mode,
      // Only the people who run VivaWorkbench can change these; a business is told what is missing, not asked to fix it.
      missing: mode === "live" ? metaMissing() : [],
      connection: connection ? {
        mode: connection.mode, accountName: connection.accountName, status: connection.status, lastError: connection.lastError, tokenExpiresAt: connection.tokenExpiresAt, spendSyncedAt: connection.spendSyncedAt, connectedAt: connection.createdAt,
        adAccounts: connection.adAccounts,
        pages: connection.pages.map((page) => { const source = sources.find((item) => item.settings.pageId === page.id); return { id: page.id, name: page.name, category: page.category, sourceId: source?.id, enabled: source?.enabled ?? false, error: source?.enabled ? source.lastError : undefined }; }),
      } : undefined,
    } };
  });

  // Step one: where to send the browser. In sample mode there is no Facebook to visit, so the sample account is
  // connected straight away and the browser is sent back to pick pages, just as it would be coming back from Facebook.
  app.post("/leads/meta/connect", { ...link, ...limited(10) }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const mode = metaMode();
    if (mode === "off") return reply.code(503).send({ error: { code: "FACEBOOK_NOT_AVAILABLE", message: "Facebook lead ads aren't switched on for this VivaWorkbench yet." } });
    if (mode === "demo") {
      const organisation = await store.organisation(org(request));
      await store.saveMetaConnection(org(request), { mode: "demo", accountId: DEMO_ACCOUNT.id, accountName: DEMO_ACCOUNT.name, pages: demoPages(organisation.name), adAccounts: [{ id: "demo-ads", name: `${organisation.name} ads (sample)`, currency: "AUD", chosen: true }], by: request.principal!.id });
      // Pages already taking leads carry on, as they would after reconnecting the real Facebook.
      await store.markMeta(org(request), { status: "active" });
      await audit(request, "facebook.connected", org(request), { demo: true });
      return { data: { authorizeUrl: `${webOrigin()}/#/leads?tab=sources&facebook=connected` } };
    }
    if (!canKeepSecrets()) return reply.code(503).send({ error: { code: "SECRETS_NOT_CONFIGURED", message: "VivaWorkbench can't store Facebook tokens safely yet. Ask whoever runs it to set INTEGRATION_ENCRYPTION_KEY." } });
    const state = signOAuthState({ purpose: "facebook", organisationId: org(request), userId: request.principal!.id, nonce: randomUUID(), expiresAt: String(Date.now() + 10 * 60_000) });
    return { data: { authorizeUrl: liveMeta.authorizeUrl(state, liveMeta.redirectUri(apiOrigin())) } };
  });

  // Step two, reached by the browser coming back from Facebook, so there is no session: the signed, ten-minute state
  // says who started it, and they must still be able to link accounts in that organisation. Nothing is saved here: what
  // Facebook gave is held until the same person confirms from the app (step three; see sign-in-hold.ts).
  app.get("/leads/meta/callback", limited(10), async (request, reply) => {
    try {
      if (!store || metaMode() !== "live") throw new Error("FACEBOOK_UNAVAILABLE");
      const query = Object.fromEntries(Object.entries(request.query as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length <= 2048));
      if (query.error && !query.code) return back(reply, "cancelled");
      if (!query.code || !query.state) throw new Error("OAUTH_CALLBACK_INVALID");
      const state = verifyOAuthState(query.state);
      if (state.purpose !== "facebook" || !(Number(state.expiresAt) >= Date.now()) || !state.organisationId || !state.userId) throw new Error("OAUTH_STATE_EXPIRED");
      const member = await app.repository.getPrincipal(state.userId, state.organisationId);
      if (!member || member.membership.status === "suspended" || member.user.isActive === false || !["leads", "integrations"].every((resource) => can({ role: member.membership.role, permissions: effectivePermissions(member.membership) }, resource as "leads" | "integrations", "manage"))) throw new Error("OAUTH_STATE_FORBIDDEN");
      const granted = await liveMeta.exchange(query.code, liveMeta.redirectUri(apiOrigin()));
      const [pages, adAccounts] = await Promise.all([liveMeta.pages(granted.userToken), liveMeta.adAccounts(granted.userToken).catch(() => [])]);
      if (!pages.length) return back(reply, "no-pages");
      const hold = await holdSignIn(app.repository, "facebook", { organisationId: state.organisationId, userId: state.userId }, { granted, pages, adAccounts } satisfies FacebookHold);
      return reply.redirect(`${webOrigin()}/#/leads?tab=sources&facebook=confirm&hold=${hold}`);
    } catch (error) {
      // Only the reason is logged: the request carries a one-time code and Facebook's answers carry tokens.
      request.log.error({ reason: error instanceof Error ? error.message.slice(0, 200) : "unknown" }, "facebook callback failed");
      return back(reply, "error");
    }
  });

  // Step three, from the app with the person's own session: save the connection, if they are the one who started it.
  app.post("/leads/meta/complete", { ...link, ...limited(10) }, async (request, reply) => {
    if (!store) return unavailable(reply);
    if (metaMode() !== "live") return reply.code(503).send({ error: { code: "FACEBOOK_NOT_AVAILABLE", message: "Facebook lead ads aren't switched on for this VivaWorkbench yet." } });
    const principal = request.principal!;
    const taken = await takeSignIn<FacebookHold>(app.repository, "facebook", (request.body as { hold?: unknown } | undefined)?.hold, principal);
    if (!taken.ok) {
      if (taken.code === "SIGN_IN_NOT_YOURS") request.log.warn("a Facebook sign-in was brought back by someone other than who started it");
      return reply.code(taken.status).send({ error: { code: taken.code, message: taken.message } });
    }
    const { granted, pages, adAccounts: found } = taken.payload;
    const before = await store.metaConnection(org(request));
    // Spend is only read from ad accounts the business says are its own: the person may run ads for other businesses
    // too (an agency, or someone who works for two providers). Earlier choices carry over; a lone account is assumed.
    const adAccounts = found.map((account) => ({ ...account, chosen: before?.adAccounts.find((item) => item.id === account.id)?.chosen ?? found.length === 1 }));
    await store.saveMetaConnection(org(request), {
      mode: "live", accountId: granted.accountId, accountName: granted.accountName, userToken: encryptSecret(granted.userToken), tokenExpiresAt: granted.expiresAt,
      pages: pages.map((page) => ({ id: page.id, name: page.name, category: page.category, token: encryptSecret(page.token) })), adAccounts, by: principal.id,
    });
    // Pages already taking leads carry on with the fresh tokens.
    for (const source of await store.metaSources(org(request))) {
      const page = pages.find((item) => item.id === source.settings.pageId);
      if (page && !source.settings.demo) await store.changeSource(org(request), source.id, { settings: { ...source.settings, pageToken: encryptSecret(page.token) } });
    }
    await store.markMeta(org(request), { status: "active" });
    await audit(request, "facebook.connected", org(request), { pages: pages.length, adAccounts: adAccounts.length });
    return { data: { pages: pages.length } };
  });

  // Take leads from these pages. Each becomes a lead source; live pages are subscribed so new leads are pushed here.
  app.post("/leads/meta/pages", { ...link, ...limited(10) }, async (request, reply) => {
    if (!engine || !store) return unavailable(reply);
    const body = z.object({ pageIds: z.array(z.string().regex(/^\d{5,30}$/)).min(1).max(10), importDays: z.union([z.literal(0), z.literal(30), z.literal(90)]).default(90) }).strict().safeParse(request.body);
    if (!body.success) return invalid(reply, "Choose at least one page");
    const connection = await store.metaConnection(org(request));
    if (!connection) return invalid(reply, "Connect Facebook first");
    if (connection.status === "expired") return reply.code(409).send({ error: { code: "FACEBOOK_EXPIRED", message: "Facebook needs connecting again before pages can be added." } });
    const demo = connection.mode === "demo";
    const existing = await store.metaSources(org(request));
    const added: string[] = [];
    const problems: string[] = [];
    for (const pageId of body.data.pageIds) {
      const page = connection.pages.find((item) => item.id === pageId);
      if (!page) { problems.push("A page you chose isn't on this Facebook account any more."); continue; }
      // One business per page, so a lead never lands in two businesses (and disconnecting one never cuts off another).
      if (!demo && (await store.metaPageTaken(page.id, org(request)))) { problems.push(`${page.name} already sends its leads to another business on VivaWorkbench. It has to be disconnected there first.`); continue; }
      try {
        if (!demo) await liveMeta.subscribe(page.id, decryptSecret(page.token!));
        const settings = { pageId: page.id, pageName: page.name, connectionId: connection.id, demo, ...(demo ? {} : { pageToken: page.token }) };
        const same = existing.find((source) => source.settings.pageId === page.id);
        let sourceId = same?.id;
        if (same) await store.changeSource(org(request), same.id, { enabled: true, settings: { ...same.settings, ...settings } });
        else {
          if ((await store.countSources(org(request))) >= LEAD_SOURCES_MAX) { problems.push(`You can have up to ${LEAD_SOURCES_MAX} lead sources.`); break; }
          sourceId = await store.createSource(org(request), { kind: "meta", name: page.name, settings, createdBy: request.principal!.id });
        }
        await store.markChecked(sourceId!, undefined);
        added.push(sourceId!);
        await audit(request, "lead_source.facebook_page_added", sourceId!, { demo });
      } catch (error) {
        const taken = (error as { code?: string }).code === "23505";
        problems.push(error instanceof MetaError ? `${page.name}: ${error.message}` : taken ? `${page.name} already sends its leads to another business on VivaWorkbench.` : `${page.name} could not be added.`);
      }
    }
    // Importing (and reading spend) carries on after answering: it can take a few minutes for a busy page.
    for (const sourceId of added) void engine.importFacebook(org(request), sourceId, body.data.importDays || 0).catch(() => undefined);
    void engine.syncSpend(org(request)).catch((error) => app.log.warn({ reason: (error as Error).message.slice(0, 160) }, "spend sync failed"));
    const sources = await store.metaSources(org(request));
    return { data: { sources: sources.filter((source) => added.includes(source.id)).map(publicSource), problems } };
  });

  // Disconnect. Pages stop taking leads; the leads already in are kept, except sample leads when asked to clear them.
  app.delete("/leads/meta", link, async (request, reply) => {
    if (!store) return unavailable(reply);
    const query = z.object({ removeSamples: z.enum(["true", "false"]).default("false") }).safeParse(request.query);
    const connection = await store.metaConnection(org(request));
    if (!connection) return notFound(reply, "Facebook connection");
    if (connection.mode === "live") {
      for (const source of await store.metaSources(org(request))) {
        if (source.settings.demo || !source.settings.pageToken) continue;
        await Promise.resolve().then(() => liveMeta.unsubscribe(String(source.settings.pageId), decryptSecret(String(source.settings.pageToken)))).catch(() => undefined);
      }
    }
    await store.removeMetaConnection(org(request));
    const removed = query.success && query.data.removeSamples === "true" ? await store.removeSampleLeads(org(request)) : 0;
    if (connection.mode === "demo") for (const source of await store.metaSources(org(request))) if (source.settings.demo) await store.removeSource(org(request), source.id);
    await audit(request, "facebook.disconnected", org(request), { demo: connection.mode === "demo", sampleLeadsRemoved: removed });
    return { data: { sampleLeadsRemoved: removed } };
  });

  // Which ad accounts are this business's own. Spend from the others is cleared and the chosen ones are read again.
  app.put("/leads/meta/ad-accounts", { ...link, ...limited(10) }, async (request, reply) => {
    if (!engine || !store) return unavailable(reply);
    const body = z.object({ ids: z.array(z.string().trim().min(1).max(40)).max(50) }).strict().safeParse(request.body);
    if (!body.success) return invalid(reply, "Choose the ad accounts");
    const accounts = await store.chooseAdAccounts(org(request), body.data.ids);
    if (!accounts) return notFound(reply, "Facebook connection");
    await audit(request, "facebook.ad_accounts_chosen", org(request), { chosen: accounts.filter((account) => account.chosen).length });
    if (accounts.some((account) => account.chosen)) void engine.syncSpend(org(request)).catch((error) => app.log.warn({ reason: (error as Error).message.slice(0, 160) }, "spend sync failed"));
    return { data: { adAccounts: accounts } };
  });

  app.post("/leads/meta/sync", { ...manage, ...limited(4) }, async (request, reply) => {
    if (!engine || !store) return unavailable(reply);
    const connection = await store.metaConnection(org(request));
    if (!connection) return notFound(reply, "Facebook connection");
    try { return { data: { rows: await engine.syncSpend(org(request), connection) } }; }
    catch (error) { if (error instanceof MetaError && error.expired) await store.markMeta(org(request), { status: "expired", error: error.message }); throw error; }
  });

  // Sample mode only: act out Facebook ending the connection, to see the warning and the reconnect path.
  app.post("/leads/meta/sample-expiry", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const connection = await store.metaConnection(org(request));
    if (!connection || connection.mode !== "demo") return notFound(reply, "Sample connection");
    await store.markMeta(org(request), { status: "expired", error: "Facebook needs connecting again. The sign-in expired or access was removed." });
    return reply.code(204).send();
  });

  // ---- A page's leads

  app.post("/leads/sources/:id/import", { ...manage, ...limited(4) }, async (request, reply) => {
    if (!engine || !store) return unavailable(reply);
    const sourceId = id.safeParse((request.params as { id: string }).id);
    const body = z.object({ days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(90) }).strict().safeParse(request.body ?? {});
    if (!sourceId.success) return notFound(reply, "Source");
    if (!body.success) return invalid(reply, "Choose how far back");
    const source = await store.getSource(org(request), sourceId.data);
    if (!source || source.kind !== "meta" || !source.settings.connectionId) return notFound(reply, "Facebook page");
    if ((source.settings.import as { status?: string } | undefined)?.status === "running") return reply.code(409).send({ error: { code: "ALREADY_RUNNING", message: "An import is already running for this page." } });
    void engine.importFacebook(org(request), source.id, body.data.days).catch(() => undefined);
    return reply.code(202).send({ data: { started: true } });
  });

  app.post("/leads/sources/:id/test", { ...manage, ...limited(10) }, async (request, reply) => {
    if (!engine || !store) return unavailable(reply);
    const sourceId = id.safeParse((request.params as { id: string }).id);
    if (!sourceId.success) return notFound(reply, "Source");
    const source = await store.getSource(org(request), sourceId.data);
    if (!source || source.kind !== "meta") return notFound(reply, "Facebook page");
    // Real pages are tested with Facebook's own tool, which sends a lead through the webhook like any other.
    if (!source.settings.demo) return { data: { testWith: "https://developers.facebook.com/tools/lead-ads-testing" } };
    const outcome = await engine.facebookTest(org(request), source.id);
    if (!outcome || !("leadId" in outcome)) return reply.code(409).send({ error: { code: "NOT_ADDED", message: "This page has no lead form to test." } });
    return reply.code(201).send({ data: { leadId: outcome.leadId } });
  });

  // ---- Ad spend typed in by hand (Google Ads, or anything not synced)

  app.get("/leads/spend", read, async (request, reply) => (store ? { data: await store.manualSpend(org(request)) } : unavailable(reply)));
  app.post("/leads/spend", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const body = z.object({ platform: z.enum(["meta", "google_ads", "other"]), campaign: z.string().trim().max(200).optional(), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), amount: z.number().min(0).max(10_000_000) }).strict().safeParse(request.body);
    if (!body.success) return invalid(reply, "Choose the platform and month, and enter what was spent");
    const spendId = await store.addManualSpend(org(request), { platform: body.data.platform, campaign: body.data.campaign, month: body.data.month, cents: Math.round(body.data.amount * 100), by: request.principal!.id });
    await audit(request, "lead_spend.added", spendId, { platform: body.data.platform, month: body.data.month });
    return reply.code(201).send({ data: await store.manualSpend(org(request)) });
  });
  app.delete("/leads/spend/:id", manage, async (request, reply) => {
    if (!store) return unavailable(reply);
    const spendId = id.safeParse((request.params as { id: string }).id);
    if (!spendId.success || !(await store.removeSpend(org(request), spendId.data))) return notFound(reply, "Spend");
    return { data: await store.manualSpend(org(request)) };
  });
};
