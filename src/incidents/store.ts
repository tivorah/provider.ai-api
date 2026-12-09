/**
 * Incident reports.
 *
 * Anyone who works shifts (or runs them) can report an incident. The report gets a number people can quote, such as
 * INC-2026-0007, counted per organisation and year. A shift note that says an incident happened carries that number.
 * People who manage compliance then review it: decide whether it must be reported to the NDIS Commission (and record
 * when it was), look into what happened, agree what changes, and close it. Every step is kept on the report's timeline.
 *
 * Reports are never deleted; they are care records that have to be kept.
 */
import type postgres from "postgres";
import { createDatabaseClient } from "../db/connection.js";

export const incidentCategories = ["injury", "health", "medication", "behaviour", "abuse_neglect", "property", "missing_person", "vehicle", "near_miss", "complaint", "other"] as const;
export const incidentSeverities = ["low", "medium", "high", "critical"] as const;
export const incidentStatuses = ["submitted", "reviewing", "actions", "closed"] as const;
export const reportableKinds = ["death", "serious_injury", "abuse_neglect", "unlawful_contact", "sexual_misconduct", "restrictive_practice"] as const;
export const reportableDecisions = ["not_assessed", "yes", "no"] as const;
export type IncidentCategory = (typeof incidentCategories)[number];
export type IncidentSeverity = (typeof incidentSeverities)[number];
export type IncidentStatus = (typeof incidentStatuses)[number];
export type ReportableKind = (typeof reportableKinds)[number];
export type ReportableDecision = (typeof reportableDecisions)[number];

export const categoryLabel: Record<IncidentCategory, string> = {
  injury: "Injury or fall", health: "Health or medical", medication: "Medication", behaviour: "Behaviour of concern", abuse_neglect: "Abuse or neglect concern",
  property: "Property damage or loss", missing_person: "Missing person", vehicle: "Vehicle or transport", near_miss: "Near miss", complaint: "Complaint", other: "Something else",
};
export const severityLabel: Record<IncidentSeverity, string> = { low: "Low", medium: "Medium", high: "High", critical: "Critical" };
export const statusLabel: Record<IncidentStatus, string> = { submitted: "New", reviewing: "Being looked into", actions: "Actions under way", closed: "Closed" };
export const reportableLabel: Record<ReportableKind, string> = {
  death: "The death of a person with disability", serious_injury: "A serious injury", abuse_neglect: "Abuse or neglect",
  unlawful_contact: "Unlawful physical or sexual contact, or assault", sexual_misconduct: "Sexual misconduct", restrictive_practice: "A restrictive practice used without authorisation",
};

export const INCIDENT_NUMBER = /^INC-\d{4}-\d{4,}$/;
export const formatNumber = (year: number, sequence: number) => `INC-${year}-${String(sequence).padStart(4, "0")}`;

/**
 * When the NDIS Commission has to be told. Most reportable incidents: within 24 hours of the provider knowing.
 * A restrictive practice used without authorisation where nobody was hurt: within 5 business days.
 */
export function commissionDeadline(kind: ReportableKind, knownAt: Date, injury: boolean, timeZone: string) {
  if (kind !== "restrictive_practice" || injury) return new Date(knownAt.getTime() + 24 * 3_600_000);
  const weekday = new Intl.DateTimeFormat("en-AU", { timeZone, weekday: "short" });
  let at = knownAt.getTime();
  for (let added = 0; added < 5;) { at += 86_400_000; if (!["Sat", "Sun"].includes(weekday.format(new Date(at)))) added += 1; }
  return new Date(at);
}

