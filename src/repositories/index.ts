import type { Repository } from "./repository.js";
import { MemoryRepository } from "./memory.js";
import { PostgresRepository } from "./postgres.js";
import { createCache } from "../cache/cache.js";
import { withCache } from "../cache/cached-repository.js";

export function createRepository(): Repository {
  if (process.env.DATABASE_URL) {
    const repository = new PostgresRepository(process.env.DATABASE_URL);
    // With REDIS_URL set, read-heavy lists and summaries are served from the cache (see cache/cached-repository.ts).
    const cache = createCache((message) => console.warn(`[cache] ${message}`));
    return cache ? withCache(repository, cache) : repository;
  }
  if (process.env.NODE_ENV === "production") throw new Error("DATABASE_URL must be configured in production");
  return new MemoryRepository();
}

export type { Repository } from "./repository.js";
export { MemoryRepository } from "./memory.js";
