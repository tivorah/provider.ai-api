/**
 * Our own file format for everything that can be brought in from a spreadsheet, and the reader for it.
 *
 * Each kind of record has one list of fields. The template people download, the automatic column matching and the
 * importer all read that same list, so a file made from our template always comes in with nothing to match by hand.
 */
import { IntegrationError, MAX_IMPORT_PEOPLE, type ImportEntity } from "./types.js";

export interface SheetField {
  name: string;
  /** What the matching screen calls the field. */
  label: string;
  /** The column heading in our template. Fields without one are still understood (e.g. a single "Name" column) but are not in the template. */
  heading?: string;
  /** Headings other systems use for the same thing (lower case, punctuation removed). */
  aliases: string[];
  required?: boolean;
  /** Short guidance shown beside the template ("9 digits", "day/month/year"). */
  hint?: string;
  /** The two example rows in the template: obviously made up, and recognised and left out if uploaded unchanged. */
  examples?: [string, string];
}
export interface Sheet { title: string; fields: SheetField[]; note: string }

const id = (examples: [string, string]): SheetField => ({ name: "externalId", label: "ID in the other system", heading: "ID", aliases: ["id", "client id", "participant id", "employee id", "staff id", "worker id", "reference", "external id", "client number", "employee number", "staff number"], hint: "Their ID in your old system, if it has one", examples });
const firstName = (example: string): SheetField => ({ name: "firstName", label: "First name", heading: "First name", aliases: ["first name", "firstname", "given name", "given names", "first"], required: true, examples: ["Example", example] });
const lastName: SheetField = { name: "lastName", label: "Last name", heading: "Last name", aliases: ["last name", "lastname", "surname", "family name", "last"], required: true, examples: ["Person-One", "Person-Two"] };
const fullName: SheetField = { name: "fullName", label: "Full name (when it is one column)", aliases: ["name", "full name", "client name", "participant name", "client", "participant", "employee name", "staff name", "worker name", "employee", "display name"] };
const email = (required: boolean): SheetField => ({ name: "email", label: "Email", heading: "Email", aliases: ["email", "email address", "e mail", "work email", "personal email", "primary email"], required, examples: ["example.one@example.com", "example.two@example.com"] });
const phone: SheetField = { name: "phone", label: "Phone", heading: "Phone", aliases: ["mobile", "mobile phone", "mobile number", "phone", "phone number", "contact number", "telephone"], examples: ["0400 000 001", "0400 000 002"] };
const day = "Dates are day/month/year, for example 24/11/2026.";
const remove = "Delete the two example rows before you upload.";

