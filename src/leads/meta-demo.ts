/**
 * Sample Facebook for sample mode: pages, lead forms, leads and ad spend that look like a small NDIS provider a few
 * months into running lead ads. Everything is made up and repeatable (the same day always gives the same lead), so
 * importing twice never doubles up. Addresses are @example.com and phone numbers come from the range set aside for
 * fiction, so nothing here can reach a real person.
 */
import type { MetaForm, MetaLead, MetaSpend } from "./meta.js";

export const DEMO_ACCOUNT = { id: "demo-account", name: "Sample Facebook account" };
const PAGE_MAIN = "900000000000001";
const PAGE_YOUTH = "900000000000002";
const PAGE_CAREERS = "900000000000003";

/** The pages a sample account manages, named after the organisation. The careers page has no lead forms, as often happens. */
export const demoPages = (organisation: string) => [
  { id: PAGE_MAIN, name: organisation, category: "Disability service" },
  { id: PAGE_YOUTH, name: `${organisation} Youth & Families`, category: "Community organisation" },
  { id: PAGE_CAREERS, name: `${organisation} Careers`, category: "Employment agency" },
];

interface FormPlan { id: string; name: string; page: string; perDay: number; campaigns: string[]; kind: "general" | "sil" | "youth" }
const forms: FormPlan[] = [
  { id: `${PAGE_MAIN}01`, name: "NDIS support enquiry", page: PAGE_MAIN, perDay: 0.24, campaigns: ["Support at home: Hills District", "Community access: spring"], kind: "general" },
  { id: `${PAGE_MAIN}02`, name: "SIL vacancy: Kellyville", page: PAGE_MAIN, perDay: 0.08, campaigns: ["SIL vacancy: Kellyville"], kind: "sil" },
  { id: `${PAGE_YOUTH}01`, name: "Youth and family supports", page: PAGE_YOUTH, perDay: 0.12, campaigns: ["School holiday programs"], kind: "youth" },
];
export const demoForms = (pageId: string): MetaForm[] => forms.filter((form) => form.page === pageId).map((form) => ({ id: form.id, name: form.name, status: "ACTIVE" }));
export const demoCampaigns = (pageIds: string[]) => [...new Set(forms.filter((form) => pageIds.includes(form.page)).flatMap((form) => form.campaigns))];

