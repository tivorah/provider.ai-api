import { hash, verify } from "@node-rs/argon2";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { memoryAdapter } from "better-auth/adapters/memory";
import { betterAuth } from "better-auth";
import { bearer } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/postgres-js";
import { createDatabaseClient } from "../db/connection.js";
import { authAccounts, authSessions, authUsers, authVerifications } from "../db/schemas/better-auth.js";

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
