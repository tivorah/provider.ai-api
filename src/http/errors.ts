import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { isDatabaseUnavailable } from "../db/connection.js";

/** PostgreSQL error fields, whether the driver error is thrown directly or wrapped by the query builder (`cause`). */
function databaseError(error: unknown): { code?: string; constraint?: string } | undefined {
  for (let current: unknown = error, depth = 0; current && typeof current === "object" && depth < 4; current = (current as { cause?: unknown }).cause, depth += 1) {
    const candidate = current as { code?: unknown; constraint_name?: unknown; severity?: unknown };
    if (typeof candidate.code === "string" && /^[0-9A-Z]{5}$/.test(candidate.code) && (candidate.severity !== undefined || candidate.constraint_name !== undefined)) return { code: candidate.code, constraint: typeof candidate.constraint_name === "string" ? candidate.constraint_name : undefined };
  }
  return undefined;
}

/** The PostgreSQL SQLSTATE of a driver error, if there is one. */
export function databaseCode(error: unknown) { return databaseError(error)?.code; }

export function isUniqueViolation(error: unknown, constraint?: string) {
  const details = databaseError(error);
  return details?.code === "23505" && (!constraint || details.constraint === constraint);
}

/** The statement touched a table or column this database does not have yet (a migration has not been applied). */
export function isMissingRelation(error: unknown) {
  const code = databaseError(error)?.code;
  return code === "42P01" || code === "42703";
}

/**
 * One place decides what an error looks like on the wire. Clients get the app's
 * `{ error: { code, message } }` envelope with a fixed message; the full error
 * (which can contain SQL text and bound values) only goes to the server log.
 */
export function errorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
  const database = databaseError(error);
  if (database?.code === "23505") return reply.code(409).send({ error: { code: "CONFLICT", message: "A record with these details already exists" } });
  if (database?.code === "23503") return reply.code(409).send({ error: { code: "CONFLICT", message: "This record is linked to other records and cannot be changed that way" } });
  if (database?.code === "42P01" || database?.code === "42703") {
    request.log.error({ code: database.code }, "database schema is behind the API: apply the pending migrations");
    return reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "This feature is not available yet. Ask your administrator to apply the latest database update." } });
  }
  if (isDatabaseUnavailable(error)) {
    request.log.error({ code: database?.code ?? (error as { code?: string }).code, message: error.message.slice(0, 200) }, "database could not be reached (connection limit or network)");
    return reply.code(503).header("retry-after", "2").send({ error: { code: "DATABASE_BUSY", message: "We couldn’t reach the database just now. Please try again in a moment." } });
  }
  if (database?.code === "57014") {
    request.log.error({ code: database.code }, "database statement timed out");
    return reply.code(503).send({ error: { code: "TIMEOUT", message: "That took too long. Please try again." } });
  }

  const status = typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500;
  if (status === 429) return reply.code(429).send({ error: { code: "RATE_LIMITED", message: "Too many requests. Please wait a moment and try again." } });
  if (status < 500) {
    const message = status === 413 ? "The request is too large" : status === 415 ? "Send the request body as JSON" : status === 404 ? "Not found" : "The request could not be read. Check it and try again.";
    return reply.code(status).send({ error: { code: status === 413 ? "PAYLOAD_TOO_LARGE" : status === 415 ? "UNSUPPORTED_MEDIA_TYPE" : status === 404 ? "NOT_FOUND" : "BAD_REQUEST", message } });
  }
  // Query-builder errors carry the statement and its bound values; log the driver's code and message, not the parameters.
  const cause = (error as { cause?: unknown }).cause;
  request.log.error({ err: { type: error.name, message: database ? `database error ${database.code}` : error.message.split("\nparams:")[0]?.slice(0, 500), stack: database ? undefined : error.stack, cause: cause instanceof Error ? cause.message.slice(0, 300) : undefined } }, "request failed");
  return reply.code(status === 503 ? 503 : 500).send({ error: { code: "INTERNAL_ERROR", message: "Something went wrong on our side. Please try again." } });
}

export function notFoundHandler(_request: FastifyRequest, reply: FastifyReply) {
  return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Not found" } });
}
