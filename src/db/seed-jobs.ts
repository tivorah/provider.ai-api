/**
 * Put a sample-seeded organisation's open roles on its careers page and the shared VivaWorkbench job board.
 * Safe to run any time, and safe to run twice:
 *  - an open role that already exists (same title) only gains the two public channels; nothing else changes
 *  - roles that are missing are created as open, with posting dates spread over the last three weeks
 *  - draft, paused and closed roles are left alone, and no candidates are created
 *  - four other fictional providers are added with three open roles each, so the shared board shows several
 *    organisations; they hold only job ads, have no members, and are marked as sample data
 *
 *   SEED_ORGANISATION_SLUG=<slug> [SEED_TARGET=<host>/<database>] npm run db:seed:jobs
 *
 * Only runs on organisations that were sample-seeded (db:seed or db:seed:business). One transaction.
 */
import { createDatabaseClient } from "./connection.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const target = new URL(databaseUrl);
const local = ["localhost", "127.0.0.1", "::1"].includes(target.hostname);
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production");
if (!local && process.env.SEED_TARGET !== `${target.hostname}${target.pathname}`) throw new Error(`Remote seeding requires SEED_TARGET=${target.hostname}${target.pathname}`);
const slug = process.env.SEED_ORGANISATION_SLUG;
if (!slug) throw new Error("SEED_ORGANISATION_SLUG is required");

const PUBLIC_CHANNELS = ["Careers page", "VivaWorkbench job board"];
/** Channel names a role may carry from before the rename, counted as the current one. */
const FORMER_NAMES: Record<string, string> = { "provider careers page": "careers page" };
const requirements = "What you’ll bring\n• A current NDIS Worker Screening Check (or willingness to obtain one)\n• First aid and CPR certificates\n• A driver’s licence and a reliable, insured vehicle\n• The right to work in Australia";

