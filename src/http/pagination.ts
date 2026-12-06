import { z } from "zod";

/** Optional `?limit=&offset=` for list endpoints. Lists are capped server-side even when neither is sent. */
export const pageQuery = {
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
};
export const pageSchema = z.object(pageQuery);
