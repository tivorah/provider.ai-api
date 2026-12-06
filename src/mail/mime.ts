/**
 * Builds an email in the standard wire format (RFC 5322 with MIME), for services that take a whole message.
 * Every header value passes through `header()`, which removes line breaks: that is what stops a subject or a
 * name from smuggling in extra headers.
 */
import { randomBytes } from "node:crypto";
import type { OutgoingAttachment } from "./types.js";

const header = (value: string) => value.replace(/[\r\n\0]+/g, " ").trim();
const plain = (value: string) => /^[\x20-\x7e]*$/.test(value);
/** A header that may hold non-English letters, written as RFC 2047 encoded words of safe length. */
export function encodeWord(value: string) {
  const clean = header(value);
  if (plain(clean)) return clean;
  const words: string[] = []; let chunk = "";
  for (const character of clean) {
    if (Buffer.byteLength(chunk + character, "utf8") > 39) { words.push(chunk); chunk = ""; }
    chunk += character;
  }
  if (chunk) words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word, "utf8").toString("base64")}?=`).join("\r\n ");
}
const fileName = (name: string) => header(name).replace(/["\\/]/g, "_").slice(0, 180) || "attachment";
const mediaType = (type: string) => (/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(type) ? type.toLowerCase() : "application/octet-stream");
const wrap = (base64: string) => base64.replace(/.{1,76}/g, "$&\r\n").trimEnd();
const boundary = () => `=_provider_${randomBytes(12).toString("hex")}`;
const part = (type: string, body: string) => [`Content-Type: ${type}; charset=UTF-8`, "Content-Transfer-Encoding: base64", "", wrap(Buffer.from(body, "utf8").toString("base64"))].join("\r\n");

export interface MimeMessage { from?: string; to: string[]; cc?: string[]; bcc?: string[]; subject: string; text: string; html: string; attachments?: OutgoingAttachment[]; inReplyTo?: string; references?: string }

export function buildMime(message: MimeMessage): string {
  const alternative = boundary();
  const body = [`Content-Type: multipart/alternative; boundary="${alternative}"`, "", `--${alternative}`, part("text/plain", message.text), `--${alternative}`, part("text/html", message.html), `--${alternative}--`].join("\r\n");
  const files = message.attachments ?? [];
  const mixed = boundary();
  const content = files.length
    ? [`Content-Type: multipart/mixed; boundary="${mixed}"`, "", `--${mixed}`, body, ...files.flatMap((file) => {
        // A name with non-English letters is given twice: a plain fallback, and the real name in the RFC 2231 form.
        const name = fileName(file.name); const ascii = name.replace(/[^\x20-\x7e]/g, "_");
        const disposition = plain(name) ? `filename="${name}"` : `filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
        return [`--${mixed}`, `Content-Type: ${mediaType(file.type)}; name="${ascii}"`, "Content-Transfer-Encoding: base64", `Content-Disposition: attachment; ${disposition}`, "", wrap(file.data.toString("base64"))];
      }), `--${mixed}--`].join("\r\n")
    : body;
  const messageIds = (value?: string) => (value ? (header(value).match(/<[^<>\s]+>/g) ?? []).join(" ") : "");
  const headers = [
    message.from ? `From: ${header(message.from)}` : "",
    `To: ${message.to.map(header).join(", ")}`,
    message.cc?.length ? `Cc: ${message.cc.map(header).join(", ")}` : "",
    message.bcc?.length ? `Bcc: ${message.bcc.map(header).join(", ")}` : "",
    `Subject: ${encodeWord(message.subject)}`,
    messageIds(message.inReplyTo) ? `In-Reply-To: ${messageIds(message.inReplyTo)}` : "",
    messageIds(message.references) ? `References: ${messageIds(message.references)}` : "",
    "MIME-Version: 1.0",
  ].filter(Boolean);
  return `${headers.join("\r\n")}\r\n${content}\r\n`;
}
