/**
 * Bringing people in from another system: decide what is new, what is already here and what cannot come across,
 * then create the chosen records. Shared by every integration.
 */
import { z } from "zod";
import type { Repository } from "../repositories/repository.js";
import type { ExistingParticipant, IntegrationStore } from "./store.js";
import type { PeopleEntity as ImportEntity, SourcePerson } from "./types.js";

/**
 * new: can be brought in (ticked to begin with). possible: someone with the same name is already here — the person decides.
 * exists: already here. imported: brought in from this source before. incomplete: missing something we cannot do without.
 */
export type RowState = "new" | "possible" | "update" | "exists" | "imported" | "incomplete";
export const rowStates: RowState[] = ["new", "possible", "update", "exists", "imported", "incomplete"];
export interface PreviewRow extends SourcePerson { state: RowState; reason?: string; note?: string }
/**
 * A row that is not a person (a shift, a rate): a title and a few cells to show, and what can happen to it.
 * update: already here with different values — changed only if the person ticks it.
 */
export interface SheetRow { externalId: string; state: RowState; reason?: string; note?: string; title: string; cells: string[] }
/** The reason given to a row left in the file from our template. */
export const EXAMPLE_ROW = "Example row from our template. Replace it with your own.";
export interface Existing { participants: ExistingParticipant[]; workerEmails: string[]; linked: string[] }
export interface ImportResult { added: number; skipped: number; failed: number }

const email = z.string().trim().toLowerCase().email().max(254);
const cut = (value: string | undefined, max: number) => value?.trim().slice(0, max) || undefined;
const same = (a?: string, b?: string) => Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());
const business = /\b(pty|ltd|limited|inc|incorporated|trust|trustee|services|group|management|council|department|ndia|agency|association|foundation|company|holdings|partners|solutions|clinic|centre|center)\b|&/i;
const employmentTypes: Array<[RegExp, string]> = [[/casual/i, "Casual"], [/part/i, "Permanent part-time"], [/full/i, "Full-time"], [/contract/i, "Contractor"]];
/** The words the People screen uses; anything unrecognised is left for a person to confirm rather than guessed. */
export const employmentType = (value?: string) => employmentTypes.find(([pattern]) => pattern.test(value ?? ""))?.[1] ?? "To be confirmed";

/** Tidy one person and decide what can happen to them. Pure: no database, no network. */
export function classify(entity: ImportEntity, people: SourcePerson[], existing: Existing): PreviewRow[] {
  const linked = new Set(existing.linked); const workerEmails = new Set(existing.workerEmails); const seen = new Set<string>();
  return people.map((source): PreviewRow => {
    const notes: string[] = [];
    const person: SourcePerson = { externalId: source.externalId.trim().slice(0, 200), firstName: cut(source.firstName, 80) ?? "", lastName: cut(source.lastName, 80) ?? "", phone: cut(source.phone, 30), jobTitle: cut(source.jobTitle, 120), employmentType: source.employmentType };
    const address = email.safeParse(source.email ?? "");
    if (address.success) person.email = address.data; else if (source.email) notes.push("Email left out: not a valid address");
    if (entity === "participants") {
      if (source.ndisNumber) { if (/^\d{9}$/.test(source.ndisNumber)) person.ndisNumber = source.ndisNumber; else notes.push("NDIS number left out: it should be 9 digits"); }
      if (source.dateOfBirth && z.iso.date().safeParse(source.dateOfBirth).success) person.dateOfBirth = source.dateOfBirth;
    }
    const row = (state: RowState, reason?: string): PreviewRow => ({ ...person, state, reason, note: notes.join(". ") || undefined });
    if (!person.externalId) return row("incomplete", "No ID in the source");
    if (!person.firstName || !person.lastName) return row("incomplete", "Needs a first and last name");
    if (entity === "workers" && !person.email) return row("incomplete", source.email ? "Email address is not valid" : "Needs an email address");
    const identity = entity === "workers" ? person.email! : [person.firstName, person.lastName, person.dateOfBirth ?? "", person.ndisNumber ?? person.email ?? ""].join("|").toLowerCase();
    if (seen.has(`id:${person.externalId}`) || seen.has(identity)) return row("exists", "Listed more than once in this source");
    seen.add(`id:${person.externalId}`); seen.add(identity);
    if (linked.has(person.externalId)) return row("imported", "Brought in earlier");
    if (entity === "workers") return workerEmails.has(person.email!) ? row("exists", "Already on your team") : row("new");
    if (person.ndisNumber && existing.participants.some((known) => known.ndisNumber === person.ndisNumber)) return row("exists", "This NDIS number is already here");
    const namesakes = existing.participants.filter((known) => same(known.firstName, person.firstName) && same(known.lastName, person.lastName));
    if (namesakes.some((known) => (known.dateOfBirth && known.dateOfBirth === person.dateOfBirth) || same(known.email, person.email))) return row("exists", "Already a participant");
    if (namesakes.length) return row("possible", "Someone with this name is already here");
    // Accounting contact lists mix clients with plan managers and suppliers; those are offered but not ticked.
    return business.test(`${person.firstName} ${person.lastName}`) ? row("possible", "Looks like a business, not a person") : row("new");
  });
}

export async function loadExisting(store: IntegrationStore, organisationId: string, provider: string, entity: ImportEntity): Promise<Existing> {
  const [participants, workerEmails, linked] = await Promise.all([
    entity === "participants" ? store.participants(organisationId) : [], entity === "workers" ? store.workerEmails(organisationId) : [], store.linked(organisationId, provider, entity),
  ]);
  return { participants, workerEmails, linked };
}

/** Create the chosen people. Only rows that are still new (or a possible match the person chose) are touched. */
export async function importPeople(deps: { repository: Repository; store: IntegrationStore }, organisationId: string, provider: string, entity: ImportEntity, rows: PreviewRow[], chosen: Set<string>): Promise<ImportResult> {
  const result: ImportResult = { added: 0, skipped: 0, failed: 0 };
  const wanted = rows.filter((row) => chosen.has(row.externalId) && (row.state === "new" || row.state === "possible"));
  const create = async (row: PreviewRow) => {
    try {
      const created = entity === "participants"
        ? await deps.repository.createParticipant(organisationId, { firstName: row.firstName, lastName: row.lastName, dateOfBirth: row.dateOfBirth, ndisNumber: row.ndisNumber, email: row.email, phone: row.phone, status: "active", communicationPreferences: {}, criticalAlerts: [] })
        : await deps.repository.createEmployee(organisationId, { firstName: row.firstName, lastName: row.lastName, email: row.email!, phone: row.phone, jobTitle: row.jobTitle ?? "To be confirmed", employmentType: employmentType(row.employmentType), status: "active" });
      // Nothing created means someone added the same person a moment ago.
      if (!created) { result.skipped += 1; return; }
      await deps.store.link(organisationId, provider, entity, row.externalId, created.id);
      result.added += 1;
    } catch { result.failed += 1; }
  };
  // A few at a time: quick on a hosted database without flooding it.
  for (let start = 0; start < wanted.length; start += 6) await Promise.all(wanted.slice(start, start + 6).map(create));
  return result;
}
