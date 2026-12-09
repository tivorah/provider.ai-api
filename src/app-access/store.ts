/**
 * App access: how a team member gets into the shift app (and the web), and how one sign-in reaches several businesses.
 *
 * A business creates a one-time access code for a person on its Workforce list. The worker enters it in the app or on the
 * web. If they have no sign-in yet they choose a password and one is made with the email the business has on file; if
 * they already have one (because they work for another business too) the business is added to it. Either way they become
 * a support worker in that business and its shifts appear in the app, with a switcher to move between businesses.
 *
 * Link codes (Settings → Linked businesses) use the same table and the same code box: a business makes one for an email
 * address and a role, and the person with that email adds the business to their sign-in. That is how someone who runs or
 * manages two businesses opens both with one sign-in. The 4-business limit is for shift work only.
 *
 * Codes: 10 characters from an alphabet without look-alikes (0/O, 1/I/L), shown as XXXX-XXXX-XX. Only an HMAC of the code
 * is stored. A code works once, for 7 days, and a new code replaces the last one for that person.
 */
import { createHmac, randomInt } from "node:crypto";
import type postgres from "postgres";
import { createDatabaseClient } from "../db/connection.js";
import { workerLinkMethods } from "./worker-links.js";
import { signInMergeMethods } from "./sign-in-merge.js";
import { closeSignInMethods } from "./close-sign-in.js";

export const ACCESS_CODE_DAYS = 7;
/** How long a link code can last, in days. Null: until it is used or cancelled. */
export const LINK_CODE_LIFETIMES = [7, 30, 90, 365, null] as const;
export type LinkCodeLifetime = (typeof LINK_CODE_LIFETIMES)[number];
/** How many businesses one person can work shifts for under a single sign-in. */
export const WORKER_BUSINESS_LIMIT = 4;
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const LENGTH = 10;

