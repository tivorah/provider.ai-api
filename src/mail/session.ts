/**
 * A working token for a connected mailbox, shared by Email (a person reading their own mail) and Leads (the lead bot
 * reading a mailbox its owner connected as a lead source). One renewal at a time per mailbox, however many ask.
 */
import { decryptSecret, encryptSecret } from "../integrations/crypto.js";
import type { Mailbox, MailStore } from "./store.js";
import { MailError, type MailProvider, type MailSession } from "./types.js";

export function createMailSessions(store: MailStore) {
  const renewing = new Map<string, Promise<MailSession>>();
  const fresh = (mailbox: Mailbox) => new Date(mailbox.accessTokenExpiresAt).getTime() > Date.now() + 60_000;
  const open = (mailbox: Mailbox): MailSession => ({ accessToken: decryptSecret(mailbox.accessTokenEncrypted), address: mailbox.address, name: mailbox.displayName, settings: mailbox.settings });
  /** Mark the mailbox as needing to be connected again, and the error that says so. */
  const reconnect = async (provider: MailProvider, mailbox: Mailbox) => {
    const message = `${provider.name} needs you to connect ${mailbox.address} again.`;
    await store.markBroken(mailbox.id, message).catch(() => undefined);
    return new MailError("RECONNECT_NEEDED", message, 409);
  };
  /** A token that works right now. One that has run out is renewed first; if the mail service refuses, the owner is asked to connect again. */
  const sessionFor = (provider: MailProvider, mailbox: Mailbox): Promise<MailSession> => {
    if (fresh(mailbox)) return Promise.resolve(open(mailbox));
    let pending = renewing.get(mailbox.id);
    if (!pending) {
      pending = (async () => {
        // Another request, or another server, may have renewed it a moment ago.
        const latest = await store.get(mailbox.organisationId, mailbox.userId, mailbox.id) ?? mailbox;
        if (fresh(latest)) return open(latest);
        if (!latest.refreshTokenEncrypted) throw await reconnect(provider, latest);
        try {
          const renewed = await provider.refresh(decryptSecret(latest.refreshTokenEncrypted), latest.settings);
          // Some services issue a new renewal token every time; keep whichever is current.
          await store.saveTokens(latest.id, { accessTokenEncrypted: encryptSecret(renewed.accessToken), refreshTokenEncrypted: renewed.refreshToken ? encryptSecret(renewed.refreshToken) : undefined, accessTokenExpiresAt: renewed.expiresAt });
          return { ...open(latest), accessToken: renewed.accessToken };
        } catch (error) {
          // A service that is merely down or busy has not withdrawn access: say so and leave the mailbox connected.
          if (error instanceof MailError && ["SERVICE_UNREACHABLE", "SERVICE_BUSY", "SERVICE_ERROR"].includes(error.code)) throw error;
          throw await reconnect(provider, latest);
        }
      })().finally(() => renewing.delete(mailbox.id));
      renewing.set(mailbox.id, pending);
    }
    return pending;
  };
  return { sessionFor, reconnect };
}
export type MailSessions = ReturnType<typeof createMailSessions>;
