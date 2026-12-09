/**
 * Worker link codes: the worker starts the link.
 *
 * A support worker who already uses VivaWorkbench for one business makes a one-time code from their own sign-in
 * (Settings → Linked businesses → Your link code) and gives it to another business. A coordinator there enters it in
 * Workforce → Add a worker by code, sees the name and a masked email, matches them to the record already on their list
 * (or adds a new one) and confirms. Only then is the business added to the worker's sign-in, as a support worker, and
 * the record tied to it (employees.user_id, 0044). A code alone never puts anyone inside a business.
 *
 * The worker can also leave a business: their access there ends, its records stay, and the business is told.
 *
 * Codes: same shape and alphabet as access codes (XXXX-XXXX-XX), hashed in their own namespace, single use, 7 days,
 * one waiting code per person (a new one replaces it).
 */
import type postgres from "postgres";
import { AccessRefusal, formatCode, hashWith, maskEmail, newCode, WORKER_BUSINESS_LIMIT } from "./store.js";

export const WORKER_LINK_DAYS = 7;
const hash = (code: string) => hashWith("worker-link", code);
const iso = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
type Sql = postgres.Sql<Record<string, never>>;
type Tx = postgres.TransactionSql<Record<string, never>>;
const usable = (db: Sql | Tx) => db`c.used_at is null and c.revoked_at is null and c.expires_at > now()`;

export interface WorkerLinkPreview {
  firstName: string; lastName: string; email: string; expiresAt: string;
  /** Their access here now: already an active member, switched off, or not in the business yet. */
  membership: "active" | "suspended" | "none";
  /** The record already tied to this sign-in here, if any: then that is the only record to choose. */
  tiedRecord?: { id: string; name: string };
  /** Records not tied to anyone that look like them: same email first, then same name. */
  suggestions: Array<{ id: string; name: string; email: string; jobTitle: string; status: string; reason: "email" | "name" }>;
  /** Joining would take them past the number of businesses one sign-in can work shifts for. */
  atLimit: boolean;
}
export type WorkerLinkChoice = { employeeId: string } | { newWorker: { jobTitle: string; employmentType: string; status: "active" | "onboarding" } };
export interface WorkerLinkAccepted { employeeId: string; name: string; firstName: string; email: string; userId: string; joined: boolean; reactivated: boolean; created: boolean }
export interface TeamLinkChanges { joined: Array<{ id: string; name: string; at: string }>; left: Array<{ id: string; name: string; at: string; upcoming: number }> }

