/**
 * The rules behind leads, with no I/O: the stages an enquiry moves through, the NDIS details read out of an email when
 * AI is not available, the fit score, and when a lead is overdue for an answer or a follow-up.
 *
 * The score is worked out here from the details, never by the AI, so it is explainable (every point has a reason)
 * and the same details always give the same number. The AI's job is to read the enquiry well; the rules do the maths.
 */

export const leadStages = ["new", "contacted", "qualified", "intake", "waitlist", "won", "lost"] as const;
export type LeadStage = (typeof leadStages)[number];
/** Stages where the lead is still being worked. */
export const openStages: readonly LeadStage[] = ["new", "contacted", "qualified", "intake"];
export const leadChannels = ["email", "web_form", "meta", "google_ads", "phone", "referral", "walk_in", "other"] as const;
export type LeadChannel = (typeof leadChannels)[number];
export const relationships = ["self", "family", "support_coordinator", "plan_manager", "health_professional", "other", "unknown"] as const;
export type Relationship = (typeof relationships)[number];
export const fundings = ["ndia", "plan", "self", "private", "unknown"] as const;
export type Funding = (typeof fundings)[number];
export const startTimings = ["now", "month", "later", "unknown"] as const;
export type StartTiming = (typeof startTimings)[number];
export const sourceKinds = ["mailbox", "web_form", "meta", "google_ads", "webhook"] as const;
export type SourceKind = (typeof sourceKinds)[number];
export const lostReasons = ["No funding", "Outside our area", "Service we don't offer", "No capacity right now", "Chose another provider", "Stopped replying", "Not ready yet", "Not an enquiry", "Other"] as const;

/** NDIS supports people ask for, and words that mean them. Ids are stored; labels are shown. */
export const serviceCatalogue: Array<{ id: string; label: string; words: RegExp }> = [
  { id: "sil", label: "Supported independent living (SIL)", words: /\bSIL\b|supported independent living|24\/7 support|live independently with support/i },
  { id: "sda", label: "Specialist disability accommodation (SDA)", words: /\bSDA\b|specialist disability accommodation/i },
  { id: "sta", label: "Respite / short-term accommodation", words: /respite|short[- ]term accommodation|\bSTA\b|\bMTA\b|medium[- ]term accommodation/i },
  { id: "personal_care", label: "Personal care", words: /personal care|showering|dressing|toileting|hygiene|self[- ]care/i },
  { id: "community", label: "Community access", words: /community (access|participation|activities)|social (outings|activities|participation)|get out (and about|more)/i },
  { id: "household", label: "Household tasks", words: /household tasks|cleaning|domestic assistance|house ?keeping|meal prep/i },
  { id: "in_home", label: "In-home support", words: /in[- ]home support|support at home|home visits|daily living/i },
  { id: "transport", label: "Transport", words: /\btransport\b|driving (to|him|her|them)|lifts? to/i },
  { id: "coordination", label: "Support coordination", words: /need(s|ing)? (a )?support coordinat|looking for (a )?support coordinat|support coordination services|^support coordination$/i },
  { id: "therapy", label: "Therapy", words: /therapy|therapist|physio|occupational therap|\bOT\b|speech path/i },
  { id: "behaviour", label: "Behaviour support", words: /behaviour support|\bPBS\b|positive behaviour/i },
  { id: "nursing", label: "Nursing", words: /nursing|\bnurse\b|wound care|catheter|PEG feed/i },
  { id: "group", label: "Group and centre programs", words: /group (and centre )?program|day program|centre[- ]based|group activit/i },
  { id: "employment", label: "Employment support", words: /employment support|job support|finding work|school leaver employment|\bSLES\b/i },
];
export const serviceLabel = (id: string) => serviceCatalogue.find((service) => service.id === id)?.label ?? id;

