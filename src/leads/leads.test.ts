import assert from "node:assert/strict";
import test from "node:test";
import { triageEnquiry } from "../ai/leads.js";
import { buildNotifications } from "../routes/notifications.js";
import { fromAnswers, fromGoogle, fromMeta } from "./intake.js";
import { demoForms, demoLeadsSince, demoSpend } from "./meta-demo.js";
import { createHmac } from "node:crypto";
import { metaMode, readSignedRequest } from "./meta.js";
import { defaultLeadSettings, extractByRules, findNdisNumber, findPhone, followUpDue, inServiceArea, looksLikeEnquiry, respondBy, responseOverdue, scoreLead, temperature, templateReply } from "./rules.js";

const enquiry = `Hi there,

I'm looking for support for my son Jack who has autism. He's 19 and on the NDIS (plan-managed, NDIS number 430 123 456).
We live in Parramatta NSW 2150. He needs community access and some personal care, about 12 hours a week, as soon as possible.
You can call me on 0412 345 678.

Thanks, Sarah`;

test("leads: the rules spot an NDIS enquiry and leave machine mail alone", () => {
  assert.equal(looksLikeEnquiry({ from: "sarah@example.com", subject: "Support for my son", body: enquiry }), true);
  assert.equal(looksLikeEnquiry({ from: "no-reply@bank.com.au", subject: "Your statement", body: "Your NDIS plan payment receipt is ready. Unsubscribe" }), false);
  assert.equal(looksLikeEnquiry({ from: "news@sector.org", subject: "Newsletter", body: "Looking for NDIS news? View this in your browser" }), false);
  assert.equal(looksLikeEnquiry({ from: "jo@example.com", subject: "Lunch", body: "Are we still on for lunch on Friday?" }), false);
});

test("leads: the rules read the NDIS details out of an enquiry", () => {
  const facts = extractByRules({ fromName: "Sarah Kelly", fromAddress: "Sarah@Example.com", subject: "Support for my son", body: enquiry });
  assert.equal(facts.ndisNumber, "430123456");
  assert.equal(facts.contactPhone, "0412345678");
  assert.equal(facts.contactEmail, "sarah@example.com");
  assert.equal(facts.funding, "plan");
  assert.equal(facts.relationship, "family");
  assert.equal(facts.postcode, "2150");
  assert.equal(facts.state, "NSW");
  assert.equal(facts.suburb, "Parramatta");
  assert.equal(facts.startTiming, "now");
  assert.equal(facts.hoursPerWeek, 12);
  assert.deepEqual(facts.services.sort(), ["community", "personal_care"]);
  assert.equal(findNdisNumber("my number is 512345678"), undefined, "an NDIS number starts with 43");
  assert.equal(findPhone("call +61 2 9630 1144"), "0296301144");
});

test("leads: the fit score explains every point and follows the organisation's services and area", () => {
  const facts = extractByRules({ fromName: "Sarah Kelly", fromAddress: "sarah@example.com", subject: "", body: enquiry });
  const good = scoreLead(facts, { services: ["community", "personal_care"], serviceArea: ["2145-2155"] });
  assert.equal(good.score, 100);
  assert.equal(temperature(good.score), "hot");
  assert.equal(good.reasons.reduce((sum, reason) => sum + reason.max, 0), 100);
  const away = scoreLead(facts, { services: ["sil"], serviceArea: ["Newcastle"] });
  assert.equal(away.score, 55);
  assert.ok(away.reasons.some((reason) => reason.label.includes("outside your service area")));
  assert.equal(inServiceArea(["parramatta"], { suburb: "Parramatta" }), true);
  assert.equal(inServiceArea([], { suburb: "Parramatta" }), undefined);
  const thin = scoreLead({ ...facts, services: [], funding: "unknown", ndisNumber: undefined, contactPhone: undefined, suburb: undefined, postcode: undefined, startTiming: "unknown" }, { services: [], serviceArea: [] });
  assert.equal(temperature(thin.score), "cold");
});

