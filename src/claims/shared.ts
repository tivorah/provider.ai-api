/** One claims store per running app, shared by the claims routes and anything else that needs it. */
import type { FastifyInstance } from "fastify";
import { MemoryRepository } from "../repositories/index.js";
import { createClaimStore, type ClaimStore } from "./store.js";

const stores = new WeakMap<object, ClaimStore | null>();

/** The claims store, or undefined when there is no database (the in-memory test setup). */
export function claimsFor(app: FastifyInstance): ClaimStore | undefined {
  const key = app.repository as object;
  if (!stores.has(key)) {
    const store = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createClaimStore(process.env.DATABASE_URL) : null;
    stores.set(key, store);
    if (store) app.addHook("onClose", async () => { await store.close(); });
  }
  return stores.get(key) ?? undefined;
}
