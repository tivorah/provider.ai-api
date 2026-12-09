/**
 * Document control on PostgreSQL: the register, versions (files), and who has opened and acknowledged what.
 *
 * Who must read a document, and where each person stands, is never stored as a flag: it is worked out from the
 * document's audience, the business's active members and their acknowledgements whenever someone looks (see rules.ts).
 * So a person who joins later, or whose role changes, is asked to read the right documents without anyone doing a thing.
 */
import type postgres from "postgres";
import { createDatabaseClient } from "../db/connection.js";
import type { Role } from "../domain.js";
import {
  acknowledgementVersion, addMonths, completion, inAudience, nextReference, readState, reviewState,
  type DocumentArea, type DocumentAudience, type DocumentKind, type DocumentStatus, type PublishedVersion, type ReadState, type ReviewState,
} from "./rules.js";

type Row = Record<string, unknown>;
const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
const iso = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
const text = (value: unknown) => ((value as string | null) ?? undefined) || undefined;
const personName = (first: unknown, last: unknown) => `${(first as string) ?? ""} ${(last as string) ?? ""}`.trim() || undefined;

/** The database does not have document control yet (the update has not been applied). */
export class DocumentsUpdateNeeded extends Error {}
/** A change that cannot be made, with the reason a person can act on. */
export class DocumentRefusal extends Error {
  constructor(readonly code: "NOT_FOUND" | "REFERENCE_TAKEN" | "NO_DRAFT" | "ARCHIVED" | "NOT_ACTIVE" | "PUBLISHED" | "NOT_OPENED" | "LIMIT", message: string) { super(message); }
}

export const DOCUMENT_VERSIONS_MAX = 50;
export const DOCUMENTS_MAX = 500;

export interface VersionInfo { id: string; versionNo: number; status: "draft" | "published" | "superseded"; changeSummary?: string; needsAcknowledgement: boolean; fileName: string; contentType: string; sizeBytes: number; uploadedByName?: string; createdAt: string; publishedAt?: string; publishedByName?: string }
export interface ReaderCounts { required: number; acknowledged: number; opened: number; overdue: number; percent: number }
export interface DocumentSummary {
  id: string; reference: string; title: string; kind: DocumentKind; area: DocumentArea; summary?: string; status: DocumentStatus;
  ownerId?: string; ownerName?: string; reviewMonths: number; nextReviewOn?: string; lastReviewedOn?: string; reviewState: ReviewState;
  audience: DocumentAudience; audienceRoles: string[]; audienceUserIds: string[]; acknowledgeWithinDays: number;
  current?: Pick<VersionInfo, "id" | "versionNo" | "fileName" | "sizeBytes" | "needsAcknowledgement"> & { publishedAt: string };
  draft?: Pick<VersionInfo, "id" | "versionNo" | "fileName" | "sizeBytes" | "needsAcknowledgement" | "changeSummary">;
  /** The version people must have acknowledged, and when it was published. Missing when nobody needs to acknowledge. */
  required?: { versionNo: number; publishedAt: string };
  readers: ReaderCounts; updatedAt: string;
}
export interface Reader { userId: string; name: string; role: Role; state: ReadState; openedAt?: string; acknowledgedAt?: string; acknowledgedVersionNo?: number; dueAt?: string }
export interface DocumentDetail extends DocumentSummary { versions: VersionInfo[]; people: Reader[]; createdByName?: string; createdAt: string; today: string }
/** A document as one member of staff sees it. */
export interface MyDocument extends Pick<DocumentSummary, "id" | "reference" | "title" | "kind" | "area" | "summary" | "ownerName" | "current" | "nextReviewOn"> {
  mine: boolean; state: ReadState; openedAt?: string; acknowledgedAt?: string; dueAt?: string;
}
export interface DocumentInput {
  title: string; kind: DocumentKind; area: DocumentArea; reference?: string; summary?: string | null; ownerId?: string | null; reviewMonths: number;
  audience: DocumentAudience; audienceRoles: string[]; audienceUserIds: string[]; acknowledgeWithinDays: number;
}
export type DocumentChange = Partial<DocumentInput> & { nextReviewOn?: string | null };
export interface Member { userId: string; name: string; firstName: string; email: string; role: Role }
/** What notifications need for one person. */
export interface DocumentAttention {
  mine: { toRead: number; overdue: number; firstDueAt?: string; latestId?: string };
  reviews: Array<{ id: string; reference: string; title: string; nextReviewOn: string; overdue: boolean }>;
  unread: Array<{ id: string; reference: string; title: string; overdue: number }>;
  today: string;
}
/** What the bot works from: reviews to arrange, and the people still to read something. */
export interface DocumentWatch {
  today: string;
  reviews: Array<{ id: string; reference: string; title: string; nextReviewOn: string; state: ReviewState; ownerId?: string; ownerName?: string }>;
  readers: Array<{ userId: string; name: string; firstName: string; email: string; documents: Array<{ id: string; versionId: string; reference: string; title: string; state: ReadState; dueAt: string }> }>;
}

