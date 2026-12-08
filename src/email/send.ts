/**
 * Email that VivaWorkbench sends itself: alerts from bots, shift offers, reminders.
 *
 * It goes out through Amazon SES when EMAIL_PROVIDER=ses (production: the server's AWS role signs the request, so no
 * key is stored; AWS_REGION picks the SES region), otherwise through Resend (RESEND_API_KEY). Either way EMAIL_FROM
 * must be an address on a domain verified with that service. Until it is all set nothing is sent and callers are
 * told so, so the screens can say "email is not set up" instead of pretending.
 *
 * Emails are kept free of participant names and notes: an inbox is not a safe place for care records. They say
 * what happened in outline and link back into the workspace, where the person signs in to see the detail.
 */
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

const env = (name: string) => process.env[name]?.trim() ?? "";
/** True when email goes through Amazon SES rather than Resend. */
export const onSes = () => env("EMAIL_PROVIDER").toLowerCase() === "ses";
export const emailConfigured = () => Boolean(env("EMAIL_FROM") && (onSes() || env("RESEND_API_KEY")));
/** The web address people are sent back to. */
export const webUrl = (path = "") => `${(env("WEB_APP_URL") || (process.env.WEB_ORIGINS ?? "http://localhost:5173").split(",")[0] || "http://localhost:5173").trim().replace(/\/$/, "")}${path}`;
const resendUrl = () => `${(env("RESEND_API_URL") || "https://api.resend.com").replace(/\/$/, "")}/emails`;

interface Outgoing { from: string; to: string[]; subject: string; text: string; html: string; reply_to?: string }

let ses: SESv2Client | undefined;
/** Hand one message to SES. The SDK retries throttling itself; a failure throws with the error's name only. */
async function deliverSes(body: Outgoing) {
  ses ??= new SESv2Client({ region: env("SES_REGION") || env("AWS_REGION") || "ap-southeast-2", maxAttempts: 3 });
  try {
    await ses.send(new SendEmailCommand({
      FromEmailAddress: body.from,
      Destination: { ToAddresses: body.to },
      ...(body.reply_to ? { ReplyToAddresses: [body.reply_to] } : {}),
      Content: { Simple: { Subject: { Data: body.subject, Charset: "UTF-8" }, Body: { Text: { Data: body.text, Charset: "UTF-8" }, Html: { Data: body.html, Charset: "UTF-8" } } } },
    }), { abortSignal: AbortSignal.timeout(20_000) });
  } catch (error) {
    // SES's error name ("MessageRejected", "AccessDeniedException"…) helps whoever runs the service; it never contains the message.
    throw new Error(`SES refused the email (${(error instanceof Error ? error.name : "unknown").slice(0, 60)})`);
  }
}

/** Hand one message to the configured service. */
const deliver = (body: Outgoing) => (onSes() ? deliverSes(body) : deliverResend(body));

