import { hash, verify } from "@node-rs/argon2";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { memoryAdapter } from "better-auth/adapters/memory";
import { betterAuth } from "better-auth";
import { bearer } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/postgres-js";
import { createDatabaseClient } from "../db/connection.js";
import { authAccounts, authSessions, authUsers, authVerifications } from "../db/schemas/better-auth.js";
import { passwordChangedEmail, passwordResetEmail } from "../email/messages.js";
import { sendEmail, webUrl } from "../email/send.js";

/** How long a reset link works. */
export const RESET_LINK_MINUTES = 60;

export function createProviderAuth(options: { secret: string; databaseUrl?: string; origins: string[] }) {
  const authPoolMax = Number(process.env.DATABASE_AUTH_POOL_MAX);
  const client = options.databaseUrl ? createDatabaseClient(options.databaseUrl, Number.isSafeInteger(authPoolMax) && authPoolMax > 0 ? authPoolMax : 3, { shared: false }) : undefined;
  const database = client
    ? drizzleAdapter(drizzle(client), { provider: "pg", schema: { user: authUsers, session: authSessions, account: authAccounts, verification: authVerifications } })
    : memoryAdapter({ user: [], session: [], account: [], verification: [] });
  const baseURL = process.env.BETTER_AUTH_URL ?? `http://localhost:${process.env.PORT ?? 4000}`;
  const auth = betterAuth({
    baseURL,
    secret: options.secret,
    trustedOrigins: options.origins,
    database,
    user: { deleteUser: { enabled: true } },
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      password: {
        hash: (password) => hash(password, { memoryCost: 19456, timeCost: 2, parallelism: 1 }),
        verify: ({ hash: passwordHash, password }) => verify(passwordHash, password),
      },
      // Forgot password: the link goes to the web app's reset page with the one-time token in the address's # part,
      // which browsers never send to a server or pass on as a referrer. Routes in routes/auth.ts decide who gets one.
      resetPasswordTokenExpiresIn: RESET_LINK_MINUTES * 60,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, token }) => {
        const url = webUrl(`/#/reset-password?token=${encodeURIComponent(token)}`);
        const outcome = await sendEmail(passwordResetEmail({ to: user.email, firstName: user.name.split(" ")[0] || "Hello", url, minutes: RESET_LINK_MINUTES }));
        // Without an email service a local server writes the link to its log so the flow can still be tried.
        if (outcome.status === "not_set_up" && process.env.NODE_ENV !== "production") console.warn(JSON.stringify({ level: 40, resetLink: url, msg: "Email is not set up: password reset link written to the server log instead" }));
        else if (outcome.status !== "sent") console.error(JSON.stringify({ level: 50, status: outcome.status, msg: "Password reset email could not be sent" }));
      },
      onPasswordReset: async ({ user }) => { await sendEmail(passwordChangedEmail({ to: user.email, firstName: user.name.split(" ")[0] || "Hello" })); },
    },
    session: { expiresIn: 60 * 60 * 8, updateAge: 60 * 60 * 2 },
    advanced: {
      database: { generateId: "uuid" },
      useSecureCookies: process.env.NODE_ENV === "production" || process.env.AUTH_COOKIE_SECURE === "true",
      defaultCookieAttributes: { sameSite: "strict", httpOnly: true },
    },
    rateLimit: { enabled: false }, // Fastify's PostgreSQL-backed limiter wraps every public auth route.
    plugins: [bearer()],
  });
  return { auth, close: async () => { await client?.end(); } };
}

export type ProviderAuth = ReturnType<typeof createProviderAuth>["auth"];
