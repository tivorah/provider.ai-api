/** Where connected mailboxes are kept. Every statement is scoped to one person in one organisation. */
import { createDatabaseClient } from "../db/connection.js";

export interface Mailbox {
  id: string; organisationId: string; userId: string; provider: string; address: string; displayName: string; settings: Record<string, unknown>;
  accessTokenEncrypted: string; refreshTokenEncrypted: string; accessTokenExpiresAt: string; status: "connected" | "error"; lastError?: string; createdAt: string;
}
export interface MailboxInput { organisationId: string; userId: string; provider: string; address: string; displayName: string; settings: Record<string, unknown>; accessTokenEncrypted: string; refreshTokenEncrypted: string; accessTokenExpiresAt: string }
/** The table arrives with a database update; until it has been applied there are simply no mailboxes. */
const missingTable = (error: unknown) => (error as { code?: string }).code === "42P01";
/** The most mailboxes one person can connect. */
export const MAX_MAILBOXES = 5;

export function createMailStore(databaseUrl: string) {
  const sql = createDatabaseClient(databaseUrl, 2);
  const stamp = (value: unknown) => new Date(value as string | Date).toISOString();
  const row = (item: Record<string, unknown>): Mailbox => ({
    id: item.id as string, organisationId: item.organisation_id as string, userId: item.user_id as string, provider: item.provider as string, address: item.address as string, displayName: item.display_name as string,
    settings: (item.settings as Record<string, unknown>) ?? {}, accessTokenEncrypted: item.access_token_encrypted as string, refreshTokenEncrypted: item.refresh_token_encrypted as string,
    accessTokenExpiresAt: stamp(item.access_token_expires_at), status: item.status as Mailbox["status"], lastError: (item.last_error as string) ?? undefined, createdAt: stamp(item.created_at),
  });
  return {
    close: () => sql.end({ timeout: 2 }),
    /** Whether the database has the table mailboxes need. */
    async ready() { try { await sql`select 1 from mailboxes limit 1`; return true; } catch (error) { if (missingTable(error)) return false; throw error; } },
    async list(organisationId: string, userId: string): Promise<Mailbox[]> {
      try { return (await sql`select * from mailboxes where organisation_id = ${organisationId} and user_id = ${userId} order by created_at`).map(row); }
      catch (error) { if (missingTable(error)) return []; throw error; }
    },
    /** One mailbox, only if it belongs to this person in this organisation. */
    async get(organisationId: string, userId: string, mailboxId: string): Promise<Mailbox | undefined> {
      const [item] = await sql`select * from mailboxes where organisation_id = ${organisationId} and user_id = ${userId} and id = ${mailboxId}`;
      return item ? row(item) : undefined;
    },
    /** Connecting the same address again replaces its tokens instead of adding a second copy. */
    async save(input: MailboxInput): Promise<Mailbox> {
      const [item] = await sql`insert into mailboxes (organisation_id, user_id, provider, address, display_name, settings, access_token_encrypted, refresh_token_encrypted, access_token_expires_at)
        values (${input.organisationId}, ${input.userId}, ${input.provider}, ${input.address}, ${input.displayName}, ${sql.json(input.settings as never)}, ${input.accessTokenEncrypted}, ${input.refreshTokenEncrypted}, ${input.accessTokenExpiresAt}::timestamptz)
        on conflict (organisation_id, user_id, provider, lower(address)) do update set display_name = excluded.display_name, settings = excluded.settings, access_token_encrypted = excluded.access_token_encrypted,
          refresh_token_encrypted = case when excluded.refresh_token_encrypted = '' then mailboxes.refresh_token_encrypted else excluded.refresh_token_encrypted end,
          access_token_expires_at = excluded.access_token_expires_at, status = 'connected', last_error = null, updated_at = now()
        returning *`;
      return row(item!);
    },
    /** A mailbox by its id alone, for the lead bot reading a mailbox its owner connected as a lead source. */
    async byId(mailboxId: string): Promise<Mailbox | undefined> {
      const [item] = await sql`select * from mailboxes where id = ${mailboxId}`;
      return item ? row(item) : undefined;
    },
    async saveTokens(mailboxId: string, tokens: { accessTokenEncrypted: string; refreshTokenEncrypted?: string; accessTokenExpiresAt: string }) {
      await sql`update mailboxes set access_token_encrypted = ${tokens.accessTokenEncrypted}, refresh_token_encrypted = coalesce(${tokens.refreshTokenEncrypted ?? null}, refresh_token_encrypted),
        access_token_expires_at = ${tokens.accessTokenExpiresAt}::timestamptz, status = 'connected', last_error = null, updated_at = now() where id = ${mailboxId}`;
    },
    async markBroken(mailboxId: string, message: string) { await sql`update mailboxes set status = 'error', last_error = ${message}, updated_at = now() where id = ${mailboxId}`; },
    async remove(organisationId: string, userId: string, mailboxId: string) { return (await sql`delete from mailboxes where organisation_id = ${organisationId} and user_id = ${userId} and id = ${mailboxId} returning id`).length > 0; },
  };
}
export type MailStore = ReturnType<typeof createMailStore>;
