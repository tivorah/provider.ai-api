/**
 * Trash. Deleting moves a record here, whole, for 30 days; from here it can be put back or deleted for good.
 *
 * To make another kind of record go to Trash, add it to `kinds` below (its table, what hangs off it, and how to
 * name it in the list) and send its delete through `moveToTrash`, or `capture` when an existing delete must keep its own rules.
 */
import { createDatabaseClient } from "../db/connection.js";

export const TRASH_DAYS = 30;
export const trashKinds = ["candidate", "participant_note", "participant_document", "participant_contact", "bot", "employee", "participant"] as const;
export type TrashKind = (typeof trashKinds)[number];
export interface TrashItem { id: string; kind: TrashKind; title: string; label: string; detail: string; includes: string; deletedBy?: string; deletedAt: string; expiresAt: string }
type Row = Record<string, unknown>;
interface Snapshot { table: string; rows: Row[]; children: Array<{ table: string; rows: Row[] }> }
interface Kind {
  /** What people call it. */
  title: string; table: string;
  /** Records that are deleted along with it, and the column that points back at it. */
  children: Array<{ table: string; key: string; noun: [string, string] }>;
  /** Extra condition a record must meet to be deleted at all. */
  only?: (row: Row) => boolean;
  label(row: Row, participant?: string): string;
  detail(row: Row, participant?: string): string;
}
const kinds: Record<TrashKind, Kind> = {
  candidate: { title: "Candidate", table: "candidates", children: [{ table: "candidate_documents", key: "candidate_id", noun: ["file", "files"] }], label: (row) => `${row.first_name} ${row.last_name}`, detail: (row) => `Job applicant · ${row.email}` },
  participant_note: { title: "Participant note", table: "participant_notes", children: [], label: (_row, participant) => `Note about ${participant ?? "a participant"}`, detail: (row) => `${String(row.category)[0]!.toUpperCase()}${String(row.category).slice(1)} note, written ${new Date(row.created_at as string).toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric" })}` },
  participant_document: { title: "Participant document", table: "participant_documents", children: [], label: (row) => String(row.name), detail: (_row, participant) => `Document for ${participant ?? "a participant"}` },
  participant_contact: { title: "Participant contact", table: "participant_representatives", children: [], label: (row) => String(row.name), detail: (row, participant) => `${row.relationship} of ${participant ?? "a participant"}` },
  bot: { title: "Bot", table: "bots", children: [{ table: "bot_runs", key: "bot_id", noun: ["past run", "past runs"] }], only: (row) => row.kind === "custom", label: (row) => String(row.name), detail: () => "Custom bot" },
  // People only come here when nothing else points at them (no shifts, pay, invoices or agreements): the database refuses otherwise.
  employee: { title: "Team member", table: "employees", children: [{ table: "employee_pay", key: "employee_id", noun: ["pay rate", "pay rates"] }], label: (row) => `${row.first_name} ${row.last_name}`, detail: (row) => `${row.job_title} · ${row.email}` },
  participant: { title: "Participant", table: "participants", label: (row) => `${row.first_name} ${row.last_name}`, detail: (row) => `Participant${row.ndis_number ? ` · NDIS ${row.ndis_number}` : ""}`,
    // In the order they are put back: documents before the consents that may point at them.
    children: [
      { table: "participant_plans", key: "participant_id", noun: ["plan", "plans"] }, { table: "participant_representatives", key: "participant_id", noun: ["contact", "contacts"] },
      { table: "participant_notes", key: "participant_id", noun: ["note", "notes"] }, { table: "participant_documents", key: "participant_id", noun: ["document", "documents"] },
      { table: "participant_consents", key: "participant_id", noun: ["consent", "consents"] }, { table: "participant_billing", key: "participant_id", noun: ["billing setting", "billing settings"] },
    ] },
};
export const trashKindTitle = (kind: TrashKind) => kinds[kind].title;

/** Why something could not be put back. `message` is shown to the person. */
export class TrashRefusal extends Error { constructor(readonly code: string, message: string) { super(message); } }
const missingTable = (error: unknown) => (error as { code?: string }).code === "42P01";

