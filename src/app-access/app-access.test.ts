import assert from "node:assert/strict";
import test from "node:test";
import { formatCode, looksLikeCode, maskEmail, normaliseCode } from "./store.js";

test("app access: codes are read the way people type them, and look-alike characters are never used", () => {
  assert.equal(normaliseCode(" 7kq4 m9xp-2h "), "7KQ4M9XP2H");
  assert.equal(formatCode("7kq4m9xp2h"), "7KQ4-M9XP-2H");
  assert.ok(looksLikeCode("7kq4-m9xp-2h"));
  assert.ok(!looksLikeCode("7KQ4-M9XP-2"), "too short");
  assert.ok(!looksLikeCode("OKQ4-M9XP-2H") && !looksLikeCode("1KQ4-M9XP-2H") && !looksLikeCode("IKQ4-M9XP-2H"), "0, O, 1 and I are not in codes");
});

test("app access: an email is shown masked when someone checks a code", () => {
  assert.equal(maskEmail("ava.williams@gmail.com"), "a•••••s@gmail.com");
  assert.equal(maskEmail("jo@x.com.au"), "j•o@x.com.au");
  assert.ok(!maskEmail("nina.tester@worker.test").includes("nina.tester"));
});

test("worker link codes: a code from a worker never opens a business code, and the other way round", async () => {
  const { hashWith } = await import("./store.js");
  assert.notEqual(hashWith("worker-link", "7KQ4M9XP2H"), hashWith("access-code", "7KQ4M9XP2H"));
  assert.equal(hashWith("worker-link", "7kq4-m9xp-2h"), hashWith("worker-link", "7KQ4M9XP2H"), "typed either way it is the same code");
});

test("worker link codes: the business hears who joined and who left, and a worker hears they were added", async () => {
  const { buildNotifications } = await import("../routes/notifications.js");
  const now = new Date("2026-12-09T10:00:00Z");
  const items = buildNotifications({ role: "owner", shifts: [], teamLinks: {
    joined: [{ id: "a1111111-0000", name: "Ava Williams", at: "2026-12-09T09:00:00Z" }],
    left: [{ id: "b2222222-0000", name: "Liam Smith", at: "2026-12-08T09:00:00Z", upcoming: 2 }],
  } }, now);
  const joined = items.find((item) => item.id.startsWith("team-joined:"));
  const left = items.find((item) => item.id.startsWith("team-left:"));
  assert.equal(joined?.title, "Ava Williams joined with their link code");
  assert.equal(left?.title, "Liam Smith left your business");
  assert.equal(left?.severity, "warning", "upcoming shifts need a new worker");
  assert.equal(left?.page, "roster");
  const quiet = buildNotifications({ role: "owner", shifts: [], teamLinks: { joined: [], left: [{ id: "c3333333", name: "Jo", at: "2026-12-08T09:00:00Z", upcoming: 0 }] } }, now).find((item) => item.id.startsWith("team-left:"));
  assert.equal(quiet?.severity, "info");
  assert.equal(quiet?.page, "people");
  const worker = buildNotifications({ role: "support_worker", shifts: [], addedMe: { organisation: "Sunrise Care", at: "2026-12-09T08:00:00Z" } }, now);
  assert.equal(worker.find((item) => item.id.startsWith("added-me:"))?.title, "You were added to Sunrise Care");
});

test("combining sign-ins: the code email goes to the sign-in being closed and says which one stays", async () => {
  const { mergeCodeEmail, mergeDoneEmail } = await import("../email/messages.js");
  const code = mergeCodeEmail({ to: "mia.old@example.com", firstName: "Mia", code: "248266", keepEmail: "mia@example.com", minutes: 10 });
  assert.deepEqual(code.to, ["mia.old@example.com"]);
  assert.equal(code.heading, "248 266");
  assert.ok(code.paragraphs.join(" ").includes("you sign in with mia@example.com only"));
  assert.ok(code.footnote?.includes("change your password"), "a request they did not make is a warning");
  const done = mergeDoneEmail({ to: ["mia@example.com", "mia.old@example.com"], keepEmail: "mia@example.com", otherEmail: "mia.old@example.com", businesses: ["Harbour Care"] });
  assert.equal(done.to.length, 2, "both addresses hear about it");
  assert.ok(done.paragraphs[0]!.includes("The password for mia.old@example.com no longer works"));
  assert.ok(done.paragraphs[1]!.includes("Harbour Care"));
});

test("forgot password: the reset email links to the web page and says what a reset does; a change is confirmed by email", async () => {
  const { passwordResetEmail, passwordChangedEmail } = await import("../email/messages.js");
  const reset = passwordResetEmail({ to: "ruby@example.com", firstName: "Ruby", url: "https://app.vivaworkbench.com/#/reset-password?token=abc", minutes: 60 });
  assert.equal(reset.button?.url, "https://app.vivaworkbench.com/#/reset-password?token=abc");
  assert.ok(reset.paragraphs.join(" ").includes("60 minutes"));
  assert.ok(reset.paragraphs.join(" ").includes("signs you out everywhere else"));
  assert.ok(reset.footnote?.includes("ignore this email"));
  const changed = passwordChangedEmail({ to: "ruby@example.com", firstName: "Ruby" });
  assert.ok(changed.footnote?.includes("If this wasn't you"));
});
