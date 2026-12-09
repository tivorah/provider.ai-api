import assert from "node:assert/strict";
import test from "node:test";
import { alertOnErrorLogs, pendingAlerts, recordAlert, resetAlerts, scrub } from "./alerts.js";

test("alerts: text from the apps loses emails and long numbers", () => {
  assert.equal(scrub("Cannot read ava.williams@gmail.com of undefined"), "Cannot read [email] of undefined");
  assert.equal(scrub("NDIS 430 123 456 failed, call 0412 345 678"), "NDIS [number] failed, call [number]");
  assert.equal(scrub("x".repeat(500)).length, 300);
});

test("alerts: the same problem is one line with a count; nothing is kept when no one is set to receive them", () => {
  resetAlerts();
  delete process.env.OPS_ALERT_EMAIL;
  recordAlert({ source: "api", message: "request failed: boom" });
  assert.equal(pendingAlerts().length, 0, "OPS_ALERT_EMAIL unset: no alerts");

  process.env.OPS_ALERT_EMAIL = "ops@example.com";
  recordAlert({ source: "web", message: "Cannot read shift 41 of undefined", where: "roster" });
  recordAlert({ source: "web", message: "Cannot read shift 97 of undefined", where: "roster" });
  recordAlert({ source: "mobile", message: "Cannot read shift 41 of undefined", where: "roster" });
  const groups = pendingAlerts();
  assert.equal(groups.length, 2, "web repeats group together; mobile is its own line");
  assert.equal(groups.find((group) => group.source === "web")?.count, 2);

  alertOnErrorLogs([{ err: { message: "database error 57014" } }, "request failed"], 50);
  alertOnErrorLogs([{}, "just a warning"], 40);
  alertOnErrorLogs([{}, "email could not be sent"], 50);
  assert.ok(pendingAlerts().some((group) => group.message === "request failed: database error 57014"));
  assert.ok(!pendingAlerts().some((group) => group.message.includes("warning")), "warnings are not alerts");
  assert.ok(!pendingAlerts().some((group) => group.message.includes("email could not be sent")), "the alert email failing never alerts about itself");
  resetAlerts();
  delete process.env.OPS_ALERT_EMAIL;
});