/** Hand one message to Resend. Busy (429) is waited out once; anything else that is not a success throws with the status only. */
async function deliverResend(body: Outgoing) {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(resendUrl(), { method: "POST", headers: { authorization: `Bearer ${env("RESEND_API_KEY")}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) });
    if (response.ok) return;
    if (response.status === 429 && attempt === 0) { await new Promise((resolve) => setTimeout(resolve, Math.min(5, Number(response.headers.get("retry-after")) || 1) * 1000)); continue; }
    // Resend's own short reason ("validation_error", "missing_api_key"…) helps whoever runs the service; it never contains the message.
    const reason = await response.json().then((reply) => String((reply as { name?: string }).name ?? "")).catch(() => "");
    throw new Error(`Resend answered ${response.status}${reason ? ` (${reason.slice(0, 60)})` : ""}`);
  }
}

export interface EmailMessage {
  to: string[];
  subject: string;
  /** A short line shown above everything else, e.g. the bot's name. */
  eyebrow?: string;
  heading: string;
  /** Plain sentences. Each becomes a paragraph. */
  paragraphs: string[];
  /** Short facts shown as a list ("Tue 24 Nov, 9:00 am: offered to Ava"). */
  points?: Array<{ text: string; tone?: "done" | "warning" | "info" }>;
  button?: { label: string; url: string };
  /** Small print under the button. */
  footnote?: string;
  /** Who a reply goes to (an organisation's own address), when it should not come back to the sending address. */
  replyTo?: string;
  /** The organisation the email is about. Shown in the footer. */
  organisation?: string;
  /** True when the reader is outside the organisation (a plan manager, say): the footer then says only who sent it. */
  external?: boolean;
}
export type EmailOutcome = { status: "sent"; count: number } | { status: "failed" | "not_set_up" | "no_recipient"; count: 0 };

const escape = (value: string) => value.replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
/** A header value can never carry a line break (that is how extra headers get smuggled in). */
const oneLine = (value: string) => value.replace(/[\r\n]+/g, " ").trim();
const validAddress = (value: string) => /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(value);
const dot = { done: "#16815e", warning: "#b86e00", info: "#e2560b" } as const;

/** The same message twice: as plain text, and as a simple page that reads well in any mail app, light or dark. */
export function renderEmail(message: EmailMessage) {
  const text = [message.eyebrow, message.heading, "", ...message.paragraphs, ...(message.points?.length ? ["", ...message.points.map((point) => `- ${point.text}`)] : []), ...(message.button ? ["", `${message.button.label}: ${message.button.url}`] : []), ...(message.footnote ? ["", message.footnote] : []), "", `Sent by VivaWorkbench${message.organisation ? ` for ${message.organisation}` : ""}.`].filter((line) => line !== undefined).join("\n");
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escape(message.subject)}</title></head>
<body style="margin:0;padding:0;background:#f3f4f2;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1d211f;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f2;padding:28px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e3e6e3;">
<tr><td style="background:#1f2422;padding:18px 28px;color:#ffffff;font-size:15px;font-weight:700;letter-spacing:-.01em;">Viva<span style="color:#ff8f47;">Workbench</span></td></tr>
<tr><td style="padding:28px 28px 8px;">
${message.eyebrow ? `<p style="margin:0 0 6px;font-size:12px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#c2480a;">${escape(message.eyebrow)}</p>` : ""}
<h1 style="margin:0 0 14px;font-size:22px;line-height:1.3;font-weight:700;color:#1d211f;">${escape(message.heading)}</h1>
${message.paragraphs.map((paragraph) => `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#3a403d;">${escape(paragraph).replace(/\n/g, "<br>")}</p>`).join("\n")}
${message.points?.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 10px;">${message.points.map((point) => `<tr><td width="18" valign="top" style="padding:7px 0;"><span style="display:inline-block;width:8px;height:8px;border-radius:8px;background:${dot[point.tone ?? "info"]};margin-top:6px;"></span></td><td style="padding:5px 0;font-size:14.5px;line-height:1.55;color:#1d211f;">${escape(point.text)}</td></tr>`).join("")}</table>` : ""}
${message.button ? `<p style="margin:18px 0 8px;"><a href="${escape(message.button.url)}" style="display:inline-block;background:#2d3441;color:#ffffff;text-decoration:none;font-size:15px;font-weight:700;padding:12px 22px;border-radius:10px;">${escape(message.button.label)}</a></p>` : ""}
${message.footnote ? `<p style="margin:12px 0 0;font-size:13px;line-height:1.55;color:#6d746f;">${escape(message.footnote)}</p>` : ""}
</td></tr>
<tr><td style="padding:18px 28px 24px;font-size:12px;line-height:1.5;color:#8a908c;border-top:1px solid #eef0ee;">Sent by VivaWorkbench${message.organisation ? ` for ${escape(message.organisation)}` : ""}.${message.external ? "" : " Names and care details are left out of emails on purpose; sign in to see them."}</td></tr>
</table></td></tr></table></body></html>`;
  return { text, html };
}

/** Send one email to each address separately, so no recipient sees another's address. Never throws. */
export async function sendEmail(message: EmailMessage, log?: { error(details: object, text: string): void }): Promise<EmailOutcome> {
  const recipients = [...new Set(message.to.map((address) => address.trim().toLowerCase()).filter(validAddress))];
  if (!recipients.length) return { status: "no_recipient", count: 0 };
  if (!emailConfigured()) return { status: "not_set_up", count: 0 };
  const { text, html } = renderEmail(message);
  let sent = 0;
  for (const to of recipients) {
    try {
      await deliver({ from: env("EMAIL_FROM"), to: [to], subject: oneLine(message.subject).slice(0, 200), text, html, ...(message.replyTo && validAddress(message.replyTo) ? { reply_to: message.replyTo } : {}) });
      sent += 1;
    } catch (error) {
      // The reason only: never the address or the message.
      log?.error({ reason: error instanceof Error ? error.message.slice(0, 200) : "unknown" }, "email could not be sent");
    }
  }
  return sent ? { status: "sent", count: sent } : { status: "failed", count: 0 };
}

/**
 * A personal email to one person outside the organisation (a reply to an enquiry), sent as plain words rather than a
 * VivaWorkbench notice. The From name is the organisation's; replies go to its own address. Never throws.
 */
export async function sendDirectEmail(input: { to: string; subject: string; text: string; fromName: string; replyTo?: string }, log?: { error(details: object, text: string): void }): Promise<{ ok: true } | { ok: false; reason: "not_set_up" | "no_recipient" | "failed" }> {
  const to = input.to.trim().toLowerCase();
  if (!validAddress(to)) return { ok: false, reason: "no_recipient" };
  if (!emailConfigured()) return { ok: false, reason: "not_set_up" };
  const address = /<([^>]+)>/.exec(env("EMAIL_FROM"))?.[1] ?? env("EMAIL_FROM");
  const name = oneLine(input.fromName).replace(/["<>]/g, "").slice(0, 80);
  const html = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#1d211f">${escape(input.text).replace(/\r?\n/g, "<br>")}</div>`;
  try {
    await deliver({ from: name ? `${name} <${address}>` : address, to: [to], subject: oneLine(input.subject).slice(0, 200), text: input.text, html, ...(input.replyTo && validAddress(input.replyTo) ? { reply_to: input.replyTo } : {}) });
    return { ok: true };
  } catch (error) {
    log?.error({ reason: error instanceof Error ? error.message.slice(0, 200) : "unknown" }, "direct email could not be sent");
    return { ok: false, reason: "failed" };
  }
}
