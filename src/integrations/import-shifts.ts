/**
 * Bringing a roster in from a spreadsheet: work out who each row is for and when, what is already on the roster and
 * what would clash, then create the chosen shifts as drafts. Nothing here decides anything a coordinator could not:
 * a worker who is already busy is never double-booked, the shift just comes in without them.
 */
import { createHash } from "node:crypto";
import type { Repository } from "../repositories/repository.js";
import { EXAMPLE_ROW, type ImportResult, type SheetRow } from "./importer.js";
import { readDate } from "./sheets.js";
import type { RosterParticipant, RosterShift, RosterWorker } from "./store.js";

/** What will be created for a row. Kept on the server; the screen only sees the title and cells. */
interface ShiftPlan { participantId: string; employeeId?: string; startsAt: string; endsAt: string; location: string; notes: string }
export interface ShiftRow extends SheetRow { plan?: ShiftPlan }
export interface RosterContext { timeZone: string; participants: RosterParticipant[]; workers: RosterWorker[]; shifts: RosterShift[]; now?: Date }

const DAY = 86_400_000;
const lower = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();

/** "9:00 am", "09:00", "9am", "0900", "17.30", "9:00:00" → minutes after midnight. */
export function readTime(value: string): number | undefined {
  const raw = value.trim().toLowerCase().replace(/\./g, (dot, index: number, whole: string) => (/\d/.test(whole[index + 1] ?? "") && /\d/.test(whole[index - 1] ?? "") ? ":" : ""));
  const match = /^(\d{1,2})(?::?(\d{2}))?(?::\d{2})?\s*(am|pm)?$/.exec(raw);
  if (!match) return undefined;
  let hour = Number(match[1]); const minute = Number(match[2] ?? 0);
  if (match[3]) { if (hour < 1 || hour > 12) return undefined; hour = (hour % 12) + (match[3] === "pm" ? 12 : 0); }
  return hour > 23 || minute > 59 ? undefined : hour * 60 + minute;
}

/** A wall-clock time in a time zone → the instant it happens. */
export function zonedToUtc(date: string, minutes: number, timeZone: string): Date {
  const [year, month, dayOfMonth] = date.split("-").map(Number) as [number, number, number];
  const wall = Date.UTC(year, month - 1, dayOfMonth, 0, minutes);
  const parts = new Intl.DateTimeFormat("en-AU", { timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });
  const offset = (instant: number) => { const p = Object.fromEntries(parts.formatToParts(new Date(instant)).map((part) => [part.type, Number(part.value)])); return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!) - instant; };
  const first = wall - offset(wall);
  return new Date(wall - offset(first));
}

/** Some systems put the date and time in one cell ("24/11/2026 9:00 am", "2026-11-24T09:00"). */
function split(cell: string): { date?: string; time?: number } {
  const raw = cell.trim();
  const whole = readTime(raw);
  if (whole !== undefined) return { time: whole };
  const cut = raw.search(/[ T](?=\d{1,2}(?::|\.)?\d{0,2}(?::\d{2})?\s*(?:am|pm)?$)/i);
  if (cut < 0) return { date: readDate(raw, true) };
  return { date: readDate(raw.slice(0, cut), true), time: readTime(raw.slice(cut + 1)) };
}

