/**
 * App access: how a team member gets into the shift app (and the web), and how one sign-in reaches several businesses.
 *
 * A business creates a one-time access code for a person on its Workforce list. The worker enters it in the app or on the
 * web. If they have no sign-in yet they choose a password and one is made with the email the business has on file; if
 * they already have one (because they work for another business too) the business is added to it. Either way they become
 * a support worker in that business and its shifts appear in the app, with a switcher to move between businesses.
 *
 * Codes: 10 characters from an alphabet without look-alikes (0/O, 1/I/L), shown as XXXX-XXXX-XX. Only an HMAC of the code
 * is stored. A code works once, for 7 days, and a new code replaces the last one for that person.
 */
import { createHmac, randomInt } from "node:crypto";
import type postgres from "postgres";
import { createDatabaseClient } from "../db/connection.js";

export const ACCESS_CODE_DAYS = 7;
/** How many businesses one person can work shifts for under a single sign-in. */
export const WORKER_BUSINESS_LIMIT = 4;
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const LENGTH = 10;

/** "7kq4 m9xp-2h" → "7KQ4M9XP2H". Anything that is not a letter or digit is dropped. */
export const normaliseCode = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
export const formatCode = (value: string) => { const code = normaliseCode(value); return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`; };
export const looksLikeCode = (value: string) => new RegExp(`^[${ALPHABET}]{${LENGTH}}$`).test(normaliseCode(value));
const hashCode = (code: string) => createHmac("sha256", process.env.AUTH_SECRET || "provider-ai-access-codes").update(`access-code:${normaliseCode(code)}`).digest("hex");
const newCode = () => Array.from({ length: LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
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

export function createAppAccessStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 3);
  const iso = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
  const usableCode = (db: typeof sql | postgres.TransactionSql<Record<string, never>>) => db`c.used_at is null and c.revoked_at is null and c.expires_at > now()`;

  /** The member (if any) whose sign-in is this employee's email, in the same business. */
  const accountFor = async (organisationId: string, email: string) => {
    const [row] = await sql`select u.id, u.email, u.last_login_at, m.status, m.role, m.custom_role_id from memberships m join users u on u.id = m.user_id
      where m.organisation_id = ${organisationId} and lower(u.email) = lower(${email}) and u.is_active`;
    return row;
  };

  return {
    close: () => sql.end({ timeout: 2 }),
    async ready() { try { await sql`select 1 from worker_access_codes limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },

    /** Where one team member stands: signed in and active, invited with a code, switched off, or nothing yet. */
    async status(organisationId: string, employeeId: string, actorId?: string): Promise<AppAccess | undefined> {
      const [employee] = await sql`select id, first_name, last_name, email, status from employees where organisation_id = ${organisationId} and id = ${employeeId}`;
      if (!employee) return undefined;
      const account = await accountFor(organisationId, employee.email as string);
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
          (select m.status from memberships m join users u on u.id = m.user_id where m.organisation_id = e.organisation_id and lower(u.email) = lower(e.email) and u.is_active limit 1) as member_status,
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

    /** What a code is for, if it can still be used. */
    async lookup(code: string) {
      if (!looksLikeCode(code)) return undefined;
      const [row] = await sql`select c.id, c.organisation_id, c.employee_id, c.expires_at, o.name as organisation_name, e.first_name, e.last_name, e.email, e.status as employee_status
        from worker_access_codes c join organisations o on o.id = c.organisation_id join employees e on e.id = c.employee_id
        where c.code_hash = ${hashCode(code)} and ${usableCode(sql)}`;
      if (!row || row.employee_status === "terminated") return undefined;
      const [account] = await sql`select id from users where lower(email) = lower(${row.email as string}) and is_active`;
      return { codeId: row.id as string, organisationId: row.organisation_id as string, organisationName: row.organisation_name as string, employeeId: row.employee_id as string,
        firstName: row.first_name as string, lastName: row.last_name as string, email: row.email as string, expiresAt: iso(row.expires_at)!, accountExists: Boolean(account) };
    },

    /** A new person's own record, linked to the sign-in the auth service just created. */
    async createUser(input: { authUserId: string; email: string; firstName: string; lastName: string }) {
      await sql`insert into users (id, email, first_name, last_name, password_hash) values (${input.authUserId}, ${input.email.toLowerCase()}, ${input.firstName}, ${input.lastName}, 'managed-by-better-auth')`;
    },

    /**
     * Use a code: the business is added to this sign-in as a support worker, and the code is spent. Everything happens
     * together or not at all. If the business had this person's email differently, its record is updated to the sign-in's
     * email (that is how their shifts find them), unless someone else in the business already has that email.
     */
    async redeem(code: string, user: { id: string; email: string }) {
      return sql.begin(async (tx) => {
        const [found] = await tx`select c.id, c.organisation_id, c.employee_id from worker_access_codes c where c.code_hash = ${hashCode(code)} and ${usableCode(tx)} for update`;
        if (!found) throw new AccessRefusal("CODE_UNAVAILABLE", "That code has expired, been replaced or already been used. Ask the business for a new one.", 404);
        const organisationId = found.organisation_id as string;
        const [employee] = await tx`select id, email, status from employees where id = ${found.employee_id} for update`;
        if (!employee || employee.status === "terminated") throw new AccessRefusal("CODE_UNAVAILABLE", "That code is no longer valid. Ask the business for a new one.", 404);
        const [existing] = await tx`select id, status from memberships where organisation_id = ${organisationId} and user_id = ${user.id}`;
        if (!existing) {
          const [{ count }] = await tx`select count(*)::int as count from memberships m left join organisation_roles r on r.id = m.custom_role_id
            where m.user_id = ${user.id} and m.status = 'active' and (m.role = 'support_worker' or r.base_role = 'support_worker')` as unknown as [{ count: number }];
          if (count >= WORKER_BUSINESS_LIMIT) throw new AccessRefusal("BUSINESS_LIMIT", `You already work for ${WORKER_BUSINESS_LIMIT} businesses with this sign-in, which is the most one sign-in can hold. Ask one of them to switch off your access first, or use a different email for this business.`);
          await tx`insert into memberships (organisation_id, user_id, role) values (${organisationId}, ${user.id}, 'support_worker')`;
        } else if (existing.status !== "active") {
          // The business sent a new code, so it wants this person back in.
          await tx`update memberships set status = 'active', updated_at = now() where id = ${existing.id}`;
        }
        let relinked = false;
        if ((employee.email as string).toLowerCase() !== user.email.toLowerCase()) {
          const [clash] = await tx`select id from employees where organisation_id = ${organisationId} and lower(email) = lower(${user.email}) and id <> ${employee.id}`;
          if (clash) throw new AccessRefusal("EMAIL_IN_USE", "Someone else in that business already uses this email. Ask the business to check your details, or sign in with the email they have for you.");
          await tx`update employees set email = ${user.email.toLowerCase()}, updated_at = now() where id = ${employee.id}`;
          relinked = true;
        }
        await tx`update worker_access_codes set used_at = now(), used_by = ${user.id} where id = ${found.id}`;
        return { organisationId, employeeId: employee.id as string, joined: !existing, reactivated: Boolean(existing && existing.status !== "active"), relinked };
      });
    },

    /** The business's time zone and reply-to address, for the email that carries a code. */
    async organisation(organisationId: string) {
      const [row] = await sql`select timezone from organisations where id = ${organisationId}`;
      const contact = await sql`select contact_email from organisations where id = ${organisationId}`.then(([found]) => (found?.contact_email as string) || undefined).catch(() => undefined);
      return { timeZone: (row?.timezone as string) || "Australia/Sydney", contactEmail: contact };
    },

    /** The employee record behind a signed-in person in one business (matched on email, as shifts are). */
    async employeeFor(organisationId: string, email: string) {
      const [row] = await sql`select e.id, e.first_name, e.last_name, e.job_title, e.status from employees e where e.organisation_id = ${organisationId} and lower(e.email) = lower(${email}) limit 1`;
      return row ? { id: row.id as string, name: `${row.first_name} ${row.last_name}`, jobTitle: row.job_title as string, status: row.status as string } : undefined;
    },
  };
}
export type AppAccessStore = ReturnType<typeof createAppAccessStore>;
