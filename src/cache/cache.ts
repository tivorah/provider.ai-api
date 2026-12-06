/**
 * A small cache in front of the database for read-heavy lists and summaries.
 *
 * Entries are grouped by tag (an organisation id, or "public"). A write clears its organisation's
 * tag, so people never read their own stale data; the short time-to-live is only a backstop.
 * The cache is optional and never trusted: if Redis is slow or down, every call falls through
 * to the database and the app keeps working.
 */
import { Redis } from "ioredis";

export interface Cache {
  readonly driver: "redis" | "memory";
  get(key: string): Promise<string | undefined>;
  /** Store a value under a tag for a number of seconds. */
  set(tag: string, key: string, value: string, ttlSeconds: number): Promise<void>;
  /** Forget everything stored under a tag. */
  invalidate(tag: string): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

const PREFIX = "pai:v1:";
const tagKey = (tag: string) => `${PREFIX}tag:${tag}`;

/** In-process cache: for tests and single-instance development. Not shared between API instances. */
export class MemoryCache implements Cache {
  readonly driver = "memory" as const;
  private entries = new Map<string, { value: string; expires: number }>();
  private tags = new Map<string, Set<string>>();
  constructor(private readonly maxEntries = 5000) {}
  async get(key: string) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= Date.now()) { this.entries.delete(key); return undefined; }
    return entry.value;
  }
  async set(tag: string, key: string, value: string, ttlSeconds: number) {
    if (this.entries.size >= this.maxEntries) { const oldest = this.entries.keys().next().value; if (oldest !== undefined) this.entries.delete(oldest); }
    this.entries.set(key, { value, expires: Date.now() + ttlSeconds * 1000 });
    let keys = this.tags.get(tag);
    if (!keys) this.tags.set(tag, (keys = new Set()));
    keys.add(key);
  }
  async invalidate(tag: string) {
    for (const key of this.tags.get(tag) ?? []) this.entries.delete(key);
    this.tags.delete(tag);
  }
  async ping() { return true; }
  async close() { this.entries.clear(); this.tags.clear(); }
}

/** Redis (or Valkey) cache, shared by every API instance. */
export class RedisCache implements Cache {
  readonly driver = "redis" as const;
  private readonly redis: Redis;
  private lastLogged = 0;
  constructor(url: string, private readonly log: (message: string) => void = () => {}) {
    // Fail fast: a cache that makes requests wait is worse than no cache.
    this.redis = new Redis(url, { lazyConnect: true, connectTimeout: 2000, commandTimeout: 400, maxRetriesPerRequest: 1, enableOfflineQueue: false, retryStrategy: (attempt) => Math.min(30_000, attempt * 500) });
    this.redis.on("error", (error: Error) => this.note(error));
    void this.redis.connect().catch((error: Error) => this.note(error));
  }
  private note(error: Error) {
    if (Date.now() - this.lastLogged < 60_000) return;
    this.lastLogged = Date.now();
    this.log(`cache unavailable, reading from the database instead: ${error.message}`);
  }
  async get(key: string) {
    try { return (await this.redis.get(PREFIX + key)) ?? undefined; } catch (error) { this.note(error as Error); return undefined; }
  }
  async set(tag: string, key: string, value: string, ttlSeconds: number) {
    try {
      // The tag set outlives its entries slightly, so an entry is always reachable for invalidation.
      await this.redis.multi().set(PREFIX + key, value, "EX", ttlSeconds).sadd(tagKey(tag), PREFIX + key).expire(tagKey(tag), Math.max(ttlSeconds * 2, 600)).exec();
    } catch (error) { this.note(error as Error); }
  }
  async invalidate(tag: string) {
    try {
      const keys = await this.redis.smembers(tagKey(tag));
      if (keys.length) await this.redis.unlink(...keys, tagKey(tag));
    } catch (error) { this.note(error as Error); }
  }
  async ping() { try { return (await this.redis.ping()) === "PONG"; } catch { return false; } }
  async close() { try { await this.redis.quit(); } catch { this.redis.disconnect(); } }
}

/** The cache this deployment is configured for, or none. `REDIS_URL` switches it on. */
export function createCache(log?: (message: string) => void): Cache | undefined {
  const url = process.env.REDIS_URL?.trim();
  if (url) return new RedisCache(url, log);
  return process.env.CACHE_DRIVER === "memory" ? new MemoryCache() : undefined;
}
