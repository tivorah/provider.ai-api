/** One app-access store per running app, shared by the sign-in and Workforce routes. */
import type { FastifyInstance } from "fastify";
import { MemoryRepository } from "../repositories/index.js";
import { createAppAccessStore, type AppAccessStore } from "./store.js";

const stores = new WeakMap<object, AppAccessStore | null>();

/** The app-access store, or undefined when there is no database (the in-memory test setup). */
export function appAccessFor(app: FastifyInstance): AppAccessStore | undefined {
  const key = app.repository as object;
  if (!stores.has(key)) {
    const store = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createAppAccessStore(process.env.DATABASE_URL) : null;
    stores.set(key, store);
    if (store) app.addHook("onClose", async () => { await store.close(); });
  }
  return stores.get(key) ?? undefined;
}
