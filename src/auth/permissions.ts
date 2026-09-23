import type { FastifyReply, FastifyRequest } from "fastify";
import type { Role } from "../domain.js";

export const roleGroups = {
  organisationAdmin: ["owner", "administrator"],
  finance: ["owner", "administrator", "finance_officer", "auditor"],
  roster: ["owner", "administrator", "roster_coordinator"],
  workforce: ["owner", "administrator", "hr_manager", "roster_coordinator", "compliance_manager", "auditor"],
  quality: ["owner", "administrator", "compliance_manager", "auditor"],
} satisfies Record<string, Role[]>;

export function requireAnyRole(roles: readonly Role[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.principal) return reply.code(401).send({ error: { code: "AUTH_REQUIRED", message: "Sign in to continue" } });
    if (!roles.includes(request.principal.role)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Your organisation role does not allow this action" } });
  };
}