test("leads: without AI, the triage reads by rules and drafts a reply that only asks what is missing", async () => {
  const previous = process.env.AI_ASSISTANT_ENABLED;
  process.env.AI_ASSISTANT_ENABLED = "false";
  try {
    const result = await triageEnquiry({ fromName: "Sarah Kelly", fromAddress: "sarah@example.com", subject: "Support for my son", body: enquiry, organisation: "Harbour Care", settings: { ...defaultLeadSettings, signature: "Warm regards,\nThe Harbour Care team" } });
    assert.equal(result.verdict, "enquiry");
    assert.equal(result.source, "rules");
    assert.match(result.reply.body, /^Hi Sarah,/);
    assert.match(result.reply.body, /Harbour Care/);
    assert.match(result.reply.body, /Warm regards/);
    assert.doesNotMatch(result.reply.body, /phone number/, "the phone was given, so it is not asked for");
    const spam = await triageEnquiry({ fromAddress: "deals@shop.com", subject: "50% off", body: "Big sale this week. Unsubscribe here.", organisation: "Harbour Care", settings: defaultLeadSettings });
    assert.equal(spam.verdict, "not_enquiry");
    const form = await triageEnquiry({ fromName: "Ali", subject: "Enquiry from your website form", body: "Hello", organisation: "Harbour Care", settings: defaultLeadSettings, known: true });
    assert.equal(form.verdict, "enquiry", "a form is always an enquiry");
  } finally { process.env.AI_ASSISTANT_ENABLED = previous; }
  assert.match(templateReply({ ...extractByRules({ subject: "", body: "help" }), contactName: "" }, "Harbour Care", { signature: "" }).body, /^Hi,/);
});

test("leads: the response clock counts business hours in the organisation's time zone", () => {
  // Friday 5pm Sydney (07:00 UTC) with a 4-hour target: one hour on Friday, three on Monday from 8am, so 11am Monday.
  const due = respondBy(new Date("2026-11-27T06:00:00Z"), 4, "Australia/Sydney");
  assert.equal(due.toISOString(), "2026-11-30T00:00:00.000Z");
  const lead = { stage: "new" as const, receivedAt: "2026-11-27T06:00:00Z" };
  assert.equal(responseOverdue(lead, { respondWithinHours: 4 }, "Australia/Sydney", new Date("2026-11-29T23:00:00Z")), false);
  assert.equal(responseOverdue(lead, { respondWithinHours: 4 }, "Australia/Sydney", new Date("2026-11-30T01:00:00Z")), true);
  assert.equal(responseOverdue({ ...lead, firstResponseAt: "2026-11-27T06:30:00Z" }, { respondWithinHours: 4 }, "Australia/Sydney", new Date("2026-12-30T01:00:00Z")), false);
});

test("leads: a follow-up is due only after we wrote last, the wait has passed and the limit is not reached", () => {
  const now = new Date("2026-11-26T00:00:00Z");
  const base = { stage: "contacted" as const, lastOutboundAt: "2026-11-22T00:00:00Z", followUpsSent: 0 };
  const settings = { followUpAfterDays: 3, maxFollowUps: 2 };
  assert.equal(followUpDue(base, settings, now), true);
  assert.equal(followUpDue({ ...base, lastInboundAt: "2026-11-23T00:00:00Z" }, settings, now), false, "they answered");
  assert.equal(followUpDue({ ...base, followUpsSent: 2 }, settings, now), false, "limit reached");
  assert.equal(followUpDue({ ...base, lastOutboundAt: "2026-11-25T00:00:00Z" }, settings, now), false, "too soon");
  assert.equal(followUpDue({ ...base, stage: "won" as never }, settings, now), false);
});

test("leads: forms, Google and Meta answers become the same lead details", () => {
  const form = fromAnswers({ "Full Name": "Ali Hassan", Email: "ALI@example.com", Phone: "+61 412 000 111", Postcode: "2153", "How is your plan managed?": "Plan managed", Services: "Supported independent living (SIL)", Message: "Looking for a SIL vacancy", utm_campaign: "spring-sil" }, "your website form");
  assert.equal(form.fromName, "Ali Hassan");
  assert.equal(form.fromAddress, "ali@example.com");
  assert.equal(form.phone, "0412000111");
  assert.equal(form.fields.funding, "plan");
  assert.deepEqual(form.fields.services, ["sil"]);
  assert.equal(form.fields.postcode, "2153");
  assert.equal(form.campaign, "spring-sil");
  assert.match(form.body, /^Looking for a SIL vacancy/);
  const google = fromGoogle({ user_column_data: [{ column_id: "FULL_NAME", string_value: "Mia Lee" }, { column_id: "EMAIL", string_value: "mia@example.com" }, { column_name: "What support do you need?", string_value: "Respite" }], campaign_id: 99 });
  assert.equal(google.fromName, "Mia Lee");
  assert.equal(google.campaign, "Google campaign 99");
  assert.match(google.body, /Respite/);
  const meta = fromMeta({ field_data: [{ name: "full_name", values: ["Tom Ng"] }, { name: "phone_number", values: ["0400111222"] }], campaign_name: "Winter respite" });
  assert.equal(meta.fromName, "Tom Ng");
  assert.equal(meta.phone, "0400111222");
  assert.equal(meta.campaign, "Winter respite");
});