/** title, location, employment type, days since posted, description */
const roles: Array<[string, string, string, number, string]> = [
  ["Disability Support Worker", "Western Sydney, NSW", "Casual", 2,
    `Support participants with daily living and community access across Western Sydney.\n\nYou’ll work one to one with people in their homes and in the community, following each person’s support plan and goals. Shifts are a mix of mornings, afternoons and weekends, and we roster around your availability.\n\nWhat you’ll do\n• Personal care, meal preparation and household tasks\n• Transport to appointments, work, study and social activities\n• Clear shift notes after every visit\n\n${requirements}\n\nPaid under the SCHADS Award, with paid training and regular supervision.`],
  ["Senior Support Worker", "Parramatta, NSW", "Permanent part-time", 5,
    `Lead complex-support shifts and mentor newer team members.\n\nYou’ll support participants with higher needs, model good practice on shift and be the first point of contact for a small team of support workers.\n\nWhat you’ll do\n• Deliver and guide complex supports, including medication prompts and behaviour support plans\n• Buddy new starters through their first shifts\n• Raise risks and incidents early with the service manager\n\n${requirements}\n• Two or more years in disability support; Certificate IV in Disability is well regarded\n\nGuaranteed hours, with extra shifts available.`],
  ["Support Coordinator", "Sydney, NSW", "Full-time", 8,
    `Coordinate supports and build participant capacity across a caseload.\n\nYou’ll help participants understand their NDIS plan, connect with the right services and get the most from their funding.\n\nWhat you’ll do\n• Manage a caseload of participants across metropolitan Sydney\n• Link participants with providers and community services\n• Prepare plan review reports and keep clear case notes\n\nWhat you’ll bring\n• Experience in support coordination or case management\n• Sound knowledge of the NDIS price guide and plan management types\n• A current NDIS Worker Screening Check and driver’s licence\n\nHybrid work, a laptop and phone, and professional development leave.`],
  ["Community Access Worker", "Parramatta, NSW", "Casual", 1,
    `Support participants to take part in community activities across Western Sydney.\n\nYou’ll work one to one, following each person’s goals and routines — from the gym and the library to volunteering, sport and catching up with friends.\n\nWhat you’ll do\n• Plan outings with the participant and travel together\n• Build confidence with public transport, money handling and social skills\n• Record what went well and what to try next time\n\n${requirements}\n\nWeekday and weekend shifts available.`],
  ["Overnight Support Worker (Sleepover)", "Blacktown, NSW", "Casual", 3,
    `Provide overnight support in a supported independent living home in Blacktown.\n\nYou’ll help three housemates with their evening and morning routines and be on hand through the night. Shifts run from 9:00 pm to 7:00 am.\n\nWhat you’ll do\n• Evening meals, medication prompts and settling routines\n• Respond calmly if someone needs help overnight\n• Hand over to the morning team with clear notes\n\n${requirements}\n• Medication assistance training (we can arrange this)\n\nSleepover allowance paid under the SCHADS Award.`],
  ["Roster Coordinator", "Parramatta, NSW", "Full-time", 11,
    `Keep our roster full, fair and compliant.\n\nYou’ll match support workers to participants, fill open shifts and keep everyone informed when plans change. You’ll work closely with service managers and our support workers.\n\nWhat you’ll do\n• Build and publish the fortnightly roster\n• Fill unplanned vacancies and manage shift swaps\n• Check worker credentials, availability and award rules before assigning shifts\n\nWhat you’ll bring\n• Rostering or scheduling experience, ideally in disability or aged care\n• Calm, clear communication on the phone\n• Confidence with rostering software and spreadsheets\n\nMonday to Friday, office based in Parramatta with one work-from-home day.`],
  ["Registered Nurse – Community Complex Care", "Liverpool, NSW", "Permanent part-time", 14,
    `Deliver and oversee complex health supports for participants living at home.\n\nYou’ll provide nursing care in the community and train support workers in delegated tasks.\n\nWhat you’ll do\n• Complex bowel care, enteral feeding, catheter and wound care\n• Write and review health care plans\n• Assess and sign off worker competency for high intensity supports\n\nWhat you’ll bring\n• Current AHPRA registration as a Registered Nurse\n• Community or disability nursing experience\n• A current NDIS Worker Screening Check and driver’s licence\n\nThree days a week, with a company vehicle for visits.`],
  ["Team Leader – Supported Independent Living", "Penrith, NSW", "Full-time", 17,
    `Lead two supported independent living homes in the Penrith area.\n\nYou’ll be responsible for the quality of support in each home and for a team of around twelve support workers.\n\nWhat you’ll do\n• Supervise, coach and roster your team\n• Keep each participant’s plans, risk assessments and home records up to date\n• Work with families, support coordinators and allied health\n\nWhat you’ll bring\n• Experience leading a team in disability accommodation\n• Working knowledge of the NDIS Practice Standards\n• A current NDIS Worker Screening Check and driver’s licence\n\nA mix of office, home visits and some on-call.`],
  ["Behaviour Support Practitioner", "Sydney, NSW", "Full-time", 20,
    `Develop positive behaviour support plans that improve quality of life.\n\nYou’ll work with participants, families and support teams to understand behaviours of concern and reduce restrictive practices.\n\nWhat you’ll do\n• Complete functional behaviour assessments\n• Write interim and comprehensive behaviour support plans\n• Train support workers to put each plan into practice\n\nWhat you’ll bring\n• Suitability as an NDIS behaviour support practitioner (or eligibility to apply)\n• A degree in psychology, social work, occupational therapy or a related field\n• A current NDIS Worker Screening Check and driver’s licence\n\nRegular clinical supervision and a flexible diary.`],
  ["Weekend Support Worker", "Ryde, NSW", "Casual", 6,
    `Weekend shifts supporting participants in Ryde and the lower north shore.\n\nIdeal alongside study or weekday work. You’ll support people at home and out in the community on Saturdays and Sundays.\n\nWhat you’ll do\n• Personal care and help around the home\n• Community outings, sport and social activities\n• Shift notes after every visit\n\n${requirements}\n\nWeekend penalty rates under the SCHADS Award.`],
];

/**
 * Other sample providers, so the shared board reads like a marketplace and not one company's careers page.
 * They are fictional, hold nothing but these job ads, and nobody can sign in to them. Each is marked as
 * sample data in its audit trail (same marker the other seeds use), which is how this script recognises its own.
 */