export function createTrashStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 2);
  type Sql = typeof sql;
  const stamp = (value: unknown) => new Date(value as string | Date).toISOString();
  const item = (row: Row): TrashItem => ({ id: row.id as string, kind: row.kind as TrashKind, title: kinds[row.kind as TrashKind]?.title ?? "Record", label: row.label as string, detail: row.detail as string, includes: row.includes as string, deletedBy: (row.deleted_by_name as string)?.trim() || undefined, deletedAt: stamp(row.deleted_at), expiresAt: stamp(row.expires_at) });

  /** Copy the record (and what hangs off it) into Trash. With `remove`, delete it in the same step. */
  const keep = async (db: Sql, organisationId: string, kind: TrashKind, recordId: string, actorUserId: string | undefined, remove: boolean) => {
    const definition = kinds[kind];
    const [found] = await db`select to_jsonb(t) as row from ${db(definition.table)} t where t.id = ${recordId} and t.organisation_id = ${organisationId}`;
    const row = found?.row as Row | undefined;
    if (!row || (definition.only && !definition.only(row))) return undefined;
    const children: Snapshot["children"] = [];
    for (const child of definition.children) children.push({ table: child.table, rows: (await db`select to_jsonb(c) as row from ${db(child.table)} c where ${db(child.key)} = ${recordId}`).map((entry) => entry.row as Row) });
    const [participant] = row.participant_id ? await db`select first_name, last_name from participants where id = ${row.participant_id as string}` : [];
    const name = participant ? `${participant.first_name} ${participant.last_name}` : undefined;
    const includes = definition.children.map((child, index) => { const amount = children[index]!.rows.length; return amount ? `${amount} ${child.noun[amount === 1 ? 0 : 1]}` : ""; }).filter(Boolean).join(", ");
    const snapshot: Snapshot = { table: definition.table, rows: [row], children };
    const [saved] = await db`insert into trash_items (organisation_id, kind, record_id, label, detail, includes, snapshot, deleted_by, expires_at)
      values (${organisationId}, ${kind}, ${recordId}, ${definition.label(row, name).slice(0, 200)}, ${definition.detail(row, name).slice(0, 300)}, ${includes}, ${db.json(snapshot as never)}, ${actorUserId ?? null}, now() + make_interval(days => ${TRASH_DAYS})) returning id`;
    // Deleting the record removes what hangs off it too (the database cascades).
    if (remove) await db`delete from ${db(definition.table)} where id = ${recordId} and organisation_id = ${organisationId}`;
    return saved!.id as string;
  };

  return {
    close: () => sql.end({ timeout: 2 }),
    /** Whether the database has the Trash table yet. Deleting is refused until it does, so nothing is ever lost quietly. */
    async ready() { try { await sql`select 1 from trash_items limit 1`; return true; } catch (error) { if (missingTable(error)) return false; throw error; } },
    /** Delete a record by moving it to Trash. Returns undefined when there is no such record. */
    moveToTrash: (organisationId: string, kind: TrashKind, recordId: string, actorUserId?: string) => sql.begin((db) => keep(db as unknown as Sql, organisationId, kind, recordId, actorUserId, true)) as Promise<string | undefined>,
    /** Copy a record into Trash just before an existing delete runs. If that delete is then refused, call `discard`. */
    capture: (organisationId: string, kind: TrashKind, recordId: string, actorUserId?: string) => keep(sql, organisationId, kind, recordId, actorUserId, false),
    async discard(trashId: string | undefined) { if (trashId) await sql`delete from trash_items where id = ${trashId}`; },
    async list(organisationId: string, allowed: TrashKind[]): Promise<TrashItem[]> {
      if (!allowed.length) return [];
      await sql`delete from trash_items where expires_at < now()`;
      const rows = await sql`select t.id, t.kind, t.label, t.detail, t.includes, t.deleted_at, t.expires_at, u.first_name || ' ' || u.last_name as deleted_by_name
        from trash_items t left join users u on u.id = t.deleted_by where t.organisation_id = ${organisationId} and t.kind in ${sql(allowed)} order by t.deleted_at desc limit 500`;
      return rows.map(item);
    },
    async find(organisationId: string, trashId: string): Promise<{ id: string; kind: TrashKind; label: string } | undefined> {
      const [row] = await sql`select id, kind, label from trash_items where organisation_id = ${organisationId} and id = ${trashId} and expires_at >= now()`;
      return row ? { id: row.id as string, kind: row.kind as TrashKind, label: row.label as string } : undefined;
    },
    /** Put a record back exactly as it was, with everything that went with it. */
    async restore(organisationId: string, trashId: string) {
      try {
        return await sql.begin(async (db) => {
          const [row] = await db`select snapshot from trash_items where organisation_id = ${organisationId} and id = ${trashId} for update`;
          if (!row) return false;
          const snapshot = row.snapshot as Snapshot;
          for (const part of [{ table: snapshot.table, rows: snapshot.rows }, ...snapshot.children]) {
            if (part.rows.length) await db`insert into ${db(part.table)} select * from jsonb_populate_recordset(null::${db(part.table)}, ${db.json(part.rows as never)}::jsonb)`;
          }
          await db`delete from trash_items where id = ${trashId}`;
          return true;
        });
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "23505") throw new TrashRefusal("ALREADY_EXISTS", "This cannot be put back because something with the same details exists now. Remove or rename that one first.");
        if (code === "23503") throw new TrashRefusal("PARENT_GONE", "This cannot be put back because the record it belonged to no longer exists.");
        throw error;
      }
    },
    /** Delete for good. There is no way back from this. */
    async purge(organisationId: string, trashId: string) { return (await sql`delete from trash_items where organisation_id = ${organisationId} and id = ${trashId} returning id`).length > 0; },
    async empty(organisationId: string, allowed: TrashKind[]) { return allowed.length ? (await sql`delete from trash_items where organisation_id = ${organisationId} and kind in ${sql(allowed)} returning id`).length : 0; },
    /** Remove everything whose 30 days are up, for every organisation. */
    async sweep() { try { return (await sql`delete from trash_items where expires_at < now() returning id`).length; } catch (error) { if (missingTable(error)) return 0; throw error; } },
  };
}
export type TrashStore = ReturnType<typeof createTrashStore>;
