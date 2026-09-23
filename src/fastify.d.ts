import type { SessionPrincipal } from "./domain.js";
import type { Repository } from "./repositories/index.js";

declare module "fastify" {
  interface FastifyInstance { repository: Repository; requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>; }
  interface FastifyRequest { principal?: SessionPrincipal; }
}
