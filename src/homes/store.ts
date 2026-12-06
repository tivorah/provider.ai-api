/**
 * Homes (SIL and SDA houses): the home itself, its rooms, who lives in each room and when, notes and documents.
 *
 * Occupancy is never stored as a flag: it is worked out from the residencies on the day you look (see rules.ts), so a
 * move-out date in the diary turns the room into a vacancy on that day without anyone having to remember to.
 */
import type postgres from "postgres";
import { createDatabaseClient } from "../db/connection.js";
import {
  leaseState, personClash, roomClash, roomStatus, type HomeDocumentCategory, type HomeKind, type HomeNoteCategory, type LeaseState, type RoomState, type SdaCategory, SOON_DAYS,
} from "./rules.js";

type Row = Record<string, unknown>;
const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
/** The database does not have homes yet (the update has not been applied). */
export class HomesUpdateNeeded extends Error {}
/** A move-in or move-out that would put two people in one room, or one person in two rooms. */
export class ResidencyClash extends Error {}
const iso = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
const text = (value: unknown) => ((value as string | null) ?? undefined) || undefined;
const money = (value: unknown) => (value === null || value === undefined ? undefined : Number(value));

export interface ResidencyView { id: string; roomId: string; roomName: string; participantId: string; participantName: string; movesInOn: string; movesOutOn?: string; moveOutReason?: string; notes?: string }
export interface RoomView {
  id: string; name: string; features: string[]; weeklyRent?: number; available: boolean; notes?: string; position: number;
  state: RoomState; current?: ResidencyView; next?: ResidencyView; vacantSince?: string; vacantFrom?: string;
}
export interface HomeSummary {
  id: string; name: string; kind: HomeKind; sdaCategory?: SdaCategory; addressLine: string; suburb: string; state: string; postcode: string; phone?: string;
  managerId?: string; managerName?: string; landlord?: string; leaseStartsOn?: string; leaseEndsOn?: string; leaseState: LeaseState; staffing?: string; features: string[];
  status: "active" | "archived"; rooms: number; occupied: number; vacant: number; movingOut: number; movingIn: number; unavailable: number;
  /** Rent per week from the rooms people live in today. */
  weeklyRent: number;
  /** Rent per week the empty, available rooms would bring in. */
  vacantRent: number;
  residents: Array<{ participantId: string; name: string }>; openIssues: number; updatedAt: string;
  /** The room states, in room order, for a compact picture of the house. */
  roomStates: RoomState[];
}
export interface HomeNote { id: string; category: HomeNoteCategory; body: string; resolvedAt?: string; authorName: string; authorUserId?: string; createdAt: string }
export interface HomeDocument { id: string; homeId: string; name: string; category: HomeDocumentCategory; contentType: string; sizeBytes: number; uploadedByName?: string; createdAt: string }
export interface Home extends HomeSummary { accessNotes?: string; roomList: RoomView[]; residencies: ResidencyView[]; notes: HomeNote[]; documents: HomeDocument[]; today: string }

export interface HomeInput {
  name: string; kind: HomeKind; sdaCategory?: SdaCategory | null; addressLine?: string; suburb?: string; state?: string; postcode?: string; phone?: string | null;
  managerId?: string | null; landlord?: string | null; leaseStartsOn?: string | null; leaseEndsOn?: string | null; staffing?: string | null; features?: string[]; accessNotes?: string | null;
}
export type HomeChange = Partial<HomeInput> & { status?: "active" | "archived" };
export interface RoomInput { name: string; features?: string[]; weeklyRent?: number | null; available?: boolean; notes?: string | null }
export interface MoveInInput { roomId: string; participantId: string; movesInOn: string; movesOutOn?: string | null; notes?: string | null }
export interface ResidencyChange { movesInOn?: string; movesOutOn?: string | null; moveOutReason?: string | null; notes?: string | null }

export const HOME_DOCUMENTS_MAX = 100;
export const HOME_ROOMS_MAX = 40;