// Repeatable randomness: a seed from text, then a small generator.
const seed = (text: string) => { let hash = 2166136261; for (const char of text) { hash ^= char.charCodeAt(0); hash = Math.imul(hash, 16777619); } return hash >>> 0; };
function random(text: string) {
  let state = seed(text);
  const next = () => { state = (state + 0x6d2b79f5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { next, pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!, between: (low: number, high: number) => low + Math.floor(next() * (high - low + 1)) };
}

const firstNames = ["Sarah", "Michael", "Priya", "Tom", "Mei", "Daniel", "Aisha", "James", "Olivia", "Hamid", "Grace", "Luca", "Fatima", "Ben", "Chloe", "Nguyen", "Emma", "Raj", "Hannah", "Josh", "Leila", "Sam", "Ruby", "Ahmed", "Zoe", "Patrick", "Ana", "Kiri", "Lachlan", "Mia"];
const lastNames = ["Thompson", "Nguyen", "Patel", "Kelly", "Chen", "Okafor", "Rahman", "Wilson", "Martin", "Haddad", "Brown", "Rossi", "Ali", "Walker", "Lee", "Tran", "Murphy", "Singh", "Campbell", "Ryan", "Karimi", "Taylor", "Anderson", "Hussein", "Clarke", "O'Brien", "Silva", "Parata", "Stewart", "Kaur"];
const participantNames = ["Oscar", "Lily", "Ethan", "Ava", "Noah", "Isla", "Leo", "Amelia", "Jack", "Sophie", "Max", "Ella", "Kai", "Zara", "Finn", "Maya"];
/** Mostly inside a Hills District service area, some outside it. */
const places: Array<[string, string]> = [["Castle Hill", "2154"], ["Kellyville", "2155"], ["Baulkham Hills", "2153"], ["Rouse Hill", "2155"], ["Parramatta", "2150"], ["Blacktown", "2148"], ["Seven Hills", "2147"], ["Bella Vista", "2153"], ["Winston Hills", "2153"], ["Penrith", "2750"], ["Liverpool", "2170"], ["Hornsby", "2077"], ["Campbelltown", "2560"]];
/** Australian mobile numbers set aside for fiction (ACMA). */
const phones = ["0491570006", "0491570156", "0491570157", "0491570158", "0491570159", "0491570110", "0491570313", "0491570737", "0491571266", "0491571491", "0491571804", "0491572549", "0491572665", "0491572983", "0491573770", "0491573087", "0491574118", "0491574632", "0491575254", "0491575789", "0491576398", "0491576801", "0491577426", "0491577644", "0491578957", "0491578148", "0491578888", "0491579212", "0491579760", "0491579455"];
const relationships = ["I'm the participant", "Family member or carer", "Family member or carer", "Family member or carer", "Support coordinator", "Support coordinator", "Plan manager"];
const fundings = ["Plan-managed", "Plan-managed", "Self-managed", "NDIA-managed", "Not sure", "Paying privately"];
const starts = ["ASAP", "ASAP", "Within a month", "Later this year"];
const supports: Record<FormPlan["kind"], string[]> = {
  general: ["Support at home", "Community access", "Personal care", "Community access, Transport", "Support at home, Household tasks", "Respite", "Therapy", "Personal care, Community access"],
  sil: ["Supported independent living (SIL)", "Supported independent living (SIL)", "Respite"],
  youth: ["Group programs", "Community access", "Respite", "Therapy", "Group programs, Transport"],
};
const notes: Record<FormPlan["kind"], Array<(who: string, age: number) => string>> = {
  general: [
    (who, age) => `${who} is ${age} and has an intellectual disability. Looking for someone to help with shopping, appointments and getting out to the gym, about 8 hours a week.`,
    (who, age) => `${who} (${age}) had a stroke last year and needs help in the mornings with showering and dressing. Weekdays if possible.`,
    (who) => `Our current provider is closing. ${who} needs community access twice a week and help with meal prep. Would love to keep the same days.`,
    (who, age) => `${who} is ${age}, autistic and non-verbal. We need a patient female worker for community outings on Saturdays.`,
    (who) => `Can you send me your rates? ${who} needs cleaning and some help around the house fortnightly.`,
    () => "Just after some information about what you offer and whether you have availability.",
    (who) => `${who} uses a wheelchair and needs transport to day program and back, Monday to Wednesday.`,
  ],
  sil: [
    (who, age) => `${who}, ${age}, is ready to move out of the family home. He has SIL funding approved and needs 24/7 support. Can we arrange a visit?`,
    (who, age) => `I'm a support coordinator. My participant ${who} (${age}) is in hospital and needs SIL with high physical support before discharge.`,
    (who) => `Is the Kellyville room still available? ${who} needs overnight support and help with personal care.`,
  ],
  youth: [
    (who, age) => `${who} is ${age} and would love the school holiday program. Do you have places in January?`,
    (who, age) => `Looking for social activities for ${who} (${age}) on weekends, ideally with other teens.`,
    (who) => `${who} needs a break and so do we. Interested in respite and group programs.`,
  ],
};

const DAY = 86_400_000;
/** The lead a form got on a given day, if it got one. */
function leadOn(form: FormPlan, day: number): MetaLead | undefined {
  const roll = random(`${form.id}:${day}`);
  if (roll.next() >= form.perDay) return undefined;
  const at = new Date(day * DAY + roll.between(20, 32) * 3_600_000 / 2); // between about 10am and 4pm in Sydney (UTC+10/11)
  return build(form, `${day}`, at, roll);
}
function build(form: FormPlan, key: string, at: Date, roll = random(`${form.id}:${key}`)): MetaLead {
  const first = roll.pick(firstNames), last = roll.pick(lastNames);
  const [suburb, postcode] = roll.pick(places);
  const relationship = form.kind === "sil" && roll.next() < 0.5 ? "Support coordinator" : roll.pick(relationships);
  const self = relationship === "I'm the participant";
  const participant = self ? first : `${roll.pick(participantNames)}${relationship === "Family member or carer" ? ` ${last}` : ` ${roll.pick(lastNames)}`}`;
  const age = form.kind === "youth" ? roll.between(9, 17) : form.kind === "sil" ? roll.between(19, 58) : roll.between(7, 78);
  const who = self ? "I" : participant.split(" ")[0]!;
  // The notes are written about someone else; when the person writes for themselves they read in the first person.
  const firstPerson: Array<[RegExp, string]> = [[/\bI is (\d+)/g, "I'm $1"], [/\bI \((\d+)\)/g, "I'm $1 and"], [/\bI, (\d+), is/g, "I'm $1 and"], [/\bI needs\b/g, "I need"], [/\bI uses\b/g, "I use"], [/\bI would\b/g, "I would"], [/\bHe has\b/g, "I have"], [/\bfor I\b/g, "for me"], [/\bI is\b/g, "I am"]];
  const message = firstPerson.reduce((text, [pattern, swap]) => (self ? text.replace(pattern, swap) : text), roll.pick(notes[form.kind])(who, age));
  const answers: Record<string, string> = {
    full_name: `${first} ${last}`, email: `${first}.${last}`.toLowerCase().replace(/[^a-z.]/g, "") + "@example.com", phone_number: `+61${roll.pick(phones).slice(1)}`,
    city: suburb, post_code: postcode, "you_are?": relationship, "how_is_your_plan_managed?": roll.pick(fundings), "type_of_support?": roll.pick(supports[form.kind]),
    "when_to_start?": roll.pick(starts), "how_can_we_help?": message,
  };
  if (!self) answers["participant_name"] = participant;
  if (roll.next() < 0.35) answers["ndis_number"] = `43${String(roll.between(1_000_000, 9_999_999))}`;
  return {
    id: `demo-${form.id}-${key}`, created_time: at.toISOString(), form_id: form.id, campaign_name: roll.pick(form.campaigns), ad_name: `${form.name}: carousel`,
    field_data: Object.entries(answers).map(([name, value]) => ({ name, values: [value] })),
  };
}

/** Every lead a sample form received after `since`, oldest first. */
export function demoLeadsSince(formId: string, since: Date, now = new Date()): MetaLead[] {
  const form = forms.find((item) => item.id === formId);
  if (!form) return [];
  const leads: MetaLead[] = [];
  for (let day = Math.floor(since.getTime() / DAY); day <= Math.floor(now.getTime() / DAY); day += 1) {
    const lead = leadOn(form, day);
    if (lead && new Date(lead.created_time!) > since && new Date(lead.created_time!) <= now) leads.push(lead);
  }
  return leads;
}
/** A brand-new sample lead, as if someone had just filled in the form. */
export function demoLead(formId: string, key: string, at: Date): MetaLead {
  const form = forms.find((item) => item.id === formId) ?? forms[0]!;
  return build(form, key, at);
}

/** Sample spend: every campaign on the chosen pages, every day, about $5 to $13 (a small provider's budget). */
export function demoSpend(pageIds: string[], since: string, until: string): MetaSpend[] {
  const rows: MetaSpend[] = [];
  const campaigns = demoCampaigns(pageIds);
  for (let day = Date.parse(`${since}T00:00:00Z`); day <= Date.parse(`${until}T00:00:00Z`); day += DAY) {
    const date = new Date(day).toISOString().slice(0, 10);
    for (const campaign of campaigns) {
      const roll = random(`${campaign}:${date}`);
      const impressions = roll.between(400, 1500);
      rows.push({ campaign, day: date, spendCents: roll.between(450, 1300), impressions, clicks: Math.round(impressions * (0.012 + roll.next() * 0.02)) });
    }
  }
  return rows;
}
