/**
 * Sample homes for a seeded organisation: four SIL/SDA houses with rooms, rent, leases and managers, active
 * participants living in most rooms (with a few past residents, one move-out coming up, one booked move-in and
 * some empty rooms), and a handful of house notes.
 *
 *   SEED_ORGANISATION_SLUG=<slug> [SEED_TARGET=<host>/<database>] npm run db:seed:homes
 *
 * Safe to run again: a home that already exists (same name) is skipped. One transaction. Refuses NODE_ENV=production.
 * All homes and addresses are fictional.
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

interface RoomSeed { name: string; rent: number; features: string[]; available?: boolean }
interface HomeSeed {
  name: string; kind: "sil" | "sda" | "sil_sda" | "respite"; sda?: string; address: string; suburb: string; postcode: string; phone: string; landlord?: string;
  /** Lease start and end, in days from today. */
  lease?: [number, number]; staffing: string; features: string[]; access: string; rooms: RoomSeed[];
  /** For each room in order: what to put there ("live" someone now, "leaving" within weeks, "booked" to move in, "empty", "past" lived and left). */
  plan: Array<"live" | "leaving" | "booked" | "empty" | "past">;
}
const homes: HomeSeed[] = [
  {
    name: "Banksia House", kind: "sil_sda", sda: "improved_liveability", address: "14 Banksia Street", suburb: "Northmead", postcode: "2152", phone: "02 9630 1144", landlord: "Western Living SDA Pty Ltd",
    lease: [-700, 40], staffing: "1:3 days, 1 active overnight", features: ["Step-free entry", "Accessible bathroom", "Fire sprinklers", "Backyard", "Off-street parking"],
    access: "Key safe by the side gate. Park in the driveway, not on the street (bus stop). Check the whiteboard in the kitchen at handover.",
    rooms: [
      { name: "Room 1", rent: 245, features: ["Ensuite", "Built-in wardrobe", "Ceiling hoist"] },
      { name: "Room 2", rent: 230, features: ["Built-in wardrobe", "Garden view"] },
      { name: "Room 3", rent: 230, features: ["Built-in wardrobe"] },
      { name: "Room 4", rent: 215, features: ["Air conditioning"] },
    ],
    plan: ["live", "live", "leaving", "past"],
  },
  {
    name: "Wattle Court", kind: "sil", address: "3/22 Wattle Court", suburb: "Baulkham Hills", postcode: "2153", phone: "02 9686 2210", landlord: "Private landlord (via Ray White)",
    lease: [-300, 420], staffing: "1:2 days, sleepover", features: ["Quiet street", "Close to shops", "Wi-Fi"],
    access: "Front door code is with the house leader. Bins go out Tuesday night.",
    rooms: [
      { name: "Front bedroom", rent: 260, features: ["Ensuite", "Air conditioning"] },
      { name: "Back bedroom", rent: 240, features: ["Garden view", "Air conditioning"] },
      { name: "Study room", rent: 200, features: ["Small room"], available: false },
    ],
    plan: ["live", "live", "empty"],
  },
  {
    name: "Grevillea Villa", kind: "sda", sda: "high_physical_support", address: "8 Grevillea Close", suburb: "Kellyville", postcode: "2155", phone: "02 8883 4019", landlord: "Hills SDA Housing",
    lease: [-120, 1700], staffing: "1:2 days, 1 active overnight, nurse on call", features: ["Ceiling hoists", "Emergency power", "Assistive tech", "Wide doorways", "Fire sprinklers"],
    access: "Use the ramp entrance on the left. The emergency power test is the first Monday of the month.",
    rooms: [
      { name: "Suite A", rent: 275, features: ["Ceiling hoist", "Ensuite", "Smart home controls"] },
      { name: "Suite B", rent: 275, features: ["Ceiling hoist", "Ensuite", "Smart home controls"] },
      { name: "Suite C", rent: 275, features: ["Ceiling hoist", "Ensuite"] },
      { name: "Suite D", rent: 275, features: ["Ceiling hoist", "Ensuite"] },
      { name: "Suite E", rent: 260, features: ["Ensuite"] },
    ],
    plan: ["live", "live", "booked", "empty", "live"],
  },
  {
    name: "Lilly Pilly Respite", kind: "respite", address: "51 Lilly Pilly Avenue", suburb: "Castle Hill", postcode: "2154", phone: "02 9899 7302",
    staffing: "1:2 for each stay", features: ["Pool (fenced)", "Sensory room", "Step-free entry"],
    access: "Stays are booked through the roster. Check the welcome pack is on each bed before a guest arrives.",
    rooms: [
      { name: "Blue room", rent: 0, features: ["Sensory lighting"] },
      { name: "Green room", rent: 0, features: ["Twin beds"] },
    ],
    plan: ["empty", "past"],
  },
];
const notes: Array<[home: string, category: "general" | "maintenance" | "safety" | "handover", body: string, resolved: boolean, daysAgo: number]> = [
  ["Banksia House", "maintenance", "Hot water is slow to come through in the main bathroom. Plumber booked for Thursday morning.", false, 2],
  ["Banksia House", "handover", "New fridge delivered. Old one goes out with council clean-up next week.", false, 5],
  ["Banksia House", "safety", "Smoke alarm in the hallway tested and working.", true, 21],
  ["Wattle Court", "general", "Residents' meeting moved to Sunday afternoons, after lunch.", false, 9],
  ["Wattle Court", "maintenance", "Back screen door does not latch. Reported to the agent.", false, 4],
  ["Grevillea Villa", "safety", "Hoist in Suite B serviced and tagged. Next service due in six months.", true, 30],
  ["Grevillea Villa", "handover", "Suite C is being set up for the new resident: bed and hoist sling arrive Monday.", false, 1],
];

