/**
 * Zoho Mail.
 *
 * Connect: the person signs in at Zoho and approves access to their mail. Set up once per deployment: add a
 * "Server-based Application" in the Zoho API Console (api-console.zoho.com) with multi-region access switched on,
 * and set ZOHO_MAIL_CLIENT_ID, ZOHO_MAIL_CLIENT_SECRET and ZOHO_MAIL_REDIRECT_URI (…/v1/mail/zoho/callback).
 *
 * Zoho keeps each customer in one region (Australia is zoho.com.au). Zoho says which one when the person comes
 * back from signing in; that answer is only trusted when it is one of Zoho's own addresses.
 */
import { call, decodeEntities, env, json, MailError, PAGE_SIZE, parseAddress, parseAddressList, type AttachmentInfo, type MailFolder, type MailProvider, type MailSession, type MessageDetail, type MessageSummary } from "../types.js";

const SERVICE = "Zoho";
const SCOPE = "ZohoMail.accounts.READ,ZohoMail.folders.READ,ZohoMail.messages.ALL";
/** Zoho's sign-in address in each region, and the mail address that goes with it. */
const REGIONS: Record<string, string> = {
  "https://accounts.zoho.com": "https://mail.zoho.com", "https://accounts.zoho.com.au": "https://mail.zoho.com.au", "https://accounts.zoho.eu": "https://mail.zoho.eu",
  "https://accounts.zoho.in": "https://mail.zoho.in", "https://accounts.zoho.jp": "https://mail.zoho.jp", "https://accounts.zoho.sa": "https://mail.zoho.sa",
  "https://accounts.zoho.ae": "https://mail.zoho.ae", "https://accounts.zohocloud.ca": "https://mail.zohocloud.ca", "https://accounts.zoho.uk": "https://mail.zoho.uk",
};
const defaultAccounts = () => env("ZOHO_MAIL_ACCOUNTS_URL", "https://accounts.zoho.com").replace(/\/$/, "");
/**
 * Where to exchange the code and where the mail lives, for the region Zoho named. Throws unless it is one of Zoho's
 * own addresses (or the one this deployment was configured with), so a made-up return address cannot point us elsewhere.
 */
export function zohoRegion(accountsServer?: string): { accounts: string; mail: string } {
  const accounts = (accountsServer || defaultAccounts()).trim().replace(/\/$/, "");
  const override = env("ZOHO_MAIL_API_URL").replace(/\/$/, "");
  if (accounts === defaultAccounts() && override) return { accounts, mail: override };
  const mail = REGIONS[accounts];
  if (!mail) throw new MailError("REGION_REFUSED", "Zoho sent back a region that is not recognised. Try connecting again.", 409);
  return { accounts, mail };
}
interface Settings { accountId: string; accounts: string; mail: string; folders: Partial<Record<"inbox" | "sent" | "drafts" | "trash", { id: string; name: string }>> }
/** The stored region is checked again each time it is used: it must still be one Zoho runs. */
const settingsOf = (session: MailSession): Settings => {
  const stored = session.settings as Partial<Settings>;
  if (!stored.accountId || !/^\d+$/.test(stored.accountId) || !stored.accounts) throw new MailError("ACCESS_REFUSED", "Zoho needs you to connect this mailbox again.", 409);
  return { accountId: stored.accountId, ...zohoRegion(stored.accounts), folders: stored.folders ?? {} };
};
const headers = (accessToken: string) => ({ authorization: `Zoho-oauthtoken ${accessToken}`, accept: "application/json" });
const base = (settings: Settings) => `${settings.mail}/api/accounts/${settings.accountId}`;
const withBody = (session: MailSession, method: string, body: string): RequestInit => ({ method, headers: { ...headers(session.accessToken), "content-type": "application/json" }, body });

