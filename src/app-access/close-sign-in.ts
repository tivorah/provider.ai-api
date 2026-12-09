/**
 * Closing a sign-in ("Delete my account", which the app stores require).
 *
 * What goes: the password and every session, the name and email on the sign-in, two-step settings, connected mailboxes,
 * link codes, and access to every business. The sign-in row itself is kept as an anonymous "Deleted user" so the history
 * that points at it (who wrote a note, who approved a timesheet) still holds together; its email is freed, so the same
 * address can sign up again later.
 *
 * What stays: each business's own Workforce record and the shifts, notes, timesheets, pay and incident records it must
 * keep under NDIS rules. Those belong to the business, not to the sign-in, and are untied from it here.
 *
 * Refused while the person is the only owner of a business, because the business would be left with nobody in charge.
 */
import { verify } from "@node-rs/argon2";
import type postgres from "postgres";
import { AccessRefusal } from "./store.js";

type Sql = postgres.Sql<Record<string, never>>;

export interface ClosedSignIn {
  email: string; firstName: string; name: string;
  businesses: Array<{ organisationId: string; employeeId?: string; role: string; upcoming: number; withdrawn: number }>;
}

export function closeSignInMethods(sql: Sql) {
  return {
    /** Checks the password again: closing is for the person themselves, not whoever finds an unlocked phone. */
    async passwordMatches(userId: string, password: string) {
      const [row] = await sql`select password from auth_accounts where user_id = ${userId} and provider_id = 'credential'`;
      return Boolean(row?.password && await verify(row.password as string, password).catch(() => false));
    },

    /** Businesses where this person is the only active owner: closing is refused while there are any. */
    async soleOwnerOf(userId: string) {
      const rows = await sql`select o.name from memberships m join organisations o on o.id = m.organisation_id
        where m.user_id = ${userId} and m.role = 'owner' and m.status = 'active'
          and not exists (select 1 from memberships other where other.organisation_id = m.organisation_id and other.role = 'owner' and other.status = 'active' and other.user_id <> m.user_id)
        order by o.name`;
      return rows.map((row) => row.name as string);
    },

    async closeSignIn(userId: string): Promise<ClosedSignIn> {
      return sql.begin(async (tx) => {
        const [user] = await tx`select id, email, first_name, last_name from users where id = ${userId} and is_active for update`;
        if (!user) throw new AccessRefusal("NOT_FOUND", "This sign-in is already closed.", 404);
        const sole = await tx`select o.name from memberships m join organisations o on o.id = m.organisation_id
          where m.user_id = ${userId} and m.role = 'owner' and m.status = 'active'
            and not exists (select 1 from memberships other where other.organisation_id = m.organisation_id and other.role = 'owner' and other.status = 'active' and other.user_id <> m.user_id)`;
        if (sole.length) throw new AccessRefusal("LAST_OWNER", `You are the only owner of ${sole.map((row) => row.name).join(" and ")}. Make someone else an owner in Team & access first, or contact us to close the business.`);

        const businesses: ClosedSignIn["businesses"] = [];
        for (const member of await tx`select organisation_id, role::text as role from memberships where user_id = ${userId}`) {
          const organisationId = member.organisation_id as string;
          const [record] = await tx`select id from employees where organisation_id = ${organisationId} and user_id = ${userId}`;
          let upcoming = 0, withdrawn = 0;
          if (record) {
            withdrawn = (await tx`update shift_offers set status = 'withdrawn', responded_at = now() where organisation_id = ${organisationId} and employee_id = ${record.id} and status = 'pending' returning id`).length;
            const [{ n }] = await tx`select count(*)::int as n from shifts where organisation_id = ${organisationId} and employee_id = ${record.id} and starts_at > now() and status in ('draft', 'published')` as unknown as [{ n: number }];
            upcoming = n;
            await tx`update worker_access_codes set revoked_at = now() where organisation_id = ${organisationId} and employee_id = ${record.id} and used_at is null and revoked_at is null`;
          }
          businesses.push({ organisationId, employeeId: record?.id as string | undefined, role: member.role as string, upcoming, withdrawn });
        }

        // The business keeps its records; they no longer point at this sign-in.
        await tx`update employees set user_id = null where user_id = ${userId}`;
        await tx`delete from memberships where user_id = ${userId}`;
        await tx`delete from mailboxes where user_id = ${userId}`;
        await tx`delete from user_security where user_id = ${userId}`;
        await tx`delete from notification_reads where user_id = ${userId}`;
        await tx`delete from dashboard_layouts where user_id = ${userId}`;
        await tx`delete from sign_in_challenges where user_id = ${userId}`;
        await tx`delete from sign_in_holds where user_id = ${userId}`;
        await tx`delete from worker_link_codes where user_id = ${userId}`;
        await tx`update sign_in_merges set used_at = coalesce(used_at, now()) where user_id = ${userId} or other_user_id = ${userId}`;
        await tx`update controlled_documents set audience_user_ids = array_remove(audience_user_ids, ${userId}::uuid) where ${userId}::uuid = any(audience_user_ids)`;
        // Password, sessions and the auth identity go; the sign-in row stays, anonymous, with its email freed.
        await tx`delete from auth_users where id = ${userId}`;
        await tx`update users set first_name = 'Deleted', last_name = 'user', email = ${`deleted-${userId}@deleted.invalid`}, password_hash = '!', is_active = false, updated_at = now() where id = ${userId}`;

        const name = `${user.first_name} ${user.last_name}`.trim() || (user.email as string);
        return { email: user.email as string, firstName: (user.first_name as string) || "Hello", name, businesses };
      });
    },
  };
}
