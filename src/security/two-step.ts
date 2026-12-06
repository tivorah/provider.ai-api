/**
 * Two-step sign-in by email.
 *
 * The password step opens a session as usual, but when a second step is due the session is not handed over: it is
 * sealed into a challenge row and a six-digit code is emailed. The browser (or app) gets the challenge id only. When
 * the right code comes back within ten minutes, the sealed session is opened and returned exactly as a plain sign-in
 * would have returned it. A wrong code five times, or ten minutes passing, ends the challenge and the held session.
 *
 * Only an HMAC of each code is stored, and the held session is sealed with AES-256-GCM under a key derived from
 * AUTH_SECRET, so the table on its own gives no way in.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { createDatabaseClient } from "../db/connection.js";
import { MemoryRepository } from "../repositories/index.js";

export const CODE_MINUTES = 10;
export const MAX_ATTEMPTS = 5;
export const MAX_SENDS = 4;
export const RESEND_SECONDS = 30;

/** What the password step produced, kept until the code is right. */
export interface HeldSession { cookies: string[]; token?: string; organisationId?: string }
export interface Challenge {
  id: string; userId: string; organisationId?: string; codeHash: string; sealed: string; mobile: boolean;
  attempts: number; sends: number; lastSentAt: string; expiresAt: string; usedAt?: string;
}

// The same secret the app signs sessions with (app.ts refuses to start in production without a strong one).
const secret = () => process.env.AUTH_SECRET || "local-development-secret-change-before-production";
const sealKey = () => createHash("sha256").update(`two-step-seal:${secret()}`).digest();

export const newCode = () => String(randomInt(0, 1_000_000)).padStart(6, "0");
/** Bound to the challenge, so a code from one sign-in can never answer another. */
export const hashCode = (challengeId: string, code: string) => createHmac("sha256", secret()).update(`two-step:${challengeId}:${code}`).digest("hex");
export function codeMatches(challenge: Challenge, code: string) {
  const expected = Buffer.from(challenge.codeHash, "hex");
  const supplied = Buffer.from(hashCode(challenge.id, code), "hex");
  return expected.length === supplied.length && timingSafeEqual(expected, supplied);
}

export function seal(session: HeldSession) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealKey(), iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(session), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}
export function unseal(value: string): HeldSession {
  const [version, iv, tag, body] = value.split(".");
  if (version !== "v1" || !iv || !tag || !body) throw new Error("SEALED_SESSION_INVALID");
  const decipher = createDecipheriv("aes-256-gcm", sealKey(), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]).toString("utf8")) as HeldSession;
}

export interface TwoStepStore {
  close(): Promise<void>;
  /** False until the database update that adds the tables has been applied. */
  ready(): Promise<boolean>;
  userSetting(userId: string): Promise<boolean>;
  setUserSetting(userId: string, on: boolean): Promise<void>;
  organisationRequires(organisationId: string): Promise<boolean>;
  setOrganisationRequires(organisationId: string, on: boolean): Promise<void>;
  /** Whether any business this person is an active member of asks for the second step. */
  anyOrganisationRequires(userId: string): Promise<boolean>;
  create(input: Omit<Challenge, "id" | "codeHash" | "attempts" | "sends" | "lastSentAt" | "usedAt"> & { code: string }): Promise<Challenge>;
  get(id: string): Promise<Challenge | undefined>;
  /** Counts one try and returns the challenge as it now stands. */
  countAttempt(id: string): Promise<Challenge | undefined>;
  /** Marks the challenge used. False if it was already used (so only one request can redeem it). */
  consume(id: string): Promise<boolean>;
  /** A fresh code for the same challenge; the old one stops working. */
  replaceCode(id: string, code: string, expiresAt: string): Promise<void>;
  /** Unused challenges for this person that have run out, removed and returned so their held sessions can be closed. */
  takeStale(userId: string): Promise<Challenge[]>;
}

const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");

