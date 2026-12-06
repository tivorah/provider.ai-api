/**
 * The contract every email service follows. One service = one file in `providers/`, added to `registry.ts`.
 *
 * A mailbox belongs to one person. They sign in at their mail service and approve access; after that every list,
 * read and send is a live request to that service on their behalf. Nothing an email says is stored, logged or
 * audited here: only the connection (with its tokens encrypted) is kept.
 */
import { IntegrationError } from "../integrations/types.js";

export { IntegrationError as MailError };
export const mailFolders = ["inbox", "starred", "sent", "drafts", "archive", "trash"] as const;
export type MailFolder = (typeof mailFolders)[number];
export const PAGE_SIZE = 25;
/** The most that can be attached to one outgoing email, across all files. */
export const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;
export const MAX_ATTACHMENTS = 5;

export interface MailAddress { name?: string; address: string }
export interface MessageSummary { id: string; from: MailAddress; to: MailAddress[]; subject: string; snippet: string; date: string; unread: boolean; starred: boolean; hasAttachments?: boolean }
export interface AttachmentInfo { id: string; name: string; type: string; size: number }
export interface MessageDetail extends MessageSummary {
  cc: MailAddress[]; html?: string; text?: string; attachments: AttachmentInfo[];
  /** What the service needs to thread a reply. Never sent to the browser. */
  thread?: { threadId?: string; messageId?: string; references?: string };
}
export interface OutgoingAttachment { name: string; type: string; data: Buffer }
export interface Outgoing {
  to: string[]; cc: string[]; bcc: string[]; subject: string;
  /** The same message twice: plain words, and a simple page. Both already include any quoted original. */
  text: string; html: string;
  attachments: OutgoingAttachment[];
  /** The email being answered, when this is a reply, so it lands in the same conversation. */
  replyTo?: MessageDetail;
}
/** What signing in at the mail service gives back. */
export interface MailGrant { accessToken: string; refreshToken?: string; expiresAt: string; address: string; name?: string; settings?: Record<string, unknown> }
/** A mailbox that is ready to use: the token is current. */
export interface MailSession { accessToken: string; address: string; name: string; settings: Record<string, unknown> }

export interface MailProvider {
  id: string; name: string;
  /** Short initials and colour for the tile, and one line about who uses it. */
  mark: string; colour: string; hint: string;
  /** The folders this service can list. A folder left out is not shown for its mailboxes. */
  folders: readonly MailFolder[];
  /** Whether this deployment has registered an app with the service (client ID, secret and return address). */
  configured(): boolean;
  authorizeUrl(state: string): string;
  /** `query` is everything the service put on the return address; some services say there which region to use. */
  exchange(code: string, query: Record<string, string>): Promise<MailGrant>;
  refresh(refreshToken: string, settings: Record<string, unknown>): Promise<Pick<MailGrant, "accessToken" | "refreshToken" | "expiresAt">>;
  list(session: MailSession, options: { folder: MailFolder; query?: string; cursor?: string }): Promise<{ messages: MessageSummary[]; next?: string }>;
  read(session: MailSession, id: string): Promise<MessageDetail>;
  update(session: MailSession, id: string, change: { read?: boolean; starred?: boolean }): Promise<void>;
  move(session: MailSession, id: string, to: "inbox" | "archive" | "trash"): Promise<void>;
  send(session: MailSession, message: Outgoing): Promise<void>;
  attachment(session: MailSession, messageId: string, attachmentId: string): Promise<{ name: string; type: string; bytes: Buffer }>;
}

export const env = (name: string, fallback = "") => process.env[name]?.trim() || fallback;

/**
 * One request to a mail service, with a time limit and failures a person can act on. `message` on the error is
 * shown as written, so it never contains a token or the service's raw reply.
 */
export async function call(service: string, url: string, init: RequestInit = {}, expect: "json" | "bytes" | "none" = "json"): Promise<unknown> {
  let response: Response;
  try { response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000), redirect: "error" }); }
  catch { throw new IntegrationError("SERVICE_UNREACHABLE", `${service} did not answer. Try again in a minute.`); }
  if (response.status === 401) throw new IntegrationError("ACCESS_REFUSED", `${service} needs you to connect this mailbox again.`, 409);
  if (response.status === 403) throw new IntegrationError("NOT_ALLOWED", `${service} did not allow that. Your mail administrator may have limited what apps can do.`, 409);
  if (response.status === 404) throw new IntegrationError("NOT_FOUND", "That email is no longer there. It may have been moved or deleted.", 404);
  if (response.status === 429) throw new IntegrationError("SERVICE_BUSY", `${service} is limiting requests right now. Try again in a minute.`);
  // The service understood and said no (a withdrawn permission, a bad request): trying again will not help.
  if (response.status >= 400 && response.status < 500) throw new IntegrationError("REQUEST_REFUSED", `${service} did not accept that (${response.status}). Try again, and reconnect the mailbox if it keeps happening.`);
  if (!response.ok) throw new IntegrationError("SERVICE_ERROR", `${service} returned an error (${response.status}).`);
  if (expect === "none") { await response.arrayBuffer().catch(() => undefined); return undefined; }
  if (expect === "bytes") return Buffer.from(await response.arrayBuffer());
  const body = await response.text();
  if (!body) return {};
  try { return JSON.parse(body); }
  catch { throw new IntegrationError("SERVICE_ERROR", `${service} sent a reply that could not be read.`); }
}
export const json = <T>(service: string, url: string, init?: RequestInit) => call(service, url, init, "json") as Promise<T>;

/** Run `work` over `items`, a few at a time, keeping the order. */
export async function inBatches<T, R>(items: T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += size) results.push(...await Promise.all(items.slice(start, start + size).map(work)));
  return results;
}

const addressPattern = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
export const isAddress = (value: string) => value.length <= 254 && addressPattern.test(value);
/** `"Jordan Lee" <jordan@example.com>` → name and address. Anything that is not an address is dropped. */
export function parseAddress(value: string): MailAddress | undefined {
  const text = value.trim();
  const angled = text.match(/^(.*)<([^<>]+)>\s*$/);
  const address = (angled ? angled[2]! : text).trim().toLowerCase();
  if (!isAddress(address)) return undefined;
  const name = angled ? angled[1]!.trim().replace(/^"(.*)"$/, "$1").replace(/\\(.)/g, "$1").trim() : "";
  return name && name.toLowerCase() !== address ? { name, address } : { address };
}
/** A header full of addresses. Commas inside quoted names do not split. */
export function parseAddressList(value: string | undefined): MailAddress[] {
  if (!value) return [];
  const parts: string[] = []; let current = ""; let quoted = false; let angled = false;
  for (const character of value) {
    if (character === '"' && !angled) quoted = !quoted;
    else if (character === "<" && !quoted) angled = true;
    else if (character === ">" && !quoted) angled = false;
    if ((character === "," || character === ";") && !quoted && !angled) { parts.push(current); current = ""; } else current += character;
  }
  parts.push(current);
  return parts.map(parseAddress).filter((item): item is MailAddress => Boolean(item));
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** `&lt;` and friends back into characters. */
export const decodeEntities = (value: string) => value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
  if (code[0] === "#") { const point = code[1]!.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10); return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole; }
  return entities[code.toLowerCase()] ?? whole;
});
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
/** The words of an HTML email, for quoting it in a reply. Scripts, styles and tags are dropped. */
export function htmlToText(html: string) {
  return decodeEntities(html.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>(?!\n)/gi, "\n").replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, "\n").replace(/<[^>]+>/g, ""))
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]{2,}/g, " ").trim();
}