interface TokenReply { access_token?: string; refresh_token?: string; expires_in?: number }
async function token(accounts: string, body: Record<string, string>) {
  const reply = await json<TokenReply>(SERVICE, `${accounts}/oauth/v2/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: new URLSearchParams({ ...body, client_id: env("ZOHO_MAIL_CLIENT_ID"), client_secret: env("ZOHO_MAIL_CLIENT_SECRET") }) });
  if (!reply.access_token) throw new MailError("ACCESS_REFUSED", "Zoho did not grant access. Try connecting again.", 409);
  return { accessToken: reply.access_token, refreshToken: reply.refresh_token, expiresAt: new Date(Date.now() + (reply.expires_in || 3600) * 1000).toISOString() };
}

/** Zoho sends every value as text, with `<` written as `&lt;`. Search replies spell a few fields differently. */
interface ZohoMessage { messageId?: string | number; folderId?: string | number; subject?: string; sender?: string; fromAddress?: string; toAddress?: string; ccAddress?: string; summary?: string; receivedTime?: string | number; receivedtime?: string | number; sentDateInGMT?: string | number; status?: string | number; hasAttachment?: string | number; flagid?: string }
const clean = (value?: string) => { const text = decodeEntities(value ?? "").trim(); return text === "Not Provided" ? "" : text; };
function summary(message: ZohoMessage, fallbackFolder?: string): MessageSummary {
  const from = parseAddress(clean(message.fromAddress)) ?? { address: "" };
  const sender = clean(message.sender);
  const status = String(message.status ?? "").toLowerCase();
  return {
    id: `${message.folderId ?? fallbackFolder ?? ""}:${message.messageId ?? ""}`,
    from: sender && sender.toLowerCase() !== from.address ? { ...from, name: from.name ?? sender } : from,
    to: parseAddressList(clean(message.toAddress)), subject: clean(message.subject), snippet: clean(message.summary),
    date: new Date(Number(message.receivedTime ?? message.receivedtime ?? message.sentDateInGMT) || Date.now()).toISOString(),
    unread: status === "0" || status === "unread", starred: Boolean(message.flagid) && message.flagid !== "flag_not_set",
    hasAttachments: ["1", "true"].includes(String(message.hasAttachment ?? "").toLowerCase()),
  };
}
/** Our ID for a Zoho email is its folder and its own number: Zoho needs both to open it. */
function parts(id: string) {
  const match = id.match(/^(\d{1,24}):(\d{1,24})$/);
  if (!match) throw new MailError("NOT_FOUND", "That email is no longer there. It may have been moved or deleted.", 404);
  return { folderId: match[1]!, messageId: match[2]! };
}
/** Message numbers are too long for JavaScript numbers, so the request is written out by hand with the digits intact. */
const change = (messageId: string, fields: Record<string, string>) => `{${Object.entries(fields).map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(",")},"messageId":[${messageId}]}`;

async function folders(mail: string, accountId: string, accessToken: string): Promise<Settings["folders"]> {
  const reply = await json<{ data?: Array<{ folderId?: string | number; folderName?: string; folderType?: string; path?: string }> }>(SERVICE, `${mail}/api/accounts/${accountId}/folders`, { headers: headers(accessToken) });
  const found: Settings["folders"] = {};
  // Folders people make themselves are also typed "Inbox", so the real ones are picked by their top-level path.
  for (const [key, type] of [["inbox", "Inbox"], ["sent", "Sent"], ["drafts", "Drafts"], ["trash", "Trash"]] as const) {
    const list = (reply.data ?? []).filter((folder) => folder.folderType === type);
    const folder = list.find((item) => item.path === `/${type}`) ?? list.find((item) => item.folderName === type) ?? list[0];
    if (folder?.folderId !== undefined) found[key] = { id: String(folder.folderId), name: folder.folderName ?? type };
  }
  return found;
}

export const zoho: MailProvider = {
  id: "zoho", name: "Zoho", mark: "Z", colour: "#e94b4b", hint: "Zoho Mail and Zoho Workplace",
  // Zoho keeps archived mail in a view this cannot list, so archiving is left to Zoho itself.
  folders: ["inbox", "starred", "sent", "drafts", "trash"],
  configured: () => Boolean(env("ZOHO_MAIL_CLIENT_ID") && env("ZOHO_MAIL_CLIENT_SECRET") && env("ZOHO_MAIL_REDIRECT_URI")),
  authorizeUrl: (state) => `${defaultAccounts()}/oauth/v2/auth?${new URLSearchParams({ response_type: "code", client_id: env("ZOHO_MAIL_CLIENT_ID"), redirect_uri: env("ZOHO_MAIL_REDIRECT_URI"), scope: SCOPE, access_type: "offline", prompt: "consent", state })}`,
  async exchange(code, query) {
    const region = zohoRegion(query["accounts-server"]);
    const granted = await token(region.accounts, { grant_type: "authorization_code", code, redirect_uri: env("ZOHO_MAIL_REDIRECT_URI") });
    const accounts = await json<{ data?: Array<{ accountId?: string | number; primaryEmailAddress?: string; mailboxAddress?: string; incomingUserName?: string; displayName?: string; type?: string }> }>(SERVICE, `${region.mail}/api/accounts`, { headers: headers(granted.accessToken) });
    const account = (accounts.data ?? []).find((item) => item.type === "ZOHO_ACCOUNT") ?? accounts.data?.[0];
    const address = (account?.primaryEmailAddress || account?.mailboxAddress || account?.incomingUserName || "").toLowerCase();
    const accountId = String(account?.accountId ?? "");
    if (!address || !/^\d+$/.test(accountId)) throw new MailError("NO_ACCOUNT", "No Zoho mailbox was found for that sign-in. Check that Zoho Mail is set up for the account.", 409);
    return { ...granted, address, name: account?.displayName, settings: { accountId, accounts: region.accounts, mail: region.mail, folders: await folders(region.mail, accountId, granted.accessToken) } satisfies Settings };
  },
  refresh: (refreshToken, settings) => token(zohoRegion(String((settings as Partial<Settings>).accounts ?? "")).accounts, { grant_type: "refresh_token", refresh_token: refreshToken }),

  async list(session, { folder, query, cursor }) {
    const settings = settingsOf(session);
    const start = cursor && /^\d{1,7}$/.test(cursor) ? Number(cursor) : 1; // Zoho counts from 1
    const params = new URLSearchParams({ start: String(start), limit: String(PAGE_SIZE), includeto: "true" });
    const place = folder === "starred" || folder === "archive" ? undefined : settings.folders[folder];
    const text = query?.replace(/["\\]/g, " ").replace(/::/g, " ").trim();
    let path = "messages/view";
    if (text) { path = "messages/search"; params.set("searchKey", `entire:"${text}"${place ? `::in:${place.name}` : ""}`); }
    else if (folder === "starred") params.set("flaggedMails", "true");
    else if (place) params.set("folderId", place.id);
    else throw new MailError("NO_FOLDER", "That folder could not be found in Zoho. Disconnect the mailbox and connect it again.", 409);
    const reply = await json<{ data?: ZohoMessage[] }>(SERVICE, `${base(settings)}/${path}?${params}`, { headers: headers(session.accessToken) });
    const rows = reply.data ?? [];
    let messages = rows.map((row) => summary(row, place?.id)).filter((message) => /^\d+:\d+$/.test(message.id));
    if (text && folder === "starred") messages = messages.filter((message) => message.starred);
    return { messages, next: rows.length >= PAGE_SIZE ? String(start + rows.length) : undefined };
  },

  async read(session, id): Promise<MessageDetail> {
    const settings = settingsOf(session); const { folderId, messageId } = parts(id);
    const at = `${base(settings)}/folders/${folderId}/messages/${messageId}`;
    const [details, content] = await Promise.all([
      json<{ data?: ZohoMessage }>(SERVICE, `${at}/details`, { headers: headers(session.accessToken) }),
      json<{ data?: { content?: string } }>(SERVICE, `${at}/content`, { headers: headers(session.accessToken) }),
    ]);
    const head = summary({ ...details.data, folderId, messageId });
    let attachments: AttachmentInfo[] = [];
    if (head.hasAttachments) {
      const info = await json<{ data?: { attachments?: Array<{ attachmentId?: string | number; attachmentName?: string; attachmentSize?: string | number }> } }>(SERVICE, `${at}/attachmentinfo`, { headers: headers(session.accessToken) });
      attachments = (info.data?.attachments ?? []).filter((file) => file.attachmentId !== undefined).map((file) => ({ id: String(file.attachmentId), name: clean(file.attachmentName) || "attachment", type: "application/octet-stream", size: Number(file.attachmentSize) || 0 }));
    }
    return { ...head, cc: parseAddressList(clean(details.data?.ccAddress)), html: content.data?.content ?? "", attachments };
  },

  async update(session, id, wanted) {
    const settings = settingsOf(session); const { messageId } = parts(id);
    if (wanted.read !== undefined) await call(SERVICE, `${base(settings)}/updatemessage`, withBody(session, "PUT", change(messageId, { mode: wanted.read ? "markAsRead" : "markAsUnread" })), "none");
    if (wanted.starred !== undefined) await call(SERVICE, `${base(settings)}/updatemessage`, withBody(session, "PUT", change(messageId, { mode: "setFlag", flagid: wanted.starred ? "important" : "flag_not_set" })), "none");
  },

  async move(session, id, to) {
    const settings = settingsOf(session); const { folderId, messageId } = parts(id);
    // Deleting an email in Zoho puts it in Trash; it is only removed for good when asked to "expunge", which this never does.
    if (to === "trash") return void await call(SERVICE, `${base(settings)}/folders/${folderId}/messages/${messageId}`, { method: "DELETE", headers: headers(session.accessToken) }, "none");
    if (to === "inbox" && settings.folders.inbox) return void await call(SERVICE, `${base(settings)}/updatemessage`, withBody(session, "PUT", change(messageId, { mode: "moveMessage", destfolderId: settings.folders.inbox.id })), "none");
    throw new MailError("NOT_OFFERED", "Archiving is not available for Zoho mailboxes here. Archive it in Zoho Mail.", 400);
  },

  async send(session, message) {
    const settings = settingsOf(session);
    // Zoho takes each file first and hands back a ticket for it, then the email names the tickets.
    const attachments = [];
    for (const file of message.attachments) {
      const stored = await json<{ data?: { storeName?: string; attachmentName?: string; attachmentPath?: string } | Array<{ storeName?: string; attachmentName?: string; attachmentPath?: string }> }>(SERVICE, `${base(settings)}/messages/attachments?${new URLSearchParams({ fileName: file.name, isInline: "false" })}`, { method: "POST", headers: { ...headers(session.accessToken), "content-type": "application/octet-stream" }, body: new Uint8Array(file.data) });
      const ticket = Array.isArray(stored.data) ? stored.data[0] : stored.data;
      if (!ticket?.storeName || !ticket.attachmentName || !ticket.attachmentPath) throw new MailError("SERVICE_ERROR", `Zoho could not take the file “${file.name}”. Nothing was sent.`);
      attachments.push({ storeName: ticket.storeName, attachmentName: ticket.attachmentName, attachmentPath: ticket.attachmentPath });
    }
    const body = { fromAddress: session.address, toAddress: message.to.join(","), ...(message.cc.length ? { ccAddress: message.cc.join(",") } : {}), ...(message.bcc.length ? { bccAddress: message.bcc.join(",") } : {}), subject: message.subject, content: message.html, mailFormat: "html", askReceipt: "no", ...(attachments.length ? { attachments } : {}) };
    const reply = message.replyTo ? parts(message.replyTo.id) : undefined;
    await call(SERVICE, reply ? `${base(settings)}/messages/${reply.messageId}` : `${base(settings)}/messages`, withBody(session, "POST", JSON.stringify(reply ? { ...body, action: "reply" } : body)), "none");
  },

  async attachment(session, id, attachmentId) {
    const settings = settingsOf(session); const { folderId, messageId } = parts(id);
    if (!/^\d{1,24}$/.test(attachmentId)) throw new MailError("NOT_FOUND", "That attachment is no longer there.", 404);
    const at = `${base(settings)}/folders/${folderId}/messages/${messageId}`;
    const info = await json<{ data?: { attachments?: Array<{ attachmentId?: string | number; attachmentName?: string }> } }>(SERVICE, `${at}/attachmentinfo`, { headers: headers(session.accessToken) });
    const file = (info.data?.attachments ?? []).find((item) => String(item.attachmentId) === attachmentId);
    if (!file) throw new MailError("NOT_FOUND", "That attachment is no longer there.", 404);
    const bytes = await call(SERVICE, `${at}/attachments/${attachmentId}`, { headers: { ...headers(session.accessToken), accept: "application/octet-stream" } }, "bytes") as Buffer;
    return { name: clean(file.attachmentName) || "attachment", type: "application/octet-stream", bytes };
  },
};
