/**
 * Combining two sign-ins.
 *
 * Someone can end up with two sign-ins: one email for one business and another for a second, before link codes existed.
 * From the sign-in they want to keep (Settings → Linked businesses → Combine sign-ins) they prove the other one is
 * theirs: its password, then a six-digit code emailed to its address. They see what will move and confirm. Then, in
 * one transaction:
 *   - every business on the other sign-in is added to this one. Where both were in the same business, the stronger
 *     role is kept, and if the business had switched either one off, it stays switched off;
 *   - Workforce records, shifts, notes, timesheets, tasks and everything else that names the other sign-in now name
 *     this one (every column that points at users is found from the database, so tables added later move too);
 *   - the other sign-in is closed: its password, sessions and email stop working.
 *
 * It is refused, before anything changes, when both sign-ins have a Workforce record in the same business (the business
 * has two records for one person and should remove one first), or when the result would work shifts for more businesses
 * than one sign-in can hold.
 */
import { hash, verify } from "@node-rs/argon2";
import { randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type postgres from "postgres";
import { roles } from "../domain.js";
import { AccessRefusal, hashWith, maskEmail, WORKER_BUSINESS_LIMIT } from "./store.js";

export const MERGE_CODE_MINUTES = 10;
/** After the code is right, how long the person has to look over what moves and confirm. */
export const MERGE_CONFIRM_MINUTES = 15;
export const MERGE_MAX_ATTEMPTS = 5;
export const MERGE_MAX_SENDS = 4;
export const MERGE_RESEND_SECONDS = 30;

type Sql = postgres.Sql<Record<string, never>>;
type Tx = postgres.TransactionSql<Record<string, never>>;
const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
const iso = (value: unknown) => new Date(value as string | Date).toISOString();
const sixDigits = () => String(randomInt(0, 1_000_000)).padStart(6, "0");
const codeHash = (mergeId: string, code: string) => hashWith(`sign-in-merge:${mergeId}`, code);
const sameHash = (a: string, b: string) => { const left = Buffer.from(a, "hex"); const right = Buffer.from(b, "hex"); return left.length === right.length && timingSafeEqual(left, right); };
const roleLabels: Record<string, string> = { owner: "Owner", administrator: "Administrator", hr_manager: "HR manager", roster_coordinator: "Roster coordinator", compliance_manager: "Compliance manager", finance_officer: "Finance officer", support_worker: "Support worker", auditor: "Auditor" };
/** Lower is stronger. */
const rank = (role: string) => { const at = (roles as readonly string[]).indexOf(role); return at === -1 ? roles.length : at; };

/** Rows that only make sense for the sign-in they were made for, or that record the merge itself: never moved. */
const NOT_MOVED = new Set(["sign_in_challenges", "sign_in_holds", "sign_in_merges"]);
/** Tables with a unique key that includes the person, handled one by one before the general move. */
const HANDLED = new Set(["memberships", "notification_reads", "dashboard_layouts", "mailboxes", "document_acknowledgements", "user_security"]);

export interface MergeStarted { id: string; email: string; expiresAt: string; resendAfter: number }
export interface MergeBusiness { id: string; name: string; outcome: "moves" | "both"; role: string; switchedOff: boolean }
export interface MergeBlock { code: "RECORDS_CLASH" | "BUSINESS_LIMIT"; message: string }
export interface MergePreview {
  other: { name: string; email: string };
  businesses: MergeBusiness[];
  /** Workforce records tied to the other sign-in, which will be tied to this one. */
  records: number;
  blocks: MergeBlock[];
  confirmBy: string;
}
export interface MergeDone { otherEmail: string; otherName: string; businesses: MergeBusiness[]; records: number; organisationIds: string[] }

interface MergeRow { id: string; user_id: string; other_user_id: string | null; other_email: string; code_hash: string; attempts: number; sends: number; last_sent_at: Date; expires_at: Date; verified_at: Date | null; used_at: Date | null }

// An unknown email still costs one password check, so the answer's timing does not say which emails have sign-ins.
let decoyHash: Promise<string> | undefined;
const spendVerification = async (candidate: string) => { decoyHash ??= hash("provider-ai-decoy-password", { memoryCost: 19456, timeCost: 2, parallelism: 1 }); await verify(await decoyHash, candidate).catch(() => false); };

class Rollback extends Error { constructor(readonly value: unknown) { super("ROLLBACK"); } }

export function signInMergeMethods(sql: Sql) {
  const live = (row: MergeRow | undefined, keepId: string): row is MergeRow => Boolean(row && row.user_id === keepId && row.other_user_id && !row.used_at && row.expires_at.getTime() > Date.now() && row.attempts < MERGE_MAX_ATTEMPTS);
  const gone = () => new AccessRefusal("MERGE_EXPIRED", "This has timed out. Enter the other sign-in's email and password again.", 410);

  /** Ties records in the other sign-in's businesses that carry its email but were never tied (0044 normally did this already). */
  const tieUntied = async (tx: Tx, otherId: string) => {
    await tx`update employees e set user_id = ${otherId}
      from users u, memberships m
      where u.id = ${otherId} and m.user_id = u.id and m.organisation_id = e.organisation_id and e.user_id is null and lower(e.email) = lower(u.email)
        and not exists (select 1 from employees t where t.organisation_id = e.organisation_id and t.user_id = ${otherId})`;
  };

  /** What would move, and anything that stops it. Reads only. */
  const analyse = async (tx: Tx, keepId: string, otherId: string): Promise<Omit<MergePreview, "other" | "confirmBy">> => {
    const members = await tx`select m.organisation_id, o.name, m.user_id, m.role::text as role, m.custom_role_id, m.status, coalesce(r.base_role::text, m.role::text) as base_role, r.name as custom_name
      from memberships m join organisations o on o.id = m.organisation_id left join organisation_roles r on r.id = m.custom_role_id
      where m.user_id in (${keepId}, ${otherId}) order by o.name`;
    const byOrg = new Map<string, { name: string; keep?: typeof members[number]; other?: typeof members[number] }>();
    for (const row of members) {
      const entry = byOrg.get(row.organisation_id) ?? { name: row.name as string };
      if (row.user_id === keepId) entry.keep = row; else entry.other = row;
      byOrg.set(row.organisation_id, entry);
    }
    const label = (row: typeof members[number]) => (row.custom_name as string | null) ?? roleLabels[row.role] ?? row.role;
    const businesses: MergeBusiness[] = [];
    const finalWorker: string[] = [];
    for (const [id, entry] of byOrg) {
      const kept = entry.keep && entry.other ? (rank(entry.other.base_role) < rank(entry.keep.base_role) ? entry.other : entry.keep) : (entry.keep ?? entry.other)!;
      const switchedOff = [entry.keep, entry.other].some((row) => row?.status === "suspended");
      if (!switchedOff && kept.base_role === "support_worker") finalWorker.push(id);
      if (entry.other) businesses.push({ id, name: entry.name, outcome: entry.keep ? "both" : "moves", role: label(kept), switchedOff });
    }

    const tied = await tx`select e.organisation_id, o.name, e.user_id from employees e join organisations o on o.id = e.organisation_id where e.user_id in (${keepId}, ${otherId})`;
    const records = tied.filter((row) => row.user_id === otherId).length;
    const clash = [...new Set(tied.filter((row) => row.user_id === otherId && tied.some((mine) => mine.user_id === keepId && mine.organisation_id === row.organisation_id)).map((row) => row.name as string))];
    const blocks: MergeBlock[] = [];
    if (clash.length) blocks.push({ code: "RECORDS_CLASH", message: `${clash.join(" and ")} ${clash.length === 1 ? "has" : "have"} a Workforce record for each of these sign-ins, so the business has two records for you. Ask ${clash.length === 1 ? "them" : "each of them"} to remove the record they no longer use, then try again.` });
    if (finalWorker.length > WORKER_BUSINESS_LIMIT) blocks.push({ code: "BUSINESS_LIMIT", message: `Together these sign-ins work shifts for ${finalWorker.length} businesses. One sign-in can hold ${WORKER_BUSINESS_LIMIT}. Leave a business you no longer work for first.` });
    return { businesses, records, blocks };
  };

  const otherOf = async (db: Sql | Tx, otherId: string) => {
    const [row] = await db`select first_name, last_name, email from users where id = ${otherId}`;
    return row ? { name: `${row.first_name} ${row.last_name}`.trim() || (row.email as string), email: row.email as string } : undefined;
  };

  /** Moves everything that names `otherId` to `keepId`, then closes `otherId`. Runs inside the caller's transaction. */
  const fold = async (tx: Tx, keepId: string, otherId: string) => {
    // Businesses both were in: the stronger role, and switched off if either was.
    await tx`with pairs as (select k.id as keep_id, o.id as other_id, o.status as other_status from memberships k join memberships o on o.organisation_id = k.organisation_id
          where k.user_id = ${keepId} and o.user_id = ${otherId}),
        pick as (select p.keep_id, p.other_status, c.role, c.custom_role_id from pairs p cross join lateral (
          select c.role, c.custom_role_id from memberships c left join organisation_roles r on r.id = c.custom_role_id
          where c.id in (p.keep_id, p.other_id)
          order by array_position(${roles as unknown as string[]}::text[], coalesce(r.base_role::text, c.role::text)), (c.id = p.keep_id) desc limit 1) c)
      update memberships k set role = pick.role, custom_role_id = pick.custom_role_id,
        status = case when k.status = 'suspended' or pick.other_status = 'suspended' then 'suspended' else k.status end, updated_at = now()
      from pick where k.id = pick.keep_id`;
    await tx`delete from memberships o using memberships k where o.user_id = ${otherId} and k.user_id = ${keepId} and k.organisation_id = o.organisation_id`;
    await tx`update memberships set user_id = ${keepId}, updated_at = now() where user_id = ${otherId}`;

    // Read notifications: both lists.
    await tx`update notification_reads k set keys = array(select distinct unnest(k.keys || o.keys)), updated_at = now()
      from notification_reads o where k.user_id = ${keepId} and o.user_id = ${otherId} and o.organisation_id = k.organisation_id`;
    await tx`delete from notification_reads o using notification_reads k where o.user_id = ${otherId} and k.user_id = ${keepId} and k.organisation_id = o.organisation_id`;
    await tx`update notification_reads set user_id = ${keepId} where user_id = ${otherId}`;
    // Dashboard layout: this sign-in's wins.
    await tx`delete from dashboard_layouts o using dashboard_layouts k where o.user_id = ${otherId} and k.user_id = ${keepId} and k.organisation_id = o.organisation_id`;
    await tx`update dashboard_layouts set user_id = ${keepId} where user_id = ${otherId}`;
    // The same mailbox connected from both: keep this sign-in's connection.
    await tx`delete from mailboxes o using mailboxes k where o.user_id = ${otherId} and k.user_id = ${keepId} and k.organisation_id = o.organisation_id and k.provider = o.provider and lower(k.address) = lower(o.address)`;
    await tx`update mailboxes set user_id = ${keepId} where user_id = ${otherId}`;
    // Policy read receipts: the earliest open and acknowledgement of each version.
    await tx`update document_acknowledgements k set opened_at = least(k.opened_at, o.opened_at), acknowledged_at = least(k.acknowledged_at, o.acknowledged_at)
      from document_acknowledgements o where k.user_id = ${keepId} and o.user_id = ${otherId} and o.version_id = k.version_id`;
    await tx`delete from document_acknowledgements o using document_acknowledgements k where o.user_id = ${otherId} and k.user_id = ${keepId} and k.version_id = o.version_id`;
    await tx`update document_acknowledgements set user_id = ${keepId} where user_id = ${otherId}`;
    // Two-step sign-in: on if either had it on.
    await tx`insert into user_security (user_id, email_code) select ${keepId}, true where exists (select 1 from user_security where user_id = ${otherId} and email_code)
      on conflict (user_id) do update set email_code = true, updated_at = now()`;
    await tx`delete from user_security where user_id = ${otherId}`;
    // Policies read by named people.
    await tx`update controlled_documents set audience_user_ids = array(select distinct unnest(array_replace(audience_user_ids, ${otherId}::uuid, ${keepId}::uuid))), updated_at = now()
      where ${otherId}::uuid = any(audience_user_ids)`;
    // The other sign-in's waiting link code would add the wrong person's business list; it stops working.
    await tx`update worker_link_codes set revoked_at = now() where user_id = ${otherId} and used_at is null and revoked_at is null`;

    // Everything else that points at a person: found from the database, so a table added later is moved too.
    const columns = await tx`select c.conrelid::regclass::text as table_name, a.attname as column_name
      from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
      where c.contype = 'f' and c.confrelid = 'users'::regclass and array_length(c.conkey, 1) = 1 order by 1, 2`;
    for (const { table_name: table, column_name: column } of columns as unknown as Array<{ table_name: string; column_name: string }>) {
      if (NOT_MOVED.has(table) || HANDLED.has(table)) continue;
      await tx`update ${tx(table)} set ${tx(column)} = ${keepId} where ${tx(column)} = ${otherId}`;
    }

    // Close the other sign-in: sessions and password go with its auth identity.
    await tx`delete from sign_in_challenges where user_id = ${otherId}`;
    await tx`delete from sign_in_holds where user_id = ${otherId}`;
    await tx`delete from auth_users where id = ${otherId}`;
    await tx`delete from users where id = ${otherId}`;
  };

  return {
    async signInMergeReady() { try { await sql`select 1 from sign_in_merges limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },

    /**
     * First step: the other sign-in's email and password. Returns undefined when they are wrong (the caller answers
     * the same way whatever was wrong). On success a code is made for the caller to email to that address.
     */
    async startMerge(keepId: string, email: string, password: string): Promise<{ started: MergeStarted; code: string; to: string; otherFirstName: string } | "same" | undefined> {
      const [other] = await sql`select u.id, u.email, u.first_name, a.password from users u join auth_accounts a on a.user_id = u.id and a.provider_id = 'credential'
        where lower(u.email) = lower(${email}) and u.is_active`;
      if (!other?.password) { await spendVerification(password); return undefined; }
      if (!(await verify(other.password as string, password).catch(() => false))) return undefined;
      if (other.id === keepId) return "same";
      const id = randomUUID();
      const code = sixDigits();
      const expiresAt = new Date(Date.now() + MERGE_CODE_MINUTES * 60_000);
      await sql.begin(async (tx) => {
        await tx`update sign_in_merges set used_at = now() where user_id = ${keepId} and used_at is null`;
        await tx`insert into sign_in_merges (id, user_id, other_user_id, other_email, code_hash, expires_at) values (${id}, ${keepId}, ${other.id}, ${other.email}, ${codeHash(id, code)}, ${expiresAt})`;
      });
      return { started: { id, email: maskEmail(other.email as string), expiresAt: expiresAt.toISOString(), resendAfter: MERGE_RESEND_SECONDS }, code, to: other.email as string, otherFirstName: other.first_name as string };
    },

    /** A new code for the same attempt, at most every 30 seconds and a few times in all. */
    async resendMerge(keepId: string, mergeId: string) {
      const [row] = await sql<MergeRow[]>`select * from sign_in_merges where id = ${mergeId}`;
      if (!live(row, keepId) || row.verified_at) throw gone();
      const wait = Math.ceil((row.last_sent_at.getTime() + MERGE_RESEND_SECONDS * 1000 - Date.now()) / 1000);
      if (wait > 0) throw new AccessRefusal("RESEND_TOO_SOON", `You can ask for a new code in ${wait} seconds.`, 429);
      if (row.sends >= MERGE_MAX_SENDS) throw new AccessRefusal("RESEND_LIMIT", "That's the most codes we can send for this. Enter the other sign-in's email and password again.", 429);
      const code = sixDigits();
      const expiresAt = new Date(Date.now() + MERGE_CODE_MINUTES * 60_000);
      await sql`update sign_in_merges set code_hash = ${codeHash(row.id, code)}, sends = sends + 1, last_sent_at = now(), expires_at = ${expiresAt}, attempts = 0 where id = ${row.id}`;
      const [person] = await sql`select first_name from users where id = ${row.other_user_id}`;
      return { code, to: row.other_email, firstName: (person?.first_name as string | undefined) || "Hello", expiresAt: expiresAt.toISOString(), resendAfter: MERGE_RESEND_SECONDS, sendsLeft: MERGE_MAX_SENDS - row.sends - 1 };
    },

    /** Second step: the emailed code. A right code opens a short window to look over what moves and confirm. */
    async verifyMerge(keepId: string, mergeId: string, code: string): Promise<MergePreview> {
      const [row] = await sql<MergeRow[]>`select * from sign_in_merges where id = ${mergeId}`;
      if (!live(row, keepId)) throw gone();
      if (!row.verified_at && !sameHash(codeHash(row.id, code), row.code_hash)) {
        const [counted] = await sql`update sign_in_merges set attempts = attempts + 1 where id = ${row.id} returning attempts`;
        const left = MERGE_MAX_ATTEMPTS - Number(counted?.attempts ?? MERGE_MAX_ATTEMPTS);
        if (left <= 0) { await sql`update sign_in_merges set used_at = now() where id = ${row.id}`; throw new AccessRefusal("CODE_LOCKED", "Too many wrong codes. Enter the other sign-in's email and password again to get a new one.", 429); }
        throw new AccessRefusal("CODE_INCORRECT", `That code isn't right. ${left} ${left === 1 ? "try" : "tries"} left.`, 400);
      }
      const confirmBy = row.verified_at ? row.expires_at : new Date(Date.now() + MERGE_CONFIRM_MINUTES * 60_000);
      if (!row.verified_at) await sql`update sign_in_merges set verified_at = now(), expires_at = ${confirmBy} where id = ${row.id}`;
      const otherId = row.other_user_id!;
      // Look as the merge would, including tying stray records, without keeping any change.
      try {
        await sql.begin(async (tx) => { await tieUntied(tx, otherId); throw new Rollback(await analyse(tx, keepId, otherId)); });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
        const other = await otherOf(sql, otherId);
        if (!other) throw gone();
        return { other, ...(error.value as Omit<MergePreview, "other" | "confirmBy">), confirmBy: confirmBy.toISOString() };
      }
      throw new Error("MERGE_PREVIEW_UNREACHABLE");
    },

    /** Third step: do it. Everything happens in one transaction, or nothing does. */
    async confirmMerge(keepId: string, mergeId: string): Promise<MergeDone> {
      return sql.begin(async (tx) => {
        const [row] = await tx<MergeRow[]>`select * from sign_in_merges where id = ${mergeId} for update`;
        if (!live(row, keepId) || !row.verified_at) throw gone();
        const otherId = row.other_user_id!;
        // Both sign-ins, in a fixed order, so two merges at once cannot deadlock or cross.
        const locked = await tx`select id, is_active from users where id in (${keepId}, ${otherId}) order by id for update`;
        if (locked.length !== 2 || locked.some((user) => !user.is_active)) throw gone();
        const other = (await otherOf(tx, otherId))!;
        await tieUntied(tx, otherId);
        const outcome = await analyse(tx, keepId, otherId);
        if (outcome.blocks[0]) throw new AccessRefusal(outcome.blocks[0].code, outcome.blocks[0].message);
        await tx`update sign_in_merges set used_at = now() where id = ${row.id}`;
        await fold(tx, keepId, otherId);
        const organisations = await tx`select organisation_id from memberships where user_id = ${keepId}`;
        return { otherEmail: other.email, otherName: other.name, businesses: outcome.businesses, records: outcome.records, organisationIds: organisations.map((item) => item.organisation_id as string) };
      });
    },
  };
}
