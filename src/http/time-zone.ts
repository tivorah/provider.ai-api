import { z } from "zod";

/** Fallback zone for anything the server buckets or formats by calendar day when the caller does not say where they are. */
export const workspaceTimeZone = validTimeZone(process.env.WORKSPACE_TIME_ZONE) ?? "Australia/Sydney";

/** Returns the IANA zone name if the runtime knows it, otherwise `undefined`. */
export function validTimeZone(value: string | undefined) {
  if (!value || value.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(value)) return undefined;
  try { return new Intl.DateTimeFormat("en-CA", { timeZone: value }).resolvedOptions().timeZone; } catch { return undefined; }
}

/** `?tz=Australia/Adelaide` — optional, length-capped; an unknown zone falls back to the workspace default rather than failing the request. */
export const timeZoneQuery = z.object({ tz: z.string().trim().max(64).optional() });
export function requestTimeZone(query: unknown) {
  const parsed = timeZoneQuery.safeParse(query);
  return (parsed.success ? validTimeZone(parsed.data.tz) : undefined) ?? workspaceTimeZone;
}