export const sheets: Record<ImportEntity, Sheet> = {
  participants: {
    title: "Participants",
    note: `Required: First name and Last name. ${day} An NDIS number is 9 digits. ${remove}`,
    fields: [firstName("Example"), lastName, fullName,
      { name: "ndisNumber", label: "NDIS number", heading: "NDIS number", aliases: ["ndis number", "ndis no", "ndis", "ndis id", "ndis participant number", "participant number"], hint: "9 digits", examples: ["430000001", "430000002"] },
      { name: "dateOfBirth", label: "Date of birth", heading: "Date of birth", aliases: ["date of birth", "dob", "birth date", "birthdate", "birthday"], hint: "day/month/year", examples: ["01/02/1990", "15/08/1975"] },
      email(false), phone, id(["EX-1", "EX-2"])],
  },
  workers: {
    title: "Team members",
    note: `Required: First name, Last name and Email. Employment type is Casual, Part-time, Full-time or Contractor. ${remove}`,
    fields: [firstName("Example"), lastName, fullName, email(true), phone,
      { name: "jobTitle", label: "Job title", heading: "Job title", aliases: ["job title", "position", "role", "position title"], examples: ["Support worker", "Team leader"] },
      { name: "employmentType", label: "Employment type", heading: "Employment type", aliases: ["employment type", "employment basis", "employment status", "work type", "basis"], hint: "Casual, Part-time, Full-time or Contractor", examples: ["Casual", "Part-time"] },
      id(["EX-1", "EX-2"])],
  },
  shifts: {
    title: "Shifts",
    note: `Required: Participant (or their NDIS number), Date, Start time and End time. ${day} Times can be written 9:00 am or 09:00, in your organisation's own time zone. ${remove}`,
    fields: [
      { name: "participant", label: "Participant", heading: "Participant", aliases: ["participant", "participant name", "client", "client name", "customer", "customer name"], required: true, hint: "Their full name, exactly as it is here", examples: ["Example Person-One", "Example Person-Two"] },
      { name: "ndisNumber", label: "NDIS number", heading: "NDIS number", aliases: ["ndis number", "ndis no", "ndis", "ndis id", "participant number"], hint: "Use this when two participants share a name", examples: ["430000001", "430000002"] },
      { name: "date", label: "Date", heading: "Date", aliases: ["date", "shift date", "start date", "service date", "day"], required: true, hint: "day/month/year", examples: ["24/11/2026", "25/11/2026"] },
      { name: "start", label: "Start time", heading: "Start time", aliases: ["start time", "start", "starts", "from", "time in", "begin", "shift start"], required: true, hint: "9:00 am or 09:00", examples: ["9:00 am", "13:30"] },
      { name: "end", label: "End time", heading: "End time", aliases: ["end time", "end", "finish", "finish time", "ends", "to", "time out", "shift end"], required: true, hint: "1:00 pm or 13:00", examples: ["1:00 pm", "17:30"] },
      { name: "worker", label: "Worker", heading: "Worker", aliases: ["worker", "worker name", "staff", "staff name", "employee", "employee name", "support worker", "carer", "assigned to"], hint: "Leave empty for an open shift", examples: ["Example Worker-One", ""] },
      { name: "workerEmail", label: "Worker email", heading: "Worker email", aliases: ["worker email", "staff email", "employee email", "email", "email address"], hint: "The surest way to name the worker", examples: ["example.worker@example.com", ""] },
      { name: "location", label: "Location", heading: "Location", aliases: ["location", "address", "venue", "where", "place", "suburb"], examples: ["1 Example Street", "Community centre"] },
      { name: "notes", label: "Notes", heading: "Notes", aliases: ["notes", "note", "comments", "comment", "description", "details", "task", "instructions"], examples: ["Example shift", ""] },
    ],
  },
  support_rates: {
    title: "Support rates",
    note: `Required: Name and Rate. Unit is hour, each or km (hour if left empty). GST free is yes or no (yes if left empty). ${remove}`,
    fields: [
      { name: "name", label: "Name", heading: "Name", aliases: ["name", "support item", "support item name", "item name", "description", "item", "service", "support"], required: true, examples: ["Example support (weekday)", "Example travel"] },
      { name: "code", label: "Support item number", heading: "Support item number", aliases: ["support item number", "item number", "code", "ndis code", "support code", "line item", "support item no"], examples: ["EX_0001", "EX_0002"] },
      { name: "unit", label: "Unit", heading: "Unit", aliases: ["unit", "uom", "unit of measure", "per"], hint: "hour, each or km", examples: ["hour", "km"] },
      { name: "rate", label: "Rate", heading: "Rate", aliases: ["rate", "price", "amount", "unit price", "hourly rate", "price limit", "charge"], required: true, hint: "In dollars, for example 65.47", examples: ["65.47", "0.99"] },
      { name: "gstFree", label: "GST free", heading: "GST free", aliases: ["gst free", "gst", "tax free", "gst exempt"], hint: "yes or no", examples: ["yes", "yes"] },
    ],
  },
  pay_rates: {
    title: "Pay rates",
    note: `Required: Worker email and Hourly rate. The worker must already be on your team. ${remove}`,
    fields: [
      { name: "email", label: "Worker email", heading: "Worker email", aliases: ["worker email", "email", "email address", "staff email", "employee email", "work email"], required: true, examples: ["example.one@example.com", "example.two@example.com"] },
      { name: "hourlyRate", label: "Hourly rate", heading: "Hourly rate", aliases: ["hourly rate", "rate", "pay rate", "base rate", "hourly", "ordinary rate", "rate per hour"], required: true, hint: "In dollars, for example 34.50", examples: ["34.50", "41.20"] },
      { name: "classification", label: "Classification", heading: "Classification", aliases: ["classification", "level", "award level", "award classification", "grade", "pay level"], examples: ["Example level 2.1", "Example level 3.1"] },
    ],
  },
};

