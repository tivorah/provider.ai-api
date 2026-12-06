/**
 * Sample leads for a seeded organisation: lead settings, three sources (website form, Facebook ads, Google Ads), and
 * fourteen fictional enquiries spread across the pipeline, each with its conversation, a few replies waiting for
 * approval, and won and lost leads so the reports have something to show.
 *
 *   SEED_ORGANISATION_SLUG=<slug> [SEED_TARGET=<host>/<database>] npm run db:seed:leads
 *
 * Safe to run again: it does nothing when the organisation already has leads. One transaction. No AI is called.
 * Refuses NODE_ENV=production. Every person, email address and phone number here is made up.
 */
import { createDatabaseClient } from "./connection.js";
import { newToken } from "../leads/store.js";
import { scoreLead, templateFollowUp, templateReply, type LeadFacts, type LeadSettings, type LeadStage } from "../leads/rules.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const target = new URL(databaseUrl);
const local = ["localhost", "127.0.0.1", "::1"].includes(target.hostname);
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production");
if (!local && process.env.SEED_TARGET !== `${target.hostname}${target.pathname}`) throw new Error(`Remote seeding requires SEED_TARGET=${target.hostname}${target.pathname}`);
const slug = process.env.SEED_ORGANISATION_SLUG;
if (!slug) throw new Error("SEED_ORGANISATION_SLUG is required");

const settings: LeadSettings = {
  services: ["sil", "sta", "personal_care", "community", "in_home", "household", "transport"], serviceArea: ["2145-2160", "Castle Hill", "Kellyville", "Baulkham Hills"],
  respondWithinHours: 4, followUpAfterDays: 3, maxFollowUps: 2, signature: "Warm regards,\nThe intake team", aiMonthlyLimit: 500,
  replyGuidance: "We have a SIL vacancy at Grevillea Villa (high physical support) and respite rooms most weekends. Intake calls happen within two business days. Ask for the plan manager's details when the plan is plan-managed.",
};

