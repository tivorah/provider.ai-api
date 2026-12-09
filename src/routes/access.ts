import { createHash, randomBytes } from "node:crypto";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { builtInRoleLabels, builtInRolePermissions, effectivePermissions, missingPermissions, normalisePermissions, requirePermission, unknownPermissions } from "../auth/permissions.js";
import { permissionCatalogue, roles } from "../domain.js";
import { appAccessFor } from "../app-access/shared.js";
import { ACCESS_CODE_DAYS, LINK_CODE_LIFETIMES } from "../app-access/store.js";
import { businessLinkEmail } from "../email/messages.js";
import { emailConfigured, sendEmail } from "../email/send.js";
import type { OrganisationMember, PermissionMap, Resource, Role, SessionPrincipal } from "../domain.js";

const INVITATION_TTL_MS = 7 * 86_400_000;

/** Labels for the permission matrix. Kept beside the routes so the catalogue the UI shows is the one the API enforces. */
const resourceLabels: Record<Resource, { label: string; description: string; actions: Record<string, string> }> = {
  organisation: { label: "Organisation settings", description: "Workspace details, billing and data controls.", actions: { admin: "Administer" } },
  access: { label: "Team access", description: "Members, invitations, roles and permissions.", actions: { read: "View", manage: "Manage" } },
  workforce: { label: "Workforce", description: "Worker profiles, onboarding and credentials.", actions: { read: "View", manage: "Manage" } },
  recruitment: { label: "Recruitment", description: "Jobs, candidates and hiring.", actions: { read: "View", manage: "Manage" } },
  participants: { label: "Participants", description: "Participant records, plans, agreements, notes and documents.", actions: { read: "View", manage: "Manage" } },
  leads: { label: "Leads", description: "Enquiries from new people, their conversations, lead sources and replies sent to them.", actions: { read: "View", manage: "Manage and reply" } },
  roster: { label: "Roster", description: "Shifts and attendance.", actions: { read: "View", manage: "Build and assign", perform: "Work shifts (clock in/out, write notes)" } },
  shift_notes: { label: "Shift notes", description: "Notes submitted by support workers.", actions: { read: "View all", review: "Approve or return" } },
  finance: { label: "Accounting & payroll", description: "Invoices, claims, payroll preparation.", actions: { read: "View", manage: "Manage" } },
  integrations: { label: "Integrations", description: "Xero and other connected services.", actions: { read: "View", sync: "Run sync", manage: "Connect and disconnect" } },
  compliance: { label: "Compliance", description: "Incidents, risks, evidence and audits.", actions: { read: "View", manage: "Manage" } },
  reports: { label: "Reports", description: "Operational, finance and audit reports.", actions: { read: "View" } },
  audit: { label: "Audit log", description: "Who did what, and when.", actions: { read: "View" } },
  ai_usage: { label: "AI credits", description: "How much AI the business uses, its limits, and buying more credits.", actions: { read: "View usage", manage: "Set limits and buy credits" } },
};

/** Custom roles borrow record scoping from one of these. Owner and administrator scope is never handed out through a custom role. */
const customBaseRoles = roles.filter((role) => role !== "owner" && role !== "administrator") as Array<Exclude<Role, "owner" | "administrator">>;

const permissionsField = z.record(z.string(), z.array(z.string()).max(10));
const roleSchema = z.object({
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(240).default(""),
  baseRole: z.enum(customBaseRoles as [Exclude<Role, "owner" | "administrator">, ...Array<Exclude<Role, "owner" | "administrator">>]),
  permissions: permissionsField,
}).strict();
const assignSchema = z.union([
  z.object({ role: z.enum(roles), customRoleId: z.null().optional() }).strict(),
  z.object({ customRoleId: z.uuid() }).strict(),
]);
const inviteSchema = z.union([
  z.object({ email: z.string().trim().toLowerCase().email().max(254), role: z.enum(roles).refine((role) => role !== "owner", "Owners cannot be invited") }).strict(),
  z.object({ email: z.string().trim().toLowerCase().email().max(254), customRoleId: z.uuid() }).strict(),
]);
/** A link code: who it is for, the role they get, and a note for the list ("Our Penrith office"). */
/** 7, 30 or 90 days, a year, or null: until it is used or cancelled. */
const lifetime = z.union([z.literal(7), z.literal(30), z.literal(90), z.literal(365), z.null()]).default(7);
const linkCodeSchema = z.union([
  z.object({ email: z.string().trim().toLowerCase().email().max(254), role: z.enum(roles).refine((role) => role !== "support_worker", "Give support workers the shift app from Workforce instead"), note: z.string().trim().max(120).optional(), sendEmail: z.boolean().default(true), days: lifetime }).strict(),
  z.object({ email: z.string().trim().toLowerCase().email().max(254), customRoleId: z.uuid(), note: z.string().trim().max(120).optional(), sendEmail: z.boolean().default(true), days: lifetime }).strict(),
]);
const userParams = z.object({ userId: z.uuid() });
const idParams = z.object({ id: z.uuid() });

