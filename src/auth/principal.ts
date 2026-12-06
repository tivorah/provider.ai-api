import type { AuthUser, Membership, Organisation, SessionPrincipal } from "../domain.js";
import { builtInRoleLabels, effectivePermissions } from "./permissions.js";

/** The one place a session principal is assembled, so `/me`, login and every authorised request agree. */
export function buildPrincipal(user: AuthUser, organisation: Organisation, membership: Membership): SessionPrincipal {
  return {
    id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName,
    organisation: { id: organisation.id, name: organisation.name, slug: organisation.slug },
    role: membership.role,
    roleName: membership.customRole?.name ?? builtInRoleLabels[membership.role].name,
    ...(membership.customRole ? { customRoleId: membership.customRole.id } : {}),
    permissions: effectivePermissions(membership),
  };
}