export interface LeadFacts {
  contactName: string; contactEmail?: string; contactPhone?: string; relationship: Relationship; participantName: string;
  ndisNumber?: string; funding: Funding; planManager?: string; services: string[]; suburb?: string; postcode?: string; state?: string;
  hoursPerWeek?: number; startTiming: StartTiming; needs: string;
}
export interface LeadSettings { services: string[]; serviceArea: string[]; respondWithinHours: number; followUpAfterDays: number; maxFollowUps: number; signature: string; replyGuidance: string; /** Enquiries and drafts Sage may write each month; past it, the rules and templates take over. */ aiMonthlyLimit: number }
export const defaultLeadSettings: LeadSettings = { services: [], serviceArea: [], respondWithinHours: 4, followUpAfterDays: 3, maxFollowUps: 2, signature: "", replyGuidance: "", aiMonthlyLimit: 500 };

const states = ["NSW", "VIC", "QLD", "SA", "WA", "TAS", "ACT", "NT"];

/** An NDIS number is nine digits, starting 43. Spaces are allowed when written ("430 123 456"). */
export function findNdisNumber(text: string): string | undefined {
  const match = /\b(43\d)[\s-]?(\d{3})[\s-]?(\d{3})\b/.exec(text);
  return match ? `${match[1]}${match[2]}${match[3]}` : undefined;
}
/** An Australian phone number (mobile or landline), written the usual ways. */
export function findPhone(text: string): string | undefined {
  const match = /(?:\+?61[\s-]?|\b0)([2-478])[\s-]?(\d{2})[\s-]?(\d{2})[\s-]?(\d{2})[\s-]?(\d{2})\b|\b04\d{2}[\s-]?\d{3}[\s-]?\d{3}\b/.exec(text);
  if (!match) return undefined;
  const digits = match[0].replace(/\D/g, "").replace(/^61/, "0");
  return digits.length === 10 ? digits : undefined;
}
export const isNdisNumber = (value: string) => /^43\d{7}$/.test(value.replace(/\s/g, ""));

/** Postcode and state when written together ("Parramatta NSW 2150"), and the suburb just before them. */
export function findPlace(text: string): { suburb?: string; postcode?: string; state?: string } {
  const match = new RegExp(`(?:\\b([A-Z][a-zA-Z'’]+(?: [A-Z][a-zA-Z'’]+){0,2}),?\\s+)?\\b(${states.join("|")})\\s+(\\d{4})\\b`).exec(text);
  if (match) return { suburb: match[1], state: match[2], postcode: match[3] };
  const lives = /\b(?:live|lives|living|based|located) in ([A-Z][a-zA-Z'’]+(?: [A-Z][a-zA-Z'’]+)?)/.exec(text);
  return lives ? { suburb: lives[1] } : {};
}

