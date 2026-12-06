/** One incident store per running app, shared by the incident routes, shift notes and notifications. */
import type { FastifyInstance } from "fastify";
import { MemoryRepository } from "../repositories/index.js";
import { createIncidentStore, type IncidentStore } from "./store.js";

const stores = new WeakMap<object, IncidentStore | null>();

/** The incident store, or undefined when there is no database (the in-memory test setup). */
export function incidentsFor(app: FastifyInstance): IncidentStore | undefined {
  const key = app.repository as object;
  if (!stores.has(key)) {
    const store = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createIncidentStore(process.env.DATABASE_URL) : null;
    stores.set(key, store);
    if (store) app.addHook("onClose", async () => { await store.close(); });
  }
  return stores.get(key) ?? undefined;
}
