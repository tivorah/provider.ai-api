/** One Trash store per running app, shared by every route that deletes something. */
import type { FastifyInstance, FastifyReply } from "fastify";
import { MemoryRepository } from "../repositories/index.js";
import { createTrashStore, type TrashStore } from "./store.js";

// Keyed by the repository: every route plugin sees the same one, however Fastify nests them.
const stores = new WeakMap<object, TrashStore | null>();

/** The Trash for this app, or undefined when there is no database (tests run in memory and delete directly). */
export function trashFor(app: FastifyInstance): TrashStore | undefined {
  const key = app.repository as object;
  if (!stores.has(key)) {
    const store = process.env.DATABASE_URL && !(app.repository instanceof MemoryRepository) ? createTrashStore(process.env.DATABASE_URL) : null;
    stores.set(key, store);
    if (store) app.addHook("onClose", async () => { await store.close(); });
  }
  return stores.get(key) ?? undefined;
}

/** Deleting waits for the database update that adds Trash, rather than deleting for good while saying otherwise. */
export async function trashReady(trash: TrashStore, reply: FastifyReply) {
  if (await trash.ready()) return true;
  reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Deleting needs a database update first, so that what you delete goes to Trash. Ask whoever runs your VivaWorkbench to apply it." } });
  return false;
}
/** Tell the cache (when there is one) that this organisation's records changed outside the repository. */
export const refreshCache = (app: FastifyInstance, organisationId: string) => (app.repository as { invalidateCache?: (id: string) => Promise<void> }).invalidateCache?.(organisationId);
