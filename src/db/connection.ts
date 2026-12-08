import postgres from "postgres";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function positiveInt(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

type Client = ReturnType<typeof postgres>;
const shared = new Map<string, { client: Client; users: number }>();

/**
 * A database client. Every feature asks for one, and on a small hosted plan a pool each would run out of
 * connections, so by default they all share one pool per database (DATABASE_SHARED_POOL_MAX connections, default 5).
 * Each caller's `end()` only lets go of its share; the pool closes when the last one does.
 * Pass `{ shared: false }` for a client given to drizzle (it rewires JSON handling), or set
 * DATABASE_SHARED_POOL=false to give every caller its own pool of `max` connections.
 */
export function createDatabaseClient(databaseUrl: string, max = positiveInt(process.env.DATABASE_POOL_MAX, 6), options: { shared?: boolean } = {}): Client {
  // Drizzle changes how its client sends JSON (and dates), so a client handed to drizzle must never be the shared one.
  if (options.shared === false || process.env.DATABASE_SHARED_POOL === "false") return openClient(databaseUrl, max);
  let entry = shared.get(databaseUrl);
  if (!entry) { entry = { client: openClient(databaseUrl, positiveInt(process.env.DATABASE_SHARED_POOL_MAX, 5)), users: 0 }; shared.set(databaseUrl, entry); }
  entry.users += 1;
  const held = entry;
  let released = false;
  const end: Client["end"] = async (options) => {
    if (released) return;
    released = true;
    held.users -= 1;
    if (held.users > 0) return;
    shared.delete(databaseUrl);
    await held.client.end(options);
  };
  return new Proxy(held.client, { get: (client, key, receiver) => (key === "end" ? end : Reflect.get(client, key, receiver)) });
}

function openClient(databaseUrl: string, max: number): Client {
  const url = new URL(databaseUrl);
  const local = ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
  const sslMode = url.searchParams.get("sslmode");
  const caFile = process.env.DATABASE_CA_CERT_FILE || fileURLToPath(new URL("../../ca.pem", import.meta.url));
  const ca = process.env.DATABASE_CA_CERT?.replace(/\\n/g, "\n").trim() || (existsSync(caFile) ? readFileSync(caFile, "utf8").trim() : undefined);
  if (sslMode === "no-verify" || (!local && sslMode === "disable")) throw new Error("Remote DATABASE_URL must use TLS");
  const stagingTls = !local && process.env.NODE_ENV !== "production" && sslMode === "require" && !ca;
  if (!local && !ca && !stagingTls) throw new Error("Remote DATABASE_URL requires the database's CA certificate (DATABASE_CA_CERT or DATABASE_CA_CERT_FILE: Amazon RDS or Aiven), or sslmode=require outside production");
  if (ca || stagingTls) url.searchParams.delete("sslmode");
  url.searchParams.delete("uselibpqcompat");
  const connectTimeout = positiveInt(process.env.DATABASE_CONNECT_TIMEOUT_MS, 10_000);
  const statementTimeout = positiveInt(process.env.DATABASE_STATEMENT_TIMEOUT_MS, 15_000);
  return postgres(url.toString(), {
    max,
    prepare: false,
    idle_timeout: 30,
    connect_timeout: Math.ceil(connectTimeout / 1000),
    connection: { statement_timeout: statementTimeout },
    ...(ca ? { ssl: { ca, rejectUnauthorized: true, servername: url.hostname } } : stagingTls ? { ssl: { rejectUnauthorized: false } } : {}),
  });
}

const unavailableCodes = new Set([
  "53300", "53400", "57P01", "57P02", "57P03", // too many connections, server shutting down or starting up
  "CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECTION_DESTROYED", "CONNECT_TIMEOUT", // postgres.js
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE",
]);

/** True when an error (or anything it wraps, as drizzle does) means the database could not be reached, not that a query was wrong. */
export function isDatabaseUnavailable(error: unknown): boolean {
  for (let current = error, depth = 0; current && typeof current === "object" && depth < 5; current = (current as { cause?: unknown }).cause, depth += 1) {
    const code = String((current as { code?: unknown }).code ?? "");
    if (unavailableCodes.has(code) || code.startsWith("08")) return true;
  }
  return false;
}