export function findFunding(text: string): Funding {
  if (/plan[- ]managed|plan manager/i.test(text)) return "plan";
  if (/self[- ]managed|self[- ]manage/i.test(text)) return "self";
  if (/(ndia|agency)[- ]managed/i.test(text)) return "ndia";
  if (/private(ly)? (pay|paying|funded)|pay privately|not on the ndis|no ndis/i.test(text)) return "private";
  return "unknown";
}
export function findRelationship(text: string): Relationship {
  if (/\bI am (a|the|their|his|her) support coordinator|\bas (a|the|their) support coordinator|\bI'?m (a|the|their) support coordinator|support coordinator for/i.test(text)) return "support_coordinator";
  if (/\bI am (a|the|their) plan manager|\bI'?m (a|the|their) plan manager|plan manager for/i.test(text)) return "plan_manager";
  if (/\bmy (son|daughter|brother|sister|mum|mother|dad|father|husband|wife|partner|child|grandson|granddaughter|nephew|niece|uncle|aunt|cousin)\b/i.test(text)) return "family";
  if (/\bmy (patient|client)\b|\b(GP|doctor|psychologist|social worker|discharge planner|hospital)\b.*\brefer/i.test(text)) return "health_professional";
  if (/\bI (have|live with|need)\b|\bfor myself\b|\bmy (plan|NDIS)\b/i.test(text)) return "self";
  return "unknown";
}
export function findStart(text: string): StartTiming {
  if (/\b(asap|urgent(ly)?|immediately|straight away|right away|this week|as soon as possible|discharged? (this|next) week)\b/i.test(text)) return "now";
  if (/\b(next (week|month|few weeks)|in (a|two|three|2|3) (few )?weeks|within (a|the) month|from (january|february|march|april|may|june|july|august|september|october|november|december))\b/i.test(text)) return "month";
  if (/\b(later this year|next year|in (a few|some|six|6) months|not (urgent|yet)|just (looking|researching|exploring))\b/i.test(text)) return "later";
  return "unknown";
}
export const findServices = (text: string) => serviceCatalogue.filter((service) => service.words.test(text)).map((service) => service.id);
export function findHours(text: string): number | undefined {
  const match = /(\d{1,3}(?:\.\d)?)\s*(?:hours?|hrs?)\s*(?:a|per|each|\/)\s*(?:week|wk|fortnight)/i.exec(text);
  if (!match) return undefined;
  const hours = Number(match[1]) / (/fortnight/i.test(match[0]) ? 2 : 1);
  return hours > 0 && hours <= 168 ? Math.round(hours * 10) / 10 : undefined;
}

/** Signals that a message is mail a machine sent (receipts, newsletters, alerts): never an enquiry. */
const machineSender = /^(no-?reply|do-?not-?reply|donotreply|notifications?|mailer-daemon|postmaster|bounce|alerts?|newsletter|news|marketing|billing|invoices?|receipts?|updates?)[@+.]/i;
const machineWords = /\bunsubscribe\b|view (this|it) in your browser|your (order|receipt|invoice|statement) |password reset|verify your email|security alert|out of office|automatic reply/i;
const enquiryWords = /\b(enquir|inquir|looking for|interested in|wondering if|do you (have|offer|provide|support|service)|can you (help|support|provide)|vacanc|availability|referr|intake|need(s|ing)? support|support worker|new participant|take on|accepting|waitlist|wait list)\w*/i;
const ndisWords = /\bNDIS\b|\bNDIA\b|participant|disabilit|plan manag|support coordinat|\bSIL\b|\bSDA\b|respite|autism|cerebral palsy|intellectual|acquired brain|psychosocial|wheelchair/i;

/**
 * Without AI: is this email an enquiry? Machine mail never is. Otherwise it needs words that ask for something and
 * words about disability support. Errs towards "not": a missed enquiry can be added by hand, but noise erodes trust.
 */
export function looksLikeEnquiry(input: { from: string; subject: string; body: string }): boolean {
  const text = `${input.subject}\n${input.body}`.slice(0, 8000);
  if (machineSender.test(input.from) || machineWords.test(text)) return false;
  return enquiryWords.test(text) && ndisWords.test(text);
}

/** Read the NDIS details out of an enquiry without AI. Whatever is not clearly written is left unknown. */
export function extractByRules(input: { fromName?: string; fromAddress?: string; subject: string; body: string }): LeadFacts {
  const text = `${input.subject}\n${input.body}`.slice(0, 12_000);
  const place = findPlace(text);
  const relationship = findRelationship(text);
  const firstLine = input.body.split(/\n/).map((line) => line.trim()).find(Boolean) ?? "";
  return {
    contactName: (input.fromName ?? "").trim(), contactEmail: input.fromAddress?.toLowerCase(), contactPhone: findPhone(text), relationship,
    participantName: relationship === "self" ? (input.fromName ?? "").trim() : "", ndisNumber: findNdisNumber(text), funding: findFunding(text),
    services: findServices(text), ...place, hoursPerWeek: findHours(text), startTiming: findStart(text),
    needs: firstLine.length > 20 ? firstLine.slice(0, 400) : input.body.replace(/\s+/g, " ").trim().slice(0, 400),
  };
}

export interface ScoreReason { label: string; points: number; max: number }

/** Whether a place is in the service area: a postcode ("2150"), a postcode range ("2150-2160") or a suburb name. */
export function inServiceArea(area: string[], place: { suburb?: string; postcode?: string }): boolean | undefined {
  if (!area.length || (!place.suburb && !place.postcode)) return undefined;
  const postcode = Number(place.postcode);
  const suburb = place.suburb?.trim().toLowerCase();
  return area.some((entry) => {
    const value = entry.trim().toLowerCase();
    const range = /^(\d{4})\s*-\s*(\d{4})$/.exec(value);
    if (range) return Number.isFinite(postcode) && postcode >= Number(range[1]) && postcode <= Number(range[2]);
    if (/^\d{4}$/.test(value)) return value === place.postcode;
    return Boolean(suburb) && value === suburb;
  });
}

/**
 * The fit score, out of 100, with a reason for every point:
 *   services they want that you offer 25 · in your area 20 · funding 20 · how soon 15 · NDIS details 10 · reachable 10.
 */
export function scoreLead(lead: LeadFacts, settings: Pick<LeadSettings, "services" | "serviceArea">): { score: number; reasons: ScoreReason[] } {
  const reasons: ScoreReason[] = [];
  const wanted = lead.services;
  const matched = wanted.filter((service) => settings.services.includes(service));
  if (!wanted.length) reasons.push({ label: "Services not stated yet", points: 8, max: 25 });
  else if (!settings.services.length) reasons.push({ label: `Wants ${wanted.map(serviceLabel).join(", ")}. List your services in Lead settings to check the fit`, points: 15, max: 25 });
  else if (matched.length) reasons.push({ label: `Wants ${matched.map(serviceLabel).join(", ")}, which you offer`, points: matched.length === wanted.length ? 25 : 20, max: 25 });
  else reasons.push({ label: `Wants ${wanted.map(serviceLabel).join(", ")}, which you don't list`, points: 0, max: 25 });

  const where = [lead.suburb, lead.postcode].filter(Boolean).join(" ");
  const inside = inServiceArea(settings.serviceArea, lead);
  if (inside === true) reasons.push({ label: `${where} is in your service area`, points: 20, max: 20 });
  else if (inside === false) reasons.push({ label: `${where} is outside your service area`, points: 0, max: 20 });
  else if (where) reasons.push({ label: `Lives in ${where}. Add your service area in Lead settings to check it`, points: 12, max: 20 });
  else reasons.push({ label: "Location not given yet", points: 6, max: 20 });

  const funding = { ndia: [20, "NDIA-managed funding"], plan: [20, "Plan-managed funding"], self: [16, "Self-managed funding"], private: [12, "Paying privately"], unknown: [6, "Funding not stated yet"] } as const;
  reasons.push({ label: funding[lead.funding][1], points: funding[lead.funding][0], max: 20 });

  const timing = { now: [15, "Wants to start now"], month: [11, "Wants to start within weeks"], later: [5, "Starting later"], unknown: [4, "Start date not stated"] } as const;
  reasons.push({ label: timing[lead.startTiming][1], points: timing[lead.startTiming][0], max: 15 });

  if (lead.ndisNumber) reasons.push({ label: "NDIS number given", points: 10, max: 10 });
  else if (lead.planManager) reasons.push({ label: "Plan manager named", points: 5, max: 10 });
  else reasons.push({ label: "No NDIS number yet", points: 0, max: 10 });

  const ways = [lead.contactEmail, lead.contactPhone].filter(Boolean).length;
  reasons.push({ label: ways === 2 ? "Email and phone given" : ways === 1 ? (lead.contactPhone ? "Phone only" : "Email only") : "No way to contact them", points: ways === 2 ? 10 : ways === 1 ? 6 : 0, max: 10 });

  return { score: Math.max(0, Math.min(100, reasons.reduce((sum, reason) => sum + reason.points, 0))), reasons };
}
export type Temperature = "hot" | "warm" | "cold";
export const temperature = (score: number): Temperature => (score >= 70 ? "hot" : score >= 45 ? "warm" : "cold");

/** What a reply still needs to ask, from what is missing. Used by both the AI brief and the plain template. */
export function missingQuestions(lead: LeadFacts): string[] {
  const asks: string[] = [];
  if (!lead.participantName && lead.relationship !== "self") asks.push("the name of the person who needs support");
  if (!lead.services.length) asks.push("what kind of support they're looking for");
  if (!lead.suburb && !lead.postcode) asks.push("which suburb they live in");
  if (lead.funding === "unknown") asks.push("whether their NDIS plan is NDIA-managed, plan-managed or self-managed");
  if (lead.startTiming === "unknown") asks.push("when they'd like support to start");
  if (!lead.contactPhone) asks.push("the best phone number to reach them on");
  return asks;
}

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? "";
const sentenceList = (items: string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

/** A plain first reply when AI is not available: thanks, what happens next, and only the questions still open. */
export function templateReply(lead: LeadFacts, organisation: string, settings: Pick<LeadSettings, "signature">): { subject: string; body: string } {
  const name = firstName(lead.contactName);
  const asks = missingQuestions(lead).slice(0, 4);
  const about = lead.participantName && lead.relationship !== "self" ? ` about support for ${firstName(lead.participantName)}` : "";
  const body = [
    `Hi${name ? ` ${name}` : ""},`,
    "",
    `Thank you for getting in touch with ${organisation}${about}. We'd love to help.`,
    asks.length ? `So we can tell you what we can offer, could you let us know ${sentenceList(asks)}?` : "We have what we need to get started, and someone from our intake team will call you shortly to talk through the next steps.",
    "",
    "If it's easier to talk, just reply with a good time to call.",
    "",
    settings.signature.trim() || `Kind regards,\n${organisation}`,
  ].join("\n");
  return { subject: "Thanks for your enquiry", body };
}
/** A plain follow-up when nobody has replied. The second one says it is the last. */
export function templateFollowUp(lead: LeadFacts, organisation: string, settings: Pick<LeadSettings, "signature">, attempt: number, finalAttempt: boolean): { subject: string; body: string } {
  const name = firstName(lead.contactName);
  const body = [
    `Hi${name ? ` ${name}` : ""},`,
    "",
    attempt === 1 ? `Just checking in on your enquiry with ${organisation}. We'd still love to help.` : `I wanted to follow up once more on your enquiry with ${organisation}.`,
    finalAttempt ? "If now isn't the right time, no problem at all. Reply whenever you're ready and we'll pick it up from there." : "Is there a good time for a quick call? Reply with a time that suits and we'll ring you.",
    "",
    settings.signature.trim() || `Kind regards,\n${organisation}`,
  ].join("\n");
  return { subject: "Following up on your enquiry", body };
}

const HOUR = 3_600_000;
/**
 * Business hours for the response clock: Monday to Friday, 8am to 6pm in the organisation's time zone. An enquiry at
 * 9pm Friday is due mid-morning Monday, not at 1am Saturday.
 */
export function respondBy(receivedAt: Date, hours: number, timeZone: string): Date {
  const local = (date: Date) => {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-AU", { timeZone, weekday: "short", hour: "numeric", hourCycle: "h23", minute: "numeric" }).formatToParts(date).map((part) => [part.type, part.value]));
    return { day: parts.weekday as string, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
  };
  let left = hours * 60;
  let cursor = new Date(receivedAt.getTime());
  // Walk forward in 15-minute steps (at most two weeks), counting only working minutes.
  for (let step = 0; step < 4 * 24 * 14 && left > 0; step += 1) {
    const { day, minutes } = local(cursor);
    const working = !["Sat", "Sun"].includes(day) && minutes >= 8 * 60 && minutes < 18 * 60;
    cursor = new Date(cursor.getTime() + 15 * 60_000);
    if (working) left -= 15;
  }
  return cursor;
}
export function responseOverdue(lead: { stage: LeadStage; firstResponseAt?: string; receivedAt: string }, settings: Pick<LeadSettings, "respondWithinHours">, timeZone: string, now = new Date()) {
  if (lead.firstResponseAt || !openStages.includes(lead.stage)) return false;
  return respondBy(new Date(lead.receivedAt), settings.respondWithinHours, timeZone) < now;
}
/** A follow-up is due when we wrote last, they have not answered in the set number of days, and the limit is not reached. */
export function followUpDue(lead: { stage: LeadStage; lastOutboundAt?: string; lastInboundAt?: string; followUpsSent: number }, settings: Pick<LeadSettings, "followUpAfterDays" | "maxFollowUps">, now = new Date()) {
  if (!["contacted", "qualified"].includes(lead.stage) || !lead.lastOutboundAt || lead.followUpsSent >= settings.maxFollowUps) return false;
  if (lead.lastInboundAt && lead.lastInboundAt > lead.lastOutboundAt) return false;
  return now.getTime() - new Date(lead.lastOutboundAt).getTime() >= settings.followUpAfterDays * 24 * HOUR;
}
