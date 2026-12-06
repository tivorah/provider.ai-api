/**
 * Merge sample people that duplicate an existing record of the same name
 * (created by an early run of db:seed:business). Shifts, invoices and payroll
 * move to the original record, then the sample duplicate is removed.
 *
 *   SEED_ORGANISATION_SLUG=<slug> [SEED_TARGET=<host>/<database>] npm run db:seed:dedupe
 *
 * Only touches records whose email is on the reserved ".example" domain. One transaction.
 */
import { createDatabaseClient } from "./connection.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const target = new URL(databaseUrl);
const local = ["localhost", "127.0.0.1", "::1"].includes(target.hostname);
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production");
if (!local && process.env.SEED_TARGET !== `${target.hostname}${target.pathname}`) throw new Error(`Remote clean-up requires SEED_TARGET=${target.hostname}${target.pathname}`);
const slug = process.env.SEED_ORGANISATION_SLUG;
if (!slug) throw new Error("SEED_ORGANISATION_SLUG is required");

const sql = createDatabaseClient(databaseUrl, 1);
try {
  const summary = await sql.begin(async (tx) => {
    const [organisation] = await tx`select id, name from organisations where slug=${slug}`;
    if (!organisation) throw new Error(`No organisation with slug "${slug}"`);

    const participants = await tx`
      select dup.id as duplicate_id, keep.id as keep_id, dup.first_name, dup.last_name
      from participants dup
      join lateral (select id from participants o where o.organisation_id=dup.organisation_id and o.id<>dup.id
        and lower(o.first_name)=lower(dup.first_name) and lower(o.last_name)=lower(dup.last_name)
        and coalesce(o.email,'') not like '%.example' order by o.created_at limit 1) keep on true
      where dup.organisation_id=${organisation.id} and dup.email like '%@participants.example'`;
    for (const row of participants) {
      await tx`update shifts set participant_id=${row.keep_id} where participant_id=${row.duplicate_id}`;
      await tx`update invoices set participant_id=${row.keep_id} where participant_id=${row.duplicate_id}`;
      await tx`delete from participants where id=${row.duplicate_id}`;
    }

    const employees = await tx`
      select dup.id as duplicate_id, keep.id as keep_id
      from employees dup
      join lateral (select id from employees o where o.organisation_id=dup.organisation_id and o.id<>dup.id
        and lower(o.first_name)=lower(dup.first_name) and lower(o.last_name)=lower(dup.last_name)
        and o.email not like '%.example' order by o.created_at limit 1) keep on true
      where dup.organisation_id=${organisation.id} and dup.email like ${`%@${slug}.example`}`;
    for (const row of employees) {
      await tx`update shifts set employee_id=${row.keep_id} where employee_id=${row.duplicate_id}`;
      // A pay period holds one line per employee: move the line unless the original already has one.
      await tx`update payroll_lines line set employee_id=${row.keep_id} where employee_id=${row.duplicate_id}
        and not exists (select 1 from payroll_lines other where other.pay_period_id=line.pay_period_id and other.employee_id=${row.keep_id})`;
      await tx`delete from payroll_lines where employee_id=${row.duplicate_id}`;
      await tx`delete from employees where id=${row.duplicate_id}`;
    }
    return `Merged ${participants.length} duplicate participants and ${employees.length} duplicate staff in ${organisation.name}.`;
  });
  process.stdout.write(`${summary}\n`);
} finally {
  await sql.end();
}
