/**
 * Spreadsheet (CSV) import — for any system that can export a list: ShiftCare, Brevity, SupportAbility, Lumary,
 * a payroll package, or a spreadsheet the team kept by hand.
 *
 * Connect: nothing to connect. The person exports a CSV file and uploads it. Brings in: participants, workers,
 * shifts, support rates and pay rates. Columns are matched by their headings (our own template needs no matching);
 * the person can correct any match before importing. The file is read in memory and never stored.
 */
import { createHash } from "node:crypto";
import { readDate, readTable, sheets } from "../sheets.js";
import { isPeople, splitName, type FileReading, type ImportEntity, type Integration, type SourcePerson } from "../types.js";

// The reader lives with the field lists in `sheets.ts`; these are re-exported for callers that know this file.
export { matchColumns, parseCsv, readDate } from "../sheets.js";
export const spreadsheetFields = Object.fromEntries(Object.entries(sheets).map(([entity, sheet]) => [entity, sheet.fields.map((field) => field.name)])) as Record<ImportEntity, string[]>;

export function readSpreadsheet(entity: ImportEntity, text: string, chosen?: Record<string, string | null>): FileReading {
  const table = readTable(entity, text, chosen);
  const people = !isPeople(entity) ? [] : table.records.map((record): SourcePerson => {
    const whole = splitName(record.fullName ?? "");
    const firstName = record.firstName || whole.firstName; const lastName = record.lastName || whole.lastName;
    const email = (record.email ?? "").toLowerCase(); const dateOfBirth = readDate(record.dateOfBirth ?? ""); const ndisNumber = (record.ndisNumber ?? "").replace(/\s+/g, "");
    // Without the other system's own ID, the person's details stand in for one, so the same file can be uploaded twice safely.
    const externalId = record.externalId || createHash("sha256").update([firstName, lastName, dateOfBirth ?? "", email, ndisNumber].join("|").toLowerCase()).digest("hex").slice(0, 24);
    return { externalId, firstName, lastName, email: email || undefined, phone: record.phone || undefined, dateOfBirth, ndisNumber: ndisNumber || undefined, jobTitle: record.jobTitle || undefined, employmentType: record.employmentType || undefined };
  });
  return { ...table, people };
}

export const spreadsheet: Integration = {
  id: "spreadsheet", name: "Spreadsheet (CSV)", category: "Files", mark: "CSV", colour: "#2f8f5b",
  summary: "Moving from another system? Export your clients, staff, roster or rates as a CSV file and bring them in here.",
  dataUsed: "Only the columns you match: names, contact details, date of birth and NDIS number, job title, shift times, or rates. The file itself is not kept.",
  imports: { participants: { from: "Client list" }, workers: { from: "Staff list" }, shifts: { from: "Roster or shift list" }, support_rates: { from: "Price list" }, pay_rates: { from: "Pay rate list" } },
  connect: { kind: "file", accepts: [".csv"] },
  readFile: readSpreadsheet,
};