export function createHomeStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 3);
  type Sql = typeof sql | postgres.TransactionSql<Record<string, never>>;
  const guard = async <T>(work: () => Promise<T>) => { try { return await work(); } catch (error) { if (missing(error)) throw new HomesUpdateNeeded(); throw error; } };

  /** Today's date where the organisation is. */
  const todayFor = async (db: Sql, organisationId: string) => {
    const [row] = await db`select coalesce(timezone, 'Australia/Sydney') as zone from organisations where id = ${organisationId}`;
    return new Intl.DateTimeFormat("en-CA", { timeZone: (row?.zone as string) || "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  };

  const residencyRow = (row: Row): ResidencyView => ({
    id: row.id as string, roomId: row.room_id as string, roomName: row.room_name as string, participantId: row.participant_id as string,
    participantName: `${row.p_first ?? ""} ${row.p_last ?? ""}`.trim() || "Someone removed", movesInOn: row.moves_in_on as string, movesOutOn: text(row.moves_out_on),
    moveOutReason: text(row.move_out_reason), notes: text(row.notes),
  });
  const residencies = (db: Sql, organisationId: string, homeIds: string[]) => homeIds.length
    ? db`select r.id, r.home_id, r.room_id, rm.name as room_name, r.participant_id, p.first_name as p_first, p.last_name as p_last, r.moves_in_on::text as moves_in_on, r.moves_out_on::text as moves_out_on, r.move_out_reason, r.notes
        from home_residencies r join home_rooms rm on rm.id = r.room_id left join participants p on p.id = r.participant_id
        where r.organisation_id = ${organisationId} and r.home_id in ${db(homeIds)} order by r.moves_in_on desc`
    : Promise.resolve([] as Row[]);
  const rooms = (db: Sql, organisationId: string, homeIds: string[]) => homeIds.length
    ? db`select id, home_id, name, features, weekly_rent, available, notes, position from home_rooms where organisation_id = ${organisationId} and home_id in ${db(homeIds)} order by position, created_at`
    : Promise.resolve([] as Row[]);

  /** The rooms of one home with where each is up to today. */
  const roomViews = (roomRows: Row[], stays: ResidencyView[], today: string): RoomView[] => roomRows.map((row) => {
    const own = stays.filter((stay) => stay.roomId === row.id);
    const status = roomStatus(own, today, Boolean(row.available));
    return {
      id: row.id as string, name: row.name as string, features: (row.features as string[]) ?? [], weeklyRent: money(row.weekly_rent), available: Boolean(row.available),
      notes: text(row.notes), position: Number(row.position), state: status.state, current: status.current, next: status.next, vacantSince: status.vacantSince, vacantFrom: status.vacantFrom,
    };
  });

  const summary = (row: Row, roomList: RoomView[], openIssues: number, today: string): HomeSummary => {
    const count = (state: RoomState) => roomList.filter((room) => room.state === state).length;
    const lived = roomList.filter((room) => room.current);
    return {
      id: row.id as string, name: row.name as string, kind: row.kind as HomeKind, sdaCategory: text(row.sda_category) as SdaCategory | undefined,
      addressLine: (row.address_line as string) ?? "", suburb: (row.suburb as string) ?? "", state: (row.state as string) ?? "", postcode: (row.postcode as string) ?? "", phone: text(row.phone),
      managerId: text(row.manager_employee_id), managerName: row.m_first ? `${row.m_first} ${row.m_last}` : undefined, landlord: text(row.landlord),
      leaseStartsOn: text(row.lease_starts_on), leaseEndsOn: text(row.lease_ends_on), leaseState: leaseState(text(row.lease_starts_on), text(row.lease_ends_on), today),
      staffing: text(row.staffing), features: (row.features as string[]) ?? [], status: row.status as "active" | "archived",
      rooms: roomList.length, occupied: count("occupied") + count("moving_out"), vacant: count("vacant"), movingOut: count("moving_out"), movingIn: count("moving_in"), unavailable: count("unavailable"),
      weeklyRent: lived.reduce((sum, room) => sum + (room.weeklyRent ?? 0), 0),
      vacantRent: roomList.filter((room) => room.state === "vacant" || room.state === "moving_in").reduce((sum, room) => sum + (room.weeklyRent ?? 0), 0),
      residents: lived.map((room) => ({ participantId: room.current!.participantId, name: room.current!.participantName })),
      openIssues, updatedAt: iso(row.updated_at)!, roomStates: roomList.map((room) => room.state),
    };
  };
  const homeColumns = (db: Sql) => db`h.id, h.name, h.kind, h.sda_category, h.address_line, h.suburb, h.state, h.postcode, h.phone, h.manager_employee_id, h.landlord,
    h.lease_starts_on::text as lease_starts_on, h.lease_ends_on::text as lease_ends_on, h.staffing, h.features, h.access_notes, h.status, h.updated_at, e.first_name as m_first, e.last_name as m_last`;

  /** Lock the home's rooms while a move is checked and saved, so two people cannot be booked into one room at once. */
  const lockHome = (db: Sql, organisationId: string, homeId: string) => db`select id from homes where organisation_id = ${organisationId} and id = ${homeId} for update`;
  /** Check a stay against the room's other stays and the person's stays in every home. */
  const checkClash = async (db: Sql, organisationId: string, roomId: string, stay: { id?: string; participantId: string; movesInOn: string; movesOutOn?: string | null }) => {
    const inRoom = (await db`select id, participant_id, moves_in_on::text as moves_in_on, moves_out_on::text as moves_out_on from home_residencies where organisation_id = ${organisationId} and room_id = ${roomId}`)
      .map((row) => ({ id: row.id as string, participantId: row.participant_id as string, movesInOn: row.moves_in_on as string, movesOutOn: row.moves_out_on as string | null }));
    const roomHit = roomClash(inRoom, stay);
    if (roomHit) throw new ResidencyClash(`Someone else lives in this room from ${roomHit.movesInOn}${roomHit.movesOutOn ? ` to ${roomHit.movesOutOn}` : ""}. Change the dates so the stays do not overlap.`);
    const theirs = (await db`select r.id, r.participant_id, r.moves_in_on::text as moves_in_on, r.moves_out_on::text as moves_out_on, h.name as home_name, rm.name as room_name
        from home_residencies r join homes h on h.id = r.home_id join home_rooms rm on rm.id = r.room_id
        where r.organisation_id = ${organisationId} and r.participant_id = ${stay.participantId}`)
      .map((row) => ({ id: row.id as string, participantId: row.participant_id as string, movesInOn: row.moves_in_on as string, movesOutOn: row.moves_out_on as string | null, where: `${row.room_name} at ${row.home_name}` }));
    const personHit = personClash(theirs, stay);
    if (personHit) throw new ResidencyClash(`They already live in ${personHit.where} over those dates. Record their move-out there first.`);
  };

  const store = {
    close: () => sql.end({ timeout: 2 }),
    async ready() { try { await sql`select 1 from home_documents limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },
    today: (organisationId: string) => todayFor(sql, organisationId),

    async list(organisationId: string, status: "active" | "archived" | "all" = "active") {
      return guard(async () => {
        const today = await todayFor(sql, organisationId);
        const rows = await sql`select ${homeColumns(sql)} from homes h left join employees e on e.id = h.manager_employee_id
          where h.organisation_id = ${organisationId} ${status === "all" ? sql`` : sql`and h.status = ${status}`} order by h.status, h.name`;
        const ids = rows.map((row) => row.id as string);
        const [roomRows, stayRows, issueRows] = await Promise.all([
          rooms(sql, organisationId, ids), residencies(sql, organisationId, ids),
          ids.length ? sql`select home_id, count(*)::int as n from home_notes where organisation_id = ${organisationId} and home_id in ${sql(ids)} and category in ('maintenance', 'safety') and resolved_at is null group by home_id` : [],
        ]);
        const stays = stayRows.map((row) => ({ ...residencyRow(row), homeId: row.home_id as string }));
        const issues = new Map(issueRows.map((row) => [row.home_id as string, row.n as number]));
        return { today, items: rows.map((row) => summary(row, roomViews(roomRows.filter((room) => room.home_id === row.id), stays.filter((stay) => stay.homeId === row.id), today), issues.get(row.id as string) ?? 0, today)) };
      });
    },

    async get(organisationId: string, homeId: string): Promise<Home | undefined> {
      return guard(async () => {
        const [row] = await sql`select ${homeColumns(sql)} from homes h left join employees e on e.id = h.manager_employee_id where h.organisation_id = ${organisationId} and h.id = ${homeId}`;
        if (!row) return undefined;
        const today = await todayFor(sql, organisationId);
        const [roomRows, stayRows, noteRows, documentRows] = await Promise.all([
          rooms(sql, organisationId, [homeId]), residencies(sql, organisationId, [homeId]),
          sql`select id, category, body, resolved_at, author_name, author_user_id, created_at from home_notes where organisation_id = ${organisationId} and home_id = ${homeId} order by created_at desc limit 200`,
          sql`select d.id, d.home_id, d.name, d.category, d.content_type, d.size_bytes, d.created_at, u.first_name, u.last_name from home_documents d left join users u on u.id = d.uploaded_by
            where d.organisation_id = ${organisationId} and d.home_id = ${homeId} order by d.created_at desc`,
        ]);
        const stays = stayRows.map(residencyRow);
        const roomList = roomViews(roomRows, stays, today);
        const notes: HomeNote[] = noteRows.map((note) => ({ id: note.id as string, category: note.category as HomeNoteCategory, body: note.body as string, resolvedAt: iso(note.resolved_at), authorName: note.author_name as string, authorUserId: text(note.author_user_id), createdAt: iso(note.created_at)! }));
        const openIssues = notes.filter((note) => (note.category === "maintenance" || note.category === "safety") && !note.resolvedAt).length;
        return {
          ...summary(row, roomList, openIssues, today), accessNotes: text(row.access_notes), roomList, residencies: stays, notes, today,
          documents: documentRows.map((document) => ({ id: document.id as string, homeId: document.home_id as string, name: document.name as string, category: document.category as HomeDocumentCategory, contentType: document.content_type as string, sizeBytes: Number(document.size_bytes), uploadedByName: document.first_name ? `${document.first_name} ${document.last_name}` : undefined, createdAt: iso(document.created_at)! })),
        };
      });
    },

    async managerExists(organisationId: string, employeeId: string) {
      return (await sql`select 1 from employees where organisation_id = ${organisationId} and id = ${employeeId}`).length > 0;
    },

    /** People a home can be managed by, and participants who can move in (with where they live now). */
    async options(organisationId: string) {
      return guard(async () => {
        const today = await todayFor(sql, organisationId);
        const [staff, people, living] = await Promise.all([
          sql`select id, first_name, last_name, job_title from employees where organisation_id = ${organisationId} and status = 'active' order by first_name, last_name limit 1000`,
          sql`select id, first_name, last_name from participants where organisation_id = ${organisationId} and status <> 'exited' order by first_name, last_name limit 2000`,
          sql`select r.participant_id, h.name as home_name, rm.name as room_name from home_residencies r join homes h on h.id = r.home_id join home_rooms rm on rm.id = r.room_id
            where r.organisation_id = ${organisationId} and r.moves_in_on <= ${today} and (r.moves_out_on is null or r.moves_out_on > ${today})`,
        ]);
        const home = new Map(living.map((row) => [row.participant_id as string, `${row.room_name}, ${row.home_name}`]));
        return {
          managers: staff.map((row) => ({ id: row.id as string, name: `${row.first_name} ${row.last_name}`, detail: text(row.job_title) })),
          participants: people.map((row) => ({ id: row.id as string, name: `${row.first_name} ${row.last_name}`, livesAt: home.get(row.id as string) })),
        };
      });
    },

    /** Where a participant lives today, and where they lived before. */
    async forParticipant(organisationId: string, participantId: string) {
      return guard(async () => {
        const today = await todayFor(sql, organisationId);
        const rows = await sql`select r.id, r.home_id, h.name as home_name, r.room_id, rm.name as room_name, rm.weekly_rent, r.moves_in_on::text as moves_in_on, r.moves_out_on::text as moves_out_on
          from home_residencies r join homes h on h.id = r.home_id join home_rooms rm on rm.id = r.room_id
          where r.organisation_id = ${organisationId} and r.participant_id = ${participantId} order by r.moves_in_on desc`;
        return rows.map((row) => ({
          id: row.id as string, homeId: row.home_id as string, homeName: row.home_name as string, roomId: row.room_id as string, roomName: row.room_name as string, weeklyRent: money(row.weekly_rent),
          movesInOn: row.moves_in_on as string, movesOutOn: text(row.moves_out_on),
          when: (row.moves_in_on as string) > today ? "upcoming" as const : !row.moves_out_on || (row.moves_out_on as string) > today ? "current" as const : "past" as const,
        }));
      });
    },

    async create(organisationId: string, userId: string, input: HomeInput, roomsToAdd: RoomInput[] = []) {
      return guard(() => sql.begin(async (tx) => {
        const [row] = await tx`insert into homes (organisation_id, name, kind, sda_category, address_line, suburb, state, postcode, phone, manager_employee_id, landlord, lease_starts_on, lease_ends_on, staffing, features, access_notes, created_by)
          values (${organisationId}, ${input.name}, ${input.kind}, ${input.sdaCategory ?? null}, ${input.addressLine ?? ""}, ${input.suburb ?? ""}, ${input.state ?? ""}, ${input.postcode ?? ""}, ${input.phone ?? null},
            ${input.managerId ?? null}, ${input.landlord ?? null}, ${input.leaseStartsOn ?? null}, ${input.leaseEndsOn ?? null}, ${input.staffing ?? null}, ${input.features ?? []}, ${input.accessNotes ?? null}, ${userId})
          returning id`;
        for (const [index, room] of roomsToAdd.entries())
          await tx`insert into home_rooms (organisation_id, home_id, name, features, weekly_rent, available, notes, position) values (${organisationId}, ${row!.id}, ${room.name}, ${room.features ?? []}, ${room.weeklyRent ?? null}, ${room.available ?? true}, ${room.notes ?? null}, ${index})`;
        return row!.id as string;
      }));
    },

    async change(organisationId: string, homeId: string, change: HomeChange) {
      return guard(async () => {
        const columns: Record<string, unknown> = {};
        const set = (column: string, value: unknown) => { if (value !== undefined) columns[column] = value; };
        set("name", change.name); set("kind", change.kind); set("sda_category", change.sdaCategory); set("address_line", change.addressLine); set("suburb", change.suburb);
        set("state", change.state); set("postcode", change.postcode); set("phone", change.phone); set("manager_employee_id", change.managerId); set("landlord", change.landlord);
        set("lease_starts_on", change.leaseStartsOn); set("lease_ends_on", change.leaseEndsOn); set("staffing", change.staffing); set("features", change.features);
        set("access_notes", change.accessNotes); set("status", change.status);
        if (!Object.keys(columns).length) return (await sql`select 1 from homes where organisation_id = ${organisationId} and id = ${homeId}`).length > 0;
        const updated = await sql`update homes set ${sql(columns)}, updated_at = now() where organisation_id = ${organisationId} and id = ${homeId} returning id`;
        return updated.length > 0;
      });
    },

    // ── Rooms ──
    async addRoom(organisationId: string, homeId: string, room: RoomInput) {
      return guard(() => sql.begin(async (tx) => {
        if (!(await lockHome(tx, organisationId, homeId)).length) return { ok: false as const, reason: "not_found" as const };
        const [count] = await tx`select count(*)::int as n, coalesce(max(position), -1)::int as last from home_rooms where home_id = ${homeId}`;
        if (count!.n >= HOME_ROOMS_MAX) return { ok: false as const, reason: "limit" as const };
        const [row] = await tx`insert into home_rooms (organisation_id, home_id, name, features, weekly_rent, available, notes, position)
          values (${organisationId}, ${homeId}, ${room.name}, ${room.features ?? []}, ${room.weeklyRent ?? null}, ${room.available ?? true}, ${room.notes ?? null}, ${count!.last + 1}) returning id`;
        await tx`update homes set updated_at = now() where id = ${homeId}`;
        return { ok: true as const, id: row!.id as string };
      }));
    },
    async changeRoom(organisationId: string, homeId: string, roomId: string, change: Partial<RoomInput>) {
      return guard(async () => {
        const columns: Record<string, unknown> = {};
        if (change.name !== undefined) columns.name = change.name;
        if (change.features !== undefined) columns.features = change.features;
        if (change.weeklyRent !== undefined) columns.weekly_rent = change.weeklyRent;
        if (change.available !== undefined) columns.available = change.available;
        if (change.notes !== undefined) columns.notes = change.notes;
        if (!Object.keys(columns).length) return true;
        const updated = await sql`update home_rooms set ${sql(columns)}, updated_at = now() where organisation_id = ${organisationId} and home_id = ${homeId} and id = ${roomId} returning id`;
        if (updated.length) await sql`update homes set updated_at = now() where id = ${homeId}`;
        return updated.length > 0;
      });
    },
    /** A room can only be removed while nobody has ever lived in it: otherwise its history would go with it. */
    async removeRoom(organisationId: string, homeId: string, roomId: string) {
      return guard(() => sql.begin(async (tx) => {
        const [room] = await tx`select id from home_rooms where organisation_id = ${organisationId} and home_id = ${homeId} and id = ${roomId} for update`;
        if (!room) return "not_found" as const;
        if ((await tx`select 1 from home_residencies where room_id = ${roomId} limit 1`).length) return "has_history" as const;
        await tx`delete from home_rooms where id = ${roomId}`;
        await tx`update homes set updated_at = now() where id = ${homeId}`;
        return "removed" as const;
      }));
    },

    // ── Who lives where ──
    async moveIn(organisationId: string, homeId: string, userId: string, input: MoveInInput) {
      return guard(() => sql.begin(async (tx) => {
        if (!(await lockHome(tx, organisationId, homeId)).length) return undefined;
        const [room] = await tx`select id from home_rooms where organisation_id = ${organisationId} and home_id = ${homeId} and id = ${input.roomId}`;
        if (!room) return undefined;
        // Moves are checked across every home, so lock this person's other stays too.
        await tx`select id from home_residencies where organisation_id = ${organisationId} and participant_id = ${input.participantId} for update`;
        await checkClash(tx, organisationId, input.roomId, input);
        const [row] = await tx`insert into home_residencies (organisation_id, home_id, room_id, participant_id, moves_in_on, moves_out_on, notes, created_by)
          values (${organisationId}, ${homeId}, ${input.roomId}, ${input.participantId}, ${input.movesInOn}, ${input.movesOutOn ?? null}, ${input.notes ?? null}, ${userId}) returning id`;
        await tx`update homes set updated_at = now() where id = ${homeId}`;
        return row!.id as string;
      }));
    },
    async changeResidency(organisationId: string, homeId: string, residencyId: string, change: ResidencyChange) {
      return guard(() => sql.begin(async (tx) => {
        if (!(await lockHome(tx, organisationId, homeId)).length) return undefined;
        const [current] = await tx`select id, room_id, participant_id, moves_in_on::text as moves_in_on, moves_out_on::text as moves_out_on from home_residencies
          where organisation_id = ${organisationId} and home_id = ${homeId} and id = ${residencyId} for update`;
        if (!current) return undefined;
        const next = { id: residencyId, participantId: current.participant_id as string, movesInOn: change.movesInOn ?? (current.moves_in_on as string), movesOutOn: change.movesOutOn === undefined ? (current.moves_out_on as string | null) : change.movesOutOn };
        if (next.movesOutOn && next.movesOutOn <= next.movesInOn) throw new ResidencyClash("The move-out date must be after the move-in date.");
        await checkClash(tx, organisationId, current.room_id as string, next);
        const columns: Record<string, unknown> = { moves_in_on: next.movesInOn, moves_out_on: next.movesOutOn };
        if (change.moveOutReason !== undefined) columns.move_out_reason = change.moveOutReason;
        if (change.notes !== undefined) columns.notes = change.notes;
        if (!next.movesOutOn) columns.move_out_reason = null;
        await tx`update home_residencies set ${tx(columns)}, updated_at = now() where id = ${residencyId}`;
        await tx`update homes set updated_at = now() where id = ${homeId}`;
        return { participantId: current.participant_id as string, roomId: current.room_id as string };
      }));
    },
    /** For a stay entered by mistake. A real move-out is recorded with a date instead. */
    async removeResidency(organisationId: string, homeId: string, residencyId: string) {
      return guard(async () => {
        const removed = await sql`delete from home_residencies where organisation_id = ${organisationId} and home_id = ${homeId} and id = ${residencyId} returning participant_id`;
        if (removed.length) await sql`update homes set updated_at = now() where id = ${homeId}`;
        return removed[0] ? (removed[0].participant_id as string) : undefined;
      });
    },

    // ── Notes ──
    async addNote(organisationId: string, homeId: string, author: { id: string; name: string }, note: { category: HomeNoteCategory; body: string }) {
      return guard(async () => {
        const [row] = await sql`insert into home_notes (organisation_id, home_id, category, body, author_user_id, author_name)
          select ${organisationId}, id, ${note.category}, ${note.body}, ${author.id}, ${author.name.slice(0, 160)} from homes where organisation_id = ${organisationId} and id = ${homeId} returning id`;
        return row ? (row.id as string) : undefined;
      });
    },
    async resolveNote(organisationId: string, homeId: string, noteId: string, resolved: boolean) {
      return guard(async () => (await sql`update home_notes set resolved_at = ${resolved ? sql`now()` : null} where organisation_id = ${organisationId} and home_id = ${homeId} and id = ${noteId} returning id`).length > 0);
    },
    async removeNote(organisationId: string, homeId: string, noteId: string, userId: string, admin: boolean) {
      return guard(async () => {
        const [note] = await sql`select author_user_id from home_notes where organisation_id = ${organisationId} and home_id = ${homeId} and id = ${noteId}`;
        if (!note) return "not_found" as const;
        if (!admin && note.author_user_id !== userId) return "forbidden" as const;
        await sql`delete from home_notes where id = ${noteId}`;
        return "removed" as const;
      });
    },

    // ── Documents ──
    async addDocument(organisationId: string, homeId: string, userId: string, file: { name: string; category: HomeDocumentCategory; contentType: string; content: Buffer }) {
      return guard(() => sql.begin(async (tx) => {
        if (!(await lockHome(tx, organisationId, homeId)).length) return { ok: false as const, reason: "not_found" as const };
        const [count] = await tx`select count(*)::int as n from home_documents where home_id = ${homeId}`;
        if (count!.n >= HOME_DOCUMENTS_MAX) return { ok: false as const, reason: "limit" as const };
        const [row] = await tx`insert into home_documents (organisation_id, home_id, name, category, content_type, size_bytes, content, uploaded_by)
          values (${organisationId}, ${homeId}, ${file.name}, ${file.category}, ${file.contentType}, ${file.content.length}, ${file.content}, ${userId})
          returning id, home_id, name, category, content_type, size_bytes, created_at`;
        return { ok: true as const, document: { id: row!.id as string, homeId, name: row!.name as string, category: row!.category as HomeDocumentCategory, contentType: row!.content_type as string, sizeBytes: Number(row!.size_bytes), createdAt: iso(row!.created_at)! } satisfies HomeDocument };
      }));
    },
    async documentContent(organisationId: string, homeId: string, documentId: string) {
      return guard(async () => {
        const [row] = await sql`select id, name, content_type, content from home_documents where organisation_id = ${organisationId} and home_id = ${homeId} and id = ${documentId}`;
        return row ? { id: row.id as string, name: row.name as string, contentType: row.content_type as string, content: row.content as Buffer } : undefined;
      });
    },
    async removeDocument(organisationId: string, homeId: string, documentId: string) {
      return guard(async () => {
        const [row] = await sql`delete from home_documents where organisation_id = ${organisationId} and home_id = ${homeId} and id = ${documentId} returning name`;
        return row ? (row.name as string) : undefined;
      });
    },

    /** For notifications: leases ending soon, and rooms about to empty, in active homes. */
    async attention(organisationId: string) {
      const { items, today } = await store.list(organisationId, "active");
      return {
        today,
        leases: items.filter((home) => home.leaseState === "ending" || home.leaseState === "ended").map((home) => ({ id: home.id, name: home.name, endsOn: home.leaseEndsOn!, ended: home.leaseState === "ended" })),
        vacant: items.reduce((sum, home) => sum + home.vacant, 0),
        movingOut: items.reduce((sum, home) => sum + home.movingOut, 0),
        soonDays: SOON_DAYS,
      };
    },
  };
  return store;
}
export type HomeStore = ReturnType<typeof createHomeStore>;
