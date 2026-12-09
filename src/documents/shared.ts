/** One document store per running app, shared by the document routes, notifications, the dashboard, the bot and Sage. */
import type { FastifyInstance } from "fastify";
import { MemoryRepository } from "../repositories/index.js";
import { createDocumentStore, type DocumentStore } from "./store.js";

const stores = new WeakMap<object, DocumentStore | null>();

/** The document store, or undefined when there is no database (the in-memory test setup). */
export function documentsFor(app: FastifyInstance): DocumentStore | undefined {
  const key = app.repository as object;
  if (!stores.has(key)) {
    const store = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createDocumentStore(process.env.DATABASE_URL) : null;
    stores.set(key, store);
    if (store) app.addHook("onClose", async () => { await store.close(); });
  }
  return stores.get(key) ?? undefined;
}