const isoDate = (date: Date) => date.toISOString().slice(0, 10);

const sql = createDatabaseClient(databaseUrl, 1);
try {
  const summary = await sql.begin(async (tx) => {
    const [organisation] = await tx`select id, name, coalesce(timezone, 'Australia/Sydney') as zone from organisations where slug = ${slug}`;
    if (!organisation) throw new Error(`No organisation with slug "${slug}"`);
    const today = new Date(`${new Intl.DateTimeFormat("en-CA", { timeZone: organisation.zone as string }).format(new Date())}T00:00:00Z`);
    const day = (offset: number) => isoDate(new Date(today.getTime() + offset * 86_400_000));
    const [owner] = await tx`select u.id from users u join memberships m on m.user_id = u.id where m.organisation_id = ${organisation.id} and m.role in ('owner', 'administrator') order by m.role desc, u.created_at limit 1`;
    const leaders = await tx`select id, first_name, last_name from employees where organisation_id = ${organisation.id} and status = 'active' order by (job_title ilike '%leader%' or job_title ilike '%senior%') desc, created_at limit 4`;
    // People who do not already live somewhere, in a stable order, so a re-run never doubles anyone up.
    const people = await tx`select id, first_name, last_name from participants p where organisation_id = ${organisation.id} and status = 'active'
      and not exists (select 1 from home_residencies r where r.participant_id = p.id) order by created_at, id`;
    let nextPerson = 0;
    const person = () => people[nextPerson++];
    let added = 0, residents = 0;

    for (const [index, home] of homes.entries()) {
      if ((await tx`select 1 from homes where organisation_id = ${organisation.id} and lower(name) = lower(${home.name})`).length) continue;
      const leader = leaders[index % Math.max(1, leaders.length)];
      const [row] = await tx`insert into homes (organisation_id, name, kind, sda_category, address_line, suburb, state, postcode, phone, manager_employee_id, landlord, lease_starts_on, lease_ends_on, staffing, features, access_notes, created_by, created_at, updated_at)
        values (${organisation.id}, ${home.name}, ${home.kind}, ${home.sda ?? null}, ${home.address}, ${home.suburb}, 'NSW', ${home.postcode}, ${home.phone}, ${leader?.id ?? null}, ${home.landlord ?? null},
          ${home.lease ? day(home.lease[0]) : null}, ${home.lease ? day(home.lease[1]) : null}, ${home.staffing}, ${home.features}, ${home.access}, ${owner?.id ?? null}, now() - interval '200 days', now())
        returning id`;
      added += 1;
      for (const [position, room] of home.rooms.entries()) {
        const [roomRow] = await tx`insert into home_rooms (organisation_id, home_id, name, features, weekly_rent, available, position)
          values (${organisation.id}, ${row!.id}, ${room.name}, ${room.features}, ${room.rent || null}, ${room.available ?? true}, ${position}) returning id`;
        const plan = home.plan[position];
        const stay = async (movesIn: number, movesOut: number | null, reason?: string) => {
          const who = person();
          if (!who) return;
          await tx`insert into home_residencies (organisation_id, home_id, room_id, participant_id, moves_in_on, moves_out_on, move_out_reason, created_by)
            values (${organisation.id}, ${row!.id}, ${roomRow!.id}, ${who.id}, ${day(movesIn)}, ${movesOut === null ? null : day(movesOut)}, ${reason ?? null}, ${owner?.id ?? null})`;
          residents += 1;
        };
        if (plan === "live") await stay(-400 - position * 90, null);
        if (plan === "leaving") await stay(-520, 24, "Moving closer to family");
        if (plan === "booked") await stay(12, null);
        if (plan === "past") await stay(-600, -45, "Moved to a home with more support");
      }
      for (const [, category, body, resolved, daysAgo] of notes.filter(([name]) => name === home.name)) {
        const author = leader ? `${leader.first_name} ${leader.last_name}` : "House leader";
        await tx`insert into home_notes (organisation_id, home_id, category, body, resolved_at, author_name, created_at)
          values (${organisation.id}, ${row!.id}, ${category}, ${body}, ${resolved ? tx`now() - make_interval(days => ${daysAgo - 1})` : null}, ${author}, now() - make_interval(days => ${daysAgo}))`;
      }
    }
    return `Added ${added} homes and ${residents} stays in ${organisation.name}.`;
  });
  process.stdout.write(`${summary}\n`);
} finally {
  await sql.end();
}
