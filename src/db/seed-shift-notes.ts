/**
 * Give a sample-seeded organisation a realistic set of shift notes, so the Shift notes screen has work in it:
 * notes waiting for review, notes already approved, and a couple sent back to the worker.
 * Safe to run twice: it tops the organisation up to one set of notes and then adds nothing more. No shift is changed.
 *
 *   SEED_ORGANISATION_SLUG=<slug> [SEED_TARGET=<host>/<database>] npm run db:seed:shift-notes
 *
 * Only runs on organisations that were sample-seeded. One transaction. No audio is created.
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

/** What a worker might write, with {name} replaced by the participant's first name. */
const notes: Array<{ body: string; wellbeing: string; goals?: string; incident?: boolean; source?: "manual" | "ai_assisted" }> = [
  { body: "{name} was up and ready when I arrived. We made breakfast together and {name} did the toast and tea without prompting. Tidied the kitchen afterwards. Took morning medication at 8:15 am as charted.", wellbeing: "good", goals: "Prepared breakfast with one verbal prompt, down from three last week." },
  { body: "Travelled to the shopping centre by bus. {name} checked the timetable on their phone and tapped on by themselves. Bought the items on the list and paid with their own card. Home by 12:40 pm.", wellbeing: "great", goals: "Used public transport with me following at a distance, as agreed in the plan." },
  { body: "Quiet shift at home. {name} said they were tired and preferred not to go out, so we did a puzzle and some gardening. Ate a full lunch. No concerns.", wellbeing: "okay" },
  { body: "Attended the community art group for two hours. {name} sat with the same two people as last week and stayed for the whole session. Talked about the group all the way home.", wellbeing: "great", goals: "Stayed for the full session and started a conversation with another group member.", source: "ai_assisted" },
  { body: "{name} was unsettled at the start of the shift and did not want to shower. I gave space for twenty minutes, then offered a choice of now or after lunch. Chose after lunch and completed personal care with minimal support.", wellbeing: "low" },
  { body: "Physio exercises completed: all three sets, with a rest between each. {name} reported the left knee was sore afterwards, about 4 out of 10. Applied the cold pack as per the plan. Please check again on the next shift.", wellbeing: "okay", goals: "Completed the full exercise program for the third shift in a row." },
  { body: "While getting out of the car at the pool, {name} slipped on the wet kerb and grazed their right elbow. Cleaned and dressed it with the first aid kit. No head strike and no loss of balance afterwards. {name} chose to continue with the swim. Family informed by phone at 2:10 pm.", wellbeing: "okay", incident: true },
  { body: "Cooked a pasta dinner together. {name} chopped the vegetables with the adapted knife and set the table. Ate well and helped wash up. Evening medication taken at 6:30 pm.", wellbeing: "good", goals: "Second meal cooked this week towards the goal of three." },
  { body: "Medical appointment at 10:00 am with the GP. {name} explained the knee pain themselves. GP has referred for an X-ray; the form is in the red folder. Collected the new script on the way home.", wellbeing: "good" },
  { body: "{name} became distressed when the usual café was closed. Used the calming plan: quiet seat, slow breathing, and choosing another place from the picture cards. Settled within fifteen minutes and enjoyed the alternative.", wellbeing: "distressed", incident: false },
  { body: "Went ok. Did the usual.", wellbeing: "good" },
  { body: "Supported {name} with laundry and changing the bed. {name} sorted the washing by colour and hung it out. Reminded once about the pegs. Watched a film together in the afternoon.", wellbeing: "good", source: "ai_assisted" },
  { body: "Library visit. {name} returned last fortnight's books and chose two new ones, then used the computer to email their sister. Walked home through the park.", wellbeing: "great", goals: "Sent an email independently after I helped with sign-in." },
  { body: "Overnight shift. {name} went to bed at 9:45 pm and woke once at 2:20 am for the bathroom, then settled back without support. Up at 6:50 am in good spirits.", wellbeing: "good" },
];
const reviewComments = ["Please add what support {name} needed and how they were during the shift. One line is not enough for the record.", "Can you add the time the medication was given and who you spoke to at the family home?"];

