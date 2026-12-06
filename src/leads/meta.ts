/**
 * Facebook and Instagram lead ads, from each business's own Facebook account.
 *
 * A business presses "Connect with Facebook", signs in at Facebook and picks its pages. VivaWorkbench keeps each page's
 * token (encrypted), subscribes the page so Facebook pushes new leads to us, can import the leads already sitting in
 * the page's lead forms, and reads ad spend so reports can show cost per lead and per new participant.
 *
 * Which Facebook is used is the platform's choice, never a business's:
 *   live   META_APP_ID and META_APP_SECRET are set: the real Facebook.
 *   demo   they are not, and this is not production (or META_DEMO=on): sample pages, sample leads and sample spend, so
 *          every screen works before VivaWorkbench's Meta app is approved. Nothing leaves the server.
 *   off    production without the keys: the screens say Facebook isn't available yet.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { demoForms, demoLead, demoLeadsSince, demoSpend } from "./meta-demo.js";

export type MetaMode = "live" | "demo" | "off";
export function metaMode(): MetaMode {
  if (process.env.META_APP_ID?.trim() && process.env.META_APP_SECRET?.trim()) return "live";
  if (process.env.META_DEMO === "on" || (process.env.NODE_ENV !== "production" && process.env.META_DEMO !== "off")) return "demo";
  return "off";
}
/** What VivaWorkbench's own settings still lack before real Facebook works. */
export const metaMissing = () => ["META_APP_ID", "META_APP_SECRET", "META_VERIFY_TOKEN", "INTEGRATION_ENCRYPTION_KEY"].filter((name) => !process.env[name]?.trim());

/** Facebook said no. `expired`: the person has to connect again (password changed, access removed, token too old). */
export class MetaError extends Error { constructor(message: string, readonly expired = false) { super(message); } }

export interface MetaPage { id: string; name: string; category?: string; token: string }
export interface MetaForm { id: string; name: string; status: string; leads?: number }
export interface MetaLead { id: string; created_time?: string; field_data?: Array<{ name?: string; values?: string[] }>; campaign_name?: string; ad_name?: string; form_id?: string }
export interface MetaSpend { campaign: string; day: string; spendCents: number; impressions: number; clicks: number }

/** Everything VivaWorkbench asks Facebook to allow: list pages, read their lead forms and leads, subscribe them to new leads, and read ad spend. */
export const META_SCOPES = ["pages_show_list", "pages_read_engagement", "pages_manage_metadata", "pages_manage_ads", "leads_retrieval", "ads_read", "business_management"];
const version = () => process.env.META_GRAPH_VERSION?.trim() || "v23.0";
const GRAPH = "https://graph.facebook.com";

async function graph<T>(path: string, params: Record<string, string>, method: "GET" | "POST" | "DELETE" = "GET"): Promise<T> {
  const query = new URLSearchParams(params);
  const url = `${GRAPH}/${version()}/${path}`;
  return read<T>(await fetch(method === "GET" ? `${url}?${query}` : url, { method, body: method === "GET" ? undefined : query, signal: AbortSignal.timeout(20_000), redirect: "error" }));
}
/** Follow Facebook's "next page" link, which must stay on graph.facebook.com. */
async function next<T>(link: string | undefined): Promise<T | undefined> {
  if (!link) return undefined;
  const url = new URL(link);
  if (url.protocol !== "https:" || url.hostname !== "graph.facebook.com") return undefined;
  return read<T>(await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: "error" }));
}
async function read<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({})) as { error?: { code?: number; error_subcode?: number; message?: string } };
  if (response.ok && !body.error) return body as T;
  const code = body.error?.code;
  // 190: the token is no good any more. 102: the session ended. 10 and 200-299: a permission was not given.
  if (code === 190 || code === 102) throw new MetaError("Facebook needs connecting again. The sign-in expired or access was removed.", true);
  // Pages that limit who can download leads (Meta Business Suite, Lead Access) answer like this too.
  if (code === 10 || (code !== undefined && code >= 200 && code < 300)) throw new MetaError("Facebook didn't give VivaWorkbench permission for that. Connect again and allow everything it asks for. If the page limits who can download leads (Meta Business Suite, Settings, Lead Access), give VivaWorkbench access there.");
  if (code === 4 || code === 17 || code === 32 || code === 613) throw new MetaError("Facebook asked VivaWorkbench to slow down. It will try again shortly.");
  throw new MetaError(`Facebook said no (${code ?? response.status}).`);
}
type Paged<T> = { data?: T[]; paging?: { next?: string } };
async function all<T>(first: Paged<T>, max: number) {
  const items: T[] = [...(first.data ?? [])];
  let page: Paged<T> | undefined = first;
  while (items.length < max && page?.paging?.next) { page = await next<Paged<T>>(page.paging.next); items.push(...(page?.data ?? [])); }
  return items.slice(0, max);
}