const invalid = (reply: FastifyReply, message: string, error?: z.ZodError) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message, ...(error ? { fields: z.flattenError(error).fieldErrors } : {}) } });
const forbidden = (reply: FastifyReply, code: string, message: string) => reply.code(403).send({ error: { code, message } });
const notFound = (reply: FastifyReply, what: string) => reply.code(404).send({ error: { code: "NOT_FOUND", message: `${what} not found` } });

const isBuiltIn = (principal: SessionPrincipal, role: Role) => !principal.customRoleId && principal.role === role;
/** Owners may grant anything; everyone else only permissions they hold themselves. */
const escalation = (actor: SessionPrincipal, wanted: PermissionMap) => isBuiltIn(actor, "owner") ? [] : missingPermissions(actor.permissions, wanted);

/** Web address that accepts an invitation. The web app reads the token from the hash route. */
function acceptUrl(token: string) {
  const base = (process.env.WEB_APP_URL || (process.env.WEB_ORIGINS ?? "http://localhost:5173").split(",")[0] || "http://localhost:5173").trim().replace(/\/$/, "");
  return `${base}/#/invite?token=${token}`;
}

export const accessRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);
  const canRead = requirePermission("access", "read");
  const canManage = requirePermission("access", "manage");
  const audit = (request: FastifyRequest, action: string, entityType: string, entityId: string, metadata?: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType, entityId, requestId: request.id, ipAddress: request.ip, metadata });

  /**
   * Who may change a member at all. Returns an error already sent, or undefined when allowed.
   * Nobody changes their own access; only owners touch owners; only owners and administrators touch administrators.
   */
  function guardTarget(request: FastifyRequest, reply: FastifyReply, target: OrganisationMember) {
    const actor = request.principal!;
    if (target.userId === actor.id) return reply.code(409).send({ error: { code: "SELF_CHANGE", message: "You can't change your own access. Ask another administrator." } });
    if (target.role === "owner" && !isBuiltIn(actor, "owner")) return forbidden(reply, "OWNER_REQUIRED", "Only an owner can change another owner");
    if (target.role === "administrator" && !target.customRole && !isBuiltIn(actor, "owner") && !isBuiltIn(actor, "administrator")) return forbidden(reply, "ADMIN_REQUIRED", "Only an owner or administrator can change an administrator");
    return undefined;
  }

  app.get("/access/catalogue", { preHandler: canRead }, async () => ({
    data: {
      resources: (Object.keys(permissionCatalogue) as Resource[]).map((key) => ({
        key, label: resourceLabels[key].label, description: resourceLabels[key].description,
        actions: permissionCatalogue[key].map((action) => ({ key: action, label: resourceLabels[key].actions[action] ?? action })),
      })),
      builtInRoles: roles.map((role) => ({ role, ...builtInRoleLabels[role], permissions: builtInRolePermissions[role] })),
      customBaseRoles: customBaseRoles.map((role) => ({ role, name: builtInRoleLabels[role].name, scope: role === "support_worker" ? "Own assigned shifts and notes only" : "Whole workspace" })),
    },
  }));

  // ── Members ────────────────────────────────────────────────────────────────
  app.get("/access/members", { preHandler: canRead }, async (request) => ({ data: await app.repository.listMembers(request.principal!.organisation.id) }));

  app.patch("/access/members/:userId", { preHandler: canManage }, async (request, reply) => {
    const params = userParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Member");
    const parsed = assignSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Choose a built-in role or a custom role", parsed.error);
    const actor = request.principal!;
    const organisationId = actor.organisation.id;
    const target = await app.repository.getMember(organisationId, params.data.userId);
    if (!target) return notFound(reply, "Member");
    if (guardTarget(request, reply, target)) return reply;

    let next: { role: Role; customRoleId: string | null; permissions: PermissionMap; name: string };
    if ("customRoleId" in parsed.data && parsed.data.customRoleId) {
      const custom = await app.repository.getRole(organisationId, parsed.data.customRoleId);
      if (!custom) return notFound(reply, "Role");
      next = { role: custom.baseRole, customRoleId: custom.id, permissions: custom.permissions, name: custom.name };
    } else {
      const role = (parsed.data as { role: Role }).role;
      if (role === "owner" && !isBuiltIn(actor, "owner")) return forbidden(reply, "OWNER_REQUIRED", "Only an owner can make someone an owner");
      if (role === "administrator" && !isBuiltIn(actor, "owner") && !isBuiltIn(actor, "administrator")) return forbidden(reply, "ADMIN_REQUIRED", "Only an owner or administrator can make someone an administrator");
      next = { role, customRoleId: null, permissions: builtInRolePermissions[role], name: builtInRoleLabels[role].name };
    }
    const missing = escalation(actor, next.permissions);
    if (missing.length) return forbidden(reply, "PERMISSION_ESCALATION", `You can't grant permissions you don't hold: ${missing.join(", ")}`);
    if (target.role === "owner" && next.role !== "owner" && target.status === "active" && await app.repository.countActiveOwners(organisationId) <= 1) return reply.code(409).send({ error: { code: "LAST_OWNER", message: "The workspace needs at least one active owner" } });

    const result = await app.repository.updateMemberRole(organisationId, target.userId, { role: next.role, customRoleId: next.customRoleId });
    if (!result.ok) return notFound(reply, result.reason === "role_not_found" ? "Role" : "Member");
    await audit(request, "member.role_changed", "user", target.userId, { from: target.customRole?.name ?? builtInRoleLabels[target.role].name, to: next.name });
    return { data: result.member };
  });

  app.post("/access/members/:userId/:action", { preHandler: canManage }, async (request, reply) => {
    const params = z.object({ userId: z.uuid(), action: z.enum(["suspend", "reactivate"]) }).safeParse(request.params);
    if (!params.success) return notFound(reply, "Member");
    const organisationId = request.principal!.organisation.id;
    const target = await app.repository.getMember(organisationId, params.data.userId);
    if (!target) return notFound(reply, "Member");
    if (guardTarget(request, reply, target)) return reply;
    const status = params.data.action === "suspend" ? "suspended" : "active";
    if (status === "suspended" && target.role === "owner" && await app.repository.countActiveOwners(organisationId) <= 1) return reply.code(409).send({ error: { code: "LAST_OWNER", message: "The workspace needs at least one active owner" } });
    const member = await app.repository.setMemberStatus(organisationId, target.userId, status);
    if (!member) return notFound(reply, "Member");
    await audit(request, status === "suspended" ? "member.suspended" : "member.reactivated", "user", target.userId);
    return { data: member };
  });

  // ── Custom roles ───────────────────────────────────────────────────────────
  app.get("/access/roles", { preHandler: canRead }, async (request) => ({ data: await app.repository.listRoles(request.principal!.organisation.id) }));

  /** Shared validation for create and update: known permissions only, at least one, and none the actor lacks. */
  function parseRole(request: FastifyRequest, reply: FastifyReply) {
    const parsed = roleSchema.safeParse(request.body);
    if (!parsed.success) { invalid(reply, "Check the role details", parsed.error); return undefined; }
    const unknown = unknownPermissions(parsed.data.permissions);
    if (unknown.length) { invalid(reply, `Unknown permissions: ${unknown.join(", ")}`); return undefined; }
    const permissions = normalisePermissions(parsed.data.permissions);
    if (!Object.keys(permissions).length) { invalid(reply, "Give the role at least one permission"); return undefined; }
    const missing = escalation(request.principal!, permissions);
    if (missing.length) { forbidden(reply, "PERMISSION_ESCALATION", `You can't grant permissions you don't hold: ${missing.join(", ")}`); return undefined; }
    return { ...parsed.data, permissions };
  }

  app.post("/access/roles", { preHandler: canManage, config: { rateLimit: { max: 60, timeWindow: "1 hour" } } }, async (request, reply) => {
    const input = parseRole(request, reply);
    if (!input) return reply;
    const result = await app.repository.createRole(request.principal!.organisation.id, request.principal!.id, input);
    if (!result.ok) return reply.code(409).send({ error: { code: "ROLE_NAME_TAKEN", message: "A role with this name already exists" } });
    await audit(request, "role.created", "role", result.role.id, { name: result.role.name, baseRole: result.role.baseRole, permissions: result.role.permissions });
    return reply.code(201).send({ data: result.role });
  });

  app.patch("/access/roles/:id", { preHandler: canManage }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Role");
    const actor = request.principal!;
    // Editing the role you hold yourself would let you raise (or remove) your own access.
    if (actor.customRoleId === params.data.id) return reply.code(409).send({ error: { code: "SELF_CHANGE", message: "You can't edit the role you hold. Ask another administrator." } });
    const input = parseRole(request, reply);
    if (!input) return reply;
    const result = await app.repository.updateRole(actor.organisation.id, params.data.id, input);
    if (!result.ok) return result.reason === "not_found" ? notFound(reply, "Role") : reply.code(409).send({ error: { code: "ROLE_NAME_TAKEN", message: "A role with this name already exists" } });
    await audit(request, "role.updated", "role", result.role.id, { name: result.role.name, baseRole: result.role.baseRole, permissions: result.role.permissions });
    return { data: result.role };
  });

  app.delete("/access/roles/:id", { preHandler: canManage }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Role");
    const outcome = await app.repository.deleteRole(request.principal!.organisation.id, params.data.id);
    if (outcome === "not_found") return notFound(reply, "Role");
    if (outcome === "in_use") return reply.code(409).send({ error: { code: "ROLE_IN_USE", message: "Move members (and pending invitations) to another role before deleting this one" } });
    await audit(request, "role.deleted", "role", params.data.id);
    return reply.code(204).send();
  });

  // ── Invitations ────────────────────────────────────────────────────────────
  app.get("/access/invitations", { preHandler: canRead }, async (request) => ({ data: await app.repository.listInvitations(request.principal!.organisation.id) }));

  app.post("/access/invitations", { preHandler: canManage, config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    const parsed = inviteSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the invitation details", parsed.error);
    const actor = request.principal!;
    const organisationId = actor.organisation.id;
    let role: Role; let customRoleId: string | undefined; let permissions: PermissionMap; let roleName: string;
    if ("customRoleId" in parsed.data) {
      const custom = await app.repository.getRole(organisationId, parsed.data.customRoleId);
      if (!custom) return notFound(reply, "Role");
      role = custom.baseRole; customRoleId = custom.id; permissions = custom.permissions; roleName = custom.name;
    } else {
      role = parsed.data.role; permissions = builtInRolePermissions[role]; roleName = builtInRoleLabels[role].name;
      if (role === "administrator" && !isBuiltIn(actor, "owner") && !isBuiltIn(actor, "administrator")) return forbidden(reply, "ADMIN_REQUIRED", "Only an owner or administrator can invite an administrator");
    }
    const missing = escalation(actor, permissions);
    if (missing.length) return forbidden(reply, "PERMISSION_ESCALATION", `You can't grant permissions you don't hold: ${missing.join(", ")}`);
    // One account belongs to one workspace today, so an existing account cannot be invited.
    if (await app.repository.findUserByEmail(parsed.data.email)) return reply.code(409).send({ error: { code: "EMAIL_EXISTS", message: "This email already has a VivaWorkbench account" } });
    if ((await app.repository.listInvitations(organisationId)).some((item) => item.email === parsed.data.email)) return reply.code(409).send({ error: { code: "INVITATION_PENDING", message: "This email already has a pending invitation. Revoke it to send a new one." } });

    // Only the hash is stored. The link is shown once, to the inviter, to share with the new member.
    const token = randomBytes(32).toString("base64url");
    const invitation = await app.repository.createInvitation(organisationId, actor.id, parsed.data.email, role, createHash("sha256").update(token).digest("hex"), new Date(Date.now() + INVITATION_TTL_MS), customRoleId);
    await audit(request, "invitation.created", "invitation", invitation.id, { role: roleName, email: parsed.data.email });
    return reply.code(201).send({ data: { ...invitation, roleName, acceptUrl: acceptUrl(token) } });
  });

  app.delete("/access/invitations/:id", { preHandler: canManage }, async (request, reply) => {
    const params = idParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Invitation");
    if (!await app.repository.revokeInvitation(request.principal!.organisation.id, params.data.id)) return notFound(reply, "Invitation");
    await audit(request, "invitation.revoked", "invitation", params.data.id);
    return reply.code(204).send();
  });

  // ── Link codes (Settings → Linked businesses): add this business to the sign-in of someone who already uses VivaWorkbench ──
  const links = appAccessFor(app);
  const linksUnavailable = async (reply: FastifyReply) => (!links ? reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Link codes need the database to be set up." } })
    : !(await links.ready()) ? reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Link codes need a database update first. Ask whoever runs your VivaWorkbench to apply it." } }) : undefined);

  app.get("/access/link-codes", { preHandler: canRead }, async (request, reply) => {
    const blocked = await linksUnavailable(reply); if (blocked) return blocked;
    return { data: await links!.memberCodes(request.principal!.organisation.id), meta: { codeDays: ACCESS_CODE_DAYS, lifetimes: LINK_CODE_LIFETIMES, emailReady: emailConfigured() } };
  });

  /**
   * A one-time code for an email address and a role. The same rules as an invitation: nobody grants what they do not
   * hold, only an owner makes an owner, and only an owner or administrator makes an administrator. Unlike an
   * invitation it is for people who already have a sign-in (an invitation refuses them), though a newcomer can use it too.
   */
  app.post("/access/link-codes", { preHandler: canManage, config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    const blocked = await linksUnavailable(reply); if (blocked) return blocked;
    const parsed = linkCodeSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the email and role", parsed.error);
    const actor = request.principal!;
    const organisationId = actor.organisation.id;
    let role: Role; let customRoleId: string | undefined; let permissions: PermissionMap; let roleName: string;
    if ("customRoleId" in parsed.data) {
      const custom = await app.repository.getRole(organisationId, parsed.data.customRoleId);
      if (!custom) return notFound(reply, "Role");
      role = custom.baseRole; customRoleId = custom.id; permissions = custom.permissions; roleName = custom.name;
    } else {
      role = parsed.data.role; permissions = builtInRolePermissions[role]; roleName = builtInRoleLabels[role].name;
      if (role === "owner" && !isBuiltIn(actor, "owner")) return forbidden(reply, "OWNER_REQUIRED", "Only an owner can give someone owner access");
      if (role === "administrator" && !isBuiltIn(actor, "owner") && !isBuiltIn(actor, "administrator")) return forbidden(reply, "ADMIN_REQUIRED", "Only an owner or administrator can give someone administrator access");
    }
    const missing = escalation(actor, permissions);
    if (missing.length) return forbidden(reply, "PERMISSION_ESCALATION", `You can't grant permissions you don't hold: ${missing.join(", ")}`);
    if (parsed.data.email === actor.email.toLowerCase()) return reply.code(409).send({ error: { code: "OWN_EMAIL", message: "That is your own sign-in, which is already in this business. To link another business to you, make the code in that business and enter it here." } });
    if (await links!.isMember(organisationId, parsed.data.email) === "active") return reply.code(409).send({ error: { code: "ALREADY_MEMBER", message: "This email is already in this business. Change their role in Team & access." } });
    const issued = await links!.issueMember(organisationId, { email: parsed.data.email, role, customRoleId, note: parsed.data.note || null, days: parsed.data.days }, actor.id);
    let emailed: "sent" | "failed" | "not_set_up" | "skipped" = "skipped";
    if (parsed.data.sendEmail) {
      const { timeZone, contactEmail } = await links!.organisation(organisationId);
      const outcome = await sendEmail(businessLinkEmail({ to: parsed.data.email, organisation: actor.organisation.name, from: `${actor.firstName} ${actor.lastName}`.trim() || actor.email, roleName, code: issued.code, expiresAt: issued.expiresAt, timeZone, replyTo: contactEmail }), app.log);
      emailed = outcome.status === "sent" ? "sent" : outcome.status === "not_set_up" ? "not_set_up" : "failed";
    }
    await audit(request, "business_link.code_created", "access_code", issued.id, { email: parsed.data.email, role: roleName, emailed, days: parsed.data.days ?? "until used" });
    return reply.code(201).send({ data: { id: issued.id, code: issued.code, expiresAt: issued.expiresAt, email: parsed.data.email, roleName, emailed, sentTo: emailed === "sent" ? parsed.data.email : undefined } });
  });

  app.delete("/access/link-codes/:id", { preHandler: canManage }, async (request, reply) => {
    const blocked = await linksUnavailable(reply); if (blocked) return blocked;
    const params = idParams.safeParse(request.params);
    if (!params.success || !(await links!.revokeMemberCode(request.principal!.organisation.id, params.data.id))) return notFound(reply, "Code");
    await audit(request, "business_link.code_cancelled", "access_code", params.data.id);
    return reply.code(204).send();
  });

  /** The current member's own effective access, for clients deciding what to show. */
  app.get("/access/me", async (request) => {
    const principal = request.principal!;
    return { data: { role: principal.role, roleName: principal.roleName, customRoleId: principal.customRoleId, permissions: principal.permissions ?? effectivePermissions({ role: principal.role }) } };
  });
};

/** Hashes an invitation token the same way creation does. */
export const invitationTokenHash = (token: string) => createHash("sha256").update(token).digest("hex");
