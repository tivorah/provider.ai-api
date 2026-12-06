import { createHash } from "node:crypto";
import { createDatabaseClient } from "../db/connection.js";

/** What @fastify/rate-limit hands a store for a route with its own limit: the route itself is under `routeInfo`. */
export interface RouteLimitOptions { routeInfo?: { method?: string | string[]; url?: string; path?: string } }

/**
 * Each route with its own limit must count separately. If two routes shared a namespace, a visitor's
 * requests to one (say, job applications) would use up their allowance on another (say, sign-in).
 */
export function routeNamespace(parent: string, options: RouteLimitOptions) {
  const route = options.routeInfo?.method ? options.routeInfo : (options as RouteLimitOptions["routeInfo"] & object);
  const method = Array.isArray(route.method) ? route.method.join(",") : route.method;
  const path = route.url ?? route.path;
  if (!method || !path) throw new Error("Rate limit store: route method and path are required to keep limits separate");
  return `${parent}:${method}:${path}`;
}

export function createRateLimitStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 2);
  class Store {
    constructor(_options?: object, private readonly namespace = "global") {}
    // The plugin's types describe the route at the top level; at runtime it arrives under `routeInfo`. Both are read.
    child(routeOptions: object) {
      return new Store(undefined, routeNamespace(this.namespace, routeOptions as RouteLimitOptions));
    }
    incr(key: string, callback: (error: Error | null, result?: { current: number; ttl: number }) => void, timeWindow: number) {
      const keyHash = createHash("sha256").update(`${this.namespace}:${key}`).digest("hex");
      sql`insert into api_rate_limits (key_hash, count, expires_at) values (${keyHash}, 1, now() + (${timeWindow}::bigint * interval '1 millisecond'))
        on conflict (key_hash) do update set
          count = case when api_rate_limits.expires_at <= now() then 1 else api_rate_limits.count + 1 end,
          expires_at = case when api_rate_limits.expires_at <= now() then now() + (${timeWindow}::bigint * interval '1 millisecond') else api_rate_limits.expires_at end
        returning count, expires_at`
        .then(([row]) => callback(null, { current: Number(row?.count ?? 1), ttl: Math.max(0, new Date(row?.expires_at as string).getTime() - Date.now()) }))
        .catch((error: Error) => callback(error));
    }
  }
  // Expired counters are never read again; without this the table grows by one row per client and route forever.
  const sweep = setInterval(() => { sql`delete from api_rate_limits where expires_at < now() - interval '5 minutes'`.catch(() => undefined); }, 10 * 60_000);
  sweep.unref();
  return { Store, close: () => { clearInterval(sweep); return sql.end(); } };
}
