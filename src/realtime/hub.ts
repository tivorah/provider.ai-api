/**
 * Live updates: which areas of a business just changed, for the screens its people have open.
 *
 * Postgres announces every change to a watched table on the provider_changes channel as "<business id>:<table>"
 * (migration 0038), whoever made it: a person, a bot, the lead engine, the phone app or another copy of this API.
 * This hub listens once per API process and hands each business's changes only to that business's subscribers.
 *
 * Nothing here carries data, only table names, and screens re-read through the normal permission-checked endpoints.
 * Changes are gathered for a moment first, so a burst (an import, a bot run) reaches each screen as one message.
 */
import type { FastifyBaseLogger } from "fastify";
import { createDatabaseClient } from "../db/connection.js";

export const CHANGES_CHANNEL = "provider_changes";
const GATHER_MS = 300;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tableName = /^[a-z_]{1,63}$/;

/** `tables` lists what changed; `resync` means changes may have been missed, so everything should be re-read. */
export type ChangeMessage = { tables: string[]; resync?: boolean };
export type ChangeListener = (message: ChangeMessage) => void;

export interface ChangeHub {
  subscribe(organisationId: string, listener: ChangeListener): () => void;
  /** Announces a change from inside this process (tests, and work that has no database row to trigger on). */
  publish(organisationId: string, table: string): void;
  listening(): boolean;
  subscribers(): number;
  close(): Promise<void>;
}

export function createChangeHub(options: { databaseUrl?: string; log?: FastifyBaseLogger } = {}): ChangeHub {
  const listeners = new Map<string, Set<ChangeListener>>();
  const gathering = new Map<string, { tables: Set<string>; timer: NodeJS.Timeout }>();
  let live = false;
  let closed = false;

  function deliver(organisationId: string, message: ChangeMessage) {
    for (const listener of listeners.get(organisationId) ?? []) {
      try { listener(message); } catch (error) { options.log?.warn({ message: (error as Error).message }, "live update listener failed"); }
    }
  }

  function gather(organisationId: string, table: string) {
    if (!listeners.has(organisationId)) return; // Nobody from this business has a screen open.
    const pending = gathering.get(organisationId);
    if (pending) { pending.tables.add(table); return; }
    const entry = { tables: new Set([table]), timer: setTimeout(() => {
      gathering.delete(organisationId);
      deliver(organisationId, { tables: [...entry.tables].sort() });
    }, GATHER_MS) };
    entry.timer.unref();
    gathering.set(organisationId, entry);
  }

  function received(payload: string) {
    const [organisationId, table] = payload.split(":");
    if (!organisationId || !table || !uuid.test(organisationId) || !tableName.test(table)) return;
    gather(organisationId.toLowerCase(), table);
  }

  const sql = options.databaseUrl ? createDatabaseClient(options.databaseUrl) : undefined;
  let stop: (() => Promise<void>) | undefined;
  // Whether the database announces changes at all (migration 0038). Until it does, screens keep checking every minute.
  let installed = false;
  if (sql) {
    sql`select 1 from pg_proc where proname = 'provider_announce_change'`
      .then((rows) => { installed = rows.length > 0; if (!installed) options.log?.warn("live updates are off until database migration 0038_live_updates is applied; screens check every minute instead"); })
      .catch(() => undefined);
    let connections = 0;
    sql.listen(CHANGES_CHANNEL, received, () => {
      live = true;
      connections += 1;
      // After the listening connection drops and comes back, anything announced in between was missed.
      if (connections > 1) for (const organisationId of listeners.keys()) deliver(organisationId, { tables: [], resync: true });
    }).then((listener) => { stop = () => listener.unlisten(); if (closed) void stop(); })
      .catch((error: Error) => { live = false; options.log?.error({ message: error.message }, "live updates could not start; screens fall back to checking every few minutes"); });
  }

  return {
    subscribe(organisationId, listener) {
      const key = organisationId.toLowerCase();
      let set = listeners.get(key);
      if (!set) { set = new Set(); listeners.set(key, set); }
      set.add(listener);
      return () => {
        const current = listeners.get(key);
        if (!current) return;
        current.delete(listener);
        if (current.size === 0) listeners.delete(key);
      };
    },
    publish(organisationId, table) { if (tableName.test(table)) gather(organisationId.toLowerCase(), table); },
    listening: () => live && installed,
    subscribers: () => [...listeners.values()].reduce((total, set) => total + set.size, 0),
    async close() {
      closed = true;
      for (const entry of gathering.values()) clearTimeout(entry.timer);
      gathering.clear();
      listeners.clear();
      await stop?.().catch(() => undefined);
      await sql?.end({ timeout: 2 }).catch(() => undefined);
    },
  };
}
