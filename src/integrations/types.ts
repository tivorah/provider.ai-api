/**
 * The contract every integration follows. One integration = one file in `providers/`, added to `registry.ts`.
 *
 * An integration says three things: how an organisation connects its own account (sign in at the other service,
 * paste a key, or upload a file), what it can bring in, and how to read those records. Everything else —
 * storing the connection, checking for duplicates, creating the records, the history — is shared.
 */
export const importEntities = ["participants", "workers", "shifts", "support_rates", "pay_rates"] as const;
export type ImportEntity = (typeof importEntities)[number];
/** The two kinds that are people. Connected services (Xero, payroll) bring in only these; a spreadsheet can bring in every kind. */
export const peopleEntities = ["participants", "workers"] as const;
export type PeopleEntity = (typeof peopleEntities)[number];
export const isPeople = (entity: ImportEntity): entity is PeopleEntity => entity === "participants" || entity === "workers";

/** One person as the other system describes them, already translated into our field names. Nothing here is trusted yet. */
export interface SourcePerson {
  /** The other system's own identifier for this person. Used so the same person is never brought in twice. */
  externalId: string;
  firstName: string; lastName: string;
  email?: string; phone?: string; dateOfBirth?: string; ndisNumber?: string;
  jobTitle?: string; employmentType?: string;
}

/** What is kept (encrypted) once an organisation has connected its account. */
export interface Credentials {
  accessToken: string; refreshToken?: string;
  /** ISO time the access token stops working. Absent for keys that do not expire. */
  expiresAt?: string;
  /** The organisation's account at the other service (a Xero organisation, a payroll business…). */
  accountId: string; accountName?: string; scopes?: string[];
}
/** A connection that is ready to use: the token is current. */
export interface Session { accessToken: string; accountId: string }

/** The person signs in at the other service and approves access; we never see their password. */
export interface OAuthConnect {
  kind: "oauth";
  /** Whether this deployment has registered an app with the service (client ID and secret). */
  configured(): boolean;
  authorizeUrl(state: string): string;
  exchange(code: string): Promise<Credentials>;
  refresh(refreshToken: string): Promise<Pick<Credentials, "accessToken" | "refreshToken" | "expiresAt">>;
}
export interface KeyField { name: string; label: string; help: string; secret?: boolean; optional?: boolean }
/** The person pastes a key they created in the other service. `verify` proves it works before anything is saved. */
export interface KeyConnect { kind: "key"; fields: KeyField[]; verify(values: Record<string, string>): Promise<Credentials> }
/** No account to connect: the person exports a file from the other system and uploads it. */
export interface FileConnect { kind: "file"; accepts: string[] }

/**
 * A file read against our fields, plus how its columns were matched so the person can correct a wrong guess.
 * `records` holds every row keyed by our field names; `people` is the same rows as people (empty for shifts and rates).
 * `example[i]` marks a row copied unchanged from our template.
 */
export interface FileReading { columns: string[]; fields: Array<{ name: string; label: string; required?: boolean }>; mapping: Record<string, string | null>; people: SourcePerson[]; records: Array<Record<string, string>>; example: boolean[]; rows: number }

export interface Integration {
  id: string; name: string;
  category: "Finance" | "Workforce" | "Files";
  summary: string;
  /** Plain statement of what is read from the other service. Shown before connecting. */
  dataUsed: string;
  /** Short initials and colour for the tile. */
  mark: string; colour: string;
  connect: OAuthConnect | KeyConnect | FileConnect;
  /** What can be brought in, and what the other system calls it ("Contacts", "Employees"). */
  imports: Partial<Record<ImportEntity, { from: string }>>;
  /** Read every record of one kind from the connected account. */
  read?(entity: ImportEntity, session: Session): Promise<SourcePerson[]>;
  /** Read an uploaded file. `mapping` (our field → the file's column) overrides the automatic match. */
  readFile?(entity: ImportEntity, text: string, mapping?: Record<string, string | null>): FileReading;
}

/** A failure the person can act on. `message` is shown to them as written, so it must never contain a token or a raw provider reply. */
export class IntegrationError extends Error {
  constructor(readonly code: string, message: string, readonly status = 502) { super(message); }
}

/** The most people one import will handle. */
export const MAX_IMPORT_PEOPLE = 2000;

/** JSON from another service, with a time limit and errors that say what to do next. */
export async function fetchJson<T>(service: string, url: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try { response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) }); }
  catch { throw new IntegrationError("SERVICE_UNREACHABLE", `${service} did not answer. Try again in a minute.`); }
  if (response.status === 401 || response.status === 403) throw new IntegrationError("ACCESS_REFUSED", `${service} refused access. Reconnect ${service} and try again.`, 409);
  if (response.status === 429) throw new IntegrationError("SERVICE_BUSY", `${service} is limiting requests right now. Try again in a minute.`);
  if (!response.ok) throw new IntegrationError("SERVICE_ERROR", `${service} returned an error (${response.status}).`);
  try { return await response.json() as T; }
  catch { throw new IntegrationError("SERVICE_ERROR", `${service} sent a reply that could not be read.`); }
}

/** "Jordan Lee" → first and last name. A single word becomes the first name. */
export function splitName(full: string): { firstName: string; lastName: string } {
  const words = full.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return { firstName: words[0] ?? "", lastName: "" };
  return { firstName: words.slice(0, -1).join(" "), lastName: words[words.length - 1]! };
}
const clean = (value: unknown) => (typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "") || undefined;
export const text = clean;
