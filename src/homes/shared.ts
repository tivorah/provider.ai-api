/** One homes store per running app, shared by the homes routes, the participant record and notifications. */
import type { FastifyInstance } from "fastify";
import { MemoryRepository } from "../repositories/index.js";
import { createHomeStore, type HomeStore } from "./store.js";

const stores = new WeakMap<object, HomeStore | null>();

/** The homes store, or undefined when there is no database (the in-memory test setup). */
export function homesFor(app: FastifyInstance): HomeStore | undefined {
  const key = app.repository as object;
  if (!stores.has(key)) {
    const store = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createHomeStore(process.env.DATABASE_URL) : null;
    stores.set(key, store);
    if (store) app.addHook("onClose", async () => { await store.close(); });
  }
  return stores.get(key) ?? undefined;
}
