import type { FastifyReply, FastifyRequest } from "fastify";
import { permissionCatalogue, roles } from "../domain.js";
import type { Action, Membership, PermissionMap, Resource, Role } from "../domain.js";

export type { Action, PermissionMap, Resource } from "../domain.js";

const everything = (exclude: Partial<Record<Resource, string[]>> = {}): PermissionMap => Object.fromEntries(
  (Object.keys(permissionCatalogue) as Resource[]).map((resource) => [resource, permissionCatalogue[resource].filter((action) => !exclude[resource]?.includes(action))]),
) as PermissionMap;

/** The permissions of each built-in role. Organisations can copy these into their own roles but cannot edit them. */
export const builtInRolePermissions: Record<Role, PermissionMap> = {
  owner: everything({ roster: ["perform"] }),
  administrator: everything({ roster: ["perform"] }),
  hr_manager: { workforce: ["read", "manage"], recruitment: ["read", "manage"], compliance: ["read"], reports: ["read"] },
  roster_coordinator: { workforce: ["read"], participants: ["read", "manage"], leads: ["read", "manage"], roster: ["read", "manage"], shift_notes: ["read", "review"], reports: ["read"] },
  compliance_manager: { workforce: ["read"], participants: ["read", "manage"], roster: ["read"], shift_notes: ["read", "review"], compliance: ["read", "manage"], reports: ["read"], audit: ["read"] },
  finance_officer: { participants: ["read"], finance: ["read", "manage"], integrations: ["read", "sync"], reports: ["read"] },
  support_worker: { roster: ["read", "perform"] },
  auditor: { workforce: ["read"], recruitment: ["read"], participants: ["read"], leads: ["read"], roster: ["read"], shift_notes: ["read"], finance: ["read"], integrations: ["read"], compliance: ["read"], reports: ["read"], audit: ["read"], access: ["read"] },
};

export const builtInRoleLabels: Record<Role, { name: string; description: string }> = {
  owner: { name: "Owner", description: "Full control of the workspace, including billing and every other member." },
  administrator: { name: "Administrator", description: "Runs the workspace day to day: people, access, settings and every module." },
  hr_manager: { name: "HR manager", description: "Recruitment, onboarding and the workforce record." },
  roster_coordinator: { name: "Roster coordinator", description: "Builds the roster, assigns workers and reviews shift notes." },
  compliance_manager: { name: "Compliance manager", description: "Quality, evidence, participant records and shift-note review." },
  finance_officer: { name: "Finance officer", description: "Invoices, claims, payroll preparation and accounting sync." },
  support_worker: { name: "Support worker", description: "Their own shifts: clock in and out, and submit shift notes." },
  auditor: { name: "Auditor", description: "Read-only access across the workspace, including the audit log." },
};

/** A principal (or anything carrying a role and an optional effective permission map). */
export type PermissionSubject = Role | { role: Role; permissions?: PermissionMap };

/** Effective permissions of a membership: the custom role's map when one is assigned, otherwise the built-in role's. */
export function effectivePermissions(membership: Pick<Membership, "role" | "customRole">): PermissionMap {
  return membership.customRole ? normalisePermissions(membership.customRole.permissions) : builtInRolePermissions[membership.role];
}

export function can<R extends Resource>(subject: PermissionSubject, resource: R, action: Action<R>) {
  const map = typeof subject === "string" ? builtInRolePermissions[subject] : subject.permissions ?? builtInRolePermissions[subject.role];
  return (map[resource] as readonly string[] | undefined)?.includes(action) ?? false;
}

/** Drops unknown resources/actions and duplicates, and orders actions as the catalogue does, so stored maps are canonical. */
export function normalisePermissions(input: unknown): PermissionMap {
  const result: Record<string, string[]> = {};
  if (!input || typeof input !== "object") return {};
  for (const resource of Object.keys(permissionCatalogue) as Resource[]) {
    const requested = (input as Record<string, unknown>)[resource];
    if (!Array.isArray(requested)) continue;
    const actions = (permissionCatalogue[resource] as readonly string[]).filter((action) => requested.includes(action));
    if (actions.length) result[resource] = actions;
  }
  return result as PermissionMap;
}

/** Unknown resource or action names in a request body (so a typo is rejected rather than silently dropped). */
export function unknownPermissions(input: Record<string, unknown>): string[] {
  const unknown: string[] = [];
  for (const [resource, actions] of Object.entries(input)) {
    const allowed = (permissionCatalogue as Record<string, readonly string[]>)[resource];
    if (!allowed) { unknown.push(resource); continue; }
    if (!Array.isArray(actions)) { unknown.push(resource); continue; }
    for (const action of actions) if (typeof action !== "string" || !allowed.includes(action)) unknown.push(`${resource}.${String(action)}`);
  }
  return unknown;
}

/** Permissions in `wanted` that `holder` does not have. Used so nobody can grant more than they hold themselves. */
export function missingPermissions(holder: PermissionMap, wanted: PermissionMap): string[] {
  const missing: string[] = [];
  for (const [resource, actions] of Object.entries(wanted) as Array<[Resource, string[]]>) {
    for (const action of actions) if (!(holder[resource] as readonly string[] | undefined)?.includes(action)) missing.push(`${resource}.${action}`);
  }
  return missing;
}

/** Roles a custom role can be based on (scoping only; permissions come from the custom role). */
export const assignableBaseRoles = roles.filter((role): role is Exclude<Role, "owner"> => role !== "owner");

export function requirePermission<R extends Resource>(resource: R, action: Action<R>) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.principal) return reply.code(401).send({ error: { code: "AUTH_REQUIRED", message: "Sign in to continue" } });
    if (!can(request.principal, resource, action)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Your organisation role does not allow this action" } });
  };
}
