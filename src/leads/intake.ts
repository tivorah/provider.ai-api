/**
 * Turning what a website form, Zapier, Meta or Google sends into one shape. Every form names its fields differently,
 * so common names are recognised, and every answer (including custom questions) is also written out as the message,
 * so Sage reads the lot.
 */
import { findServices, fundings, isNdisNumber, relationships, startTimings, type Funding, type LeadFacts, type Relationship, type StartTiming } from "./rules.js";

const key = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const aliases: Record<string, string[]> = {
  name: ["name", "full_name", "your_name", "fullname", "contact_name"],
  first: ["first_name", "firstname", "given_name", "fname"],
  last: ["last_name", "lastname", "surname", "family_name", "lname"],
  email: ["email", "email_address", "your_email", "e_mail", "work_email"],
  phone: ["phone", "phone_number", "mobile", "mobile_number", "telephone", "contact_number", "your_phone", "work_phone_number"],
  message: ["message", "comments", "comment", "enquiry", "inquiry", "your_message", "details", "how_can_we_help", "notes", "question"],
  suburb: ["suburb", "city", "town", "locality"],
  postcode: ["postcode", "post_code", "postal_code", "zip", "zip_code"],
  state: ["state", "region", "province"],
  ndis: ["ndis_number", "ndis", "ndis_no", "participant_number"],
  funding: ["funding", "plan_management", "plan_managed", "how_is_your_plan_managed", "management_type", "funding_type"],
  planManager: ["plan_manager", "plan_manager_name"],
  services: ["services", "service", "support_needed", "supports", "service_type", "what_support", "type_of_support"],
  participant: ["participant_name", "participant", "client_name", "who_needs_support", "person_needing_support"],
  relationship: ["relationship", "i_am", "you_are", "your_relationship"],
  start: ["start", "start_date", "when", "when_to_start", "timeframe"],
  campaign: ["utm_campaign", "campaign", "campaign_name", "ad_name"],
};
const hidden = new Set(["website", "url_confirm", "honeypot", "_gotcha", "token", "form_id", "lead_id", "google_key", "is_test", "gcl_id", "utm_source", "utm_medium", "utm_term", "utm_content", "consent", "privacy"]);

export interface Parsed { fromName?: string; fromAddress?: string; phone?: string; subject: string; body: string; fields: Partial<LeadFacts>; campaign?: string }

/** A flat set of answers (field name → text) into a lead arrival. */
export function fromAnswers(answers: Record<string, string>, origin: string): Parsed {
  const clean = Object.fromEntries(Object.entries(answers).map(([name, value]) => [key(name), String(value ?? "").trim().slice(0, 4000)]).filter(([name, value]) => name && value));
  const pick = (field: keyof typeof aliases) => aliases[field]!.map((name) => clean[name]).find(Boolean);
  const name = pick("name") ?? [pick("first"), pick("last")].filter(Boolean).join(" ");
  const email = pick("email")?.toLowerCase();
  const fundingText = (pick("funding") ?? "").toLowerCase();
  const funding: Funding = (fundings as readonly string[]).includes(fundingText) ? fundingText as Funding : /plan/.test(fundingText) ? "plan" : /self/.test(fundingText) ? "self" : /ndia|agency/.test(fundingText) ? "ndia" : /private|no ndis/.test(fundingText) ? "private" : "unknown";
  const relationshipText = key(pick("relationship") ?? "");
  const relationship: Relationship | undefined = (relationships as readonly string[]).includes(relationshipText) ? relationshipText as Relationship
    : /coordinator/.test(relationshipText) ? "support_coordinator" : /plan_manager/.test(relationshipText) ? "plan_manager" : /family|parent|carer|guardian|mum|dad/.test(relationshipText) ? "family" : /myself|participant|self/.test(relationshipText) ? "self" : undefined;
  const startText = key(pick("start") ?? "");
  const startTiming: StartTiming | undefined = (startTimings as readonly string[]).includes(startText) ? startText as StartTiming : /asap|now|immediately|urgent/.test(startText) ? "now" : /week|month/.test(startText) ? "month" : startText ? "later" : undefined;
  const servicesText = pick("services") ?? "";
  const ndis = (pick("ndis") ?? "").replace(/\D/g, "");
  const postcode = /^\d{4}$/.test(pick("postcode") ?? "") ? pick("postcode") : undefined;
  const lines = Object.entries(clean).filter(([name]) => !hidden.has(name)).map(([name, value]) => `${name.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())}: ${value}`);
  const message = pick("message");
  return {
    fromName: name || undefined, fromAddress: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined, phone: pick("phone")?.replace(/[^\d+]/g, "").replace(/^\+?61/, "0") || undefined,
    subject: `Enquiry from ${origin}`,
    // The message first, then every other answer labelled, so custom questions are read too.
    body: [message ?? "", "", ...lines.filter((line) => !aliases.message!.includes(key(line.split(":")[0]!)))].join("\n").trim(),
    campaign: pick("campaign"),
    fields: {
      contactName: name || undefined, relationship, participantName: pick("participant"), ndisNumber: isNdisNumber(ndis) ? ndis : undefined, funding,
      planManager: pick("planManager"), services: findServices(servicesText), suburb: pick("suburb"), postcode, state: pick("state")?.toUpperCase().slice(0, 3), startTiming,
    } as Partial<LeadFacts>,
  };
}

/** Whatever JSON or form body arrived, as flat text answers. Nested values are flattened one level; arrays are joined. */
export function flatten(body: unknown): Record<string, string> {
  if (!body || typeof body !== "object") return {};
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(body as Record<string, unknown>).slice(0, 80)) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) out[name] = value.map((item) => (typeof item === "object" ? JSON.stringify(item) : String(item))).join(", ");
    else if (typeof value === "object") for (const [inner, innerValue] of Object.entries(value as Record<string, unknown>).slice(0, 40)) out[`${name}_${inner}`] = String(innerValue ?? "");
    else out[name] = String(value);
  }
  return out;
}

/** Google Ads lead form webhook: `user_column_data` holds the answers. */
export function fromGoogle(body: { user_column_data?: Array<{ column_id?: string; column_name?: string; string_value?: string }>; campaign_id?: string | number }): Parsed {
  const answers: Record<string, string> = {};
  for (const column of body.user_column_data ?? []) {
    const id = (column.column_id ?? "").toUpperCase();
    const named = { FULL_NAME: "name", FIRST_NAME: "first_name", LAST_NAME: "last_name", EMAIL: "email", PHONE_NUMBER: "phone", POSTAL_CODE: "postcode", CITY: "suburb", REGION: "state" }[id];
    answers[named ?? column.column_name ?? id] = column.string_value ?? "";
  }
  const parsed = fromAnswers(answers, "a Google ad");
  return { ...parsed, campaign: parsed.campaign ?? (body.campaign_id ? `Google campaign ${body.campaign_id}` : undefined) };
}

/** Meta lead: `field_data` holds the answers. */
export function fromMeta(lead: { field_data?: Array<{ name?: string; values?: string[] }>; ad_name?: string; campaign_name?: string }): Parsed {
  const answers: Record<string, string> = {};
  for (const field of lead.field_data ?? []) if (field.name) answers[field.name] = (field.values ?? []).join(", ");
  const parsed = fromAnswers(answers, "a Facebook or Instagram ad");
  return { ...parsed, campaign: lead.campaign_name ?? lead.ad_name ?? parsed.campaign };
}