export interface IncidentSummary {
  id: string; number: string; status: IncidentStatus; category: IncidentCategory; severity: IncidentSeverity; summary: string; occurredAt: string; location?: string;
  participantId?: string; participantName?: string; shiftId?: string; reportedBy?: string; reporterName: string; injury: boolean;
  reportableKind?: ReportableKind; reportable: ReportableDecision; commissionNotifiedAt?: string; commissionDueAt?: string; createdAt: string; updatedAt: string; closedAt?: string;
}
export interface IncidentUpdate { id: string; kind: string; body: string; authorName: string; createdAt: string }
export interface Incident extends IncidentSummary {
  description: string; immediateActions: string; othersInvolved?: string; medicalAttention: boolean; policeNotified: boolean; policeReference?: string; familyNotified: boolean;
  commissionReference?: string; investigation?: string; correctiveActions?: string; outcome?: string; reviewerId?: string; reviewerName?: string; closedByName?: string;
  shift?: { id: string; startsAt: string; endsAt: string; workerName?: string };
  updates: IncidentUpdate[]; notes: Array<{ id: string; authorName: string; createdAt: string; status: string }>;
}
export interface IncidentInput {
  category: IncidentCategory; severity: IncidentSeverity; occurredAt: string; location?: string; participantId?: string; shiftId?: string;
  summary: string; description: string; immediateActions: string; othersInvolved?: string; injury: boolean; medicalAttention: boolean; policeNotified: boolean; familyNotified: boolean;
  reportableKind?: ReportableKind; noteId?: string;
  /** The police event or reference number, when the police were told. */
  policeReference?: string;
}
export interface IncidentChange {
  status?: IncidentStatus; category?: IncidentCategory; severity?: IncidentSeverity; reportable?: ReportableDecision; reportableKind?: ReportableKind | null;
  commissionNotifiedAt?: string | null; commissionReference?: string | null; investigation?: string | null; correctiveActions?: string | null; outcome?: string | null;
  policeNotified?: boolean; policeReference?: string | null;
}
export type IncidentView = "open" | "reportable" | "closed" | "all";

type Row = Record<string, unknown>;
const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
/** The database does not have incidents yet (the update has not been applied). */
export class IncidentsUpdateNeeded extends Error {}
const iso = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
const text = (value: unknown) => ((value as string | null) ?? undefined) || undefined;