const brief = (intro: string, duties: string[], bring: string[], close: string) => `${intro}\n\nWhat you’ll do\n${duties.map((line) => `• ${line}`).join("\n")}\n\nWhat you’ll bring\n${bring.map((line) => `• ${line}`).join("\n")}\n\n${close}`;
const screening = "A current NDIS Worker Screening Check (or willingness to obtain one)";
const companies: Array<{ name: string; slug: string; timezone: string; roles: Array<[string, string, string, number, string]> }> = [
  { name: "Wattlebrook Support Services", slug: "wattlebrook-support", timezone: "Australia/Melbourne", roles: [
    ["Disability Support Worker", "Footscray, VIC", "Casual", 1, brief("Support adults with intellectual disability at home and in the community across Melbourne’s inner west.", ["Daily living, cooking and household routines", "Community access, appointments and social outings", "Shift notes after every visit"], [screening, "First aid and CPR", "A driver’s licence and your own car"], "Flexible shifts under the SCHADS Award, with paid induction.")],
    ["Support Coordinator", "Sunshine, VIC", "Full-time", 9, brief("Help participants put their NDIS plans to work.", ["Manage a caseload across Melbourne’s west", "Connect participants with providers and community supports", "Prepare progress and plan reassessment reports"], ["Experience in support coordination or case management", "Good working knowledge of the NDIS", screening], "Hybrid working and monthly group supervision.")],
    ["House Supervisor – SIL", "Werribee, VIC", "Permanent part-time", 15, brief("Run a four-bedroom supported independent living home in Werribee.", ["Lead a team of eight support workers", "Keep rosters, plans and house records current", "Be the main contact for families and coordinators"], ["Two years in disability accommodation", "Medication administration competency", screening], "Thirty hours a week, Monday to Thursday.")],
  ] },
  { name: "Tidewater Community Care", slug: "tidewater-community-care", timezone: "Australia/Brisbane", roles: [
    ["Community Support Worker", "Southport, QLD", "Casual", 2, brief("One-to-one community support for participants on the Gold Coast.", ["Outings, sport, volunteering and social groups", "Travel training and building everyday skills", "Clear notes on what worked and what to try next"], [screening, "Queensland disability worker screening (yellow card) or eligibility", "A driver’s licence and comprehensively insured car"], "Weekday and weekend shifts available.")],
    ["Occupational Therapist", "Brisbane, QLD", "Full-time", 7, brief("Community occupational therapy for NDIS participants across greater Brisbane.", ["Functional capacity assessments and reports", "Home modification and assistive technology recommendations", "Therapy that builds independence at home and work"], ["AHPRA registration as an Occupational Therapist", "Community or disability experience (new graduates supported)", screening], "Company car, structured supervision and a generous training budget.")],
    ["Rostering Officer", "Robina, QLD", "Full-time", 12, brief("Join a small scheduling team that keeps support running every day of the week.", ["Fill and publish rosters for 120 support workers", "Handle late changes calmly and keep participants informed", "Check availability, credentials and award rules before assigning"], ["Rostering or scheduling experience", "A steady, friendly phone manner", "Confidence with rostering software"], "Office based in Robina with a rotating weekend on-call.")],
  ] },
  { name: "Redgum Ability Services", slug: "redgum-ability", timezone: "Australia/Adelaide", roles: [
    ["Disability Support Worker", "Glenelg, SA", "Casual", 0, brief("Support participants across Adelaide’s south-western suburbs.", ["Personal care and morning or evening routines", "Shopping, appointments and community activities", "Shift notes in the app before you leave"], [screening, "First aid and CPR", "A driver’s licence and reliable vehicle"], "Choose the shifts that suit you; penalty rates apply on weekends.")],
    ["Youth Support Worker", "Salisbury, SA", "Permanent part-time", 4, brief("Work with young people aged 12 to 18 living with disability in Adelaide’s north.", ["After-school and weekend support", "Help build routines, friendships and independence", "Work alongside families and behaviour support practitioners"], [screening, "A Working With Children Check", "Experience with young people; Certificate IV in Youth Work or Disability is well regarded"], "Twenty-four guaranteed hours a week.")],
    ["Quality and Compliance Officer", "Adelaide, SA", "Full-time", 16, brief("Keep our services safe, well documented and ready for audit.", ["Maintain the incident, complaints and risk registers", "Run internal audits against the NDIS Practice Standards", "Track worker credentials and follow up before they lapse"], ["Experience in quality, compliance or audit in disability or aged care", "Careful attention to detail", "Clear, plain written English"], "City office with two work-from-home days.")],
  ] },
  { name: "Saltbush Allied Health", slug: "saltbush-allied-health", timezone: "Australia/Perth", roles: [
    ["Speech Pathologist", "Joondalup, WA", "Permanent part-time", 3, brief("Mobile speech pathology for children and adults across Perth’s northern suburbs.", ["Communication and mealtime assessments", "Therapy at home, school and in the community", "Coaching for families and support workers"], ["Speech Pathology Australia membership (or eligibility)", "A current driver’s licence", screening], "Three or four days a week, with a capped caseload.")],
    ["Therapy Assistant", "Fremantle, WA", "Casual", 10, brief("Deliver therapy programs designed by our occupational therapists and physiotherapists.", ["Run exercise and skill-building sessions one to one", "Record progress for the treating therapist", "Travel between participants’ homes"], ["Studying or qualified in allied health assistance", "A driver’s licence and your own car", screening], "Ideal alongside allied health study.")],
    ["Positive Behaviour Support Practitioner", "Perth, WA", "Full-time", 19, brief("Write practical behaviour support plans that teams can actually follow.", ["Functional behaviour assessments", "Interim and comprehensive behaviour support plans", "Training and follow-up with support teams and families"], ["Suitability as an NDIS behaviour support practitioner, or eligibility to apply", "A relevant degree", screening], "Fortnightly clinical supervision and a flexible diary.")],
  ] },
];

