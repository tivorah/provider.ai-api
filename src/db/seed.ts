import { hash } from "@node-rs/argon2";
import { createDatabaseClient } from "./connection.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const target = new URL(databaseUrl);
const databaseHost = target.hostname;
const local = ["localhost", "127.0.0.1", "::1"].includes(databaseHost);
if (process.env.NODE_ENV === "production" || (!local && process.env.SEED_TARGET !== `${databaseHost}${target.pathname}`)) throw new Error("Remote demo seeding requires a non-production environment and SEED_TARGET=host/database");
if (process.env.SEED_DEMO_DATA !== "true") throw new Error("Set SEED_DEMO_DATA=true to seed the local demo workspace");
const seedPassword = process.env.SEED_ADMIN_PASSWORD;
if (!seedPassword || seedPassword.length < 12) throw new Error("SEED_ADMIN_PASSWORD must be at least 12 characters");
const sql = createDatabaseClient(databaseUrl, 1);

try {
  let seeded = false;
  await sql.begin(async (tx) => {
    const [existingWorkspace] = await tx`select id from organisations where slug='harbour-care'`;
    if (existingWorkspace) return;
    const [otherWorkspace] = await tx`select id from organisations limit 1`;
    if (otherWorkspace) throw new Error("Demo seeding requires an empty database");
    const [existingOwner] = await tx`select id from users where email='owner@harbourcare.com.au'`;
    if (existingOwner) throw new Error("Seed owner account already exists without the demo workspace");
    const passwordHash = await hash(seedPassword, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
    await tx`insert into users (email, first_name, last_name, password_hash, is_active) values ('owner@harbourcare.com.au', 'Olivia', 'Williams', ${passwordHash}, true) on conflict (email) do nothing`;
    const [user] = await tx`select id from users where email='owner@harbourcare.com.au'`;
    const [organisation] = await tx`insert into organisations (name, slug) values ('Harbour Care', 'harbour-care') on conflict (slug) do update set name=excluded.name, updated_at=now() returning id`;
    if (!user || !organisation) throw new Error("SEED_WORKSPACE_FAILED");
    await tx`insert into memberships (organisation_id, user_id, role) values (${organisation.id}, ${user.id}, 'owner') on conflict (organisation_id, user_id) do nothing`;

    const accounts: Array<[string,string,string,string]> = [
      ['admin@harbourcare.com.au','Olivia','Williams','administrator'],
      ['accounts@harbourcare.com.au','Noah','Campbell','finance_officer'],
      ['quality@harbourcare.com.au','Sophia','Nguyen','compliance_manager'],
      ['people@harbourcare.com.au','Amara','Okafor','hr_manager'],
      ['roster1@harbourcare.com.au','Mia','Thompson','roster_coordinator'],
      ['roster2@harbourcare.com.au','Lachlan','Reid','roster_coordinator'],
      ['roster3@harbourcare.com.au','Chloe','Martin','roster_coordinator'],
      ['roster4@harbourcare.com.au','Henry','Wilson','roster_coordinator'],
      ['roster5@harbourcare.com.au','Zara','Ahmed','roster_coordinator'],
      ['ava.williams@harbourcare.com.au','Ava','Williams','support_worker'],
      ['liam.smith@harbourcare.com.au','Liam','Smith','support_worker'],
      ['amelia.taylor@harbourcare.com.au','Amelia','Taylor','support_worker'],
      ['jack.harris@harbourcare.com.au','Jack','Harris','support_worker'],
      ['auditor@harbourcare.com.au','Evelyn','Clark','auditor']
    ];
    for (const account of accounts) { await tx`insert into users (email,first_name,last_name,password_hash,is_active) values (${account[0]},${account[1]},${account[2]},${passwordHash},true) on conflict (email) do nothing`; const [memberUser] = await tx`select id from users where email=${account[0]}`; if (!memberUser) throw new Error("SEED_MEMBER_FAILED"); await tx`insert into memberships (organisation_id,user_id,role) values (${organisation.id},${memberUser.id},${account[3]}::role) on conflict (organisation_id,user_id) do nothing`; }

    const employeeRows: Array<[string,string,string,string,string]> = [
      ['Ava','Williams','ava.williams@harbourcare.com.au','Senior Support Worker','Permanent part-time'],
      ['Liam','Smith','liam.smith@harbourcare.com.au','Disability Support Worker','Casual'],
      ['Amelia','Taylor','amelia.taylor@harbourcare.com.au','Disability Support Worker','Permanent part-time'],
      ['Jack','Harris','jack.harris@harbourcare.com.au','Disability Support Worker','Casual']
    ];
    for (const item of employeeRows) await tx`insert into employees (organisation_id, first_name, last_name, email, job_title, employment_type, status) values (${organisation.id}, ${item[0]}, ${item[1]}, ${item[2]}, ${item[3]}, ${item[4]}, 'active') on conflict (organisation_id, email) do update set job_title=excluded.job_title, employment_type=excluded.employment_type, status='active', updated_at=now()`;

    const participantRows: Array<[string,string,string,string,string,string]> = [
      ['Ethan','Carter','Ethan','430112233','ethan.carter@example.com','active'],
      ['Grace','Martin','Grace','430223344','grace.martin@example.com','active'],
      ['Lucas','Brown','Lucas','430334455','lucas.brown@example.com','active'],
      ['Isla','Wilson','Isla','430445566','isla.wilson@example.com','active']
    ];
    for (const item of participantRows) await tx`insert into participants (organisation_id, first_name, last_name, preferred_name, ndis_number, email, status, communication_preferences, critical_alerts) values (${organisation.id}, ${item[0]}, ${item[1]}, ${item[2]}, ${item[3]}, ${item[4]}, ${item[5]}, '{}', ARRAY[]::text[]) on conflict (organisation_id, ndis_number) do update set first_name=excluded.first_name, last_name=excluded.last_name, status=excluded.status, updated_at=now()`;

    const [period] = await tx`insert into pay_periods (organisation_id, period_start, period_end, payment_date, status) values (${organisation.id}, '2026-09-01', '2026-09-14', '2026-09-17', 'review') on conflict (organisation_id, period_start, period_end) do update set payment_date=excluded.payment_date returning id`;
    if (!period) throw new Error("SEED_PAY_PERIOD_FAILED");
    const employees = await tx`select id, first_name from employees where organisation_id=${organisation.id} order by first_name`;
    const payroll: Array<[number,number,number,number,number,number,number,number,number,number]> = [
      [76,2,8,185.40,3421.80,694.00,410.62,0,3138.42,0],
      [68,4,12,96.00,3268.64,651.00,392.24,42.00,2967.88,0],
      [72,0,6,64.80,2982.24,574.00,357.87,0,2766.11,7.6],
      [61,3,10,122.00,3044.56,599.00,365.35,25.00,2785.91,0]
    ];
    for (let index=0; index<employees.length && index<payroll.length; index++) { const p=payroll[index]; const employee=employees[index]; if (!p || !employee) continue; await tx`insert into payroll_lines (organisation_id,pay_period_id,employee_id,classification,ordinary_hours,overtime_hours,penalty_hours,allowances,gross_pay,tax,superannuation,deductions,net_pay,leave_hours,status,source) values (${organisation.id},${period.id},${employee.id},'SCHADS Award Level 3.2',${p[0]},${p[1]},${p[2]},${p[3]},${p[4]},${p[5]},${p[6]},${p[7]},${p[8]},${p[9]},'review','{"basis":"approved roster and timesheets","award":"SCHADS"}'::jsonb) on conflict (pay_period_id,employee_id) do update set ordinary_hours=excluded.ordinary_hours,overtime_hours=excluded.overtime_hours,penalty_hours=excluded.penalty_hours,allowances=excluded.allowances,gross_pay=excluded.gross_pay,tax=excluded.tax,superannuation=excluded.superannuation,deductions=excluded.deductions,net_pay=excluded.net_pay,leave_hours=excluded.leave_hours,updated_at=now()`; }

    const participants = await tx`select id, first_name from participants where organisation_id=${organisation.id} order by first_name`;
    const amounts = [4280,2145.60,864.20,3168.40];
    for (let index=0; index<participants.length; index++) { const participant=participants[index]; const amount=amounts[index]; if (!participant || amount === undefined) continue; const ref=`INV-2026-${String(814-index).padStart(4,'0')}`; const [invoice]=await tx`insert into invoices (organisation_id,reference,participant_id,payer_name,payer_type,service_period_start,service_period_end,subtotal,total,status,due_date) values (${organisation.id},${ref},${participant.id},${index===0?'Bright Plan Management':index===1?'NDIA':'Self managed'},${index===1?'ndia_managed':index===0?'plan_managed':'self_managed'},'2026-08-01','2026-08-31',${amount},${amount},${index===2?'paid':'approved'},'2026-09-28') on conflict (organisation_id,reference) do update set total=excluded.total,status=excluded.status returning id`; if (!invoice) throw new Error("SEED_INVOICE_FAILED"); await tx`delete from invoice_lines where invoice_id=${invoice.id}`; await tx`insert into invoice_lines (invoice_id,support_item_number,description,service_date,quantity,unit_amount,line_total,evidence) values (${invoice.id},'04_104_0125_6_1','Community participation support','2026-08-14',10,${amount/10},${amount},'{"shiftApproved":true,"caseNoteComplete":true,"serviceAgreementValid":true}'::jsonb)`; }
    const rosterWorkers = await tx`select id from employees where organisation_id=${organisation.id} and status='active' order by first_name`;
    const rosterParticipants = await tx`select id from participants where organisation_id=${organisation.id} and status='active' order by first_name`;
    for (let index=0; index<Math.min(rosterWorkers.length, rosterParticipants.length); index++) {
      const worker = rosterWorkers[index]; const participant = rosterParticipants[index];
      if (!worker || !participant) continue;
      const startsAt = new Date(); startsAt.setDate(startsAt.getDate() + 1 + index); startsAt.setHours(9, 0, 0, 0);
      const endsAt = new Date(startsAt); endsAt.setHours(12, 0, 0, 0);
      await tx`insert into shifts (organisation_id, participant_id, employee_id, starts_at, ends_at, status, location, notes, created_by)
        select ${organisation.id}, ${participant.id}, ${worker.id}, ${startsAt}, ${endsAt}, 'published', 'Community support', 'Confirm goals and support needs with the participant.', ${user.id}
        where not exists (select 1 from shifts where organisation_id=${organisation.id} and participant_id=${participant.id} and employee_id=${worker.id} and starts_at=${startsAt})`;
    }
    await tx`insert into auth_users (id, name, email, created_at, updated_at)
      select u.id, trim(u.first_name || ' ' || u.last_name), u.email, u.created_at, u.updated_at
      from users u join memberships m on m.user_id=u.id where m.organisation_id=${organisation.id}
      on conflict (id) do nothing`;
    await tx`insert into auth_accounts (account_id, provider_id, user_id, password)
      select u.id::text, 'credential', u.id, u.password_hash
      from users u join memberships m on m.user_id=u.id where m.organisation_id=${organisation.id}
      on conflict (provider_id, account_id) do nothing`;
    await tx`insert into audit_events (organisation_id,actor_user_id,action,entity_type,entity_id,metadata) values (${organisation.id},${user.id},'workspace.seeded','organisation',${organisation.id},'{"dataset":"harbour-care-demo-v2"}'::jsonb)`;
    seeded = true;
  });
  process.stdout.write(seeded ? "Harbour Care demo data seeded successfully.\n" : "Harbour Care demo workspace already exists; no records changed.\n");
} finally { await sql.end(); }