/** The real Facebook. */
export const liveMeta = {
  redirectUri: (apiOrigin: string) => process.env.META_REDIRECT_URI?.trim() || `${apiOrigin}/v1/leads/meta/callback`,
  /**
   * With META_LOGIN_CONFIG_ID (a "Facebook Login for Business" configuration), the permissions come from that
   * configuration, and a configuration set to give a system-user token gives one that never expires: the better choice
   * for a platform serving many businesses. Without it, classic Facebook Login with the scopes above.
   */
  authorizeUrl(state: string, redirectUri: string) {
    const configId = process.env.META_LOGIN_CONFIG_ID?.trim();
    const query = new URLSearchParams({ client_id: process.env.META_APP_ID!, redirect_uri: redirectUri, state, response_type: "code", ...(configId ? { config_id: configId } : { scope: META_SCOPES.join(",") }) });
    return `https://www.facebook.com/${version()}/dialog/oauth?${query}`;
  },
  /** The one-time code for a long-lived (about 60 day) user token, and who it belongs to. */
  async exchange(code: string, redirectUri: string) {
    const app = { client_id: process.env.META_APP_ID!, client_secret: process.env.META_APP_SECRET! };
    const short = await graph<{ access_token: string; expires_in?: number }>("oauth/access_token", { ...app, redirect_uri: redirectUri, code });
    // A system-user token (Login for Business) is already long-lived and may not be exchangeable; keep it as it is.
    const long = await graph<{ access_token: string; expires_in?: number }>("oauth/access_token", { ...app, grant_type: "fb_exchange_token", fb_exchange_token: short.access_token })
      .catch((error) => { if (error instanceof MetaError && error.expired) throw error; return short; });
    const me = await graph<{ id: string; name?: string }>("me", { fields: "id,name", access_token: long.access_token });
    return { accountId: me.id, accountName: me.name ?? "", userToken: long.access_token, expiresAt: long.expires_in ? new Date(Date.now() + long.expires_in * 1000).toISOString() : undefined };
  },
  /** Pages the person manages. Page tokens made from a long-lived user token do not expire on their own. */
  async pages(userToken: string): Promise<MetaPage[]> {
    const first = await graph<Paged<{ id: string; name: string; category?: string; access_token?: string }>>("me/accounts", { fields: "id,name,category,access_token", limit: "100", access_token: userToken });
    return (await all(first, 200)).filter((page) => page.access_token).map((page) => ({ id: page.id, name: page.name, category: page.category, token: page.access_token! }));
  },
  async adAccounts(userToken: string) {
    const first = await graph<Paged<{ account_id: string; name?: string; currency?: string }>>("me/adaccounts", { fields: "account_id,name,currency", limit: "50", access_token: userToken });
    return (await all(first, 50)).map((account) => ({ id: account.account_id, name: account.name ?? account.account_id, currency: account.currency }));
  },
  /** Ask Facebook to push this page's new leads to VivaWorkbench's webhook. */
  subscribe: (pageId: string, pageToken: string) => graph(`${pageId}/subscribed_apps`, { subscribed_fields: "leadgen", access_token: pageToken }, "POST").then(() => undefined),
  unsubscribe: (pageId: string, pageToken: string) => graph(`${pageId}/subscribed_apps`, { access_token: pageToken }, "DELETE").then(() => undefined),
  async forms(pageId: string, pageToken: string): Promise<MetaForm[]> {
    const first = await graph<Paged<{ id: string; name: string; status: string; leads_count?: number }>>(`${pageId}/leadgen_forms`, { fields: "id,name,status,leads_count", limit: "50", access_token: pageToken });
    return (await all(first, 100)).map((form) => ({ id: form.id, name: form.name, status: form.status, leads: form.leads_count }));
  },
  /** Leads already in a form since a moment (Facebook keeps 90 days), oldest first. */
  async leadsSince(formId: string, pageToken: string, since: Date, max = 500): Promise<MetaLead[]> {
    const first = await graph<Paged<MetaLead>>(`${formId}/leads`, { fields: "id,created_time,field_data,campaign_name,ad_name,form_id", limit: "100", filtering: JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: Math.floor(since.getTime() / 1000) }]), access_token: pageToken });
    return (await all(first, max)).reverse();
  },
  lead: (leadId: string, pageToken: string) => graph<MetaLead>(leadId, { fields: "id,created_time,field_data,campaign_name,ad_name,form_id", access_token: pageToken }),
  /** The page a page token belongs to: proof that whoever pasted it really manages that page. */
  pageOf: (pageToken: string) => graph<{ id: string }>("me", { fields: "id", access_token: pageToken }).then((page) => page.id),
  /** Is the token still good? Throws MetaError(expired) when not. */
  check: (token: string) => graph("me", { fields: "id", access_token: token }).then(() => undefined),
  /** Spend per campaign per day. */
  async spend(adAccountId: string, userToken: string, since: string, until: string): Promise<MetaSpend[]> {
    const first = await graph<Paged<{ campaign_name?: string; date_start: string; spend?: string; impressions?: string; clicks?: string }>>(`act_${adAccountId}/insights`, {
      level: "campaign", fields: "campaign_name,spend,impressions,clicks", time_increment: "1", time_range: JSON.stringify({ since, until }), limit: "500", access_token: userToken,
    });
    return (await all(first, 5000)).map((row) => ({ campaign: row.campaign_name ?? "", day: row.date_start, spendCents: Math.round(Number(row.spend ?? 0) * 100), impressions: Number(row.impressions ?? 0), clicks: Number(row.clicks ?? 0) }));
  },
};

