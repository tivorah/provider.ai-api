/** Where the links to other systems' records and the import history are kept. Every statement is scoped to one organisation. */
import { createDatabaseClient } from "../db/connection.js";
import type { ImportEntity, PeopleEntity } from "./types.js";

export interface ExistingParticipant { firstName: string; lastName: string; dateOfBirth?: string; email?: string; ndisNumber?: string }
export interface RosterParticipant { id: string; firstName: string; lastName: string; preferredName?: string; ndisNumber?: string }
export interface RosterWorker { id: string; firstName: string; lastName: string; email: string }
export interface RosterShift { participantId: string; employeeId?: string; startsAt: string; endsAt: string }
export interface ImportRun { id: string; entity: ImportEntity; sourceName?: string; added: number; skipped: number; failed: number; createdAt: string }
/** The tables arrive with a database update; until it has been applied, reads answer as if nothing had been imported yet. */
const missingTable = (error: unknown) => (error as { code?: string }).code === "42P01";

export function createIntegrationStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 2);
  return {
    close: () => sql.end({ timeout: 2 }),
    /** Whether the database has the tables an import needs. */
    async ready() { try { await sql`select 1 from integration_records limit 1`; return true; } catch (error) { if (missingTable(error)) return false; throw error; } },
    async participants(organisationId: string): Promise<ExistingParticipant[]> {
      const rows = await sql`select lower(first_name) as first_name, lower(last_name) as last_name, date_of_birth::text as date_of_birth, lower(email) as email, ndis_number from participants where organisation_id = ${organisationId}`;
      return rows.map((row) => ({ firstName: row.first_name as string, lastName: row.last_name as string, dateOfBirth: (row.date_of_birth as string) ?? undefined, email: (row.email as string) ?? undefined, ndisNumber: (row.ndis_number as string) ?? undefined }));
    },
    async workerEmails(organisationId: string): Promise<string[]> {
      return (await sql`select lower(email) as email from employees where organisation_id = ${organisationId}`).map((row) => row.email as string);
    },
    /** The other system's IDs already brought in, leaving out any whose record has since been removed here. */
    async linked(organisationId: string, provider: string, entity: PeopleEntity): Promise<string[]> {
      try {
        const rows = entity === "participants"
          ? await sql`select r.external_id from integration_records r where r.organisation_id = ${organisationId} and r.provider = ${provider} and r.entity = 'participants' and exists (select 1 from participants p where p.id = r.local_id)`
          : await sql`select r.external_id from integration_records r where r.organisation_id = ${organisationId} and r.provider = ${provider} and r.entity = 'workers' and exists (select 1 from employees e where e.id = r.local_id)`;
        return rows.map((row) => row.external_id as string);
      } catch (error) { if (missingTable(error)) return []; throw error; }
    },
    async link(organisationId: string, provider: string, entity: PeopleEntity, externalId: string, localId: string) {
      await sql`insert into integration_records (organisation_id, provider, entity, external_id, local_id) values (${organisationId}, ${provider}, ${entity}, ${externalId}, ${localId})
        on conflict (organisation_id, provider, entity, external_id) do update set local_id = excluded.local_id, created_at = now()`;
    },
    async recordRun(organisationId: string, provider: string, entity: ImportEntity, run: { sourceName?: string; added: number; skipped: number; failed: number; actorUserId: string }) {
      try { await sql`insert into integration_runs (organisation_id, provider, entity, source_name, added, skipped, failed, actor_user_id) values (${organisationId}, ${provider}, ${entity}, ${run.sourceName ?? null}, ${run.added}, ${run.skipped}, ${run.failed}, ${run.actorUserId})`; }
      // Shifts and rates joined the history with a later database update. Until it is applied the import itself still works; only this line of history is missing.
      catch (error) { if ((error as { code?: string }).code !== "23514") throw error; }
    },
    /** Everyone a shift file can name, and the time zone its times are written in. */
    async rosterPeople(organisationId: string): Promise<{ timeZone: string; participants: RosterParticipant[]; workers: RosterWorker[] }> {
      const [organisation] = await sql`select timezone from organisations where id = ${organisationId}`;
      const participants = await sql`select id, first_name, last_name, preferred_name, ndis_number from participants where organisation_id = ${organisationId}`;
      const workers = await sql`select id, first_name, last_name, lower(email) as email from employees where organisation_id = ${organisationId}`;
      return {
        timeZone: (organisation?.timezone as string) ?? "Australia/Sydney",
        participants: participants.map((row) => ({ id: row.id as string, firstName: row.first_name as string, lastName: row.last_name as string, preferredName: (row.preferred_name as string) ?? undefined, ndisNumber: (row.ndis_number as string) ?? undefined })),
        workers: workers.map((row) => ({ id: row.id as string, firstName: row.first_name as string, lastName: row.last_name as string, email: row.email as string })),
      };
    },
    /** Shifts that are still on (not cancelled) and overlap a period: what a new shift could duplicate or clash with. */
    async shiftTimes(organisationId: string, from: Date, to: Date): Promise<RosterShift[]> {
      const rows = await sql`select participant_id, employee_id, starts_at, ends_at from shifts where organisation_id = ${organisationId} and status <> 'cancelled' and starts_at < ${to.toISOString()}::timestamptz and ends_at > ${from.toISOString()}::timestamptz limit 20000`;
      return rows.map((row) => ({ participantId: row.participant_id as string, employeeId: (row.employee_id as string) ?? undefined, startsAt: new Date(row.starts_at as string).toISOString(), endsAt: new Date(row.ends_at as string).toISOString() }));
    },
    async runs(organisationId: string, provider?: string): Promise<Array<ImportRun & { provider: string }>> {
      try {
        const rows = await sql`select * from integration_runs where organisation_id = ${organisationId} ${provider ? sql`and provider = ${provider}` : sql``} order by created_at desc limit ${provider ? 10 : 200}`;
        return rows.map((row) => ({ id: row.id as string, provider: row.provider as string, entity: row.entity as ImportEntity, sourceName: (row.source_name as string) ?? undefined, added: Number(row.added), skipped: Number(row.skipped), failed: Number(row.failed), createdAt: new Date(row.created_at as string).toISOString() }));
      } catch (error) { if (missingTable(error)) return []; throw error; }
    },
  };
}
export type IntegrationStore = ReturnType<typeof createIntegrationStore>;
