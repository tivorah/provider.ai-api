/**
 * Finishing a sign-in at another service (a mailbox, Xero, Facebook) safely.
 *
 * The browser comes back from the other service carrying a one-time code and our signed state. The state proves the
 * link was made by VivaWorkbench for a given person, but not that the browser bringing it back is that person's: anyone
 * could start "connect" in their own workspace and send the sign-in link to someone at another provider. If that person
 * approved, their mailbox or Facebook pages would land in the sender's workspace.
 *
 * So the return trip never saves anything. The code is traded for tokens, which are held here (encrypted, for ten
 * minutes, usable once), and the browser is sent to the app with only the hold's id. The app then confirms with its
 * own signed-in session, and the hold is only used when that session is the same person in the same workspace that
 * started it. Anyone else's session uses it up without connecting anything.
 */
import { randomBytes } from "node:crypto";
import type { Repository } from "../repositories/index.js";
import { decryptSecret, encryptSecret } from "./crypto.js";

const HOLD_MINUTES = 10;
const holdIdPattern = /^[A-Za-z0-9_-]{43}$/;

export async function holdSignIn(repository: Repository, purpose: string, owner: { organisationId: string; userId: string }, payload: unknown) {
  const id = randomBytes(32).toString("base64url");
  await repository.holdSignIn({ id, purpose, organisationId: owner.organisationId, userId: owner.userId, payload: encryptSecret(JSON.stringify(payload)), expiresAt: new Date(Date.now() + HOLD_MINUTES * 60_000).toISOString() });
  return id;
}

export type TakenSignIn<T> = { ok: true; payload: T } | { ok: false; status: 403 | 410; code: "SIGN_IN_NOT_YOURS" | "SIGN_IN_EXPIRED"; message: string };

/** The held sign-in, if this person in this workspace started it. Used up either way. */
export async function takeSignIn<T>(repository: Repository, purpose: string, id: unknown, principal: { id: string; organisation: { id: string } }): Promise<TakenSignIn<T>> {
  const expired = { ok: false as const, status: 410 as const, code: "SIGN_IN_EXPIRED" as const, message: "That sign-in has expired or was already used. Start connecting again." };
  if (typeof id !== "string" || !holdIdPattern.test(id)) return expired;
  const hold = await repository.takeSignIn(id, purpose);
  if (!hold || Date.parse(hold.expiresAt) < Date.now()) return expired;
  if (hold.userId !== principal.id || hold.organisationId !== principal.organisation.id) {
    return { ok: false, status: 403, code: "SIGN_IN_NOT_YOURS", message: "This sign-in was started by someone else, so nothing was connected. If you meant to connect an account, start again from your own VivaWorkbench." };
  }
  try { return { ok: true, payload: JSON.parse(decryptSecret(hold.payload)) as T }; }
  catch { return expired; }
}