/** Decide what can happen to each row of a shift file. Pure: no database, no network. */
export function classifyShifts(records: Array<Record<string, string>>, example: boolean[], context: RosterContext): ShiftRow[] {
  const now = (context.now ?? new Date()).getTime();
  const dayLabel = new Intl.DateTimeFormat("en-AU", { timeZone: context.timeZone, weekday: "short", day: "numeric", month: "short", year: "numeric" });
  const timeLabel = new Intl.DateTimeFormat("en-AU", { timeZone: context.timeZone, hour: "numeric", minute: "2-digit" });
  const byNdis = new Map(context.participants.filter((person) => person.ndisNumber).map((person) => [person.ndisNumber!, person]));
  const named = <T extends { firstName: string; lastName: string; preferredName?: string }>(people: T[], name: string) => people.filter((person) => [`${person.firstName} ${person.lastName}`, ...(person.preferredName ? [`${person.preferredName} ${person.lastName}`] : [])].some((full) => lower(full) === lower(name)));
  const byEmail = new Map(context.workers.map((worker) => [worker.email, worker]));
  // What each worker is already doing, including shifts accepted earlier in this same file.
  const busy = context.shifts.filter((shift) => shift.employeeId).map((shift) => ({ employeeId: shift.employeeId!, from: Date.parse(shift.startsAt), to: Date.parse(shift.endsAt) }));
  const onRoster = new Set(context.shifts.map((shift) => `${shift.participantId}|${Date.parse(shift.startsAt)}`));
  const seen = new Set<string>();

  return records.map((record, index): ShiftRow => {
    const name = record.participant ?? ""; const ndis = (record.ndisNumber ?? "").replace(/\s+/g, "");
    const externalId = createHash("sha256").update([lower(name), ndis, record.date, record.start, record.end, lower(record.worker ?? ""), lower(record.workerEmail ?? ""), index].join("|")).digest("hex").slice(0, 24);
    const start = split(record.start ?? ""); const end = split(record.end ?? "");
    const date = readDate(record.date ?? "", true) ?? start.date;
    // Until the row is understood it is shown as written in the file.
    const row = (state: ShiftRow["state"], reason?: string): ShiftRow => ({ externalId, state, reason, title: name || ndis || "No participant", cells: [record.date ?? "", [record.start, record.end].filter(Boolean).join(" – "), record.worker || record.workerEmail || "No worker", record.location ?? ""] });
    if (example[index]) return row("incomplete", EXAMPLE_ROW);

    // Who it is for.
    let participant: RosterParticipant | undefined;
    if (ndis && byNdis.has(ndis)) participant = byNdis.get(ndis);
    else if (name) {
      const matches = named(context.participants, name);
      if (matches.length > 1) return row("incomplete", `More than one participant is called ${name}. Add their NDIS number to the file.`);
      participant = matches[0];
    }
    if (!participant) return row("incomplete", name || ndis ? `No participant ${name ? `called ${name}` : `with NDIS number ${ndis}`} here. Add them first.` : "Needs a participant");

    // When.
    if (!date) return row("incomplete", record.date ? "The date could not be read. Use day/month/year." : "Needs a date");
    if (start.time === undefined || end.time === undefined) return row("incomplete", "Needs a start and end time, like 9:00 am");
    const startsAt = zonedToUtc(date, start.time, context.timeZone);
    // An end earlier than the start means the shift runs past midnight.
    const overnight = end.time <= start.time;
    const endDate = end.date && end.date !== date ? end.date : overnight ? new Date(Date.parse(`${date}T00:00:00Z`) + DAY).toISOString().slice(0, 10) : date;
    const endsAt = zonedToUtc(endDate, end.time, context.timeZone);
    const length = endsAt.getTime() - startsAt.getTime();
    if (length <= 0 || length > DAY) return row("incomplete", "The end time must be after the start, and within 24 hours");
    if (Math.abs(startsAt.getTime() - now) > 400 * DAY) return row("incomplete", "That date is more than a year away");
    const cells = [dayLabel.format(startsAt), `${timeLabel.format(startsAt)} – ${timeLabel.format(endsAt)}`];
    const title = `${participant.firstName} ${participant.lastName}`;
    const notes: string[] = overnight && !(end.date && end.date !== date) ? ["Ends the next day"] : [];

    // Who is doing it (optional).
    let worker: RosterWorker | undefined; let unassigned: string | undefined;
    const workerEmail = lower(record.workerEmail ?? ""); const workerName = record.worker ?? "";
    if (workerEmail && byEmail.has(workerEmail)) worker = byEmail.get(workerEmail);
    else if (workerName) {
      const matches = named(context.workers, workerName);
      if (matches.length === 1) worker = matches[0];
      else unassigned = matches.length ? `More than one team member is called ${workerName}. Add their email to the file.` : `No team member called ${workerName} here.`;
    } else if (workerEmail) unassigned = "No team member with that email here.";
    const shown = worker ? `${worker.firstName} ${worker.lastName}` : "No worker";
    const built = (state: ShiftRow["state"], reason?: string, assign = true): ShiftRow => ({
      externalId, state, reason, title, note: notes.join(". ") || undefined, cells: [...cells, assign ? shown : "No worker", record.location ?? ""],
      plan: { participantId: participant.id, employeeId: assign ? worker?.id : undefined, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), location: (record.location ?? "").slice(0, 200), notes: (record.notes ?? "").slice(0, 1000) },
    });

    const key = `${participant.id}|${startsAt.getTime()}`;
    if (onRoster.has(key)) return built("exists", "Already on the roster");
    if (seen.has(key)) return built("exists", "Listed more than once in this file");
    seen.add(key);
    if (unassigned) return built("possible", `${unassigned} It will come in with no worker.`, false);
    if (worker && busy.some((item) => item.employeeId === worker.id && item.from < endsAt.getTime() && startsAt.getTime() < item.to)) return built("possible", `${shown} already has a shift then. It will come in with no worker.`, false);
    if (worker) busy.push({ employeeId: worker.id, from: startsAt.getTime(), to: endsAt.getTime() });
    return built("new");
  });
}

/** Create the chosen shifts as drafts, one at a time so the order in the file is the order on the roster. */
export async function importShifts(repository: Repository, organisationId: string, actorUserId: string, rows: ShiftRow[], chosen: Set<string>): Promise<ImportResult> {
  const result: ImportResult = { added: 0, skipped: 0, failed: 0 };
  for (const row of rows) {
    if (!chosen.has(row.externalId) || !row.plan || (row.state !== "new" && row.state !== "possible")) continue;
    try {
      const created = await repository.createShift(organisationId, actorUserId, { ...row.plan, status: "draft" });
      if (created) result.added += 1; else result.skipped += 1;
    } catch { result.failed += 1; }
  }
  return result;
}
