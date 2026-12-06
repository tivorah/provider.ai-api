import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createDatabaseClient } from "./connection.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const migrationsDirectory = fileURLToPath(new URL("../../drizzle", import.meta.url));
const sql = createDatabaseClient(databaseUrl, 1);

try {
  await sql`create table if not exists provider_ai_migrations (name text primary key, applied_at timestamptz not null default now())`;
  const files = (await readdir(migrationsDirectory)).filter((file) => file.endsWith(".sql")).sort();
  for (const file of files) {
    const [existing] = await sql`select name from provider_ai_migrations where name = ${file}`;
    if (existing) continue;
    const source = await readFile(path.join(migrationsDirectory, file), "utf8");
    const statements = source.split("--> statement-breakpoint").map((statement) => statement.trim()).filter(Boolean);
    await sql.begin(async (transaction) => {
      for (const statement of statements) await transaction.unsafe(statement);
      await transaction`insert into provider_ai_migrations (name) values (${file})`;
    });
    process.stdout.write(`Applied ${file}\n`);
  }
} finally {
  await sql.end();
}