const sql = createDatabaseClient(databaseUrl, 1);
try {
  const summary = await sql.begin(async (tx) => {
    const [organisation] = await tx`select id, name from organisations where slug=${slug}`;
    if (!organisation) throw new Error(`No organisation with slug "${slug}"`);
    const [seeded] = await tx`select 1 from audit_events where organisation_id=${organisation.id} and action in ('workspace.seeded', 'workspace.sample-data-seeded') limit 1`;
    if (!seeded) throw new Error(`${organisation.name} was not sample-seeded; refusing to add sample jobs to a real workspace`);
    const [owner] = await tx`select user_id from memberships where organisation_id=${organisation.id} order by (role='owner') desc, created_at asc limit 1`;
    if (!owner) throw new Error(`${organisation.name} has no members to post the jobs`);

    let created = 0, listed = 0;
    for (const [title, location, employmentType, daysAgo, description] of roles) {
      const [existing] = await tx`select id, channels from jobs where organisation_id=${organisation.id} and lower(title)=lower(${title}) and status='open' order by created_at limit 1`;
      if (existing) {
        const current = (existing.channels as string[]).map((channel) => channel.toLowerCase());
        const missing = PUBLIC_CHANNELS.filter((channel) => !current.map((name: string) => FORMER_NAMES[name] ?? name).includes(channel.toLowerCase()));
        if (missing.length) { await tx`update jobs set channels = channels || ${missing}::text[], updated_at=now() where id=${existing.id}`; listed += 1; }
        continue;
      }
      // A role with this title that is draft, paused or closed was put there on purpose: do not reopen or duplicate it.
      const [parked] = await tx`select 1 from jobs where organisation_id=${organisation.id} and lower(title)=lower(${title}) limit 1`;
      if (parked) continue;
      await tx`insert into jobs (organisation_id, title, location, employment_type, description, status, channels, created_by, created_at, updated_at)
        values (${organisation.id}, ${title}, ${location}, ${employmentType}, ${description}, 'open', ${PUBLIC_CHANNELS}::text[], ${owner.user_id}, now() - make_interval(days => ${daysAgo}), now())`;
      created += 1;
    }
    // Other sample providers on the shared board.
    let companiesAdded = 0, companyRoles = 0;
    for (const company of companies) {
      let [other] = await tx`select id from organisations where slug=${company.slug}`;
      if (other) {
        // A real workspace could already own this address: only touch organisations this script created.
        const [mine] = await tx`select 1 from audit_events where organisation_id=${other.id} and action='workspace.sample-data-seeded' and metadata->>'kind'='job-board-sample' limit 1`;
        if (!mine) continue;
      } else {
        [other] = await tx`insert into organisations (name, slug, timezone) values (${company.name}, ${company.slug}, ${company.timezone}) returning id`;
        await tx`insert into audit_events (organisation_id, actor_user_id, action, entity_type, entity_id, metadata) values (${other!.id}, ${owner.user_id}, 'workspace.sample-data-seeded', 'organisation', ${other!.id}, ${tx.json({ kind: "job-board-sample" })})`;
        companiesAdded += 1;
      }
      for (const [title, location, employmentType, daysAgo, description] of company.roles) {
        const [existing] = await tx`select 1 from jobs where organisation_id=${other!.id} and lower(title)=lower(${title}) limit 1`;
        if (existing) continue;
        await tx`insert into jobs (organisation_id, title, location, employment_type, description, status, channels, created_by, created_at, updated_at)
          values (${other!.id}, ${title}, ${location}, ${employmentType}, ${description}, 'open', ${PUBLIC_CHANNELS}::text[], ${owner.user_id}, now() - make_interval(days => ${daysAgo}, hours => 3), now())`;
        companyRoles += 1;
      }
    }

    const [open] = await tx`select count(*)::int as count, count(distinct organisation_id)::int as organisations from jobs where status='open' and channels && ${PUBLIC_CHANNELS.slice(1)}::text[]`;
    return `${organisation.name}: ${created} roles created, ${listed} existing roles added to the careers page and job board. `
      + `Other sample providers: ${companiesAdded} added with ${companyRoles} roles. `
      + `The VivaWorkbench job board now shows ${open?.count ?? 0} open roles from ${open?.organisations ?? 0} organisations.`;
  });
  process.stdout.write(`${summary}\n`);
} finally {
  await sql.end();
}