export function createPostgresTwoStepStore(databaseUrl: string): TwoStepStore {
  const sql = createDatabaseClient(databaseUrl, 1);
  const iso = (value: unknown) => (value ? new Date(value as string | Date).toISOString() : undefined);
  const row = (value: Record<string, unknown>): Challenge => ({
    id: String(value.id), userId: String(value.user_id), organisationId: value.organisation_id ? String(value.organisation_id) : undefined,
    codeHash: String(value.code_hash), sealed: String(value.sealed_session), mobile: Boolean(value.mobile), attempts: Number(value.attempts),
    sends: Number(value.sends), lastSentAt: iso(value.last_sent_at)!, expiresAt: iso(value.expires_at)!, usedAt: iso(value.used_at),
  });
  return {
    close: () => sql.end({ timeout: 2 }),
    async ready() { try { await sql`select 1 from sign_in_challenges limit 1`; await sql`select require_two_step from organisations limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },
    async userSetting(userId) { const [found] = await sql`select email_code from user_security where user_id = ${userId}`; return Boolean(found?.email_code); },
    async setUserSetting(userId, on) { await sql`insert into user_security (user_id, email_code) values (${userId}, ${on}) on conflict (user_id) do update set email_code = excluded.email_code, updated_at = now()`; },
    async organisationRequires(organisationId) { const [found] = await sql`select require_two_step from organisations where id = ${organisationId}`; return Boolean(found?.require_two_step); },
    async setOrganisationRequires(organisationId, on) { await sql`update organisations set require_two_step = ${on}, updated_at = now() where id = ${organisationId}`; },
    async anyOrganisationRequires(userId) {
      const [found] = await sql`select 1 from memberships m join organisations o on o.id = m.organisation_id where m.user_id = ${userId} and m.status = 'active' and o.require_two_step limit 1`;
      return Boolean(found);
    },
    async create(input) {
      const id = randomUUID();
      const [created] = await sql`insert into sign_in_challenges (id, user_id, organisation_id, code_hash, sealed_session, mobile, expires_at)
        values (${id}, ${input.userId}, ${input.organisationId ?? null}, ${hashCode(id, input.code)}, ${input.sealed}, ${input.mobile}, ${input.expiresAt}) returning *`;
      return row(created!);
    },
    async get(id) { const [found] = await sql`select * from sign_in_challenges where id = ${id}`; return found ? row(found) : undefined; },
    async countAttempt(id) { const [found] = await sql`update sign_in_challenges set attempts = attempts + 1 where id = ${id} returning *`; return found ? row(found) : undefined; },
    async consume(id) { const [found] = await sql`update sign_in_challenges set used_at = now() where id = ${id} and used_at is null returning id`; return Boolean(found); },
    async replaceCode(id, code, expiresAt) { await sql`update sign_in_challenges set code_hash = ${hashCode(id, code)}, expires_at = ${expiresAt}, sends = sends + 1, last_sent_at = now(), attempts = 0 where id = ${id}`; },
    async takeStale(userId) {
      const rows = await sql`delete from sign_in_challenges where user_id = ${userId} and (used_at is not null or expires_at < now() or attempts >= ${MAX_ATTEMPTS}) returning *`;
      return rows.map(row).filter((challenge) => !challenge.usedAt);
    },
  };
}

/** The same behaviour held in memory, for the in-memory test setup. */
export function createMemoryTwoStepStore(): TwoStepStore {
  const users = new Map<string, boolean>();
  const organisations = new Map<string, boolean>();
  const challenges = new Map<string, Challenge>();
  let memberships: (userId: string) => string[] = () => [];
  const store: TwoStepStore & { setMemberships(lookup: (userId: string) => string[]): void } = {
    setMemberships(lookup) { memberships = lookup; },
    async close() {},
    async ready() { return true; },
    async userSetting(userId) { return users.get(userId) ?? false; },
    async setUserSetting(userId, on) { users.set(userId, on); },
    async organisationRequires(organisationId) { return organisations.get(organisationId) ?? false; },
    async setOrganisationRequires(organisationId, on) { organisations.set(organisationId, on); },
    async anyOrganisationRequires(userId) { return memberships(userId).some((id) => organisations.get(id)); },
    async create(input) {
      const id = randomUUID();
      const challenge: Challenge = { id, userId: input.userId, organisationId: input.organisationId, codeHash: hashCode(id, input.code), sealed: input.sealed, mobile: input.mobile, attempts: 0, sends: 1, lastSentAt: new Date().toISOString(), expiresAt: input.expiresAt };
      challenges.set(id, challenge);
      return { ...challenge };
    },
    async get(id) { const found = challenges.get(id); return found ? { ...found } : undefined; },
    async countAttempt(id) { const found = challenges.get(id); if (!found) return undefined; found.attempts += 1; return { ...found }; },
    async consume(id) { const found = challenges.get(id); if (!found || found.usedAt) return false; found.usedAt = new Date().toISOString(); return true; },
    async replaceCode(id, code, expiresAt) { const found = challenges.get(id); if (!found) return; Object.assign(found, { codeHash: hashCode(id, code), expiresAt, sends: found.sends + 1, lastSentAt: new Date().toISOString(), attempts: 0 }); },
    async takeStale(userId) {
      const stale = [...challenges.values()].filter((item) => item.userId === userId && (item.usedAt || Date.parse(item.expiresAt) < Date.now() || item.attempts >= MAX_ATTEMPTS));
      for (const item of stale) challenges.delete(item.id);
      return stale.filter((item) => !item.usedAt);
    },
  };
  return store;
}

const stores = new WeakMap<object, TwoStepStore>();
/** One store per running app: the database when there is one, memory for the in-memory test setup. */
export function twoStepFor(app: FastifyInstance): TwoStepStore {
  const key = app.repository as object;
  let store = stores.get(key);
  if (!store) {
    const memory = app.repository instanceof MemoryRepository || !process.env.DATABASE_URL;
    if (memory) {
      const created = createMemoryTwoStepStore() as TwoStepStore & { setMemberships(lookup: (userId: string) => string[]): void };
      const repository = app.repository as MemoryRepository;
      created.setMemberships((userId) => (repository.memberships ?? []).filter((item) => item.userId === userId && (item.status ?? "active") === "active").map((item) => item.organisationId));
      store = created;
    } else {
      store = createPostgresTwoStepStore(process.env.DATABASE_URL!);
    }
    stores.set(key, store);
    app.addHook("onClose", async () => { await store!.close(); });
  }
  return store;
}
