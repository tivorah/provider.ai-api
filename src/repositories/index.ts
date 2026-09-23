import type { Repository } from "./repository.js";
import { MemoryRepository } from "./memory.js";
import { PostgresRepository } from "./postgres.js";

export function createRepository(): Repository {
  if (process.env.DATABASE_URL) return new PostgresRepository(process.env.DATABASE_URL);
  if (process.env.NODE_ENV === "production") throw new Error("DATABASE_URL must be configured in production");
  return new MemoryRepository();
}

export type { Repository } from "./repository.js";
export { MemoryRepository } from "./memory.js";
