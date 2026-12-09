/**
 * Error alerts: when something breaks in production, someone hears about it before a customer does.
 *
 * Every error the API logs (level "error" and above), and every crash the web or phone app reports, is counted here.
 * Repeats of the same problem are grouped, and a digest goes by email (Amazon SES, so it stays in Australia) to the
 * addresses in OPS_ALERT_EMAIL: the first a minute after a quiet spell, then at most one every ten minutes while
 * problems keep coming. With OPS_ALERT_EMAIL unset nothing is sent.
 *
 * What goes in the email is the error's own message and where it happened, never request bodies. Text from the apps is
 * scrubbed of anything that looks like an email address or a long number first.
 */
import { sendEmail } from "../email/send.js";

export type AlertSource = "api" | "web" | "mobile";
interface Group { source: AlertSource; message: string; where?: string; detail?: string; count: number; first: number; last: number }

const BATCH_MS = 60_000;
const SPACING_MS = 10 * 60_000;
const MAX_GROUPS = 200;
/** Our own email failing must not set off another alert about itself. */
const IGNORED = [/email could not be sent/i, /error alert digest/i];

const recipients = () => (process.env.OPS_ALERT_EMAIL ?? "").split(",").map((value) => value.trim()).filter(Boolean);
/** Emails and long numbers (NDIS numbers, phone numbers, ids) out of text that came from a browser or phone. */
export const scrub = (text: string, max = 300) => text.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]").replace(/\+?\d[\d\s-]{6,}\d/g, "[number]").slice(0, max);
/** Same problem, same group: digits and ids are ignored when matching. */
const keyOf = (source: AlertSource, message: string, where?: string) => `${source}|${where ?? ""}|${message.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, "#").replace(/\d+/g, "#").slice(0, 160)}`;

const groups = new Map<string, Group>();
let timer: NodeJS.Timeout | undefined;
let lastSent = 0;

export function recordAlert(input: { source: AlertSource; message: string; where?: string; detail?: string }) {
  if (!recipients().length || IGNORED.some((pattern) => pattern.test(input.message))) return;
  const now = Date.now();
  const key = keyOf(input.source, input.message, input.where);
  const group = groups.get(key);
  if (group) { group.count += 1; group.last = now; }
  else if (groups.size < MAX_GROUPS) groups.set(key, { ...input, message: input.message.slice(0, 300), detail: input.detail?.slice(0, 1200), count: 1, first: now, last: now });
  if (!timer) {
    const due = Math.max(now + BATCH_MS, lastSent + SPACING_MS);
    timer = setTimeout(() => { timer = undefined; void flush(); }, due - now);
    timer.unref?.();
  }
}

const time = (ms: number) => new Date(ms).toLocaleTimeString("en-AU", { timeZone: "Australia/Sydney", hour: "numeric", minute: "2-digit", second: "2-digit" });

export async function flush() {
  const to = recipients();
  if (!to.length || !groups.size) return;
  const items = [...groups.values()].sort((a, b) => b.count - a.count);
  groups.clear();
  lastSent = Date.now();
  const total = items.reduce((sum, item) => sum + item.count, 0);
  const sources = [...new Set(items.map((item) => item.source))].join(", ");
  const environment = process.env.APP_ENVIRONMENT || process.env.NODE_ENV || "development";
  const outcome = await sendEmail({
    to,
    subject: `[VivaWorkbench ${environment}] ${total} ${total === 1 ? "error" : "errors"} (${sources})`,
    eyebrow: "Error alert digest", heading: `${total} ${total === 1 ? "error" : "errors"} in ${items.length} ${items.length === 1 ? "kind" : "kinds"}`,
    paragraphs: [
      `Between ${time(Math.min(...items.map((item) => item.first)))} and ${time(Math.max(...items.map((item) => item.last)))} (Sydney time). The server log has the full detail; search it for the messages below.`,
      ...items.slice(0, 25).map((item) => `${item.count}× [${item.source}] ${item.message}${item.where ? ` · at ${item.where}` : ""}${item.detail ? `\n${item.detail.split("\n").slice(0, 4).join("\n")}` : ""}`),
      ...(items.length > 25 ? [`And ${items.length - 25} more kinds.`] : []),
    ],
    footnote: "You get at most one of these every ten minutes while errors keep happening. Set OPS_ALERT_EMAIL on the API to change who gets them.",
  }).catch(() => ({ status: "failed" as const }));
  // One plain line in the server log either way (at "info", so it never counts as an error itself).
  console.log(JSON.stringify({ level: 30, time: Date.now(), msg: "error alert digest", outcome: outcome.status, errors: total, kinds: items.length }));
}

/** For tests. */
export function pendingAlerts() { return [...groups.values()]; }
export function resetAlerts() { groups.clear(); if (timer) clearTimeout(timer); timer = undefined; lastSent = 0; }

/**
 * A pino hook: every log line at "error" (50) or above is counted. The line itself is written as usual.
 */
export function alertOnErrorLogs(args: unknown[], level: number) {
  if (level < 50) return;
  const [first, second] = args as [unknown, unknown];
  const object = first && typeof first === "object" ? first as { err?: { message?: string; type?: string; stack?: string }; message?: string; code?: string } : undefined;
  const text = typeof first === "string" ? first : typeof second === "string" ? second : "error";
  const errMessage = first instanceof Error ? first.message : object?.err?.message ?? object?.message;
  const message = errMessage ? `${text}: ${errMessage}` : object?.code ? `${text} (${object.code})` : text;
  const stack = first instanceof Error ? first.stack : object?.err?.stack;
  recordAlert({ source: "api", message: message.slice(0, 300), detail: stack?.split("\n").slice(1, 5).join("\n") });
}
