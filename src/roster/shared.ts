/** One roster store per running app, shared by the schedule and availability routes, the shift routes, Sage and the bots. */
import type { FastifyInstance } from "fastify";
import { MemoryRepository } from "../repositories/index.js";
import { createRosterStore, type RosterStore } from "./store.js";

const stores = new WeakMap<object, RosterStore | null>();

/** The roster store, or undefined when there is no database (the in-memory test setup). */
export function rosterFor(app: FastifyInstance): RosterStore | undefined {
  const key = app.repository as object;
  if (!stores.has(key)) {
    const store = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createRosterStore(process.env.DATABASE_URL) : null;
    stores.set(key, store);
    // Normally first asked for while routes are registered; if not, the connections close themselves when idle.
    if (store) { try { app.addHook("onClose", async () => { await store.close(); }); } catch { /* already listening */ } }
  }
  return stores.get(key) ?? undefined;
}