export function createDocumentStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 3);
  type Sql = typeof sql | postgres.TransactionSql<Record<string, never>>;
  const guard = async <T>(work: () => Promise<T>) => { try { return await work(); } catch (error) { if (missing(error)) throw new DocumentsUpdateNeeded(); throw error; } };

  /** Today's date where the organisation is. */
  const todayFor = async (db: Sql, organisationId: string) => {
    const [row] = await db`select coalesce(timezone, 'Australia/Sydney') as zone from organisations where id = ${organisationId}`;
    return new Intl.DateTimeFormat("en-CA", { timeZone: (row?.zone as string) || "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  };

  /** People who can sign in to the business today. Suspended members and switched-off sign-ins are not asked to read anything. */
  const members = async (db: Sql, organisationId: string): Promise<Member[]> => {
    const rows = await db`select m.user_id, m.role::text as role, u.first_name, u.last_name, u.email from memberships m join users u on u.id = m.user_id
      where m.organisation_id = ${organisationId} and coalesce(m.status, 'active') = 'active' and u.is_active order by u.first_name, u.last_name`;
    return rows.map((row) => ({ userId: row.user_id as string, name: personName(row.first_name, row.last_name) ?? (row.email as string), firstName: (row.first_name as string) || "there", email: row.email as string, role: row.role as Role }));
  };

  /**
   * Every document (or the ones asked for) with where each person stands. Four queries whatever the number of documents:
   * documents, published versions, acknowledgements and members.
   */
  const snapshot = async (db: Sql, organisationId: string, options: { ids?: string[]; statuses?: DocumentStatus[] } = {}) => {
    const statuses = options.statuses ?? ["draft", "active", "archived"];
    const documents = await db`select d.*, d.next_review_on::text as next_review, d.last_reviewed_on::text as last_reviewed, o.first_name as o_first, o.last_name as o_last,
        c.first_name as c_first, c.last_name as c_last,
        cv.id as cv_id, cv.version_no as cv_no, cv.file_name as cv_file, cv.size_bytes as cv_size, cv.needs_acknowledgement as cv_ack, cv.published_at as cv_published,
        dv.id as dv_id, dv.version_no as dv_no, dv.file_name as dv_file, dv.size_bytes as dv_size, dv.needs_acknowledgement as dv_ack, dv.change_summary as dv_summary
      from controlled_documents d
      left join users o on o.id = d.owner_id
      left join users c on c.id = d.created_by
      left join controlled_document_versions cv on cv.id = d.current_version_id
      left join controlled_document_versions dv on dv.document_id = d.id and dv.status = 'draft'
      where d.organisation_id = ${organisationId} and d.status = any(${statuses}::text[]) ${options.ids ? db`and d.id = any(${options.ids}::uuid[])` : db``}
      order by d.reference`;
    const ids = documents.map((row) => row.id as string);
    const [published, acknowledgements, people, today] = await Promise.all([
      ids.length ? db`select id, document_id, version_no, needs_acknowledgement, published_at from controlled_document_versions where organisation_id = ${organisationId} and document_id = any(${ids}::uuid[]) and status in ('published', 'superseded')` : Promise.resolve([] as Row[]),
      ids.length ? db`select a.document_id, a.user_id, a.opened_at, a.acknowledged_at, v.version_no from document_acknowledgements a join controlled_document_versions v on v.id = a.version_id where a.organisation_id = ${organisationId} and a.document_id = any(${ids}::uuid[])` : Promise.resolve([] as Row[]),
      members(db, organisationId),
      todayFor(db, organisationId),
    ]);
    const versionsOf = new Map<string, PublishedVersion[]>();
    for (const row of published) {
      const list = versionsOf.get(row.document_id as string) ?? [];
      list.push({ id: row.id as string, versionNo: Number(row.version_no), needsAcknowledgement: Boolean(row.needs_acknowledgement), publishedAt: iso(row.published_at)! });
      versionsOf.set(row.document_id as string, list);
    }
    const acksOf = new Map<string, Array<{ versionNo: number; openedAt?: string; acknowledgedAt?: string }>>();
    for (const row of acknowledgements) {
      const key = `${row.document_id}:${row.user_id}`;
      const list = acksOf.get(key) ?? [];
      list.push({ versionNo: Number(row.version_no), openedAt: iso(row.opened_at), acknowledgedAt: iso(row.acknowledged_at) });
      acksOf.set(key, list);
    }
    const now = new Date();
    return {
      today, people,
      documents: documents.map((row) => {
        const id = row.id as string;
        const required = acknowledgementVersion(versionsOf.get(id) ?? []);
        const audience = { audience: row.audience as DocumentAudience, roles: (row.audience_roles as string[]) ?? [], userIds: (row.audience_user_ids as string[]) ?? [] };
        const active = row.status === "active";
        const readers: Reader[] = (active ? people.filter((member) => inAudience(audience, member)) : []).map((member) => {
          const theirs = acksOf.get(`${id}:${member.userId}`) ?? [];
          const done = theirs.filter((item) => item.acknowledgedAt).sort((a, b) => b.versionNo - a.versionNo);
          const position = readState({ required, acknowledgedNos: done.map((item) => item.versionNo), withinDays: Number(row.acknowledge_within_days), now });
          // Confirming needs the version in use to have been opened, so only that counts as "opened".
          const opened = theirs.filter((item) => item.openedAt && item.versionNo >= Number(row.cv_no ?? 0)).sort((a, b) => b.versionNo - a.versionNo)[0];
          return { userId: member.userId, name: member.name, role: member.role, state: position.state, dueAt: position.dueAt, openedAt: opened?.openedAt, acknowledgedAt: done[0]?.acknowledgedAt, acknowledgedVersionNo: done[0]?.versionNo };
        });
        const needing = readers.filter((reader) => reader.state !== "not_needed");
        const acknowledged = needing.filter((reader) => reader.state === "acknowledged").length;
        const summary: DocumentSummary = {
          id, reference: row.reference as string, title: row.title as string, kind: row.kind as DocumentKind, area: row.area as DocumentArea, summary: text(row.summary), status: row.status as DocumentStatus,
          ownerId: text(row.owner_id), ownerName: personName(row.o_first, row.o_last), reviewMonths: Number(row.review_months), nextReviewOn: text(row.next_review), lastReviewedOn: text(row.last_reviewed),
          reviewState: active ? reviewState(text(row.next_review), today) : "not_set",
          audience: audience.audience, audienceRoles: audience.roles, audienceUserIds: audience.userIds, acknowledgeWithinDays: Number(row.acknowledge_within_days),
          current: row.cv_id ? { id: row.cv_id as string, versionNo: Number(row.cv_no), fileName: row.cv_file as string, sizeBytes: Number(row.cv_size), needsAcknowledgement: Boolean(row.cv_ack), publishedAt: iso(row.cv_published)! } : undefined,
          draft: row.dv_id ? { id: row.dv_id as string, versionNo: Number(row.dv_no), fileName: row.dv_file as string, sizeBytes: Number(row.dv_size), needsAcknowledgement: Boolean(row.dv_ack), changeSummary: text(row.dv_summary) } : undefined,
          required: required && active ? { versionNo: required.versionNo, publishedAt: required.publishedAt } : undefined,
          readers: { required: needing.length, acknowledged, opened: needing.filter((reader) => reader.openedAt).length, overdue: needing.filter((reader) => reader.state === "overdue").length, percent: completion(acknowledged, needing.length) },
          updatedAt: iso(row.updated_at)!,
        };
        return { summary, readers, required, createdByName: personName(row.c_first, row.c_last), createdAt: iso(row.created_at)! };
      }),
    };
  };

  /** Owners and named readers must be members of this business. */
  const keepMembers = async (db: Sql, organisationId: string, ids: string[]) => {
    if (!ids.length) return [];
    const rows = await db`select user_id from memberships where organisation_id = ${organisationId} and user_id = any(${ids}::uuid[])`;
    const known = new Set(rows.map((row) => row.user_id as string));
    return ids.filter((id) => known.has(id));
  };
  const lock = async (db: Sql, organisationId: string, documentId: string) => {
    const [row] = await db`select id, status, review_months, current_version_id, title, reference from controlled_documents where organisation_id = ${organisationId} and id = ${documentId} for update`;
    if (!row) throw new DocumentRefusal("NOT_FOUND", "Document not found");
    return row;
  };

  const store = {
    close: () => sql.end({ timeout: 2 }),
    async ready() { try { await sql`select 1 from document_acknowledgements limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },
    today: (organisationId: string) => todayFor(sql, organisationId),
    members: (organisationId: string) => guard(() => members(sql, organisationId)),

    /** The register: every document with its review and reading progress. */
    list: (organisationId: string) => guard(async () => {
      const found = await snapshot(sql, organisationId);
      return { items: found.documents.map((item) => item.summary), today: found.today };
    }),

    /** One document with its versions and everyone who must read it. */
    get: (organisationId: string, documentId: string) => guard(async (): Promise<DocumentDetail | undefined> => {
      const found = await snapshot(sql, organisationId, { ids: [documentId] });
      const item = found.documents[0];
      if (!item) return undefined;
      const versions = await sql`select v.id, v.version_no, v.status, v.change_summary, v.needs_acknowledgement, v.file_name, v.content_type, v.size_bytes, v.created_at, v.published_at,
          u.first_name as u_first, u.last_name as u_last, p.first_name as p_first, p.last_name as p_last
        from controlled_document_versions v left join users u on u.id = v.uploaded_by left join users p on p.id = v.published_by
        where v.organisation_id = ${organisationId} and v.document_id = ${documentId} order by v.version_no desc`;
      const order: Record<ReadState, number> = { overdue: 0, to_read: 1, acknowledged: 2, not_needed: 3 };
      return {
        ...item.summary, createdByName: item.createdByName, createdAt: item.createdAt, today: found.today,
        people: [...item.readers].sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name)),
        versions: versions.map((row) => ({
          id: row.id as string, versionNo: Number(row.version_no), status: row.status as VersionInfo["status"], changeSummary: text(row.change_summary), needsAcknowledgement: Boolean(row.needs_acknowledgement),
          fileName: row.file_name as string, contentType: row.content_type as string, sizeBytes: Number(row.size_bytes), uploadedByName: personName(row.u_first, row.u_last),
          createdAt: iso(row.created_at)!, publishedAt: iso(row.published_at), publishedByName: personName(row.p_first, row.p_last),
        })),
      };
    }),

    /** The policy library as one person sees it: every document in use, with the ones they must read marked. */
    mine: (organisationId: string, userId: string) => guard(async () => {
      const found = await snapshot(sql, organisationId, { statuses: ["active"] });
      const order: Record<ReadState, number> = { overdue: 0, to_read: 1, acknowledged: 2, not_needed: 3 };
      const items: MyDocument[] = found.documents.filter((item) => item.summary.current).map(({ summary, readers }) => {
        const me = readers.find((reader) => reader.userId === userId);
        return { id: summary.id, reference: summary.reference, title: summary.title, kind: summary.kind, area: summary.area, summary: summary.summary, ownerName: summary.ownerName, current: summary.current, nextReviewOn: summary.nextReviewOn,
          mine: Boolean(me), state: me?.state ?? "not_needed", openedAt: me?.openedAt, acknowledgedAt: me?.acknowledgedAt, dueAt: me?.dueAt };
      });
      items.sort((a, b) => order[a.state] - order[b.state] || (a.dueAt ?? "").localeCompare(b.dueAt ?? "") || a.reference.localeCompare(b.reference));
      return { items, today: found.today };
    }),

    /** Who can own a document or be named as a reader. */
    options: (organisationId: string) => guard(async () => {
      const [people, references] = await Promise.all([members(sql, organisationId), sql`select reference from controlled_documents where organisation_id = ${organisationId}`]);
      return { people: people.map(({ userId, name, role }) => ({ userId, name, role })), references: references.map((row) => row.reference as string) };
    }),

    create: (organisationId: string, userId: string, input: DocumentInput) => guard(async () => {
      try {
        return await sql.begin(async (tx) => {
          const [count] = await tx`select count(*)::int as n, coalesce(array_agg(reference), '{}') as refs from controlled_documents where organisation_id = ${organisationId}`;
          if (count!.n >= DOCUMENTS_MAX) throw new DocumentRefusal("LIMIT", `The register can hold up to ${DOCUMENTS_MAX} documents. Delete drafts you no longer need.`);
          const reference = input.reference?.trim() || nextReference(input.kind, count!.refs as string[]);
          const [ownerId] = await keepMembers(tx, organisationId, input.ownerId ? [input.ownerId] : []);
          const readers = await keepMembers(tx, organisationId, input.audienceUserIds);
          const [row] = await tx`insert into controlled_documents (organisation_id, reference, title, kind, area, summary, owner_id, review_months, audience, audience_roles, audience_user_ids, acknowledge_within_days, created_by)
            values (${organisationId}, ${reference}, ${input.title}, ${input.kind}, ${input.area}, ${input.summary ?? null}, ${ownerId ?? null}, ${input.reviewMonths}, ${input.audience}, ${input.audienceRoles}, ${readers}::uuid[], ${input.acknowledgeWithinDays}, ${userId})
            returning id`;
          return { id: row!.id as string, reference };
        });
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw new DocumentRefusal("REFERENCE_TAKEN", "Another document already has that reference. Choose a different one.");
        throw error;
      }
    }),

    update: (organisationId: string, documentId: string, change: DocumentChange) => guard(async () => {
      try {
        return await sql.begin(async (tx) => {
          await lock(tx, organisationId, documentId);
          const ownerId = change.ownerId === undefined ? undefined : change.ownerId === null ? null : (await keepMembers(tx, organisationId, [change.ownerId]))[0] ?? null;
          const readers = change.audienceUserIds === undefined ? undefined : await keepMembers(tx, organisationId, change.audienceUserIds);
          const set: Record<string, unknown> = {};
          if (change.title !== undefined) set.title = change.title;
          if (change.kind !== undefined) set.kind = change.kind;
          if (change.area !== undefined) set.area = change.area;
          if (change.reference !== undefined && change.reference.trim()) set.reference = change.reference.trim();
          if (change.summary !== undefined) set.summary = change.summary;
          if (ownerId !== undefined) set.owner_id = ownerId;
          if (change.reviewMonths !== undefined) set.review_months = change.reviewMonths;
          if (change.audience !== undefined) set.audience = change.audience;
          if (change.audienceRoles !== undefined) set.audience_roles = change.audienceRoles;
          if (change.acknowledgeWithinDays !== undefined) set.acknowledge_within_days = change.acknowledgeWithinDays;
          if (change.nextReviewOn !== undefined) set.next_review_on = change.nextReviewOn;
          if (Object.keys(set).length) await tx`update controlled_documents set ${tx(set)}, updated_at = now() where id = ${documentId}`;
          if (readers !== undefined) await tx`update controlled_documents set audience_user_ids = ${readers}::uuid[], updated_at = now() where id = ${documentId}`;
        });
      } catch (error) {
        if ((error as { code?: string }).code === "23505") throw new DocumentRefusal("REFERENCE_TAKEN", "Another document already has that reference. Choose a different one.");
        throw error;
      }
    }),

    /** A new draft version. Uploading again before publishing replaces the draft, so there is only ever one. */
    addVersion: (organisationId: string, documentId: string, userId: string, file: { name: string; contentType: string; content: Buffer }, options: { changeSummary?: string; needsAcknowledgement: boolean }) => guard(() => sql.begin(async (tx) => {
      const document = await lock(tx, organisationId, documentId);
      if (document.status === "archived") throw new DocumentRefusal("ARCHIVED", "This document is archived. Restore it before adding a version.");
      await tx`delete from controlled_document_versions where document_id = ${documentId} and status = 'draft'`;
      const [count] = await tx`select count(*)::int as n, coalesce(max(version_no), 0)::int as last from controlled_document_versions where document_id = ${documentId}`;
      if (count!.n >= DOCUMENT_VERSIONS_MAX) throw new DocumentRefusal("LIMIT", `A document can keep up to ${DOCUMENT_VERSIONS_MAX} versions.`);
      const [row] = await tx`insert into controlled_document_versions (organisation_id, document_id, version_no, change_summary, needs_acknowledgement, file_name, content_type, size_bytes, content, uploaded_by)
        values (${organisationId}, ${documentId}, ${count!.last + 1}, ${options.changeSummary ?? null}, ${options.needsAcknowledgement}, ${file.name}, ${file.contentType}, ${file.content.length}, ${file.content}, ${userId})
        returning id, version_no`;
      await tx`update controlled_documents set updated_at = now() where id = ${documentId}`;
      return { id: row!.id as string, versionNo: Number(row!.version_no) };
    })),

    discardDraft: (organisationId: string, documentId: string) => guard(() => sql.begin(async (tx) => {
      await lock(tx, organisationId, documentId);
      const [row] = await tx`delete from controlled_document_versions where document_id = ${documentId} and status = 'draft' returning version_no`;
      if (!row) throw new DocumentRefusal("NO_DRAFT", "There is no draft to discard.");
      await tx`update controlled_documents set updated_at = now() where id = ${documentId}`;
      return Number(row.version_no);
    })),

    /** The draft becomes the version in use. Publishing counts as a review, so the next review is set from today. */
    publish: (organisationId: string, documentId: string, userId: string, nextReviewOn?: string) => guard(() => sql.begin(async (tx) => {
      const document = await lock(tx, organisationId, documentId);
      if (document.status === "archived") throw new DocumentRefusal("ARCHIVED", "This document is archived. Restore it before publishing.");
      const [draft] = await tx`select id, version_no, needs_acknowledgement from controlled_document_versions where document_id = ${documentId} and status = 'draft'`;
      if (!draft) throw new DocumentRefusal("NO_DRAFT", "Upload the new version first. Publishing makes the draft the version everyone uses.");
      const today = await todayFor(tx, organisationId);
      await tx`update controlled_document_versions set status = 'superseded' where document_id = ${documentId} and status = 'published'`;
      await tx`update controlled_document_versions set status = 'published', published_at = now(), published_by = ${userId} where id = ${draft.id}`;
      await tx`update controlled_documents set status = 'active', current_version_id = ${draft.id}, last_reviewed_on = ${today}, next_review_on = ${nextReviewOn ?? addMonths(today, Number(document.review_months))}, updated_at = now() where id = ${documentId}`;
      return { versionId: draft.id as string, versionNo: Number(draft.version_no), needsAcknowledgement: Boolean(draft.needs_acknowledgement), title: document.title as string, reference: document.reference as string };
    })),

    /** Reviewed and still right: no new version, the next review is set from today. */
    markReviewed: (organisationId: string, documentId: string, nextReviewOn?: string) => guard(() => sql.begin(async (tx) => {
      const document = await lock(tx, organisationId, documentId);
      if (document.status !== "active") throw new DocumentRefusal("NOT_ACTIVE", "Only a document in use can be marked as reviewed. Publish it first.");
      const today = await todayFor(tx, organisationId);
      const next = nextReviewOn ?? addMonths(today, Number(document.review_months));
      await tx`update controlled_documents set last_reviewed_on = ${today}, next_review_on = ${next}, updated_at = now() where id = ${documentId}`;
      return { reviewedOn: today, nextReviewOn: next };
    })),

    setArchived: (organisationId: string, documentId: string, archived: boolean) => guard(() => sql.begin(async (tx) => {
      const document = await lock(tx, organisationId, documentId);
      const status = archived ? "archived" : document.current_version_id ? "active" : "draft";
      await tx`update controlled_documents set status = ${status}, updated_at = now() where id = ${documentId}`;
      return status as DocumentStatus;
    })),

    /** Only a document that was never published can be deleted. One that was is evidence: archive it instead. */
    remove: (organisationId: string, documentId: string) => guard(() => sql.begin(async (tx) => {
      const document = await lock(tx, organisationId, documentId);
      const [published] = await tx`select 1 from controlled_document_versions where document_id = ${documentId} and status <> 'draft' limit 1`;
      if (published || document.current_version_id) throw new DocumentRefusal("PUBLISHED", "This document has been published, so it is kept as evidence. Archive it instead.");
      await tx`delete from controlled_documents where id = ${documentId}`;
      return { title: document.title as string, reference: document.reference as string };
    })),

    /** A version's file, with the document's status so the caller can decide who may have it. */
    versionFile: (organisationId: string, documentId: string, versionId: string) => guard(async () => {
      const [row] = await sql`select v.id, v.file_name, v.content_type, v.content, v.version_no, v.status, d.status as document_status, d.current_version_id, d.audience, d.audience_roles, d.audience_user_ids
        from controlled_document_versions v join controlled_documents d on d.id = v.document_id
        where v.organisation_id = ${organisationId} and v.document_id = ${documentId} and v.id = ${versionId}`;
      if (!row) return undefined;
      return { id: row.id as string, name: row.file_name as string, contentType: row.content_type as string, content: row.content as Buffer, versionNo: Number(row.version_no),
        current: row.current_version_id === row.id && row.document_status === "active",
        audience: { audience: row.audience as DocumentAudience, roles: (row.audience_roles as string[]) ?? [], userIds: (row.audience_user_ids as string[]) ?? [] } };
    }),

    /** The first time someone opens a version is kept, so "opened but not confirmed" can be told apart from "never opened". */
    recordOpen: (organisationId: string, documentId: string, versionId: string, userId: string) => guard(async () => {
      await sql`insert into document_acknowledgements (organisation_id, document_id, version_id, user_id, opened_at) values (${organisationId}, ${documentId}, ${versionId}, ${userId}, now())
        on conflict (version_id, user_id) do update set opened_at = coalesce(document_acknowledgements.opened_at, excluded.opened_at)`;
    }),

    /** "I have read and understood this": for the version in use, which the person must have opened first. */
    acknowledge: (organisationId: string, documentId: string, userId: string) => guard(() => sql.begin(async (tx) => {
      const [document] = await tx`select d.status, d.current_version_id, v.version_no from controlled_documents d left join controlled_document_versions v on v.id = d.current_version_id where d.organisation_id = ${organisationId} and d.id = ${documentId}`;
      if (!document) throw new DocumentRefusal("NOT_FOUND", "Document not found");
      if (document.status !== "active" || !document.current_version_id) throw new DocumentRefusal("NOT_ACTIVE", "This document is not in use, so there is nothing to acknowledge.");
      const [row] = await tx`update document_acknowledgements set acknowledged_at = coalesce(acknowledged_at, now())
        where version_id = ${document.current_version_id} and user_id = ${userId} and opened_at is not null returning acknowledged_at`;
      if (!row) throw new DocumentRefusal("NOT_OPENED", "Open the document and read it first, then confirm.");
      return { versionId: document.current_version_id as string, versionNo: Number(document.version_no), acknowledgedAt: iso(row.acknowledged_at)! };
    })),

    /** The business's name, time zone and reply-to address, for emails. */
    organisation: (organisationId: string) => guard(async () => {
      const [row] = await sql`select name, coalesce(timezone, 'Australia/Sydney') as zone, contact_email from organisations where id = ${organisationId}`;
      return { name: (row?.name as string) ?? "your organisation", timeZone: (row?.zone as string) || "Australia/Sydney", contactEmail: text(row?.contact_email) };
    }),

    /** For one person's notifications. Reviews are shown to compliance managers and to each document's owner. */
    attention: (organisationId: string, userId: string, manager: boolean) => guard(async (): Promise<DocumentAttention> => {
      const found = await snapshot(sql, organisationId, { statuses: ["active"] });
      const mine = found.documents.map((item) => ({ id: item.summary.id, reader: item.readers.find((reader) => reader.userId === userId) })).filter((item) => item.reader && (item.reader.state === "to_read" || item.reader.state === "overdue"));
      const due = mine.map((item) => item.reader!.dueAt!).sort();
      return {
        today: found.today,
        mine: { toRead: mine.length, overdue: mine.filter((item) => item.reader!.state === "overdue").length, firstDueAt: due[0], latestId: mine.map((item) => item.id).sort().join(",").slice(0, 80) || undefined },
        reviews: found.documents.map((item) => item.summary).filter((summary) => (manager || summary.ownerId === userId) && summary.nextReviewOn && (summary.reviewState === "overdue" || summary.reviewState === "due_soon"))
          .map((summary) => ({ id: summary.id, reference: summary.reference, title: summary.title, nextReviewOn: summary.nextReviewOn!, overdue: summary.reviewState === "overdue" }))
          .sort((a, b) => a.nextReviewOn.localeCompare(b.nextReviewOn)),
        unread: manager ? found.documents.map((item) => item.summary).filter((summary) => summary.readers.overdue > 0).map((summary) => ({ id: summary.id, reference: summary.reference, title: summary.title, overdue: summary.readers.overdue })).sort((a, b) => b.overdue - a.overdue) : [],
      };
    }),

    /** What the bot works from. */
    watch: (organisationId: string) => guard(async (): Promise<DocumentWatch> => {
      const found = await snapshot(sql, organisationId, { statuses: ["active"] });
      const byPerson = new Map<string, DocumentWatch["readers"][number]>();
      for (const item of found.documents) {
        for (const reader of item.readers) {
          if (reader.state !== "to_read" && reader.state !== "overdue") continue;
          const member = found.people.find((person) => person.userId === reader.userId)!;
          const entry = byPerson.get(reader.userId) ?? { userId: member.userId, name: member.name, firstName: member.firstName, email: member.email, documents: [] };
          entry.documents.push({ id: item.summary.id, versionId: item.required!.id, reference: item.summary.reference, title: item.summary.title, state: reader.state, dueAt: reader.dueAt! });
          byPerson.set(reader.userId, entry);
        }
      }
      return {
        today: found.today,
        reviews: found.documents.map((item) => item.summary).filter((summary) => summary.nextReviewOn && (summary.reviewState === "overdue" || summary.reviewState === "due_soon"))
          .map((summary) => ({ id: summary.id, reference: summary.reference, title: summary.title, nextReviewOn: summary.nextReviewOn!, state: summary.reviewState, ownerId: summary.ownerId, ownerName: summary.ownerName })),
        readers: [...byPerson.values()].sort((a, b) => a.name.localeCompare(b.name)),
      };
    }),

    /** Open review tasks on the planner, by document reference. */
    openReviewTasks: (organisationId: string) => guard(async () => {
      const rows = await sql`select t.title, t.created_at, nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') as assignee
        from tasks t left join users u on u.id = t.assignee_id
        where t.organisation_id = ${organisationId} and t.done_at is null and t.title like ${`${REVIEW_TASK_PREFIX}%`} order by t.created_at desc`;
      const open = new Map<string, { createdAt: string; assignee?: string }>();
      for (const row of rows) {
        const reference = reviewTaskReference(row.title as string);
        if (reference && !open.has(reference)) open.set(reference, { createdAt: iso(row.created_at)!, assignee: text(row.assignee) });
      }
      return open;
    }),
    addTask: (organisationId: string, input: { title: string; notes: string; dueOn: string; assigneeId?: string; createdBy?: string; createdByName: string }) => guard(async () => {
      const [row] = await sql`insert into tasks (organisation_id, title, notes, due_on, assignee_id, created_by, created_by_name)
        values (${organisationId}, ${input.title.slice(0, 200)}, ${input.notes.slice(0, 2000)}, ${input.dueOn}, ${input.assigneeId ?? null}, ${input.createdBy ?? null}, ${input.createdByName}) returning id`;
      return String(row!.id);
    }),
  };
  return store;
}
export type DocumentStore = ReturnType<typeof createDocumentStore>;

/** Every document review task's title starts like this, so open ones can be found again. */
export const REVIEW_TASK_PREFIX = "Document review: ";
export const reviewTaskTitle = (reference: string, title: string) => `${REVIEW_TASK_PREFIX}${reference} ${title}`.slice(0, 200);
export const reviewTaskReference = (title: string) => (title.startsWith(REVIEW_TASK_PREFIX) ? title.slice(REVIEW_TASK_PREFIX.length).split(" ")[0] || undefined : undefined);