const plain = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const quote = (cell: string) => (/[",\r\n]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell);

const everyAlias = new Set(Object.values(sheets).flatMap((sheet) => sheet.fields.flatMap((field) => [...(field.heading ? [plain(field.heading)] : []), ...field.aliases])));
/** Whether a heading is one we or another system would use for any of our fields. */
export const knownHeading = (heading: string) => everyAlias.has(plain(heading));

/** The template for one kind of record: our headings and two made-up rows, plus the guidance shown beside the download. */
export function templateFor(entity: ImportEntity) {
  const sheet = sheets[entity];
  const fields = sheet.fields.filter((field) => field.heading);
  const lines = [fields.map((field) => field.heading!), ...[0, 1].map((row) => fields.map((field) => field.examples?.[row] ?? ""))];
  return {
    filename: `provider-ai-${entity.replace(/_/g, "-")}-template.csv`,
    csv: `${lines.map((line) => line.map(quote).join(",")).join("\r\n")}\r\n`,
    note: sheet.note,
    columns: fields.map((field) => ({ heading: field.heading!, required: Boolean(field.required), hint: field.hint })),
  };
}

/** Rows of cells from CSV text: quoted cells, doubled quotes, line breaks inside quotes, and comma, semicolon or tab separators. */
export function parseCsv(input: string): string[][] {
  const source = input.replace(/^﻿/, "");
  const firstLine = source.slice(0, source.search(/\r?\n/) < 0 ? source.length : source.search(/\r?\n/));
  const count = (mark: string) => firstLine.split(mark).length - 1;
  const separator = [",", ";", "\t"].sort((a, b) => count(b) - count(a))[0]!;
  const rows: string[][] = []; let row: string[] = []; let cell = ""; let quoted = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (quoted) {
      if (char === '"' && source[index + 1] === '"') { cell += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"' && cell === "") quoted = true;
    else if (char === separator) { row.push(cell); cell = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && source[index + 1] === "\n") index += 1;
      row.push(cell); cell = "";
      if (row.some((value) => value.trim())) rows.push(row);
      row = [];
      if (rows.length > MAX_IMPORT_PEOPLE + 1) break;
    } else cell += char;
  }
  row.push(cell);
  if (row.some((value) => value.trim())) rows.push(row);
  return rows;
}

/** Match each of our fields to one column: our own heading or a known one first, then a heading that contains the words. */
export function matchColumns(columns: string[], fields: SheetField[]): Record<string, string | null> {
  const taken = new Set<string>(); const mapping: Record<string, string | null> = {};
  const known = (field: SheetField) => [...(field.heading ? [plain(field.heading)] : []), ...field.aliases];
  for (const exact of [true, false]) for (const field of fields) {
    if (mapping[field.name]) continue;
    const column = columns.find((heading) => !taken.has(heading) && known(field).some((alias) => (exact ? plain(heading) === alias : alias.length > 3 && plain(heading).includes(alias))));
    mapping[field.name] = column ?? null;
    if (column) taken.add(column);
  }
  return mapping;
}

const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/**
 * A date as written in Australia (day first) → YYYY-MM-DD. Returns undefined for anything that is not a real date.
 * A date of birth cannot be in the future; a shift can, so callers reading shifts pass `future`.
 */
export function readDate(value: string, future = false): string | undefined {
  const raw = value.trim(); let year: number; let month: number; let dayOfMonth: number;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(raw); const numeric = /^(\d{1,2})[/.\-](\d{1,2})[/.\-](\d{2}|\d{4})$/.exec(raw); const worded = /^(?:[A-Za-z]{3,9},?\s+)?(\d{1,2})[ \-]([A-Za-z]{3})[A-Za-z]*[ \-,]+(\d{4})$/.exec(raw);
  if (iso) [year, month, dayOfMonth] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else if (numeric) { dayOfMonth = Number(numeric[1]); month = Number(numeric[2]); year = Number(numeric[3]); if (numeric[3]!.length === 2) year += !future && year > new Date().getFullYear() % 100 ? 1900 : 2000; }
  else if (worded) { dayOfMonth = Number(worded[1]); month = months.indexOf(worded[2]!.toLowerCase()) + 1; year = Number(worded[3]); }
  else return undefined;
  const date = new Date(Date.UTC(year, month - 1, dayOfMonth));
  if (month < 1 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== dayOfMonth || year < 1900 || (!future && date.getTime() > Date.now())) return undefined;
  return date.toISOString().slice(0, 10);
}

/** A spreadsheet read as plain records keyed by our field names. `example[i]` marks a row copied unchanged from our template. */
export interface TableReading { columns: string[]; fields: Array<{ name: string; label: string; required?: boolean }>; mapping: Record<string, string | null>; records: Array<Record<string, string>>; example: boolean[]; rows: number }

export function readTable(entity: ImportEntity, text: string, chosen?: Record<string, string | null>): TableReading {
  const rows = parseCsv(text);
  const header = (rows[0] ?? []).map((heading) => heading.trim());
  const columns = header.filter(Boolean);
  if (rows.length < 2 || !columns.length) throw new IntegrationError("FILE_EMPTY", "That file has no rows to import. Export it again as CSV with a heading row.", 400);
  if (rows.length - 1 > MAX_IMPORT_PEOPLE) throw new IntegrationError("FILE_TOO_LONG", `That file has more than ${MAX_IMPORT_PEOPLE} rows. Split it into smaller files.`, 400);
  const fields = sheets[entity].fields;
  const mapping = matchColumns(columns, fields);
  // The person's corrections win, as long as they name a real column.
  for (const field of fields) if (chosen && field.name in chosen) mapping[field.name] = chosen[field.name] && columns.includes(chosen[field.name]!) ? chosen[field.name]! : null;
  const records = rows.slice(1).map((row) => Object.fromEntries(fields.map((field) => [field.name, mapping[field.name] ? (row[header.indexOf(mapping[field.name]!)] ?? "").trim() : ""])));
  const templated = fields.filter((field) => field.examples && mapping[field.name]);
  const example = records.map((record) => templated.length >= 2 && [0, 1].some((index) => templated.every((field) => record[field.name] === field.examples![index])));
  return { columns, fields: fields.map(({ name, label, required }) => ({ name, label, required })), mapping, records, example, rows: rows.length - 1 };
}