type Source = "form" | "meta" | "google" | "phone" | "referral";
interface Sample {
  source: Source; hoursAgo: number; stage: LeadStage; facts: Partial<LeadFacts> & { contactName: string }; summary: string; message: string;
  /** Hours after arriving that we first answered; absent = not yet. */ answeredAfter?: number; theyReplied?: string; draft?: "reply" | "follow_up"; lost?: string; campaign?: string; note?: string; next?: [string, number];
}
const samples: Sample[] = [
  { source: "form", hoursAgo: 1.5, stage: "new", draft: "reply", facts: { contactName: "Rebecca Moore", contactEmail: "rebecca.moore@example.com", contactPhone: "0412555013", relationship: "family", participantName: "Oscar Moore", funding: "plan", services: ["community", "personal_care"], suburb: "Kellyville", state: "NSW", postcode: "2155", startTiming: "now", hoursPerWeek: 10, needs: "Oscar is 22 with an intellectual disability and wants to get out more: gym, shopping and a weekly social group. Some help with showering in the mornings." },
    summary: "Rebecca is asking for her son Oscar, 22, who has an intellectual disability. She wants community access (gym, shopping, a social group) and morning personal care, about 10 hours a week, starting as soon as possible. Plan-managed. Still to find out: the plan manager and preferred days.", message: "Hi, my son Oscar (22) has an intellectual disability and is home a lot since finishing his course. We're looking for someone to take him to the gym, shopping and a social group, and help with his shower in the mornings. About 10 hours a week, as soon as possible. He's plan managed. Thanks, Rebecca" },
  { source: "meta", hoursAgo: 5, stage: "new", draft: "reply", campaign: "Respite weekends: Hills District", facts: { contactName: "Daniel Okafor", contactEmail: "daniel.okafor@example.com", contactPhone: "0423555027", relationship: "family", participantName: "Amara Okafor", funding: "ndia", services: ["sta"], suburb: "Castle Hill", state: "NSW", postcode: "2154", startTiming: "month", needs: "A weekend of respite each month for Amara, 15, who uses a wheelchair." },
    summary: "Daniel is asking about monthly weekend respite for his daughter Amara, 15, who uses a wheelchair. NDIA-managed. Would like to start within a few weeks. Still to find out: Amara's NDIS number and any equipment she needs overnight.", message: "Full name: Daniel Okafor\nWhat support are you looking for?: Respite weekend once a month for my daughter (15, wheelchair user)\nHow is the plan managed?: NDIA managed\nSuburb: Castle Hill" },
  { source: "google", hoursAgo: 26, stage: "new", draft: "reply", campaign: "SIL vacancies", facts: { contactName: "Priya Raman", contactEmail: "priya.raman@example.com", contactPhone: "0434555041", relationship: "support_coordinator", participantName: "Kevin Doyle", funding: "ndia", ndisNumber: "430555111", services: ["sil"], suburb: "Rouse Hill", state: "NSW", postcode: "2155", startTiming: "now", needs: "Kevin, 41, has an acquired brain injury and is ready to leave hospital. Needs 24/7 SIL with a ceiling hoist." },
    summary: "Priya, a support coordinator, is looking for a SIL place for Kevin, 41, with an acquired brain injury, ready for discharge. Needs 24/7 support and a ceiling hoist. NDIA-managed, NDIS number given. Urgent.", message: "Name: Priya Raman\nI am: Support coordinator\nParticipant: Kevin Doyle, NDIS 430555111\nLooking for: SIL vacancy with hoist, discharge from Westmead in 2 weeks\nSuburb: Rouse Hill" },
  { source: "form", hoursAgo: 50, stage: "contacted", answeredAfter: 1.2, theyReplied: "Thanks for getting back to me. Mondays and Wednesdays suit best. Her plan manager is Hills Plan Partners.", draft: "reply", facts: { contactName: "Helen Wu", contactEmail: "helen.wu@example.com", contactPhone: "0445555062", relationship: "self", participantName: "", funding: "plan", planManager: "Hills Plan Partners", services: ["household", "in_home"], suburb: "Baulkham Hills", state: "NSW", postcode: "2153", startTiming: "month", hoursPerWeek: 4, needs: "Helen, 58, has MS and needs help with cleaning and meals at home." },
    summary: "Helen, 58, has MS and lives alone. She wants help at home with cleaning and meal preparation, about 4 hours a week, within the next few weeks. Plan-managed through Hills Plan Partners.", message: "Hello, I have MS and am finding it hard to keep up with cleaning and cooking. Could someone come twice a week for a couple of hours? I'm plan managed." },
  { source: "phone", hoursAgo: 75, stage: "contacted", answeredAfter: 0, draft: "follow_up", facts: { contactName: "Tom Barker", contactPhone: "0456555078", contactEmail: "tom.barker@example.com", relationship: "family", participantName: "Lily Barker", funding: "self", services: ["community", "transport"], suburb: "Bella Vista", state: "NSW", postcode: "2153", startTiming: "unknown", needs: "Lily, 19, autistic, needs transport to TAFE and support at a weekly art class." },
    summary: "Tom called about his daughter Lily, 19, who is autistic. She needs transport to TAFE and support at a weekly art class. Self-managed. Start date not decided.", message: "Tom rang about his daughter Lily (19, autistic). Needs transport to TAFE 3 days and support at art class Thursdays. Self-managed. Will think about start date.", note: "Lily prefers a female worker who likes art. Ask Ava." },
  { source: "form", hoursAgo: 120, stage: "qualified", answeredAfter: 0.6, theyReplied: "Yes please, a meet and greet next week would be great.", facts: { contactName: "Margaret Ellis", contactEmail: "margaret.ellis@example.com", contactPhone: "0467555089", relationship: "family", participantName: "Peter Ellis", funding: "plan", ndisNumber: "430555222", services: ["sil", "personal_care"], suburb: "Kellyville", state: "NSW", postcode: "2155", startTiming: "month", needs: "Peter, 34, cerebral palsy, uses a power wheelchair; wants to move out of the family home into shared living." },
    summary: "Margaret is asking for her son Peter, 34, who has cerebral palsy and uses a power wheelchair. He wants to move out of home into shared supported living. Plan-managed, NDIS number given. A good match for the Grevillea Villa vacancy.", message: "Our son Peter is 34 and has CP. He's ready to move out of home and we're looking for a SIL house with other young men. He's plan managed, NDIS 430555222.", next: ["Meet and greet at Grevillea Villa", 3] },
  { source: "referral", hoursAgo: 160, stage: "intake", answeredAfter: 2, facts: { contactName: "Dr Sarah Lin", contactEmail: "s.lin@example.com", contactPhone: "0298555100", relationship: "health_professional", participantName: "Jacob Harris", funding: "ndia", ndisNumber: "430555333", services: ["personal_care", "in_home"], suburb: "Castle Hill", state: "NSW", postcode: "2154", startTiming: "now", hoursPerWeek: 14, needs: "Jacob, 67, spinal injury, needs morning and evening personal care at home." },
    summary: "Dr Lin referred Jacob, 67, with a spinal cord injury, for morning and evening personal care at home, about 14 hours a week. NDIA-managed. Service agreement being prepared.", message: "Referral from Dr Sarah Lin, Hills Rehab: Jacob Harris, 67, T6 spinal injury, needs AM/PM personal care. NDIA managed, NDIS 430555333.", next: ["Send service agreement", 1] },
  { source: "meta", hoursAgo: 200, stage: "waitlist", answeredAfter: 3, campaign: "Respite weekends: Hills District", facts: { contactName: "Fatima Haddad", contactEmail: "fatima.haddad@example.com", contactPhone: "0478555114", relationship: "family", participantName: "Yusuf Haddad", funding: "plan", services: ["sta"], suburb: "Glenhaven", state: "NSW", postcode: "2156", startTiming: "later", needs: "Respite for Yusuf, 12, during school holidays." },
    summary: "Fatima wants school-holiday respite for her son Yusuf, 12. Plan-managed. Not urgent; on the waitlist for the January holidays.", message: "Interested in respite for my son over the school holidays. He's 12. Plan managed." },
  { source: "form", hoursAgo: 340, stage: "won", answeredAfter: 0.4, facts: { contactName: "Grace Nguyen", contactEmail: "grace.nguyen@example.com", contactPhone: "0489555125", relationship: "self", participantName: "", funding: "self", services: ["community"], suburb: "Norwest", state: "NSW", postcode: "2153", startTiming: "now", needs: "Wants support to join a choir and go to the library." },
    summary: "Grace wants community support to join a choir and visit the library. Self-managed. Started within the week.", message: "Hi, I'd like a support worker to come with me to choir and the library. I self-manage my plan." },
  { source: "google", hoursAgo: 420, stage: "won", answeredAfter: 1, campaign: "SIL vacancies", facts: { contactName: "Andrew Kelly", contactEmail: "andrew.kelly@example.com", contactPhone: "0490555136", relationship: "support_coordinator", participantName: "Sam Patel", funding: "ndia", ndisNumber: "430555444", services: ["sil"], suburb: "Kellyville", state: "NSW", postcode: "2155", startTiming: "now", needs: "SIL placement." },
    summary: "Support coordinator Andrew found a SIL place for Sam. NDIA-managed. Moved in.", message: "Looking for SIL vacancy for my participant Sam, NDIA managed." },
  { source: "form", hoursAgo: 380, stage: "lost", answeredAfter: 30, lost: "Chose another provider", facts: { contactName: "Mark Davies", contactEmail: "mark.davies@example.com", relationship: "family", participantName: "Ella Davies", funding: "plan", services: ["community"], suburb: "Penrith", state: "NSW", postcode: "2750", startTiming: "now", needs: "Community access in Penrith." },
    summary: "Mark wanted community access for his daughter Ella in Penrith, outside the service area. Answered after 30 hours; chose another provider.", message: "Looking for community access for my daughter Ella in Penrith." },
  { source: "meta", hoursAgo: 460, stage: "lost", answeredAfter: 2, lost: "No funding", campaign: "Respite weekends: Hills District", facts: { contactName: "Lucy Grant", contactEmail: "lucy.grant@example.com", relationship: "self", participantName: "", funding: "unknown", services: ["sta"], suburb: "Castle Hill", state: "NSW", postcode: "2154", startTiming: "unknown", needs: "" },
    summary: "Lucy asked about respite but is not on the NDIS yet and could not pay privately.", message: "How much is respite? I'm not on the NDIS yet." },
  { source: "phone", hoursAgo: 520, stage: "lost", answeredAfter: 0, lost: "Stopped replying", facts: { contactName: "Brian Walsh", contactPhone: "0401555147", relationship: "family", participantName: "Kate Walsh", funding: "plan", services: ["in_home"], suburb: "Kellyville", state: "NSW", postcode: "2155", startTiming: "month", needs: "" },
    summary: "Brian called about in-home support for his sister Kate. Two follow-ups went unanswered.", message: "Brian called about support at home for his sister Kate." },
  { source: "google", hoursAgo: 900, stage: "won", answeredAfter: 0.8, campaign: "SIL vacancies", facts: { contactName: "Olga Petrov", contactEmail: "olga.petrov@example.com", contactPhone: "0412555158", relationship: "family", participantName: "Ivan Petrov", funding: "plan", services: ["personal_care", "community"], suburb: "Baulkham Hills", state: "NSW", postcode: "2153", startTiming: "now", needs: "" },
    summary: "Olga arranged personal care and community access for her brother Ivan. Plan-managed. Became a participant.", message: "My brother needs personal care and community outings. Plan managed." },
];

