import type { SessionPrincipal } from "./domain.js";
import type { Repository } from "./repositories/index.js";
import type { ChangeHub } from "./realtime/hub.js";

declare module "fastify" {
  interface FastifyInstance { repository: Repository; changes: ChangeHub; requireAuth: (request: FastifyRequest, reply: FastifyReply) => Promise<void>; }
  interface FastifyRequest { principal?: SessionPrincipal; }
}