export function workerLinkMethods(sql: Sql) {
  /** The waiting code a business typed, with the person it belongs to. */
  const find = async (db: Sql | Tx, code: string, lock = false) => {
    const [row] = lock
      ? await db`select c.id, c.user_id, c.expires_at, u.first_name, u.last_name, u.email from worker_link_codes c join users u on u.id = c.user_id where c.code_hash = ${hash(code)} and u.is_active and ${usable(db)} for update of c`
      : await db`select c.id, c.user_id, c.expires_at, u.first_name, u.last_name, u.email from worker_link_codes c join users u on u.id = c.user_id where c.code_hash = ${hash(code)} and u.is_active and ${usable(db)}`;
    return row as { id: string; user_id: string; expires_at: Date; first_name: string; last_name: string; email: string } | undefined;
  };
  const gone = () => new AccessRefusal("CODE_UNAVAILABLE", "That code is not right, or it has expired, been replaced or already been used. Ask them for a new one.", 404);
  /** Support-worker businesses this sign-in already holds, active. */
  const workerBusinesses = async (db: Sql | Tx, userId: string) => {
    const [{ count }] = await db`select count(*)::int as count from memberships m left join organisation_roles r on r.id = m.custom_role_id
      where m.user_id = ${userId} and m.status = 'active' and (m.role = 'support_worker' or r.base_role = 'support_worker')` as unknown as [{ count: number }];
    return count;
  };

  return {
    async workerLinksReady() { try { await sql`select 1 from worker_link_codes limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },

    /** The person's waiting code, if any (never the code itself: only its hash is kept). */
    async myLinkCode(userId: string) {
      const [row] = await sql`select c.created_at, c.expires_at from worker_link_codes c where c.user_id = ${userId} and ${usable(sql)} order by c.created_at desc limit 1`;
      return row ? { createdAt: iso(row.created_at)!, expiresAt: iso(row.expires_at)! } : undefined;
    },
    /** A new code for this person. Any waiting code stops working. The plain code is returned once. */
    async makeLinkCode(userId: string) {
      return sql.begin(async (tx) => {
        await tx`select id from users where id = ${userId} for update`;
        await tx`update worker_link_codes c set revoked_at = now() where c.user_id = ${userId} and ${usable(tx)}`;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const code = newCode();
          const [row] = await tx`insert into worker_link_codes (user_id, code_hash, expires_at) values (${userId}, ${hash(code)}, ${new Date(Date.now() + WORKER_LINK_DAYS * 86_400_000)})
            on conflict (code_hash) do nothing returning created_at, expires_at`;
          if (row) return { code: formatCode(code), createdAt: iso(row.created_at)!, expiresAt: iso(row.expires_at)! };
        }
        throw new Error("WORKER_LINK_CODE_COLLISION");
      });
    },
    async cancelLinkCode(userId: string) {
      return (await sql`update worker_link_codes c set revoked_at = now() where c.user_id = ${userId} and ${usable(sql)} returning c.id`).length > 0;
    },
    /** Whether a code is a worker's own link code (to point someone who typed it in the wrong box to the right one). */
    async isWorkerLinkCode(code: string) {
      try { return Boolean(await find(sql, code)); } catch (error) { if (missing(error)) return false; throw error; }
    },

    /** What a business sees before confirming: who the code belongs to and which record on its list is probably them. */
    async previewLinkCode(organisationId: string, code: string): Promise<WorkerLinkPreview> {
      const found = await find(sql, code);
      if (!found) throw gone();
      const [member] = await sql`select status from memberships where organisation_id = ${organisationId} and user_id = ${found.user_id}`;
      const [tied] = await sql`select id, first_name, last_name from employees where organisation_id = ${organisationId} and user_id = ${found.user_id}`;
      const rows = tied ? [] : await sql`select e.id, e.first_name, e.last_name, e.email, e.job_title, e.status, lower(e.email) = lower(${found.email}) as same_email
        from employees e where e.organisation_id = ${organisationId} and e.user_id is null
          and (lower(e.email) = lower(${found.email}) or (lower(e.first_name) = lower(${found.first_name}) and lower(e.last_name) = lower(${found.last_name})))
        order by same_email desc, e.status = 'terminated', e.created_at desc limit 5`;
      return {
        firstName: found.first_name, lastName: found.last_name, email: maskEmail(found.email), expiresAt: iso(found.expires_at)!,
        membership: member ? (member.status === "active" ? "active" : "suspended") : "none",
        tiedRecord: tied ? { id: tied.id as string, name: `${tied.first_name} ${tied.last_name}` } : undefined,
        suggestions: rows.map((row) => ({ id: row.id as string, name: `${row.first_name} ${row.last_name}`, email: row.email as string, jobTitle: row.job_title as string, status: row.status as string, reason: row.same_email ? "email" : "name" })),
        atLimit: !member && (await workerBusinesses(sql, found.user_id)) >= WORKER_BUSINESS_LIMIT,
      };
    },

    /**
     * The business confirms: the record chosen (or a new one) is tied to the worker's sign-in and the business is added to
     * it as a support worker. All together or not at all.
     */
    async acceptLinkCode(organisationId: string, actorId: string, code: string, choice: WorkerLinkChoice): Promise<WorkerLinkAccepted> {
      return sql.begin(async (tx) => {
        const found = await find(tx, code, true);
        if (!found) throw gone();
        const userId = found.user_id;
        const name = `${found.first_name} ${found.last_name}`;
        const [tied] = await tx`select id from employees where organisation_id = ${organisationId} and user_id = ${userId}`;
        let employeeId: string; let created = false;
        if ("employeeId" in choice) {
          const [record] = await tx`select id, user_id, status, first_name, last_name from employees where organisation_id = ${organisationId} and id = ${choice.employeeId} for update`;
          if (!record) throw new AccessRefusal("NOT_FOUND", "That person is not on your Workforce list.", 404);
          if (tied && tied.id !== record.id) throw new AccessRefusal("ALREADY_ON_TEAM", `${name} is already on your Workforce list under another record. Choose that one.`);
          if (record.user_id && record.user_id !== userId) throw new AccessRefusal("RECORD_TAKEN", `${record.first_name} ${record.last_name} already signs in with a different account. Choose another record or add ${found.first_name} as new.`);
          if (record.status === "terminated") throw new AccessRefusal("HAS_LEFT", `${record.first_name} ${record.last_name} is marked as left. Bring them back on Workforce first.`);
          // Another record not tied to anyone carries their email: both would find their shifts.
          const [other] = await tx`select first_name, last_name from employees where organisation_id = ${organisationId} and id <> ${record.id} and user_id is null and lower(email) = lower(${found.email})`;
          if (other) throw new AccessRefusal("EMAIL_ON_OTHER_RECORD", `${other.first_name} ${other.last_name} on your list has ${found.first_name}'s email. Choose that record instead.`);
          await tx`update employees set user_id = ${userId}, updated_at = now() where id = ${record.id}`;
          employeeId = record.id as string;
        } else {
          if (tied) throw new AccessRefusal("ALREADY_ON_TEAM", `${name} is already on your Workforce list. Choose their record instead.`);
          const [clash] = await tx`select first_name, last_name, user_id from employees where organisation_id = ${organisationId} and lower(email) = lower(${found.email})`;
          if (clash) throw new AccessRefusal("EMAIL_ON_OTHER_RECORD", `${clash.first_name} ${clash.last_name} on your list already has ${found.first_name}'s email. Choose that record instead.`);
          const input = choice.newWorker;
          const [row] = await tx`insert into employees (organisation_id, first_name, last_name, email, job_title, employment_type, status, user_id)
            values (${organisationId}, ${found.first_name}, ${found.last_name}, ${found.email.toLowerCase()}, ${input.jobTitle}, ${input.employmentType}, ${input.status}, ${userId}) returning id`;
          employeeId = row!.id as string; created = true;
        }
        const [existing] = await tx`select id, status from memberships where organisation_id = ${organisationId} and user_id = ${userId} for update`;
        if (!existing) {
          if ((await workerBusinesses(tx, userId)) >= WORKER_BUSINESS_LIMIT) throw new AccessRefusal("BUSINESS_LIMIT", `${found.first_name} already works shifts for ${WORKER_BUSINESS_LIMIT} businesses with this sign-in, which is the most one sign-in can hold. They need to leave one first.`);
          await tx`insert into memberships (organisation_id, user_id, role) values (${organisationId}, ${userId}, 'support_worker')`;
        } else if (existing.status !== "active") {
          // The business is asking for them back.
          await tx`update memberships set status = 'active', updated_at = now() where id = ${existing.id}`;
        }
        await tx`update worker_link_codes set used_at = now(), used_in = ${organisationId}, used_by = ${actorId}, employee_id = ${employeeId} where id = ${found.id}`;
        return { employeeId, name, firstName: found.first_name, email: found.email, userId, joined: !existing, reactivated: Boolean(existing && existing.status !== "active"), created };
      });
    },

    /**
     * The worker leaves a business. Their access there ends (the membership is removed), offers waiting on them are
     * withdrawn, and the business keeps every record. Refused for the last business on the sign-in and for the last owner.
     */
    async leaveBusiness(organisationId: string, userId: string) {
      return sql.begin(async (tx) => {
        const [member] = await tx`select id, role from memberships where organisation_id = ${organisationId} and user_id = ${userId} for update`;
        if (!member) throw new AccessRefusal("NOT_FOUND", "You are not in that business.", 404);
        const [{ count }] = await tx`select count(*)::int as count from memberships where user_id = ${userId} and status = 'active' and organisation_id <> ${organisationId}` as unknown as [{ count: number }];
        if (!count) throw new AccessRefusal("LAST_BUSINESS", "This is the only business on your sign-in, so there would be nothing left to open. Ask the business to switch your access off instead.");
        if (member.role === "owner") {
          const [{ owners }] = await tx`select count(*)::int as owners from memberships where organisation_id = ${organisationId} and role = 'owner' and status = 'active' and user_id <> ${userId}` as unknown as [{ owners: number }];
          if (!owners) throw new AccessRefusal("LAST_OWNER", "You are the only owner. Make someone else an owner in Team & access before you leave.");
        }
        const [record] = await tx`select id, first_name, last_name from employees where organisation_id = ${organisationId} and user_id = ${userId}`;
        let upcoming = 0, withdrawn = 0;
        if (record) {
          withdrawn = (await tx`update shift_offers set status = 'withdrawn', responded_at = now() where organisation_id = ${organisationId} and employee_id = ${record.id} and status = 'pending' returning id`).length;
          const [{ n }] = await tx`select count(*)::int as n from shifts where organisation_id = ${organisationId} and employee_id = ${record.id} and starts_at > now() and status in ('draft', 'published')` as unknown as [{ n: number }];
          upcoming = n;
        }
        await tx`update worker_access_codes set revoked_at = now() where organisation_id = ${organisationId} and employee_id = ${record?.id ?? null} and used_at is null and revoked_at is null`;
        await tx`delete from memberships where id = ${member.id}`;
        return { employeeId: (record?.id as string) ?? undefined, role: member.role as string, upcoming, withdrawn };
      });
    },

    /** Who joined with a link code or left, in the last 7 days, for the business's notifications. */
    async teamLinkChanges(organisationId: string): Promise<TeamLinkChanges> {
      const rows = await sql`select a.id, a.action, a.created_at, a.metadata from audit_events a
        where a.organisation_id = ${organisationId} and a.action in ('worker_link.accepted', 'member.left', 'member.closed_sign_in') and a.created_at > now() - interval '7 days'
        order by a.created_at desc limit 20`;
      const name = (metadata: unknown) => String((metadata as { name?: unknown })?.name ?? "Someone");
      // One line per person: their latest join, and their latest leave.
      const seen = new Set<string>();
      const latest = rows.filter((row) => { const key = `${row.action === "member.closed_sign_in" ? "member.left" : row.action}:${String((row.metadata as { userId?: unknown })?.userId ?? row.id)}`; if (seen.has(key)) return false; seen.add(key); return true; });
      return {
        joined: latest.filter((row) => row.action === "worker_link.accepted").map((row) => ({ id: row.id as string, name: name(row.metadata), at: iso(row.created_at)! })),
        left: latest.filter((row) => row.action === "member.left" || row.action === "member.closed_sign_in").map((row) => ({ id: row.id as string, name: name(row.metadata), at: iso(row.created_at)!, upcoming: Number((row.metadata as { upcoming?: unknown })?.upcoming ?? 0) })),
      };
    },
    /** The business's name, reply-to address and active owners, for the emails about a worker joining or leaving. */
    async businessContacts(organisationId: string) {
      const [org] = await sql`select name from organisations where id = ${organisationId}`;
      const contact = await sql`select contact_email from organisations where id = ${organisationId}`.then(([row]) => (row?.contact_email as string) || undefined).catch(() => undefined);
      const owners = await sql`select u.email from memberships m join users u on u.id = m.user_id where m.organisation_id = ${organisationId} and m.role = 'owner' and m.status = 'active' and u.is_active`;
      return { name: (org?.name as string) ?? "the business", contactEmail: contact, owners: owners.map((row) => row.email as string) };
    },
    /** For the worker: a business that added them with their link code in the last 7 days. */
    async addedMe(organisationId: string, userId: string) {
      const [row] = await sql`select used_at from worker_link_codes where user_id = ${userId} and used_in = ${organisationId} and used_at > now() - interval '7 days' order by used_at desc limit 1`;
      return row ? iso(row.used_at) : undefined;
    },
  };
}