const sql = createDatabaseClient(databaseUrl, 1);
try {
  const summary = await sql.begin(async (tx) => {
    const [organisation] = await tx`select id, name from organisations where slug=${slug}`;
    if (!organisation) throw new Error(`No organisation with slug "${slug}"`);
    const [seeded] = await tx`select 1 from audit_events where organisation_id=${organisation.id} and action in ('workspace.seeded', 'workspace.sample-data-seeded') limit 1`;
    if (!seeded) throw new Error(`${organisation.name} was not sample-seeded; refusing to add sample notes to a real workspace`);
    const [reviewer] = await tx`select user_id from memberships where organisation_id=${organisation.id} order by (role='owner') desc, created_at asc limit 1`;

    // Top up to one full set: a second run adds nothing, so the review queue does not keep growing.
    const [existing] = await tx`select count(*)::int as count from shift_notes where organisation_id=${organisation.id}`;
    const wanted = Math.max(0, notes.length - (existing?.count ?? 0));
    if (!wanted) return `${organisation.name}: already has ${existing?.count} shift notes. Nothing added.`;

    // Completed shifts from the last three weeks that have a worker and no note yet, newest first.
    const shifts = await tx`select s.id, s.participant_id, s.ends_at, coalesce(nullif(p.preferred_name, ''), p.first_name) as first_name, u.id as author_id
      from shifts s join participants p on p.id = s.participant_id join employees e on e.id = s.employee_id left join users u on lower(u.email) = lower(e.email)
      where s.organisation_id = ${organisation.id} and s.status = 'completed' and s.ends_at > now() - interval '21 days'
        and not exists (select 1 from shift_notes n where n.shift_id = s.id)
      order by s.ends_at desc limit ${wanted}`;

    const counts = { submitted: 0, approved: 0, returned: 0, incidents: 0 };
    let returned = 0;
    for (const [index, shift] of shifts.entries()) {
      const note = notes[index]!;
      // Newest first: the five most recent wait for review, the thin note and one other are sent back, the rest were approved.
      const thin = note.body.length < 40;
      const status = thin ? "returned" : index < 5 ? "submitted" : index === 8 && returned < 2 ? "returned" : "approved";
      const comment = status === "returned" ? reviewComments[returned++ % reviewComments.length]!.replaceAll("{name}", shift.first_name) : null;
      const written = new Date(new Date(shift.ends_at).getTime() + (8 + (index * 7) % 40) * 60_000);
      const reviewedAt = status === "submitted" ? null : new Date(written.getTime() + (3 + index % 5) * 3_600_000);
      await tx`insert into shift_notes (organisation_id, shift_id, participant_id, author_user_id, kind, body, wellbeing, goals, incident_occurred, source, status, reviewed_by, reviewed_at, review_comment, created_at, updated_at)
        values (${organisation.id}, ${shift.id}, ${shift.participant_id}, ${shift.author_id}, 'completion', ${note.body.replaceAll("{name}", shift.first_name)}, ${note.wellbeing}, ${note.goals ?? null}, ${note.incident ?? false}, ${note.source ?? "manual"},
          ${status}, ${status === "submitted" ? null : reviewer?.user_id ?? null}, ${reviewedAt}, ${comment}, ${written}, ${reviewedAt ?? written})`;
      counts[status as "submitted" | "approved" | "returned"] += 1;
      if (note.incident) counts.incidents += 1;
    }
    return `${organisation.name}: ${shifts.length} shift notes added (${counts.submitted} awaiting review, ${counts.approved} approved, ${counts.returned} returned to the worker; ${counts.incidents} with an incident flagged).`
      + (shifts.length < notes.length ? ` Only ${shifts.length} completed shifts in the last three weeks were without a note.` : "");
  });
  process.stdout.write(`${summary}\n`);
} finally {
  await sql.end();
}
