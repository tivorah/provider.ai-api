/**
 * Google (Gmail and Google Workspace mail).
 *
 * Connect: the person signs in at Google and approves access to their mail. Set up once per deployment: create an
 * OAuth client in Google Cloud Console with the Gmail API switched on, and set GOOGLE_MAIL_CLIENT_ID,
 * GOOGLE_MAIL_CLIENT_SECRET and GOOGLE_MAIL_REDIRECT_URI (…/v1/mail/google/callback).
 *
 * Google classes mail access as a restricted permission: until the app passes Google's verification it only works
 * for up to 100 named test users, and their sign-in lapses every 7 days.
 */
import { buildMime } from "../mime.js";
import { call, env, inBatches, json, MailError, PAGE_SIZE, parseAddress, parseAddressList, type AttachmentInfo, type MailFolder, type MailProvider, type MailSession, type MessageDetail, type MessageSummary } from "../types.js";

const SERVICE = "Google";
const auth = () => env("GOOGLE_MAIL_AUTH_URL", "https://accounts.google.com/o/oauth2/v2/auth");
const tokenUrl = () => env("GOOGLE_MAIL_TOKEN_URL", "https://oauth2.googleapis.com/token");
const api = () => `${env("GOOGLE_MAIL_API_URL", "https://gmail.googleapis.com")}/gmail/v1/users/me`;
// Read, send, label, archive and bin. It does not allow deleting for good.
const SCOPE = "https://www.googleapis.com/auth/gmail.modify";
const bearer = (session: MailSession) => ({ authorization: `Bearer ${session.accessToken}`, accept: "application/json" });
const post = (session: MailSession, body: unknown): RequestInit => ({ method: "POST", headers: { ...bearer(session), "content-type": "application/json" }, body: JSON.stringify(body) });

interface TokenReply { access_token?: string; refresh_token?: string; expires_in?: number }
async function token(body: Record<string, string>) {
  const reply = await json<TokenReply>(SERVICE, tokenUrl(), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams({ ...body, client_id: env("GOOGLE_MAIL_CLIENT_ID"), client_secret: env("GOOGLE_MAIL_CLIENT_SECRET") }) });
  if (!reply.access_token) throw new MailError("ACCESS_REFUSED", "Google did not grant access. Try connecting again.", 409);
  return { accessToken: reply.access_token, refreshToken: reply.refresh_token, expiresAt: new Date(Date.now() + (reply.expires_in || 3600) * 1000).toISOString() };
}

interface Part { partId?: string; mimeType?: string; filename?: string; headers?: Array<{ name: string; value: string }>; body?: { attachmentId?: string; size?: number; data?: string }; parts?: Part[] }
interface GmailMessage { id: string; threadId?: string; labelIds?: string[]; snippet?: string; internalDate?: string; payload?: Part }
const headerOf = (message: GmailMessage, name: string) => message.payload?.headers?.find((item) => item.name.toLowerCase() === name.toLowerCase())?.value ?? "";
const decode = (data?: string) => (data ? Buffer.from(data, "base64url").toString("utf8") : "");
/** Gmail sends the snippet with `&amp;` style escapes. */
const snippet = (value?: string) => (value ?? "").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const walk = (part: Part | undefined, visit: (part: Part) => void) => { if (!part) return; visit(part); for (const child of part.parts ?? []) walk(child, visit); };

function summary(message: GmailMessage): MessageSummary {
  const labels = message.labelIds ?? [];
  return {
    id: message.id, from: parseAddress(headerOf(message, "From")) ?? { address: "" }, to: parseAddressList(headerOf(message, "To")), subject: headerOf(message, "Subject"), snippet: snippet(message.snippet),
    date: new Date(Number(message.internalDate) || Date.parse(headerOf(message, "Date")) || Date.now()).toISOString(), unread: labels.includes("UNREAD"), starred: labels.includes("STARRED"),
  };
}
const labelFor: Partial<Record<MailFolder, string>> = { inbox: "INBOX", sent: "SENT", drafts: "DRAFT", trash: "TRASH", starred: "STARRED" };
const idPattern = /^[A-Za-z0-9_-]{1,64}$/;
const checked = (id: string) => { if (!idPattern.test(id)) throw new MailError("NOT_FOUND", "That email is no longer there. It may have been moved or deleted.", 404); return id; };