const sql = createDatabaseClient(databaseUrl, 1);
try {
  const summary = await sql.begin(async (tx) => {
    const [organisation] = await tx`select id, name from organisations where slug = ${slug}`;
    if (!organisation) throw new Error(`No organisation with slug "${slug}"`);
    if ((await tx`select 1 from leads where organisation_id = ${organisation.id} limit 1`).length) return `${organisation.name} already has leads; nothing added.`;
    const people = await tx`select u.id, u.first_name from users u join memberships m on m.user_id = u.id where m.organisation_id = ${organisation.id} and m.role in ('owner', 'administrator', 'roster_coordinator') order by m.role desc, u.created_at limit 3`;
    const owner = people[0]?.id as string | undefined;
    await tx`insert into lead_settings (organisation_id, services, service_area, respond_within_hours, follow_up_after_days, max_follow_ups, signature, reply_guidance)
      values (${organisation.id}, ${settings.services}, ${settings.serviceArea}, ${settings.respondWithinHours}, ${settings.followUpAfterDays}, ${settings.maxFollowUps}, ${settings.signature}, ${settings.replyGuidance}) on conflict (organisation_id) do nothing`;
    const source = async (kind: string, name: string, extra: Record<string, unknown> = {}) => (await tx`insert into lead_sources (organisation_id, kind, name, token, settings, created_by, created_at)
      values (${organisation.id}, ${kind}, ${name}, ${newToken()}, ${tx.json(extra as never)}, ${owner ?? null}, now() - interval '60 days') returning id`)[0]!.id as string;
    const sources: Partial<Record<Source, string>> = { form: await source("web_form", "Website enquiry form"), meta: await source("meta", "Facebook lead ads", { pageId: "100000000000001" }), google: await source("google_ads", "Google Ads lead form", { googleKey: newToken().slice(0, 24) }) };
    const channel: Record<Source, string> = { form: "web_form", meta: "meta", google: "google_ads", phone: "phone", referral: "referral" };
    const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
    let count = 0, drafts = 0;
    for (const [index, sample] of samples.entries()) {
      const facts = { relationship: "unknown", participantName: "", funding: "unknown", services: [], startTiming: "unknown", needs: "", ...sample.facts } as LeadFacts;
      const { score, reasons } = scoreLead(facts, settings);
      const received = at(sample.hoursAgo);
      const answered = sample.answeredAfter !== undefined ? at(sample.hoursAgo - sample.answeredAfter) : null;
      const replied = sample.theyReplied ? at(Math.max(0.3, sample.hoursAgo - (sample.answeredAfter ?? 0) - 18)) : null;
      const leadOwner = people[index % Math.max(1, people.length)]?.id ?? null;
      const [lead] = await tx`insert into leads (organisation_id, source_id, channel, stage, contact_name, contact_email, contact_phone, relationship, participant_name, ndis_number, funding, plan_manager, services, suburb, postcode, state,
          hours_per_week, start_timing, needs, summary, triaged_by, score, score_reasons, campaign, owner_user_id, next_action, next_action_on, lost_reason, first_response_at, last_inbound_at, last_outbound_at, follow_ups_sent, received_at, created_at, updated_at)
        values (${organisation.id}, ${sources[sample.source] ?? null}, ${channel[sample.source]}, ${sample.stage}, ${facts.contactName}, ${facts.contactEmail ?? null}, ${facts.contactPhone ?? null}, ${facts.relationship}, ${facts.participantName}, ${facts.ndisNumber ?? null},
          ${facts.funding}, ${facts.planManager ?? null}, ${facts.services}, ${facts.suburb ?? null}, ${facts.postcode ?? null}, ${facts.state ?? null}, ${facts.hoursPerWeek ?? null}, ${facts.startTiming}, ${facts.needs}, ${sample.summary}, 'ai', ${score}, ${tx.json(reasons as never)},
          ${sample.campaign ?? null}, ${sample.stage === "new" ? null : leadOwner}, ${sample.next?.[0] ?? null}, ${sample.next ? new Date(Date.now() + sample.next[1] * 86_400_000).toISOString().slice(0, 10) : null}, ${sample.lost ?? null},
          ${answered}, ${replied ?? received}, ${answered}, ${sample.lost === "Stopped replying" ? 2 : 0}, ${received}, ${received}, ${replied ?? answered ?? received}) returning id`;
      const leadId = lead!.id as string;
      const message = (direction: string, kind: string, status: string, body: string, when: string, extra: { subject?: string; to?: string; ai?: boolean; purpose?: string; author?: string | null; approved?: boolean } = {}) =>
        tx`insert into lead_messages (organisation_id, lead_id, direction, kind, status, purpose, subject, body, to_address, from_address, ai_drafted, author_user_id, approved_by, approved_at, sent_at, sent_via, created_at, updated_at)
          values (${organisation.id}, ${leadId}, ${direction}, ${kind}, ${status}, ${extra.purpose ?? "reply"}, ${extra.subject ?? ""}, ${body}, ${extra.to ?? null}, ${direction === "in" ? facts.contactEmail ?? null : null}, ${extra.ai ?? false}, ${extra.author ?? null},
            ${extra.approved ? leadOwner : null}, ${extra.approved ? when : null}, ${status === "sent" ? when : null}, ${status === "sent" ? "provider" : null}, ${when}, ${when})`;
      await message("in", ["phone", "referral"].includes(sample.source) ? "call" : "form", sample.source === "phone" ? "received" : "received", sample.message, received, { subject: ["phone", "referral"].includes(sample.source) ? "" : "Enquiry from your website form" });
      if (answered) {
        if (sample.source === "phone" || !facts.contactEmail) await message("out", "call", "logged", "Called back and talked through what they need.", answered, { author: leadOwner });
        else { const first = templateReply(facts, organisation.name as string, settings); await message("out", "email", "sent", first.body, answered, { subject: first.subject, to: facts.contactEmail, ai: true, approved: true }); }
      }
      if (sample.theyReplied && replied) await message("in", "email", "received", sample.theyReplied, replied, { subject: "Re: Thanks for your enquiry" });
      if (sample.note) await message("internal", "note", "logged", sample.note, at(sample.hoursAgo - 0.5), { author: leadOwner });
      if (sample.draft && facts.contactEmail) {
        const draft = sample.draft === "follow_up" ? templateFollowUp(facts, organisation.name as string, settings, 1, false) : templateReply(facts, organisation.name as string, settings);
        await message("out", "email", "draft", draft.body, at(Math.max(0.1, (replied ? (Date.now() - Date.parse(replied)) / 3_600_000 : sample.hoursAgo) - 0.05)), { subject: draft.subject, to: facts.contactEmail, ai: true, purpose: sample.draft });
        drafts += 1;
      }
      // The stage history, so the funnel counts everyone who passed each step.
      const path: LeadStage[] = ["new", ...(["contacted", "qualified", "intake", "waitlist", "won", "lost"] as LeadStage[]).slice(0, Math.max(0, ["contacted", "qualified", "intake", "waitlist", "won"].indexOf(sample.stage) + 1))];
      if (sample.stage === "won") path.splice(0, path.length, "new", "contacted", "qualified", "intake", "won");
      if (sample.stage === "lost") path.splice(0, path.length, "new", "contacted", "lost");
      if (sample.stage === "waitlist") path.splice(0, path.length, "new", "contacted", "qualified", "waitlist");
      for (const [step, stage] of path.entries()) {
        await tx`insert into lead_stage_changes (organisation_id, lead_id, from_stage, to_stage, changed_by, changed_at)
          values (${organisation.id}, ${leadId}, ${step ? path[step - 1]! : null}, ${stage}, ${step ? leadOwner : null}, ${at(sample.hoursAgo - (step ? (sample.answeredAfter ?? 1) + step * 20 : 0))})`;
      }
      count += 1;
    }
    for (const id of Object.values(sources)) await tx`update lead_sources s set last_lead_at = (select max(received_at) from leads l where l.source_id = s.id) where s.id = ${id!}`;
    return `Added ${count} leads (${drafts} replies waiting for approval) and 3 sources in ${organisation.name}.`;
  });
  process.stdout.write(`${summary}\n`);
} finally {
  await sql.end();
}