test("leads: notifications ask for approval first, then new enquiries and replies", () => {
  const items = buildNotifications({ role: "administrator", shifts: [], leads: { drafts: 2, draftsAt: "2026-11-26T00:00:00Z", fresh: 1, freshAt: "2026-11-26T00:00:00Z", replies: 0 } }, new Date("2026-11-26T01:00:00Z"));
  const leads = items.filter((item) => item.kind === "leads");
  assert.equal(leads.length, 2);
  assert.equal(leads[0]!.title, "2 replies to leads are waiting for your approval");
  assert.equal(leads[0]!.page, "leads");
  assert.equal(leads[1]!.title, "A new enquiry came in");
});

test("leads: sample Facebook leads are repeatable, read like real lead forms, and can't reach anyone", () => {
  const since = new Date("2026-08-28T00:00:00Z");
  const now = new Date("2026-11-26T00:00:00Z");
  const first = demoLeadsSince("90000000000000101", since, now);
  const again = demoLeadsSince("90000000000000101", since, now);
  assert.ok(first.length >= 10 && first.length <= 40, `about one lead every four days (${first.length})`);
  assert.deepEqual(first.map((lead) => lead.id), again.map((lead) => lead.id), "the same days give the same leads, so importing twice never doubles up");
  for (const lead of first) {
    const parsed = fromMeta(lead);
    assert.match(parsed.fromAddress ?? "", /@example\.com$/);
    assert.match(parsed.phone ?? "", /^049157\d{4}$/, "a number from the range set aside for fiction");
    assert.ok(parsed.fields.services?.length, `services are recognised (${lead.field_data?.find((field) => field.name === "type_of_support?")?.values})`);
    assert.notEqual(parsed.fields.relationship, undefined);
    assert.ok(parsed.campaign);
  }
  assert.deepEqual(demoForms("900000000000003"), [], "the careers page has no lead forms");
  const spend = demoSpend(["900000000000001"], "2026-11-01", "2026-11-07");
  assert.equal(spend.length, 7 * 3, "every day for each campaign on the page");
  assert.ok(spend.every((row) => row.spendCents >= 450 && row.spendCents <= 1300));
});

test("leads: Facebook runs live only with the app keys, on samples in development, and is off in production without them", () => {
  const saved = { id: process.env.META_APP_ID, secret: process.env.META_APP_SECRET, demo: process.env.META_DEMO, env: process.env.NODE_ENV };
  try {
    delete process.env.META_APP_ID; delete process.env.META_APP_SECRET; delete process.env.META_DEMO;
    process.env.NODE_ENV = "development";
    assert.equal(metaMode(), "demo");
    process.env.NODE_ENV = "production";
    assert.equal(metaMode(), "off");
    process.env.META_DEMO = "on";
    assert.equal(metaMode(), "demo");
    process.env.META_APP_ID = "123"; process.env.META_APP_SECRET = "secret";
    assert.equal(metaMode(), "live");
  } finally {
    for (const [name, value] of [["META_APP_ID", saved.id], ["META_APP_SECRET", saved.secret], ["META_DEMO", saved.demo], ["NODE_ENV", saved.env]] as const) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
});

test("leads: a stopped lead source and a used-up AI allowance become notifications", () => {
  const items = buildNotifications({ role: "owner", shifts: [], leads: { drafts: 0, fresh: 0, replies: 0, broken: 1, brokenAt: "2026-11-26T01:00:00Z", aiOverLimit: 3, month: "2026-11" } }, new Date("2026-11-26T02:00:00Z")).filter((item) => item.kind === "leads");
  assert.equal(items[0]!.title, "A lead source has stopped working");
  assert.equal(items[0]!.severity, "warning");
  assert.equal(items[1]!.id, "lead-ai-limit:2026-11");
});

test("leads: Facebook's signed requests are believed only when signed with the app secret", () => {
  const sign = (data: object, secret: string) => {
    const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
    return `${createHmac("sha256", secret).update(payload).digest("base64url")}.${payload}`;
  };
  const good = sign({ algorithm: "HMAC-SHA256", user_id: "1234567890", issued_at: 1_790_000_000 }, "app-secret");
  assert.equal(readSignedRequest(good, "app-secret")?.user_id, "1234567890");
  assert.equal(readSignedRequest(good, "another-secret"), undefined);
  assert.equal(readSignedRequest(sign({ algorithm: "NONE", user_id: "1" }, "app-secret"), "app-secret"), undefined);
  assert.equal(readSignedRequest(`${good.split(".")[0]}.${Buffer.from(JSON.stringify({ algorithm: "HMAC-SHA256", user_id: "999" })).toString("base64url")}`, "app-secret"), undefined);
  assert.equal(readSignedRequest("not-signed", "app-secret"), undefined);
  assert.equal(readSignedRequest(good, ""), undefined);
});