export const google: MailProvider = {
  id: "google", name: "Google", mark: "G", colour: "#4285f4", hint: "Gmail and Google Workspace",
  folders: ["inbox", "starred", "sent", "drafts", "archive", "trash"],
  configured: () => Boolean(env("GOOGLE_MAIL_CLIENT_ID") && env("GOOGLE_MAIL_CLIENT_SECRET") && env("GOOGLE_MAIL_REDIRECT_URI")),
  // "offline" and "consent" together are what make Google hand back a token that keeps the mailbox connected.
  authorizeUrl: (state) => `${auth()}?${new URLSearchParams({ response_type: "code", client_id: env("GOOGLE_MAIL_CLIENT_ID"), redirect_uri: env("GOOGLE_MAIL_REDIRECT_URI"), scope: SCOPE, access_type: "offline", prompt: "consent", state })}`,
  async exchange(code) {
    const granted = await token({ grant_type: "authorization_code", code, redirect_uri: env("GOOGLE_MAIL_REDIRECT_URI") });
    const profile = await json<{ emailAddress?: string }>(SERVICE, `${api()}/profile`, { headers: { authorization: `Bearer ${granted.accessToken}`, accept: "application/json" } });
    if (!profile.emailAddress) throw new MailError("NO_ACCOUNT", "Google did not say which mailbox was approved. Try connecting again.", 409);
    return { ...granted, address: profile.emailAddress.toLowerCase() };
  },
  refresh: (refreshToken) => token({ grant_type: "refresh_token", refresh_token: refreshToken }),

  async list(session, { folder, query, cursor }) {
    const params = new URLSearchParams({ maxResults: String(PAGE_SIZE) });
    const label = labelFor[folder];
    if (label) params.append("labelIds", label);
    // Gmail has no archive folder: archived mail is everything that is not in another place.
    const search = [folder === "archive" ? "-in:inbox -in:sent -in:drafts -in:chats" : "", query ?? ""].filter(Boolean).join(" ");
    if (search) params.set("q", search);
    if (cursor) params.set("pageToken", cursor);
    const page = await json<{ messages?: Array<{ id: string }>; nextPageToken?: string }>(SERVICE, `${api()}/messages?${params}`, { headers: bearer(session) });
    const fields = "format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date";
    const messages = await inBatches(page.messages ?? [], 8, (item) => json<GmailMessage>(SERVICE, `${api()}/messages/${encodeURIComponent(item.id)}?${fields}`, { headers: bearer(session) }));
    return { messages: messages.map(summary), next: page.nextPageToken };
  },

  async read(session, id): Promise<MessageDetail> {
    const message = await json<GmailMessage>(SERVICE, `${api()}/messages/${checked(id)}?format=full`, { headers: bearer(session) });
    let html: string | undefined; let text: string | undefined; const attachments: AttachmentInfo[] = [];
    walk(message.payload, (part) => {
      if (part.filename) { if (part.partId) attachments.push({ id: part.partId, name: part.filename, type: part.mimeType ?? "application/octet-stream", size: part.body?.size ?? 0 }); return; }
      if (part.mimeType === "text/html" && html === undefined) html = decode(part.body?.data);
      if (part.mimeType === "text/plain" && text === undefined) text = decode(part.body?.data);
    });
    return { ...summary(message), cc: parseAddressList(headerOf(message, "Cc")), html, text, attachments, hasAttachments: attachments.length > 0,
      thread: { threadId: message.threadId, messageId: headerOf(message, "Message-ID"), references: headerOf(message, "References") } };
  },

  async update(session, id, change) {
    const add: string[] = []; const remove: string[] = [];
    if (change.read !== undefined) (change.read ? remove : add).push("UNREAD");
    if (change.starred !== undefined) (change.starred ? add : remove).push("STARRED");
    if (add.length || remove.length) await call(SERVICE, `${api()}/messages/${checked(id)}/modify`, post(session, { addLabelIds: add, removeLabelIds: remove }), "none");
  },

  async move(session, id, to) {
    if (to === "trash") return void await call(SERVICE, `${api()}/messages/${checked(id)}/trash`, { method: "POST", headers: bearer(session) }, "none");
    if (to === "archive") return void await call(SERVICE, `${api()}/messages/${checked(id)}/modify`, post(session, { addLabelIds: [], removeLabelIds: ["INBOX"] }), "none");
    // Back to the inbox, from the bin or from the archive.
    await call(SERVICE, `${api()}/messages/${checked(id)}/untrash`, { method: "POST", headers: bearer(session) }, "none");
    await call(SERVICE, `${api()}/messages/${id}/modify`, post(session, { addLabelIds: ["INBOX"], removeLabelIds: [] }), "none");
  },

  async send(session, message) {
    const references = [message.replyTo?.thread?.references, message.replyTo?.thread?.messageId].filter(Boolean).join(" ");
    const raw = buildMime({ to: message.to, cc: message.cc, bcc: message.bcc, subject: message.subject, text: message.text, html: message.html, attachments: message.attachments, inReplyTo: message.replyTo?.thread?.messageId, references });
    await call(SERVICE, `${api()}/messages/send`, post(session, { raw: Buffer.from(raw, "utf8").toString("base64url"), ...(message.replyTo?.thread?.threadId ? { threadId: message.replyTo.thread.threadId } : {}) }), "none");
  },

  async attachment(session, messageId, attachmentId) {
    // Gmail's own attachment IDs change between requests, so a file is addressed by its place in the message and looked up afresh.
    const message = await json<GmailMessage>(SERVICE, `${api()}/messages/${checked(messageId)}?format=full`, { headers: bearer(session) });
    let found: Part | undefined;
    walk(message.payload, (part) => { if (part.filename && part.partId === attachmentId) found = part; });
    const part = found as Part | undefined;
    if (!part) throw new MailError("NOT_FOUND", "That attachment is no longer there.", 404);
    const data = part.body?.attachmentId
      ? (await json<{ data?: string }>(SERVICE, `${api()}/messages/${messageId}/attachments/${encodeURIComponent(part.body.attachmentId)}`, { headers: bearer(session) })).data
      : part.body?.data;
    return { name: part.filename!, type: part.mimeType ?? "application/octet-stream", bytes: Buffer.from(data ?? "", "base64url") };
  },
};
