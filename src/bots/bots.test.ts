import assert from "node:assert/strict";
import { test } from "node:test";
import { botRunEmail, invoiceReminderEmail, shiftOfferEmail, timeLeft } from "../email/messages.js";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import { emailConfigured, renderEmail, sendEmail } from "../email/send.js";
import { buildNotifications } from "../routes/notifications.js";
import { sendBackComment, THIN_NOTE_WORDS, wordCount } from "./run.js";
import { botEventKeys, eventsFor, isPersona, nextRun } from "./store.js";

test("bots: a personality is a known shape and colour, or one of the first six names", () => {
  for (const good of ["apple:red", "strawberry:green", "blob:charcoal", "sunny", "slate"]) assert.equal(isPersona(good), true, good);
  for (const bad of ["banana:red", "apple:beige", "apple", "apple:red:extra", "", "<script>"]) assert.equal(isPersona(bad), false, bad);
});

test("bots: each kind only reacts to events that make sense for it, and custom bots may use any", () => {
  assert.deepEqual(eventsFor.note_checker.preset, ["note.submitted"]);
  assert.deepEqual(eventsFor.shift_filler.allowed, ["shift.opened"]);
  assert.deepEqual(eventsFor.news_watch.allowed, []);
  assert.deepEqual([...eventsFor.custom.allowed].sort(), [...botEventKeys].sort());
  assert.equal(nextRun("manual", 7, "Australia/Sydney"), undefined);
});

test("bots: a thin note is judged by its words, and the send-back says what to add", () => {
  assert.equal(wordCount("  All   good today. "), 3);
  assert.ok(wordCount("Supported with the morning routine and breakfast, then a walk to the park.") >= THIN_NOTE_WORDS);
  const comment = sendBackComment("Scribe", 3, "Isla");
  assert.match(comment, /^Scribe \(automatic check\): this note is only 3 words\./);
  assert.match(comment, /how Isla was/);
});

