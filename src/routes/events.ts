import type { FastifyPluginAsync } from "fastify";

/** A person may have several tabs and the phone app open; more than this and the oldest stream is closed. */
const STREAMS_PER_PERSON = 8;
/** Streams end after this long and the browser reconnects at once, so the session is checked again regularly. */
const STREAM_LIFETIME_MS = 10 * 60_000;
const HEARTBEAT_MS = 25_000;

/**
 * GET /v1/events: a server-sent event stream telling the signed-in person's screens which areas of their business
 * just changed, e.g. `event: change` / `data: {"tables":["leads"]}`. It names tables only, never their contents, so
 * the screen re-reads through the usual endpoints and their permission checks. It only ever carries the business
 * this session is signed in to.
 */
export const eventRoutes: FastifyPluginAsync = async (app) => {
  const open = new Map<string, Set<() => void>>();

  app.get("/events", { preHandler: app.requireAuth }, async (request, reply) => {
    const principal = request.principal!;
    const organisationId = principal.organisation.id;

    // From here the response is written by hand; headers already set for this request (CORS, security) are kept.
    reply.hijack();
    const raw = reply.raw;
    for (const [name, value] of Object.entries(reply.getHeaders())) if (value !== undefined) raw.setHeader(name, value);
    raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
    const write = (chunk: string) => { if (!raw.writableEnded && !raw.destroyed) raw.write(chunk); };

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      unsubscribe();
      clearInterval(heartbeat);
      clearTimeout(lifetime);
      const mine = open.get(principal.id);
      mine?.delete(finish);
      if (mine?.size === 0) open.delete(principal.id);
      if (!raw.writableEnded) raw.end();
    };

    const unsubscribe = app.changes.subscribe(organisationId, (message) => write(`event: change\ndata: ${JSON.stringify(message)}\n\n`));
    const heartbeat = setInterval(() => write(": keep-alive\n\n"), HEARTBEAT_MS);
    // A planned end: "bye" tells the screen nothing was missed, and a short retry brings it straight back.
    const lifetime = setTimeout(() => { write(`retry: 500\nevent: bye\ndata: {}\n\n`); finish(); }, STREAM_LIFETIME_MS);
    heartbeat.unref();
    lifetime.unref();
    raw.on("close", finish);

    const mine = open.get(principal.id) ?? new Set();
    open.set(principal.id, mine);
    mine.add(finish);
    if (mine.size > STREAMS_PER_PERSON) mine.values().next().value?.();

    // `retry` is how long the browser waits before reconnecting after the stream ends.
    write(`retry: 3000\nevent: ready\ndata: ${JSON.stringify({ live: app.changes.listening() })}\n\n`);
  });

  app.addHook("onClose", async () => { for (const streams of open.values()) for (const finish of [...streams]) finish(); });
};
