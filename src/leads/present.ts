/** How lead sources are shown to the browser: their addresses, never their secrets. */
import type { LeadSource } from "./store.js";

/** Where outside services reach the API, for the addresses shown on the Sources screen. */
export const apiOrigin = () => (process.env.PUBLIC_API_URL || process.env.BETTER_AUTH_URL || "http://localhost:4000").trim().replace(/\/$/, "");
/** Where the browser goes back to after signing in somewhere else: the first configured web origin, never a value from the request. */
export const webOrigin = () => (process.env.WEB_APP_URL || (process.env.WEB_ORIGINS ?? process.env.WEB_ORIGIN ?? "http://localhost:5173").split(",")[0] || "http://localhost:5173").trim().replace(/\/$/, "");
/** Every address the web app is served from (e.g. with and without www). */
const webOrigins = () => (process.env.WEB_ORIGINS ?? process.env.WEB_ORIGIN ?? "").split(",").map((origin) => origin.trim().replace(/\/$/, "")).filter(Boolean);
/** The address a sign-in started from, so the browser goes back to the same one. Only a configured address is accepted. */
export const returnOrigin = (candidate: unknown) => {
  const origin = typeof candidate === "string" ? candidate.trim().replace(/\/$/, "") : "";
  return origin && (origin === webOrigin() || webOrigins().includes(origin)) ? origin : webOrigin();
};

export function publicSource(source: LeadSource) {
  const base = `${apiOrigin()}/v1/public/leads/${source.token}`;
  const { pageToken, googleKey, ...settings } = source.settings as Record<string, unknown>;
  return {
    ...source, token: undefined, settings: { ...settings, hasPageToken: Boolean(pageToken) },
    urls: source.kind === "mailbox" ? undefined
      : source.kind === "google_ads" ? { webhook: `${base}/google`, key: googleKey as string }
      : source.kind === "meta" ? { webhook: `${apiOrigin()}/v1/public/leads/meta` }
      : { form: `${base}/form`, submit: base },
  };
}
