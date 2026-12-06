/**
 * Add an "IT administrator" role and one person who holds it to a sample-seeded organisation.
 * Safe to run twice: the role and the person are created only if missing, and nothing else is changed.
 *
 * The role follows least privilege: it manages settings, integrations and access, can read the team
 * list and the audit trail, and has no access to participants, shift notes or finance.
 *
 *   SEED_ORGANISATION_SLUG=<slug> SEED_USER_PASSWORD=<12+ characters> [SEED_TARGET=<host>/<database>] npm run db:seed:it-user
 *
 * Only runs on organisations that were sample-seeded. One transaction.
 */
import { hash } from "@node-rs/argon2";
import { createDatabaseClient } from "./connection.js";
import { permissionCatalogue } from "../domain.js";
import type { PermissionMap, Resource } from "../domain.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const target = new URL(databaseUrl);
const local = ["localhost", "127.0.0.1", "::1"].includes(target.hostname);
if (process.env.NODE_ENV === "production") throw new Error("Refusing to run with NODE_ENV=production");
if (!local && process.env.SEED_TARGET !== `${target.hostname}${target.pathname}`) throw new Error(`Remote seeding requires SEED_TARGET=${target.hostname}${target.pathname}`);
const slug = process.env.SEED_ORGANISATION_SLUG;
if (!slug) throw new Error("SEED_ORGANISATION_SLUG is required");
const password = process.env.SEED_USER_PASSWORD;
if (!password || password.length < 12) throw new Error("SEED_USER_PASSWORD must be at least 12 characters (it becomes the new person's password)");

const ROLE_NAME = "IT administrator";
const person = { firstName: "Jordan", lastName: "Blake" };

/** Everything the catalogue offers for the IT areas, read-only for the team list and audit trail, nothing else. */
const manages = /^(settings|integrations|access)$/;
const reads = /^(workforce|audit)$/;
const permissions = Object.fromEntries((Object.keys(permissionCatalogue) as Resource[]).flatMap((resource) => {
  const actions = manages.test(resource) ? [...permissionCatalogue[resource]] : reads.test(resource) ? permissionCatalogue[resource].filter((action) => action === "read") : [];
  return actions.length ? [[resource, actions]] : [];
})) as PermissionMap;

const sql = createDatabaseClient(databaseUrl, 1);
try {
  const summary = await sql.begin(async (tx) => {
    const [organisation] = await tx`select id, name, slug from organisations where slug=${slug}`;
    if (!organisation) throw new Error(`No organisation with slug "${slug}"`);
    const [seeded] = await tx`select 1 from audit_events where organisation_id=${organisation.id} and action in ('workspace.seeded', 'workspace.sample-data-seeded') limit 1`;
    if (!seeded) throw new Error(`${organisation.name} was not sample-seeded; refusing to add a sample person to a real workspace`);
    const [owner] = await tx`select user_id from memberships where organisation_id=${organisation.id} order by (role='owner') desc, created_at asc limit 1`;

    let [role] = await tx`select id from organisation_roles where organisation_id=${organisation.id} and lower(name)=lower(${ROLE_NAME})`;
    const roleCreated = !role;
    if (!role) [role] = await tx`insert into organisation_roles (organisation_id, name, description, base_role, permissions, created_by)
      values (${organisation.id}, ${ROLE_NAME}, 'Looks after workspace settings, integrations, and who has access.', 'auditor', ${tx.json(permissions)}, ${owner?.user_id ?? null}) returning id`;

    // The address uses the organisation's own slug, so it cannot collide with a real person's email.
    const email = `it.admin@${String(organisation.slug).replace(/-/g, "")}.com.au`;
    let [user] = await tx`select id from users where email=${email}`;
    const userCreated = !user;
    if (!user) {
      const passwordHash = await hash(password, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
      [user] = await tx`insert into users (email, first_name, last_name, password_hash, is_active) values (${email}, ${person.firstName}, ${person.lastName}, ${passwordHash}, true) returning id`;
    }
    // Sign-in is handled by the auth tables: the same id, with the password stored on a "credential" account.
    const [identity] = await tx`select 1 from auth_users where id=${user!.id}`;
    if (!identity) {
      const passwordHash = await hash(password, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
      await tx`insert into auth_users (id, name, email, created_at, updated_at) values (${user!.id}, ${`${person.firstName} ${person.lastName}`}, ${email}, now(), now())`;
      await tx`insert into auth_accounts (account_id, provider_id, user_id, password) values (${user!.id}, 'credential', ${user!.id}, ${passwordHash})`;
    }
    const [membership] = await tx`select 1 from memberships where organisation_id=${organisation.id} and user_id=${user!.id}`;
    if (!membership) {
      await tx`insert into memberships (organisation_id, user_id, role, custom_role_id) values (${organisation.id}, ${user!.id}, 'auditor', ${role!.id})`;
      await tx`insert into audit_events (organisation_id, actor_user_id, action, entity_type, entity_id, metadata) values (${organisation.id}, ${owner?.user_id ?? null}, 'workspace.sample-data-seeded', 'user', ${user!.id}, ${tx.json({ kind: "it-user", role: ROLE_NAME })})`;
    }
    return `${organisation.name}: role "${ROLE_NAME}" ${roleCreated ? "created" : "already existed"} (${Object.keys(permissions).join(", ")}); `
      + `${person.firstName} ${person.lastName} <${email}> ${userCreated ? "created with the password you supplied" : "already existed (password unchanged)"}${membership ? ", already a member" : ", added as a member"}.`;
  });
  process.stdout.write(`${summary}\n`);
} finally {
  await sql.end();
}
