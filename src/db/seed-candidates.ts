/**
 * Add more people to a sample-seeded organisation's recruitment board, spread across every stage.
 * Safe to run twice: a person already on file (same email) is skipped, and nobody is changed or removed.
 *
 *   SEED_ORGANISATION_SLUG=<slug> [SEED_TARGET=<host>/<database>] npm run db:seed:candidates
 *
 * Only runs on organisations that were sample-seeded. One transaction.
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

/** first name, last name, stage, match score, source, location, days since applied, note */
const people: Array<[string, string, string, number, string, string, number, string]> = [
  ["Grace", "Patel", "applied", 0, "careers", "Parramatta, NSW", 0, "Two years in aged care, moving into disability support."],
  ["Marcus", "Bell", "applied", 77, "SEEK", "Blacktown, NSW", 1, "Certificate III in Individual Support. Available weekends."],
  ["Aisha", "Rahman", "applied", 84, "careers", "Auburn, NSW", 1, "Speaks Arabic and English. Own car."],
  ["Tom", "Fitzgerald", "applied", 71, "Indeed", "Penrith, NSW", 2, "Student nurse looking for casual shifts."],
  ["Lucy", "Zhang", "screening", 89, "careers", "Ryde, NSW", 3, "Four years in community access. Screening check current."],
  ["Ben", "O'Connor", "screening", 80, "Referral", "Liverpool, NSW", 4, "Referred by Ava Williams. Sleepover experience."],
  ["Fatima", "Ali", "screening", 86, "SEEK", "Bankstown, NSW", 5, "Certificate IV in Disability. Medication competency."],
  ["Jack", "Morrison", "interview", 92, "careers", "Parramatta, NSW", 6, "Interview booked. Strong references from current provider."],
  ["Nina", "Kowalski", "interview", 88, "LinkedIn", "Sydney, NSW", 7, "Support coordination background, five years."],
  ["Samir", "Haddad", "interview", 83, "SEEK", "Blacktown, NSW", 8, "Second interview with the team leader."],
  ["Emily", "Tran", "offer", 95, "careers", "Ryde, NSW", 9, "Verbal offer accepted. Waiting on paperwork."],
  ["Oscar", "Bennett", "offer", 90, "Referral", "Penrith, NSW", 10, "Offer sent. Can start in two weeks."],
  ["Chloe", "Nguyen", "rejected", 62, "Indeed", "Hornsby, NSW", 12, "No current screening check and not able to obtain one yet."],
  ["Ryan", "Cooper", "rejected", 55, "SEEK", "Campbelltown, NSW", 14, "Availability did not match the role."],
];

const sql = createDatabaseClient(databaseUrl, 1);
try {
  const summary = await sql.begin(async (tx) => {
    const [organisation] = await tx`select id, name, slug from organisations where slug=${slug}`;
    if (!organisation) throw new Error(`No organisation with slug "${slug}"`);
    const [seeded] = await tx`select 1 from audit_events where organisation_id=${organisation.id} and action in ('workspace.seeded', 'workspace.sample-data-seeded') limit 1`;
    if (!seeded) throw new Error(`${organisation.name} was not sample-seeded; refusing to add sample candidates to a real workspace`);
    const jobs = await tx`select id from jobs where organisation_id=${organisation.id} and status='open' order by created_at`;
    if (!jobs.length) throw new Error(`${organisation.name} has no open jobs to attach candidates to. Run db:seed:jobs first.`);
    const domain = `${String(organisation.slug).replace(/-/g, "")}-applicants.example`;
    let added = 0;
    const byStage: Record<string, number> = {};
    for (const [index, [firstName, lastName, stage, score, source, location, daysAgo, notes]] of people.entries()) {
      // .example addresses can never belong to a real person.
      const email = `${firstName}.${lastName}`.toLowerCase().replace(/[^a-z.]/g, "") + `@${domain}`;
      const [existing] = await tx`select 1 from candidates where organisation_id=${organisation.id} and lower(email)=${email}`;
      if (existing) continue;
      await tx`insert into candidates (organisation_id, job_id, first_name, last_name, email, phone, location, stage, score, source, notes, created_at, updated_at)
        values (${organisation.id}, ${jobs[index % jobs.length]!.id}, ${firstName}, ${lastName}, ${email}, ${`04${String(10000000 + index * 733919).slice(0, 8)}`}, ${location}, ${stage}, ${score}, ${source}, ${notes},
          now() - make_interval(days => ${daysAgo}, hours => ${index % 9}), now() - make_interval(days => ${Math.max(0, daysAgo - 1)}))`;
      added += 1; byStage[stage] = (byStage[stage] ?? 0) + 1;
    }
    return `${organisation.name}: ${added} candidates added${added ? ` (${Object.entries(byStage).map(([stage, count]) => `${count} ${stage}`).join(", ")})` : ". Everyone was already on the board"}.`;
  });
  process.stdout.write(`${summary}\n`);
} finally {
  await sql.end();
}