export function createIncidentStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 3);
  type Sql = typeof sql | postgres.TransactionSql<Record<string, never>>;
  const zones = new Map<string, string>();
  const timeZone = async (organisationId: string) => {
    if (!zones.has(organisationId)) zones.set(organisationId, ((await sql`select timezone from organisations where id = ${organisationId}`)[0]?.timezone as string) ?? "Australia/Sydney");
    return zones.get(organisationId)!;
  };
  const guard = async <T>(work: () => Promise<T>) => { try { return await work(); } catch (error) { if (missing(error)) throw new IncidentsUpdateNeeded(); throw error; } };

  const summaryRow = (row: Row, zone: string): IncidentSummary => {
    const reportableKind = text(row.reportable_kind) as ReportableKind | undefined;
    const reportable = row.reportable as ReportableDecision;
    const due = reportableKind && reportable !== "no" ? commissionDeadline(reportableKind, new Date(row.created_at as string), Boolean(row.injury), zone).toISOString() : undefined;
    return {
      id: row.id as string, number: row.number as string, status: row.status as IncidentStatus, category: row.category as IncidentCategory, severity: row.severity as IncidentSeverity,
      summary: row.summary as string, occurredAt: iso(row.occurred_at)!, location: text(row.location), participantId: text(row.participant_id), participantName: text(row.participant_name),
      shiftId: text(row.shift_id), reportedBy: text(row.reported_by), reporterName: (row.reporter_name as string) || "Someone who has left", injury: Boolean(row.injury),
      reportableKind, reportable, commissionNotifiedAt: iso(row.commission_notified_at), commissionDueAt: due, createdAt: iso(row.created_at)!, updatedAt: iso(row.updated_at)!, closedAt: iso(row.closed_at),
    };
  };
  const note = (db: Sql, organisationId: string, incidentId: string, kind: string, body: string, author: { id?: string; name: string }) =>
    db`insert into incident_updates (organisation_id, incident_id, author_user_id, author_name, kind, body) values (${organisationId}, ${incidentId}, ${author.id ?? null}, ${author.name.slice(0, 160)}, ${kind}, ${body.slice(0, 3000)})`;

  /** Which incidents a list shows. */
  const viewFilter = (db: Sql, view: IncidentView) =>
    view === "open" ? db`i.status <> 'closed'`
    : view === "closed" ? db`i.status = 'closed'`
    : view === "reportable" ? db`i.reportable_kind is not null and i.reportable <> 'no'`
    : db`true`;

  return {
    close: () => sql.end({ timeout: 2 }),
    async ready() { try { await sql`select 1 from incidents limit 1`; await sql`select incident_id from shift_notes limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },
    timeZone,

    /** The participant and shift a report can be about, checked against what this person may see. */
    async shiftFor(organisationId: string, shiftId: string, workerEmail?: string) {
      const [row] = workerEmail
        ? await sql`select s.id, s.participant_id, s.starts_at from shifts s join employees e on e.id = s.employee_id where s.organisation_id = ${organisationId} and s.id = ${shiftId} and employee_sign_in_email(e.user_id, e.email) = lower(${workerEmail})`
        : await sql`select s.id, s.participant_id, s.starts_at from shifts s where s.organisation_id = ${organisationId} and s.id = ${shiftId}`;
      return row ? { id: row.id as string, participantId: row.participant_id as string, startsAt: iso(row.starts_at)! } : undefined;
    },
    async participantExists(organisationId: string, participantId: string) {
      return (await sql`select 1 from participants where organisation_id = ${organisationId} and id = ${participantId}`).length > 0;
    },

    /** What the report form offers: recent shifts (the worker's own, or everyone's) and the participants on them, or all participants. */
    async options(organisationId: string, scope: { workerEmail?: string; allParticipants: boolean }) {
      const shifts = await sql`select s.id, s.starts_at, s.ends_at, s.status, s.participant_id, p.first_name as p_first, p.last_name as p_last, e.first_name as e_first, e.last_name as e_last
        from shifts s join participants p on p.id = s.participant_id left join employees e on e.id = s.employee_id
        where s.organisation_id = ${organisationId} and s.status <> 'cancelled' and s.starts_at <= now() + interval '1 hour' and s.starts_at >= now() - interval '14 days'
          ${scope.workerEmail ? sql`and employee_sign_in_email(e.user_id, e.email) = lower(${scope.workerEmail})` : sql``}
        order by s.starts_at desc limit 200`;
      const participants = scope.allParticipants
        ? await sql`select id, first_name, last_name from participants where organisation_id = ${organisationId} and status <> 'exited' order by first_name, last_name limit 1000`
        : [];
      const people = new Map<string, string>();
      for (const row of participants) people.set(row.id as string, `${row.first_name} ${row.last_name}`);
      for (const row of shifts) if (!people.has(row.participant_id as string) && !scope.allParticipants) people.set(row.participant_id as string, `${row.p_first} ${row.p_last}`);
      return {
        shifts: shifts.map((row) => ({ id: row.id as string, startsAt: iso(row.starts_at)!, endsAt: iso(row.ends_at)!, status: row.status as string, participantId: row.participant_id as string, participantName: `${row.p_first} ${row.p_last}`, workerName: row.e_first ? `${row.e_first} ${row.e_last}` : undefined })),
        participants: [...people].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      };
    },

    /** File a report and give it the next number for this year. With a note id, that note is linked to it. */
    async create(organisationId: string, author: { id: string; name: string }, input: IncidentInput) {
      return guard(async () => {
        const zone = await timeZone(organisationId);
        const year = Number(new Intl.DateTimeFormat("en-AU", { timeZone: zone, year: "numeric" }).format(new Date()));
        const id = await sql.begin(async (tx) => {
          // One number at a time per organisation, so two reports filed at the same moment never share one.
          await tx`select pg_advisory_xact_lock(hashtext(${`incident-number:${organisationId}`}))`;
          const [counter] = await tx`select coalesce(max(sequence), 0) + 1 as next from incidents where organisation_id = ${organisationId} and year = ${year}`;
          const sequence = Number(counter!.next);
          const [row] = await tx`insert into incidents (organisation_id, number, year, sequence, category, severity, occurred_at, location, participant_id, shift_id, reported_by, reporter_name,
              summary, description, immediate_actions, others_involved, injury, medical_attention, police_notified, family_notified, reportable_kind)
            values (${organisationId}, ${formatNumber(year, sequence)}, ${year}, ${sequence}, ${input.category}, ${input.severity}, ${input.occurredAt}, ${input.location ?? null}, ${input.participantId ?? null}, ${input.shiftId ?? null},
              ${author.id}, ${author.name.slice(0, 160)}, ${input.summary}, ${input.description}, ${input.immediateActions}, ${input.othersInvolved ?? null}, ${input.injury}, ${input.medicalAttention},
              ${input.policeNotified}, ${input.familyNotified}, ${input.reportableKind ?? null}) returning id, number`;
          if (!row) throw new Error("The incident was not saved");
          // Written separately so reports without a police number still work before the database update that adds it.
          if (input.policeReference && input.policeNotified) await tx`update incidents set police_reference = ${input.policeReference} where id = ${row.id}`;
          await note(tx, organisationId, row.id as string, "submitted", `Reported by ${author.name}.`, author);
          if (input.noteId) {
            const linked = await tx`update shift_notes set incident_id = ${row.id}, incident_occurred = true, updated_at = now() where organisation_id = ${organisationId} and id = ${input.noteId} and author_user_id = ${author.id} and status <> 'approved' returning id`;
            if (linked.length) await note(tx, organisationId, row.id as string, "note_linked", "Linked to the shift note it came from.", author);
          }
          return row.id as string;
        });
        return (await this.get(organisationId, id))!;
      });
    },

    async list(organisationId: string, query: { view: IncidentView; reporterId?: string; search?: string; limit: number; offset: number }) {
      return guard(async () => {
        const zone = await timeZone(organisationId);
        const term = query.search?.trim() ? `%${query.search.trim().replace(/[\\%_]/g, (character) => `\\${character}`)}%` : undefined;
        const where = sql`i.organisation_id = ${organisationId} and ${viewFilter(sql, query.view)}
          ${query.reporterId ? sql`and i.reported_by = ${query.reporterId}` : sql``}
          ${term ? sql`and (i.number ilike ${term} or i.summary ilike ${term} or (p.first_name || ' ' || p.last_name) ilike ${term})` : sql``}`;
        const rows = await sql`select i.*, nullif(trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')), '') as participant_name, count(*) over () as total
          from incidents i left join participants p on p.id = i.participant_id where ${where}
          order by (i.status = 'closed'), i.occurred_at desc limit ${query.limit} offset ${query.offset}`;
        const total = rows.length ? Number(rows[0]!.total) : query.offset ? Number((await sql`select count(*) as count from incidents i left join participants p on p.id = i.participant_id where ${where}`)[0]!.count) : 0;
        const own = query.reporterId ? sql`and reported_by = ${query.reporterId}` : sql``;
        const [counts] = await sql`select
            count(*) filter (where status <> 'closed') as open,
            count(*) filter (where status = 'submitted') as new,
            count(*) filter (where reportable_kind is not null and reportable <> 'no' and commission_notified_at is null) as to_notify,
            count(*) filter (where reportable_kind is not null and reportable <> 'no') as reportable,
            count(*) filter (where status = 'closed' and closed_at >= date_trunc('month', now())) as closed_this_month,
            count(*) filter (where status = 'closed') as closed,
            count(*) as all
          from incidents where organisation_id = ${organisationId} ${own}`;
        return {
          items: rows.map((row) => summaryRow(row, zone)), total,
          counts: { open: Number(counts!.open), new: Number(counts!.new), toNotify: Number(counts!.to_notify), reportable: Number(counts!.reportable), closedThisMonth: Number(counts!.closed_this_month), closed: Number(counts!.closed), all: Number(counts!.all) },
        };
      });
    },

    async get(organisationId: string, id: string): Promise<Incident | undefined> {
      return guard(async () => {
        const zone = await timeZone(organisationId);
        const [row] = await sql`select i.*, nullif(trim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')), '') as participant_name,
            nullif(trim(coalesce(r.first_name, '') || ' ' || coalesce(r.last_name, '')), '') as reviewer_name, nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), '') as closed_by_name,
            s.starts_at as shift_starts_at, s.ends_at as shift_ends_at, nullif(trim(coalesce(e.first_name, '') || ' ' || coalesce(e.last_name, '')), '') as shift_worker
          from incidents i left join participants p on p.id = i.participant_id left join users r on r.id = i.reviewer_id left join users c on c.id = i.closed_by
            left join shifts s on s.id = i.shift_id left join employees e on e.id = s.employee_id
          where i.organisation_id = ${organisationId} and i.id = ${id}`;
        if (!row) return undefined;
        const updates = await sql`select id, kind, body, author_name, created_at from incident_updates where incident_id = ${id} order by created_at, id`;
        const notes = await sql`select n.id, n.created_at, n.status, nullif(trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')), '') as author from shift_notes n left join users u on u.id = n.author_user_id where n.organisation_id = ${organisationId} and n.incident_id = ${id} order by n.created_at`;
        return {
          ...summaryRow(row, zone),
          description: row.description as string, immediateActions: row.immediate_actions as string, othersInvolved: text(row.others_involved), medicalAttention: Boolean(row.medical_attention),
          policeNotified: Boolean(row.police_notified), policeReference: text(row.police_reference), familyNotified: Boolean(row.family_notified), commissionReference: text(row.commission_reference), investigation: text(row.investigation),
          correctiveActions: text(row.corrective_actions), outcome: text(row.outcome), reviewerId: text(row.reviewer_id), reviewerName: text(row.reviewer_name), closedByName: text(row.closed_by_name),
          shift: row.shift_id && row.shift_starts_at ? { id: row.shift_id as string, startsAt: iso(row.shift_starts_at)!, endsAt: iso(row.shift_ends_at)!, workerName: text(row.shift_worker) } : undefined,
          updates: updates.map((update) => ({ id: update.id as string, kind: update.kind as string, body: update.body as string, authorName: (update.author_name as string) || "Someone", createdAt: iso(update.created_at)! })),
          notes: notes.map((item) => ({ id: item.id as string, authorName: (item.author as string) || "Someone who has left", createdAt: iso(item.created_at)!, status: item.status as string })),
        };
      });
    },

    /** Find a report by its number, for linking a shift note to it. */
    async byNumber(organisationId: string, number: string) {
      return guard(async () => {
        const [found] = await sql`select i.id, i.number, i.summary, i.occurred_at, i.reported_by, i.shift_id, i.status from incidents i where i.organisation_id = ${organisationId} and i.number = ${number.trim().toUpperCase()}`;
        return found ? { id: found.id as string, number: found.number as string, summary: found.summary as string, occurredAt: iso(found.occurred_at)!, reportedBy: text(found.reported_by), shiftId: text(found.shift_id), status: found.status as IncidentStatus } : undefined;
      });
    },

    /** A reviewer's changes. Each one is written on the timeline in plain words. Returns undefined when there is no such report. */
    async change(organisationId: string, id: string, actor: { id: string; name: string }, change: IncidentChange) {
      return guard(async () => {
        const done = await sql.begin(async (tx) => {
          const [current] = await tx`select * from incidents where organisation_id = ${organisationId} and id = ${id} for update`;
          if (!current) return false;
          const lines: Array<[string, string]> = [];
          const status = change.status ?? (current.status === "submitted" && Object.keys(change).length ? "reviewing" : current.status as IncidentStatus);
          if (status !== current.status) lines.push(["status", status === "closed" ? "Closed the report." : current.status === "closed" ? `Opened the report again (${statusLabel[status].toLowerCase()}).` : `Moved to “${statusLabel[status]}”.`]);
          if (change.category && change.category !== current.category) lines.push(["review", `Changed the kind of incident to “${categoryLabel[change.category]}”.`]);
          if (change.severity && change.severity !== current.severity) lines.push(["review", `Changed how serious it is to ${severityLabel[change.severity]}.`]);
          if (change.reportableKind !== undefined && change.reportableKind !== (current.reportable_kind ?? null)) lines.push(["reportable", change.reportableKind ? `Recorded it as possibly reportable: ${reportableLabel[change.reportableKind].toLowerCase()}.` : "Removed the reportable incident type."]);
          if (change.reportable && change.reportable !== current.reportable) lines.push(["reportable", change.reportable === "yes" ? "Decided it is reportable to the NDIS Commission." : change.reportable === "no" ? "Decided it is not reportable to the NDIS Commission." : "Set the reportable decision back to not decided."]);
          const notifiedAt = change.commissionNotifiedAt === undefined ? current.commission_notified_at : change.commissionNotifiedAt;
          if (change.commissionNotifiedAt !== undefined && iso(change.commissionNotifiedAt) !== iso(current.commission_notified_at)) lines.push(["commission", change.commissionNotifiedAt ? `Recorded that the NDIS Commission was told${change.commissionReference ? ` (reference ${change.commissionReference})` : ""}.` : "Removed the record of telling the NDIS Commission."]);
          else if (change.commissionReference !== undefined && (change.commissionReference ?? null) !== (current.commission_reference ?? null)) lines.push(["commission", change.commissionReference ? `Recorded the NDIS Commission reference ${change.commissionReference}.` : "Removed the NDIS Commission reference."]);
          const policeTold = change.policeNotified ?? Boolean(current.police_notified);
          const policeReference = !policeTold ? null : change.policeReference === undefined ? (current.police_reference ?? null) : change.policeReference;
          if (change.policeNotified !== undefined && change.policeNotified !== Boolean(current.police_notified)) lines.push(["review", change.policeNotified ? "Recorded that the police were told." : "Recorded that the police were not told."]);
          if (policeReference !== (current.police_reference ?? null) && policeReference) lines.push(["review", `Recorded the police reference ${policeReference}.`]);
          else if (policeReference !== (current.police_reference ?? null) && change.policeNotified !== false) lines.push(["review", "Removed the police reference."]);
          for (const [field, column, words] of [["investigation", "investigation", "what was found"], ["correctiveActions", "corrective_actions", "what will change"], ["outcome", "outcome", "the outcome"]] as const) {
            if (change[field] !== undefined && (change[field] ?? null) !== (current[column] ?? null)) lines.push(["review", change[field] ? `Updated ${words}.` : `Cleared ${words}.`]);
          }
          await tx`update incidents set
              status = ${status}, category = ${change.category ?? current.category}, severity = ${change.severity ?? current.severity},
              reportable = ${change.reportable ?? current.reportable}, reportable_kind = ${change.reportableKind === undefined ? current.reportable_kind : change.reportableKind},
              commission_notified_at = ${notifiedAt ?? null}, commission_reference = ${change.commissionReference === undefined ? current.commission_reference : change.commissionReference},
              investigation = ${change.investigation === undefined ? current.investigation : change.investigation}, corrective_actions = ${change.correctiveActions === undefined ? current.corrective_actions : change.correctiveActions},
              outcome = ${change.outcome === undefined ? current.outcome : change.outcome},
              police_notified = ${policeTold},
              reviewer_id = coalesce(reviewer_id, ${actor.id}),
              closed_at = ${status === "closed" ? (current.closed_at ?? new Date()) : null}, closed_by = ${status === "closed" ? (current.closed_by ?? actor.id) : null},
              updated_at = now()
            where id = ${id}`;
          // Only touched when it changes, so reviews keep working before the database update that adds it.
          if (policeReference !== (current.police_reference ?? null)) await tx`update incidents set police_reference = ${policeReference} where id = ${id}`;
          for (const [kind, body] of lines) await note(tx, organisationId, id, kind, body, actor);
          return true;
        });
        return done ? this.get(organisationId, id) : undefined;
      });
    },

    async comment(organisationId: string, id: string, actor: { id: string; name: string }, body: string) {
      return guard(async () => {
        const [found] = await sql`update incidents set updated_at = now() where organisation_id = ${organisationId} and id = ${id} returning id`;
        if (!found) return undefined;
        await note(sql, organisationId, id, "comment", body, actor);
        return this.get(organisationId, id);
      });
    },

    /** Put a report's number on a shift note (or take it off with `undefined`). */
    async linkNote(organisationId: string, noteId: string, incident: { id: string; number: string } | null, actor: { id: string; name: string }) {
      return guard(async () => {
        const [before] = await sql`select incident_id from shift_notes where organisation_id = ${organisationId} and id = ${noteId}`;
        if (!before) return;
        if ((before.incident_id ?? null) === (incident?.id ?? null)) return;
        await sql`update shift_notes set incident_id = ${incident?.id ?? null} where organisation_id = ${organisationId} and id = ${noteId}`;
        if (incident) await note(sql, organisationId, incident.id, "note_linked", `${actor.name} linked a shift note to this report.`, actor);
      });
    },

    /** The report number on each of these notes, if any. Empty before the database update. */
    async numbersForNotes(organisationId: string, noteIds: string[]) {
      const found = new Map<string, { id: string; number: string }>();
      if (!noteIds.length) return found;
      try {
        const rows = await sql`select n.id as note_id, i.id, i.number from shift_notes n join incidents i on i.id = n.incident_id where n.organisation_id = ${organisationId} and n.id in ${sql(noteIds)}`;
        for (const row of rows) found.set(row.note_id as string, { id: row.id as string, number: row.number as string });
      } catch (error) { if (!missing(error)) throw error; }
      return found;
    },

    /** Reports filed against this shift, newest first: a worker writing the note can pick one instead of typing its number. */
    async forShift(organisationId: string, shiftId: string) {
      try {
        const rows = await sql`select id, number, summary, occurred_at from incidents where organisation_id = ${organisationId} and shift_id = ${shiftId} order by created_at desc limit 20`;
        return rows.map((row) => ({ id: row.id as string, number: row.number as string, summary: row.summary as string, occurredAt: iso(row.occurred_at)! }));
      } catch (error) { if (missing(error)) return []; throw error; }
    },

    /** Who is told about a new report: active members who manage compliance (built-in or through a custom role). */
    async reviewers(organisationId: string): Promise<Array<{ userId: string; email: string; firstName: string }>> {
      const rows = await sql`select u.id, u.email, u.first_name from memberships m join users u on u.id = m.user_id left join organisation_roles r on r.id = m.custom_role_id
        where m.organisation_id = ${organisationId} and m.status = 'active' and u.is_active
          and ((m.custom_role_id is null and m.role in ('owner', 'administrator', 'compliance_manager')) or (r.permissions -> 'compliance') ? 'manage')
        order by m.created_at`;
      return rows.map((row) => ({ userId: row.id as string, email: row.email as string, firstName: row.first_name as string }));
    },

    /** For notifications: what needs a reviewer, and the notes (for one author, or everyone) that say an incident happened but name no report. */
    async attention(organisationId: string, scope: { reviewer: boolean; authorUserId?: string }) {
      try {
        const zone = await timeZone(organisationId);
        const fresh = scope.reviewer ? await sql`select id, number, created_at, count(*) over () as total from incidents where organisation_id = ${organisationId} and status = 'submitted' order by created_at desc limit 1` : [];
        const due = scope.reviewer ? await sql`select id, number, reportable_kind, injury, created_at from incidents where organisation_id = ${organisationId} and reportable_kind is not null and reportable <> 'no' and commission_notified_at is null and status <> 'closed' order by created_at limit 20` : [];
        const unlinked = await sql`select n.id, n.created_at, count(*) over () as total from shift_notes n where n.organisation_id = ${organisationId} and n.incident_occurred and n.incident_id is null
            and n.created_at >= now() - interval '14 days' ${scope.authorUserId ? sql`and n.author_user_id = ${scope.authorUserId}` : sql``} order by n.created_at desc limit 1`;
        return {
          fresh: fresh[0] ? { count: Number(fresh[0].total), latestId: fresh[0].id as string, latestNumber: fresh[0].number as string, at: iso(fresh[0].created_at)! } : undefined,
          due: due.map((row) => ({ id: row.id as string, number: row.number as string, dueAt: commissionDeadline(row.reportable_kind as ReportableKind, new Date(row.created_at as string), Boolean(row.injury), zone).toISOString() })),
          unlinked: unlinked[0] ? { count: Number(unlinked[0].total), latestId: unlinked[0].id as string, at: iso(unlinked[0].created_at)! } : undefined,
        };
      } catch (error) { if (missing(error)) return undefined; throw error; }
    },
  };
}
export type IncidentStore = ReturnType<typeof createIncidentStore>;