/** "7kq4 m9xp-2h" → "7KQ4M9XP2H". Anything that is not a letter or digit is dropped. */
export const normaliseCode = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const formatCode = (value: string) => { const code = normaliseCode(value); return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`; };
export const looksLikeCode = (value: string) => new RegExp(`^[${ALPHABET}]{${LENGTH}}$`).test(normaliseCode(value));
/** HMAC of a code within a namespace, so a code of one kind never matches another kind. */
export const hashWith = (namespace: string, code: string) => createHmac("sha256", process.env.AUTH_SECRET || "provider-ai-access-codes").update(`${namespace}:${normaliseCode(code)}`).digest("hex");
const hashCode = (code: string) => hashWith("access-code", code);
export const newCode = () => Array.from({ length: LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
/** "ava.williams@gmail.com" → "a•••s@gmail.com": enough to recognise, not enough to harvest. */
export const maskEmail = (email: string) => { const [name = "", domain = ""] = email.split("@"); return `${name.slice(0, 1)}${"•".repeat(Math.min(5, Math.max(1, name.length - 2)))}${name.length > 1 ? name.slice(-1) : ""}@${domain}`; };

/** Why a code could not be used. `message` is shown to the person. */
export class AccessRefusal extends Error { constructor(readonly code: string, message: string, readonly status = 409) { super(message); } }
const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
export type AppAccessState = "active" | "invited" | "off" | "none";
export interface AppAccess {
  state: AppAccessState;
  employee: { id: string; name: string; firstName: string; email: string; status: string };
  account?: { userId: string; email: string; active: boolean; role: string; lastLoginAt?: string; protected?: string };
  code?: { createdAt: string; expiresAt: string };
}

export type CodeKind = "worker" | "member";
export interface CodeLookup { codeId: string; kind: CodeKind; organisationId: string; organisationName: string; employeeId?: string; firstName: string; lastName: string; email: string; /** Absent when the code lasts until it is used. */ expiresAt?: string; accountExists: boolean; roleName: string }
export interface Redeemed { kind: CodeKind; organisationId: string; codeId: string; employeeId?: string; joined: boolean; reactivated: boolean; relinked: boolean; roleChanged: boolean }
export interface MemberCode { id: string; email: string; role: string; roleName: string; note?: string; createdAt: string; /** Absent when the code lasts until it is used or cancelled. */ expiresAt?: string; madeBy?: string; usedBy?: string; usedAt?: string; state: "waiting" | "used" | "cancelled" | "expired" }
const roleLabels: Record<string, string> = { owner: "Owner", administrator: "Administrator", hr_manager: "HR manager", roster_coordinator: "Roster coordinator", compliance_manager: "Compliance manager", finance_officer: "Finance officer", support_worker: "Support worker", auditor: "Auditor" };
const roleLabel = (role: string) => roleLabels[role] ?? role;

export function createAppAccessStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 3);
  const iso = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
  const usableCode = (db: typeof sql | postgres.TransactionSql<Record<string, never>>) => db`c.used_at is null and c.revoked_at is null and (c.expires_at is null or c.expires_at > now())`;

  /** The member (if any) with this sign-in email in the business: pass the employee's sign-in email (tied sign-in, else record email). */
  const accountFor = async (organisationId: string, email: string) => {
    const [row] = await sql`select u.id, u.email, u.last_login_at, m.status, m.role, m.custom_role_id from memberships m join users u on u.id = m.user_id
      where m.organisation_id = ${organisationId} and lower(u.email) = lower(${email}) and u.is_active`;
    return row;
  };

  return {
    ...workerLinkMethods(sql),
    ...signInMergeMethods(sql),
    ...closeSignInMethods(sql),
    /** The sign-in a password reset link belongs to, while it still works. */
    async resetLinkHolder(token: string) {
      const [row] = await sql`select value from auth_verifications where identifier = ${`reset-password:${token}`} and expires_at > now()`;
      return row?.value as string | undefined;
    },
    close: () => sql.end({ timeout: 2 }),
    async ready() { try { await sql`select 1 from worker_access_codes limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },

    /** Where one team member stands: signed in and active, invited with a code, switched off, or nothing yet. */
    async status(organisationId: string, employeeId: string, actorId?: string): Promise<AppAccess | undefined> {
      const [employee] = await sql`select id, first_name, last_name, email, status, employee_sign_in_email(user_id, email) as sign_in_email from employees where organisation_id = ${organisationId} and id = ${employeeId}`;
      if (!employee) return undefined;
      const account = await accountFor(organisationId, employee.sign_in_email as string);
      const [code] = await sql`select c.created_at, c.expires_at from worker_access_codes c where c.organisation_id = ${organisationId} and c.employee_id = ${employeeId} and ${usableCode(sql)} order by c.created_at desc limit 1`;
      const protectedReason = account ? (account.id === actorId ? "This is your own sign-in." : ["owner", "administrator"].includes(account.role as string) && !account.custom_role_id ? "They are an owner or administrator; change their access in Team & access." : undefined) : undefined;
      return {
        state: account ? (account.status === "active" ? "active" : "off") : code ? "invited" : "none",
        employee: { id: employee.id as string, name: `${employee.first_name} ${employee.last_name}`, firstName: employee.first_name as string, email: employee.email as string, status: employee.status as string },
        account: account ? { userId: account.id as string, email: account.email as string, active: account.status === "active", role: account.role as string, lastLoginAt: iso(account.last_login_at), protected: protectedReason } : undefined,
        code: code ? { createdAt: iso(code.created_at)!, expiresAt: iso(code.expires_at)! } : undefined,
      };
    },

    /** The state of everyone on the Workforce list, for the badges there. */
    async states(organisationId: string): Promise<Record<string, AppAccessState>> {
      const rows = await sql`select e.id,
          (select m.status from memberships m join users u on u.id = m.user_id where m.organisation_id = e.organisation_id and lower(u.email) = employee_sign_in_email(e.user_id, e.email) and u.is_active limit 1) as member_status,
          exists (select 1 from worker_access_codes c where c.employee_id = e.id and ${usableCode(sql)}) as invited
        from employees e where e.organisation_id = ${organisationId}`;
      return Object.fromEntries(rows.map((row) => [row.id as string, row.member_status ? (row.member_status === "active" ? "active" : "off") : row.invited ? "invited" : "none"]));
    },

    /** A new code for this person. Any earlier code that was not used stops working. The plain code is returned once and never stored. */
    async issue(organisationId: string, employeeId: string, actorId: string) {
      return sql.begin(async (tx) => {
        const [employee] = await tx`select id from employees where organisation_id = ${organisationId} and id = ${employeeId} for update`;
        if (!employee) return undefined;
        await tx`update worker_access_codes c set revoked_at = now() where c.organisation_id = ${organisationId} and c.employee_id = ${employeeId} and ${usableCode(tx)}`;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const code = newCode();
          const [row] = await tx`insert into worker_access_codes (organisation_id, employee_id, code_hash, expires_at, created_by)
            values (${organisationId}, ${employeeId}, ${hashCode(code)}, now() + ${`${ACCESS_CODE_DAYS} days`}::interval, ${actorId}) on conflict (code_hash) do nothing returning expires_at`;
          if (row) return { code: formatCode(code), expiresAt: iso(row.expires_at)! };
        }
        throw new Error("ACCESS_CODE_COLLISION");
      });
    },
    async revokeCodes(organisationId: string, employeeId: string) {
      return (await sql`update worker_access_codes c set revoked_at = now() where c.organisation_id = ${organisationId} and c.employee_id = ${employeeId} and ${usableCode(sql)} returning c.id`).length;
    },

    /** What a code is for, if it can still be used. A member code names no Workforce record, only the email it is for and the role it gives. */
    async lookup(code: string): Promise<CodeLookup | undefined> {
      if (!looksLikeCode(code)) return undefined;
      const [row] = await sql`select c.id, c.kind, c.organisation_id, c.employee_id, c.expires_at, c.email as code_email, c.role, o.name as organisation_name,
          e.first_name, e.last_name, employee_sign_in_email(e.user_id, e.email) as email, e.status as employee_status, r.name as custom_role_name
        from worker_access_codes c join organisations o on o.id = c.organisation_id left join employees e on e.id = c.employee_id left join organisation_roles r on r.id = c.custom_role_id
        where c.code_hash = ${hashCode(code)} and ${usableCode(sql)}`;
      if (!row) return undefined;
      const kind = (row.kind as CodeKind) ?? "worker";
      if (kind === "worker" && (!row.employee_id || row.employee_status === "terminated")) return undefined;
      const email = (kind === "member" ? row.code_email : row.email) as string;
      const [account] = await sql`select id, first_name, last_name from users where lower(email) = lower(${email}) and is_active`;
      return { codeId: row.id as string, kind, organisationId: row.organisation_id as string, organisationName: row.organisation_name as string, employeeId: (row.employee_id as string) ?? undefined,
        firstName: (kind === "member" ? account?.first_name : row.first_name) as string ?? "", lastName: (kind === "member" ? account?.last_name : row.last_name) as string ?? "", email, expiresAt: iso(row.expires_at), accountExists: Boolean(account),
        roleName: kind === "member" ? ((row.custom_role_name as string) || roleLabel(row.role as string)) : roleLabel("support_worker") };
    },

    /** A new person's own record, linked to the sign-in the auth service just created. */
    async createUser(input: { authUserId: string; email: string; firstName: string; lastName: string }) {
      await sql`insert into users (id, email, first_name, last_name, password_hash) values (${input.authUserId}, ${input.email.toLowerCase()}, ${input.firstName}, ${input.lastName}, 'managed-by-better-auth')`;
    },

    /**
     * Use a code. A worker code adds the business as a support worker; a member code adds it with the role on the code,
     * and only for the sign-in with the email the code was made for. Everything happens together or not at all. A worker
     * code ties the Workforce record to the sign-in that used it (that is how their shifts find them), so the business may
     * keep a different email for them; it is refused if another record in the business already belongs to that sign-in.
     */
    async redeem(code: string, user: { id: string; email: string }): Promise<Redeemed> {
      return sql.begin(async (tx) => {
        const [found] = await tx`select c.id, c.kind, c.organisation_id, c.employee_id, c.email, c.role, c.custom_role_id from worker_access_codes c where c.code_hash = ${hashCode(code)} and ${usableCode(tx)} for update`;
        if (!found) throw new AccessRefusal("CODE_UNAVAILABLE", "That code has expired, been replaced or already been used. Ask the business for a new one.", 404);
        const organisationId = found.organisation_id as string;
        const [existing] = await tx`select id, status, role from memberships where organisation_id = ${organisationId} and user_id = ${user.id}`;

        if (found.kind === "member") {
          if ((found.email as string).toLowerCase() !== user.email.toLowerCase()) throw new AccessRefusal("EMAIL_MISMATCH", `This code is for ${maskEmail(found.email as string)}. Sign in with that email to use it, or ask the business for a code for ${maskEmail(user.email)}.`, 403);
          let roleChanged = false;
          if (!existing) await tx`insert into memberships (organisation_id, user_id, role, custom_role_id) values (${organisationId}, ${user.id}, ${found.role}, ${found.custom_role_id})`;
          else if (existing.status !== "active") { await tx`update memberships set status = 'active', role = ${found.role}, custom_role_id = ${found.custom_role_id}, updated_at = now() where id = ${existing.id}`; roleChanged = true; }
          // Already in the business and active: the code is spent, but their access is left as it is (it is changed in Team & access).
          await tx`update worker_access_codes set used_at = now(), used_by = ${user.id} where id = ${found.id}`;
          return { kind: "member", organisationId, codeId: found.id as string, joined: !existing, reactivated: Boolean(existing && existing.status !== "active"), relinked: false, roleChanged };
        }

        const [employee] = await tx`select id, email, status from employees where id = ${found.employee_id} for update`;
        if (!employee || employee.status === "terminated") throw new AccessRefusal("CODE_UNAVAILABLE", "That code is no longer valid. Ask the business for a new one.", 404);
        // Another record here already belongs to this sign-in (tied to it, or not tied yet and carrying its email).
        const [clash] = await tx`select id, user_id from employees where organisation_id = ${organisationId} and id <> ${employee.id}
          and (user_id = ${user.id} or (user_id is null and lower(email) = lower(${user.email})))`;
        if (clash) throw new AccessRefusal(clash.user_id ? "SIGN_IN_IN_USE" : "EMAIL_IN_USE", clash.user_id
          ? "Your sign-in is already linked to another worker record at that business. Ask them to check your details."
          : "Someone else in that business already uses this email. Ask the business to check your details, or sign in with the email they have for you.");
        if (!existing) {
          const [{ count }] = await tx`select count(*)::int as count from memberships m left join organisation_roles r on r.id = m.custom_role_id
            where m.user_id = ${user.id} and m.status = 'active' and (m.role = 'support_worker' or r.base_role = 'support_worker')` as unknown as [{ count: number }];
          if (count >= WORKER_BUSINESS_LIMIT) throw new AccessRefusal("BUSINESS_LIMIT", `You already work shifts for ${WORKER_BUSINESS_LIMIT} businesses with this sign-in, which is the most one sign-in can hold. Ask one of them to switch off your access first, or use a different email for this business.`);
          await tx`insert into memberships (organisation_id, user_id, role) values (${organisationId}, ${user.id}, 'support_worker')`;
        } else if (existing.status !== "active") {
          // The business sent a new code, so it wants this person back in.
          await tx`update memberships set status = 'active', updated_at = now() where id = ${existing.id}`;
        }
        await tx`update employees set user_id = ${user.id}, updated_at = now() where id = ${employee.id}`;
        const relinked = (employee.email as string).toLowerCase() !== user.email.toLowerCase();
        await tx`update worker_access_codes set used_at = now(), used_by = ${user.id} where id = ${found.id}`;
        return { kind: "worker", organisationId, codeId: found.id as string, employeeId: employee.id as string, joined: !existing, reactivated: Boolean(existing && existing.status !== "active"), relinked, roleChanged: false };
      });
    },

    /**
     * Link codes made in Settings → Linked businesses: still waiting to be used, plus those used or cancelled in the last
     * 30 days, newest first.
     */
    async memberCodes(organisationId: string): Promise<MemberCode[]> {
      const rows = await sql`select c.id, c.email, c.role, c.note, c.created_at, c.expires_at, c.used_at, c.revoked_at, r.name as custom_role_name,
          nullif(trim(coalesce(maker.first_name, '') || ' ' || coalesce(maker.last_name, '')), '') as made_by,
          nullif(trim(coalesce(used.first_name, '') || ' ' || coalesce(used.last_name, '')), '') as used_by
        from worker_access_codes c left join organisation_roles r on r.id = c.custom_role_id left join users maker on maker.id = c.created_by left join users used on used.id = c.used_by
        where c.organisation_id = ${organisationId} and c.kind = 'member'
          and (${usableCode(sql)} or coalesce(c.used_at, c.revoked_at, c.expires_at, c.created_at) > now() - interval '30 days')
        order by c.created_at desc limit 50`;
      return rows.map((row) => ({
        id: row.id as string, email: row.email as string, roleName: (row.custom_role_name as string) || roleLabel(row.role as string), role: row.role as string, note: (row.note as string) ?? undefined,
        createdAt: iso(row.created_at)!, expiresAt: iso(row.expires_at), madeBy: (row.made_by as string) ?? undefined, usedBy: (row.used_by as string) ?? undefined, usedAt: iso(row.used_at),
        state: row.used_at ? "used" : row.revoked_at ? "cancelled" : row.expires_at && new Date(row.expires_at as string) <= new Date() ? "expired" : "waiting",
      }));
    },

    /** A new link code for an email address. An earlier unused code for the same email stops working. The plain code is returned once and never stored. */
    async issueMember(organisationId: string, input: { email: string; role: string; customRoleId?: string | null; note?: string | null; days: LinkCodeLifetime }, actorId: string) {
      return sql.begin(async (tx) => {
        await tx`select id from organisations where id = ${organisationId} for update`;
        await tx`update worker_access_codes c set revoked_at = now() where c.organisation_id = ${organisationId} and c.kind = 'member' and lower(c.email) = lower(${input.email}) and ${usableCode(tx)}`;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const code = newCode();
          const [row] = await tx`insert into worker_access_codes (organisation_id, kind, email, role, custom_role_id, note, code_hash, expires_at, created_by)
            values (${organisationId}, 'member', ${input.email.toLowerCase()}, ${input.role}, ${input.customRoleId ?? null}, ${input.note ?? null}, ${hashCode(code)}, ${input.days === null ? null : new Date(Date.now() + input.days * 86_400_000)}, ${actorId})
            on conflict (code_hash) do nothing returning id, expires_at`;
          if (row) return { id: row.id as string, code: formatCode(code), expiresAt: iso(row.expires_at) };
        }
        throw new Error("ACCESS_CODE_COLLISION");
      });
    },
    /** Cancel a link code that has not been used. False when there is no such waiting code. */
    async revokeMemberCode(organisationId: string, id: string) {
      return (await sql`update worker_access_codes c set revoked_at = now() where c.organisation_id = ${organisationId} and c.id = ${id} and c.kind = 'member' and ${usableCode(sql)} returning c.id`).length > 0;
    },
    /** Whether this email already belongs to an active member of the business. */
    async isMember(organisationId: string, email: string) {
      const [row] = await sql`select m.status from memberships m join users u on u.id = m.user_id where m.organisation_id = ${organisationId} and lower(u.email) = lower(${email})`;
      return row ? (row.status as string) : undefined;
    },

    /** The business's time zone and reply-to address, for the email that carries a code. */
    async organisation(organisationId: string) {
      const [row] = await sql`select timezone from organisations where id = ${organisationId}`;
      const contact = await sql`select contact_email from organisations where id = ${organisationId}`.then(([found]) => (found?.contact_email as string) || undefined).catch(() => undefined);
      return { timeZone: (row?.timezone as string) || "Australia/Sydney", contactEmail: contact };
    },

    /** The employee record behind a signed-in person in one business (matched as shifts are: the tied sign-in, else email). */
    async employeeFor(organisationId: string, email: string) {
      const [row] = await sql`select e.id, e.first_name, e.last_name, e.job_title, e.status from employees e where e.organisation_id = ${organisationId} and employee_sign_in_email(e.user_id, e.email) = lower(${email}) order by e.user_id is null limit 1`;
      return row ? { id: row.id as string, name: `${row.first_name} ${row.last_name}`, jobTitle: row.job_title as string, status: row.status as string } : undefined;
    },
  };
}
export type AppAccessStore = ReturnType<typeof createAppAccessStore>;