test("email: an offer tells the worker when and by when, never who or where", () => {
  const start = new Date(Date.now() + 3 * 86_400_000).toISOString(), end = new Date(Date.now() + 3 * 86_400_000 + 2 * 3_600_000).toISOString(), due = new Date(Date.now() + 4 * 3_600_000).toISOString();
  const message = shiftOfferEmail({ to: "ava@example.com", firstName: "Ava", organisation: "Harbour Care", timeZone: "Australia/Sydney", startsAt: start, endsAt: end, expiresAt: due });
  const { text, html } = renderEmail(message);
  assert.match(text, /Ava, a shift is yours if you want it/);
  assert.match(text, /\(2 hours\)/);
  assert.match(text, /That is 4 hours from now/);
  assert.match(text, /#\/shifts/);
  assert.doesNotMatch(html, /<script/i);
  assert.equal(timeLeft(new Date(Date.now() + 45 * 60_000)), "45 minutes");
  assert.equal(timeLeft(new Date(Date.now() + 3 * 86_400_000)), "3 days");
});

test("email: whatever goes into a message is escaped, and a subject cannot smuggle in a header", async () => {
  const { html } = renderEmail({ to: ["a@example.com"], subject: "Hello", heading: "<img src=x onerror=alert(1)>", paragraphs: ["a & b <b>bold</b>"], points: [{ text: "\"quoted\" <i>" }], button: { label: "Open", url: "https://example.com/?a=1&b=\"2\"" } });
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /a &amp; b &lt;b&gt;bold&lt;\/b&gt;/);
  assert.match(html, /href="https:\/\/example\.com\/\?a=1&amp;b=&quot;2&quot;"/);
  // No mail service configured: nothing is sent, and the caller is told why.
  const before = { key: process.env.RESEND_API_KEY, from: process.env.EMAIL_FROM, url: process.env.RESEND_API_URL };
  delete process.env.RESEND_API_KEY; delete process.env.EMAIL_FROM;
  const realFetch = globalThis.fetch;
  try {
    assert.deepEqual(await sendEmail({ to: ["owner@example.com"], subject: "x", heading: "x", paragraphs: [] }), { status: "not_set_up", count: 0 });
    assert.deepEqual(await sendEmail({ to: ["not an address", "a@b"], subject: "x", heading: "x", paragraphs: [] }), { status: "no_recipient", count: 0 });
    // Configured: each person gets their own message, the key travels as a bearer token, and a busy reply is retried once.
    process.env.RESEND_API_KEY = "re_test_key"; process.env.EMAIL_FROM = "VivaWorkbench <notifications@example.com>"; process.env.RESEND_API_URL = "https://resend.invalid";
    const calls: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
    let busyOnce = true;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (busyOnce) { busyOnce = false; return new Response("{}", { status: 429, headers: { "retry-after": "0" } }); }
      calls.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") ?? "", body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return calls.length === 3 ? new Response(JSON.stringify({ name: "validation_error" }), { status: 422 }) : new Response(JSON.stringify({ id: "1" }), { status: 200 });
    }) as typeof fetch;
    const outcome = await sendEmail({ to: ["One@Example.com", "two@example.com", "one@example.com", "three@example.com"], subject: "Hello\r\nBcc: thief@example.com", heading: "Hi", paragraphs: ["Body"], replyTo: "office@example.com" });
    assert.deepEqual(outcome, { status: "sent", count: 2 });
    assert.equal(calls.length, 3);
    assert.equal(calls[0]!.url, "https://resend.invalid/emails");
    assert.equal(calls[0]!.auth, "Bearer re_test_key");
    assert.deepEqual(calls.map((call) => call.body.to), [["one@example.com"], ["two@example.com"], ["three@example.com"]]);
    assert.equal(calls[0]!.body.subject, "Hello Bcc: thief@example.com");
    assert.equal(calls[0]!.body.reply_to, "office@example.com");
    assert.equal(calls[0]!.body.from, "VivaWorkbench <notifications@example.com>");
  } finally {
    globalThis.fetch = realFetch;
    for (const [name, value] of [["RESEND_API_KEY", before.key], ["EMAIL_FROM", before.from], ["RESEND_API_URL", before.url]] as const) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

test("email: with EMAIL_PROVIDER=ses each person gets their own SES message, no Resend key needed", async () => {
  const before = { provider: process.env.EMAIL_PROVIDER, key: process.env.RESEND_API_KEY, from: process.env.EMAIL_FROM };
  const realSend = SESv2Client.prototype.send;
  const sent: Array<Record<string, any>> = [];
  try {
    delete process.env.RESEND_API_KEY; process.env.EMAIL_FROM = "VivaWorkbench <notifications@mail.example.com>";
    assert.equal(emailConfigured(), false);
    process.env.EMAIL_PROVIDER = "ses";
    assert.equal(emailConfigured(), true);
    SESv2Client.prototype.send = (async (command: { input: Record<string, any> }) => {
      sent.push(command.input);
      if (sent.length === 2) throw Object.assign(new Error("Email address is not verified."), { name: "MessageRejected" });
      return { MessageId: String(sent.length) };
    }) as unknown as typeof realSend;
    const errors: string[] = [];
    const outcome = await sendEmail({ to: ["a@example.com", "b@example.com", "c@example.com"], subject: "Hi\nthere", heading: "Hi", paragraphs: ["Body"], replyTo: "office@example.com" }, { error: (details) => errors.push(JSON.stringify(details)) });
    assert.deepEqual(outcome, { status: "sent", count: 2 });
    assert.deepEqual(sent.map((input) => input.Destination.ToAddresses), [["a@example.com"], ["b@example.com"], ["c@example.com"]]);
    assert.equal(sent[0]!.FromEmailAddress, "VivaWorkbench <notifications@mail.example.com>");
    assert.deepEqual(sent[0]!.ReplyToAddresses, ["office@example.com"]);
    assert.equal(sent[0]!.Content.Simple.Subject.Data, "Hi there");
    assert.match(sent[0]!.Content.Simple.Body.Html.Data, /<h1/);
    assert.match(sent[0]!.Content.Simple.Body.Text.Data, /Body/);
    // The failure is logged by its reason only, never the address.
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /MessageRejected/);
    assert.doesNotMatch(errors[0]!, /b@example\.com/);
  } finally {
    SESv2Client.prototype.send = realSend;
    for (const [name, value] of [["EMAIL_PROVIDER", before.provider], ["RESEND_API_KEY", before.key], ["EMAIL_FROM", before.from]] as const) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

test("email: an owner alert leads with what needs them, and a payment reminder is written for someone outside", () => {
  const alert = botRunEmail({ to: ["owner@example.com"], organisation: "Harbour Care", botName: "Rosie", role: "Open shift filler", needs: 2, acted: true, summary: "3 open shifts in the next 7 days. Offered 1. 2 need you.", points: [{ text: "Tue 9:00 am: nobody is free. Needs you.", tone: "warning" }], more: 0 });
  assert.equal(alert.subject, "Rosie: 2 things need you · Harbour Care");
  assert.equal(alert.heading, "Rosie needs you");
  assert.match(renderEmail(alert).text, /left out of emails|Sent by VivaWorkbench for Harbour Care/);
  const reminder = invoiceReminderEmail({ to: "accounts@planmanager.example", organisation: "Harbour Care", reference: "INV-0007", amount: "$1,200.00", dueDate: "3 November 2026", daysOverdue: 9, paymentDetails: "BSB 000-000\nAccount 123", replyTo: "office@harbourcare.example", payerName: "Plan Partners" });
  const { text, html } = renderEmail(reminder);
  assert.match(text, /invoice INV-0007 from Harbour Care, for \$1,200\.00, was due on 3 November 2026 and is now 9 days overdue/);
  assert.match(text, /BSB 000-000 · Account 123/);
  assert.doesNotMatch(html, /sign in to see them/);
});

test("notifications: a shift offer leads the bell and turns urgent in its last three hours; a stuck bot shows for administrators", () => {
  const now = new Date("2026-11-22T00:00:00Z");
  const soon = buildNotifications({ role: "support_worker", shifts: [], offers: [{ id: "o1", startsAt: "2026-11-25T00:00:00Z", expiresAt: "2026-11-22T02:00:00Z" }, { id: "gone", startsAt: "2026-11-25T00:00:00Z", expiresAt: "2026-11-21T23:00:00Z" }] }, now);
  assert.equal(soon[0]?.id, "shift-offers:1:o1");
  assert.equal(soon[0]?.severity, "urgent");
  assert.match(soon[0]!.detail, /runs out in 2 hours/);
  const later = buildNotifications({ role: "support_worker", shifts: [], offers: [{ id: "o2", startsAt: "2026-11-25T00:00:00Z", expiresAt: "2026-11-22T12:00:00Z" }] }, now);
  assert.equal(later[0]?.severity, "warning");
  const admin = buildNotifications({ role: "owner", shifts: [], bots: [{ runId: "r1", botName: "Rosie", needs: 2, summary: "2 need you.", at: now.toISOString() }] }, now);
  assert.ok(admin.some((item) => item.id === "bot-run:r1" && item.kind === "bots" && item.page === "bots" && item.title === "Rosie needs you (2 things)"));
});