/**
 * Facebook's signed_request (sent to the deauthorise and data deletion callbacks): checked against the app secret,
 * then read. Undefined when it was not signed by Facebook for this app.
 */
export function readSignedRequest(value: unknown, secret = process.env.META_APP_SECRET): { user_id?: string; issued_at?: number } | undefined {
  if (typeof value !== "string" || value.length > 4096 || !secret) return undefined;
  const [signature, payload] = value.split(".", 2);
  if (!signature || !payload) return undefined;
  const given = Buffer.from(signature, "base64url");
  const expected = createHmac("sha256", secret).update(payload).digest();
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { algorithm?: string; user_id?: unknown; issued_at?: unknown };
    if (String(data.algorithm ?? "").toUpperCase() !== "HMAC-SHA256") return undefined;
    return { user_id: typeof data.user_id === "string" ? data.user_id.slice(0, 64) : undefined, issued_at: typeof data.issued_at === "number" ? data.issued_at : undefined };
  } catch { return undefined; }
}

/** Sample Facebook: the same answers, made up, for building and demonstrating before the Meta app is approved. */
export const demoMeta = {
  forms: async (pageId: string): Promise<MetaForm[]> => demoForms(pageId),
  leadsSince: async (formId: string, since: Date): Promise<MetaLead[]> => demoLeadsSince(formId, since),
  testLead: (formId: string): MetaLead => demoLead(formId, `test-${Date.now().toString(36)}`, new Date()),
  spend: async (pageIds: string[], since: string, until: string): Promise<MetaSpend[]> => demoSpend(pageIds, since, until),
};
