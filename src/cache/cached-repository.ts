/**
 * Wraps a repository so that selected reads are answered from the cache.
 *
 * Rules, kept deliberately simple so they are easy to trust:
 *  - Only the methods listed in CACHED are cached, each for a short time. Their first argument is
 *    the organisation id, which becomes the cache tag: one organisation can never read another's entry.
 *  - Any method that changes data clears its organisation's tag once it finishes.
 *  - Never cached: sign-in and permission lookups (they must be current), integration credentials,
 *    full participant records, case and shift notes, and file contents.
 */
import { createHash } from "node:crypto";
import type { Cache } from "./cache.js";
import type { Repository } from "../repositories/repository.js";

type Method = keyof Repository & string;
const PUBLIC_TAG = "public";

/** Reads answered from the cache, and for how many seconds. */
export const CACHED: Partial<Record<Method, number>> = {
  listJobs: 60, listCandidates: 60, getCandidate: 60,
  listEmployees: 60, getWorkforceSummary: 60,
  listParticipants: 60, getParticipant: 60, getParticipantSummaries: 30,
  listShifts: 30,
  getNotificationReads: 60,
};
/** Public pages: no organisation in the arguments, so they share one tag that any job change clears. */
const CACHED_PUBLIC: Partial<Record<Method, number>> = { listPublicJobs: 60, getOrganisationBySlug: 60 };

const isRead = (name: string) => /^(get|list|find|count)[A-Z]/.test(name);
const NEVER_INVALIDATES = new Set(["appendAudit", "close"]);
/**
 * Arguments as a stable string. Times are rounded down to the minute: screens ask for windows like
 * "from now to 14 days from now", and without rounding every request would be a different key and never hit.
 */
const stable = (value: unknown): unknown =>
  value instanceof Date ? `@${Math.floor(value.getTime() / 60_000)}`
  : Array.isArray(value) ? value.map(stable)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, stable(entry)]))
  : value;
const digest = (args: unknown[]) => createHash("sha1").update(JSON.stringify(stable(args))).digest("hex");

export interface CacheStats { hits: number; misses: number; invalidations: number }

export function withCache(repository: Repository, cache: Cache): Repository & { cacheStats(): CacheStats } {
  const stats: CacheStats = { hits: 0, misses: 0, invalidations: 0 };
  // Identical reads that arrive together wait for one database query instead of each running their own.
  const inFlight = new Map<string, Promise<unknown>>();

  const cachedRead = (name: Method, tag: string, ttl: number, call: () => Promise<unknown>, args: unknown[]) => async () => {
    const key = `${tag}:${name}:${digest(args)}`;
    const stored = await cache.get(key);
    if (stored !== undefined) {
      try { stats.hits += 1; return (JSON.parse(stored) as { v?: unknown }).v; } catch { /* unreadable entry: treat as a miss */ }
    }
    stats.misses += 1;
    const pending = inFlight.get(key);
    if (pending) return pending;
    const fresh = call().then(async (value) => { await cache.set(tag, key, JSON.stringify({ v: value }), ttl); return value; }).finally(() => inFlight.delete(key));
    inFlight.set(key, fresh);
    return fresh;
  };

  return new Proxy(repository, {
    get(target, property, receiver) {
      if (property === "cacheStats") return () => ({ ...stats });
      // For changes made outside the repository (Trash puts records back with its own statements).
      if (property === "invalidateCache") return (organisationId: string) => cache.invalidate(organisationId);
      const original = Reflect.get(target, property, receiver) as unknown;
      if (typeof original !== "function" || typeof property !== "string") return original;
      const name = property as Method;
      const invoke = (args: unknown[]) => (original as (...input: unknown[]) => Promise<unknown>).apply(target, args);

      if (name === "close") return async () => { await cache.close(); return invoke([]); };
      if (CACHED[name] !== undefined) return (...args: unknown[]) => (typeof args[0] === "string" && args[0] ? cachedRead(name, args[0], CACHED[name]!, () => invoke(args), args)() : invoke(args));
      if (CACHED_PUBLIC[name] !== undefined) return (...args: unknown[]) => cachedRead(name, PUBLIC_TAG, CACHED_PUBLIC[name]!, () => invoke(args), args)();
      if (isRead(name) || NEVER_INVALIDATES.has(name)) return (...args: unknown[]) => invoke(args);

      // Everything else changes data: clear the organisation it touched once it has finished (or failed part-way).
      return async (...args: unknown[]) => {
        const first = args[0] as string | { organisationId?: string } | undefined;
        const organisationId = typeof first === "string" ? first : first?.organisationId;
        try { return await invoke(args); }
        finally {
          stats.invalidations += 1;
          if (organisationId) await cache.invalidate(organisationId);
          if (/Job|Workspace/.test(name)) await cache.invalidate(PUBLIC_TAG);
        }
      };
    },
  }) as Repository & { cacheStats(): CacheStats };
}
