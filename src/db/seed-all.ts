/**
 * Fill a sample-seeded organisation completely, in one go. Runs the existing top-up scripts in order, then the
 * fill script, each as its own step so one failing does not hide what the others did:
 *
 *   1. touch-up     past shifts completed, participant plans, contacts, agreements and notes
 *   2. shift notes  notes waiting for review, approved and sent back
 *   3. candidates   more people on the recruitment board, across every stage
 *   4. fill         six months of history, finance, invoices, pay runs, documents, bots and the rest
 *
 *   SEED_ORGANISATION_SLUG=<slug> [SEED_TARGET=<host>/<database>] npm run db:seed:all
 *
 * Every step is safe to run again and only adds what is missing.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const steps: Array<[string, string]> = [["Touch-up", "seed-touchup.ts"], ["Shift notes", "seed-shift-notes.ts"], ["Candidates", "seed-candidates.ts"], ["Fill", "seed-fill.ts"]];
let failed = 0;
for (const [label, file] of steps) {
  process.stdout.write(`\n== ${label} ==\n`);
  const result = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL(`./${file}`, import.meta.url))], { stdio: "inherit", env: process.env });
  if (result.status !== 0) { failed += 1; process.stdout.write(`${label} did not finish (see the message above). Carrying on with the next step.\n`); }
}
process.stdout.write(failed ? `\n${failed} step(s) did not finish. It is safe to run this again once the cause is fixed.\n` : "\nAll steps finished.\n");
process.exitCode = failed ? 1 : 0;
