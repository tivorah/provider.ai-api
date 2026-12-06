/**
 * Microsoft (Outlook.com and Microsoft 365 mail), through Microsoft Graph.
 *
 * Connect: the person signs in at Microsoft and approves access to their mail. Set up once per deployment:
 * register an app in Microsoft Entra (accounts in any organisation and personal accounts), add a client secret and
 * the return address, and set MICROSOFT_MAIL_CLIENT_ID, MICROSOFT_MAIL_CLIENT_SECRET and
 * MICROSOFT_MAIL_REDIRECT_URI (…/v1/mail/microsoft/callback).
 */
import { call, env, json, MailError, PAGE_SIZE, type AttachmentInfo, type MailAddress, type MailFolder, type MailProvider, type MailSession, type MessageDetail, type MessageSummary, type Outgoing } from "../types.js";

const SERVICE = "Microsoft";
const login = () => `${env("MICROSOFT_MAIL_LOGIN_URL", "https://login.microsoftonline.com")}/${env("MICROSOFT_MAIL_TENANT", "common")}/oauth2/v2.0`;
const graph = () => `${env("MICROSOFT_MAIL_API_URL", "https://graph.microsoft.com")}/v1.0`;
const SCOPE = "offline_access User.Read Mail.ReadWrite Mail.Send";
// Immutable IDs: an email keeps its ID when it is moved to another folder, so an open email still answers after archiving.
const headers = (session: MailSession) => ({ authorization: `Bearer ${session.accessToken}`, accept: "application/json", prefer: 'IdType="ImmutableId"' });
const send = (session: MailSession, method: string, body?: unknown): RequestInit => ({ method, headers: { ...headers(session), ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });

interface TokenReply { access_token?: string; refresh_token?: string; expires_in?: number }
async function token(body: Record<string, string>) {
  const reply = await json<TokenReply>(SERVICE, `${login()}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams({ ...body, client_id: env("MICROSOFT_MAIL_CLIENT_ID"), client_secret: env("MICROSOFT_MAIL_CLIENT_SECRET"), scope: SCOPE }) });
  if (!reply.access_token) throw new MailError("ACCESS_REFUSED", "Microsoft did not grant access. Try connecting again.", 409);
  return { accessToken: reply.access_token, refreshToken: reply.refresh_token, expiresAt: new Date(Date.now() + (reply.expires_in || 3600) * 1000).toISOString() };
}

interface Recipient { emailAddress?: { name?: string; address?: string } }
interface GraphMessage { id: string; subject?: string; from?: Recipient; toRecipients?: Recipient[]; ccRecipients?: Recipient[]; receivedDateTime?: string; sentDateTime?: string; isRead?: boolean; flag?: { flagStatus?: string }; bodyPreview?: string; hasAttachments?: boolean; body?: { contentType?: string; content?: string }; internetMessageId?: string }
const person = (recipient?: Recipient): MailAddress | undefined => {
  const address = recipient?.emailAddress?.address?.trim().toLowerCase();
  if (!address) return undefined;
  const name = recipient?.emailAddress?.name?.trim();
  return name && name.toLowerCase() !== address ? { name, address } : { address };
};
const people = (list?: Recipient[]) => (list ?? []).map(person).filter((item): item is MailAddress => Boolean(item));
const summary = (message: GraphMessage): MessageSummary => ({
  id: message.id, from: person(message.from) ?? { address: "" }, to: people(message.toRecipients), subject: message.subject ?? "", snippet: message.bodyPreview ?? "",
  date: new Date(message.receivedDateTime ?? message.sentDateTime ?? Date.now()).toISOString(), unread: message.isRead === false, starred: message.flag?.flagStatus === "flagged", hasAttachments: Boolean(message.hasAttachments),
});
const folderName: Partial<Record<MailFolder, string>> = { inbox: "inbox", sent: "sentitems", drafts: "drafts", archive: "archive", trash: "deleteditems" };
const SELECT = "id,subject,from,toRecipients,receivedDateTime,sentDateTime,isRead,flag,bodyPreview,hasAttachments";
// Graph IDs are URL-safe base64. Anything else is not an ID this service gave out.
const idPattern = /^[A-Za-z0-9_\-=]{1,1024}$/;
const checked = (id: string) => { if (!idPattern.test(id)) throw new MailError("NOT_FOUND", "That email is no longer there. It may have been moved or deleted.", 404); return encodeURIComponent(id); };
const recipients = (addresses: string[]) => addresses.map((address) => ({ emailAddress: { address } }));
const fileAttachments = (message: Outgoing) => message.attachments.map((file) => ({ "@odata.type": "#microsoft.graph.fileAttachment", name: file.name, contentType: file.type || "application/octet-stream", contentBytes: file.data.toString("base64") }));

export const microsoft: MailProvider = {
  id: "microsoft", name: "Microsoft", mark: "M", colour: "#1473e6", hint: "Outlook and Microsoft 365",
  folders: ["inbox", "starred", "sent", "drafts", "archive", "trash"],
  configured: () => Boolean(env("MICROSOFT_MAIL_CLIENT_ID") && env("MICROSOFT_MAIL_CLIENT_SECRET") && env("MICROSOFT_MAIL_REDIRECT_URI")),
  authorizeUrl: (state) => `${login()}/authorize?${new URLSearchParams({ response_type: "code", response_mode: "query", client_id: env("MICROSOFT_MAIL_CLIENT_ID"), redirect_uri: env("MICROSOFT_MAIL_REDIRECT_URI"), scope: SCOPE, prompt: "select_account", state })}`,
  async exchange(code) {
    const granted = await token({ grant_type: "authorization_code", code, redirect_uri: env("MICROSOFT_MAIL_REDIRECT_URI") });
    const me = await json<{ mail?: string; userPrincipalName?: string; displayName?: string }>(SERVICE, `${graph()}/me?$select=mail,userPrincipalName,displayName`, { headers: { authorization: `Bearer ${granted.accessToken}`, accept: "application/json" } });
    const address = (me.mail || me.userPrincipalName || "").toLowerCase();
    if (!address) throw new MailError("NO_ACCOUNT", "Microsoft did not say which mailbox was approved. Try connecting again.", 409);
    return { ...granted, address, name: me.displayName };
  },
  refresh: (refreshToken) => token({ grant_type: "refresh_token", refresh_token: refreshToken }),

  async list(session, { folder, query, cursor }) {
    let url: string;
    if (cursor) {
      // The cursor is the address Microsoft gave for the next page. It came back through the browser, so it is only
      // followed when it still points at Microsoft's own mail service.
      let next: URL | undefined;
      try { next = new URL(cursor); } catch { next = undefined; }
      // Checked after the address has been tidied by the parser, so "../" tricks are already resolved.
      if (!next || !next.href.startsWith(`${graph()}/`) || !next.pathname.endsWith("/messages") || next.username || next.password) throw new MailError("BAD_PAGE", "That page could not be loaded. Refresh and try again.", 400);
      url = next.toString();
    } else {
      const params = new URLSearchParams({ $top: String(PAGE_SIZE), $select: SELECT });
      const text = query?.replace(/["\\]/g, " ").trim();
      // A search comes back in date order by itself, and cannot be combined with sorting or filtering.
      if (text) params.set("$search", `"${text}"`);
      else if (folder === "starred") params.set("$filter", "flag/flagStatus eq 'flagged'");
      else params.set("$orderby", "receivedDateTime desc");
      url = `${graph()}/me${folder === "starred" ? "" : `/mailFolders/${folderName[folder]}`}/messages?${params}`;
    }
    const page = await json<{ value?: GraphMessage[]; "@odata.nextLink"?: string }>(SERVICE, url, { headers: headers(session) });
    let messages = (page.value ?? []).map(summary);
    if (folder === "starred") messages = messages.filter((message) => message.starred).sort((a, b) => b.date.localeCompare(a.date));
    return { messages, next: page["@odata.nextLink"] };
  },

  async read(session, id): Promise<MessageDetail> {
    const message = await json<GraphMessage>(SERVICE, `${graph()}/me/messages/${checked(id)}?$select=${SELECT},ccRecipients,body,internetMessageId`, { headers: headers(session) });
    let attachments: AttachmentInfo[] = [];
    if (message.hasAttachments) {
      const list = await json<{ value?: Array<{ id: string; name?: string; contentType?: string; size?: number; isInline?: boolean }> }>(SERVICE, `${graph()}/me/messages/${checked(id)}/attachments?$select=id,name,contentType,size,isInline`, { headers: headers(session) });
      attachments = (list.value ?? []).filter((file) => !file.isInline).map((file) => ({ id: file.id, name: file.name ?? "attachment", type: file.contentType ?? "application/octet-stream", size: file.size ?? 0 }));
    }
    const isHtml = (message.body?.contentType ?? "").toLowerCase() === "html";
    return { ...summary(message), cc: people(message.ccRecipients), html: isHtml ? message.body?.content : undefined, text: isHtml ? undefined : message.body?.content, attachments };
  },

  async update(session, id, change) {
    const body = { ...(change.read === undefined ? {} : { isRead: change.read }), ...(change.starred === undefined ? {} : { flag: { flagStatus: change.starred ? "flagged" : "notFlagged" } }) };
    if (Object.keys(body).length) await call(SERVICE, `${graph()}/me/messages/${checked(id)}`, send(session, "PATCH", body), "none");
  },

  async move(session, id, to) {
    await call(SERVICE, `${graph()}/me/messages/${checked(id)}/move`, send(session, "POST", { destinationId: to === "trash" ? "deleteditems" : to }), "none");
  },

  async send(session, message) {
    const content = { subject: message.subject, body: { contentType: "HTML", content: message.html }, toRecipients: recipients(message.to), ccRecipients: recipients(message.cc), bccRecipients: recipients(message.bcc) };
    if (!message.replyTo) return void await call(SERVICE, `${graph()}/me/sendMail`, send(session, "POST", { message: { ...content, attachments: fileAttachments(message) }, saveToSentItems: true }), "none");
    // A reply is made as a draft inside the same conversation, filled in, then sent. That is the route Microsoft documents for replies with attachments.
    const draft = await json<{ id?: string }>(SERVICE, `${graph()}/me/messages/${checked(message.replyTo.id)}/createReply`, send(session, "POST", {}));
    if (!draft.id) throw new MailError("SERVICE_ERROR", "Microsoft could not start the reply. Try again.");
    const draftId = encodeURIComponent(draft.id);
    try {
      await call(SERVICE, `${graph()}/me/messages/${draftId}`, send(session, "PATCH", content), "none");
      for (const file of fileAttachments(message)) await call(SERVICE, `${graph()}/me/messages/${draftId}/attachments`, send(session, "POST", file), "none");
      await call(SERVICE, `${graph()}/me/messages/${draftId}/send`, send(session, "POST"), "none");
    } catch (error) {
      // Do not leave a half-written draft behind in their Drafts folder.
      await call(SERVICE, `${graph()}/me/messages/${draftId}`, send(session, "DELETE"), "none").catch(() => undefined);
      throw error;
    }
  },

  async attachment(session, messageId, attachmentId) {
    const file = await json<{ name?: string; contentType?: string; contentBytes?: string }>(SERVICE, `${graph()}/me/messages/${checked(messageId)}/attachments/${checked(attachmentId)}`, { headers: headers(session) });
    if (file.contentBytes === undefined) throw new MailError("NOT_DOWNLOADABLE", "That attachment is a linked item, not a file, so it cannot be downloaded here. Open it in Outlook.", 409);
    return { name: file.name ?? "attachment", type: file.contentType ?? "application/octet-stream", bytes: Buffer.from(file.contentBytes, "base64") };
  },
};
