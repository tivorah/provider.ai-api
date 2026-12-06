import assert from "node:assert/strict";
import test from "node:test";
import { buildNotifications } from "../routes/notifications.js";
import { leaseState, overlaps, personClash, roomClash, roomStatus } from "./rules.js";

const today = "2026-11-25";

test("homes: a stay runs up to its move-out day, so one person can move out the day the next moves in", () => {
  assert.equal(overlaps({ movesInOn: "2026-01-01", movesOutOn: "2026-06-01" }, { movesInOn: "2026-06-01" }), false);
  assert.equal(overlaps({ movesInOn: "2026-01-01", movesOutOn: "2026-06-02" }, { movesInOn: "2026-06-01" }), true);
  assert.equal(overlaps({ movesInOn: "2026-01-01" }, { movesInOn: "2030-01-01" }), true, "an open stay clashes with anything after it");
  const stays = [{ id: "a", participantId: "p1", movesInOn: "2025-01-01", movesOutOn: "2026-12-01" }];
  assert.equal(roomClash(stays, { participantId: "p2", movesInOn: "2026-11-30" })?.id, "a");
  assert.equal(roomClash(stays, { participantId: "p2", movesInOn: "2026-12-01" }), undefined);
  assert.equal(roomClash(stays, { id: "a", participantId: "p1", movesInOn: "2025-01-01", movesOutOn: "2027-01-01" }), undefined, "a stay does not clash with itself");
  assert.equal(personClash(stays, { participantId: "p1", movesInOn: "2026-06-01" })?.id, "a", "one person cannot live in two rooms at once");
  assert.equal(personClash(stays, { participantId: "p2", movesInOn: "2026-06-01" }), undefined);
});

test("homes: a room is occupied, moving out, vacant, booked or unavailable, worked out from the dates", () => {
  const stay = (movesInOn: string, movesOutOn?: string, participantId = "p1") => ({ participantId, movesInOn, movesOutOn });
  assert.equal(roomStatus([stay("2025-03-01")], today).state, "occupied");
  assert.equal(roomStatus([stay("2025-03-01", "2027-06-01")], today).state, "occupied", "leaving far ahead is still occupied");
  const leaving = roomStatus([stay("2025-03-01", "2026-12-20")], today);
  assert.equal(leaving.state, "moving_out");
  assert.equal(leaving.vacantFrom, "2026-12-20");
  assert.equal(roomStatus([stay("2025-03-01", "2026-12-20"), stay("2026-12-20", undefined, "p2")], today).state, "occupied", "someone booked straight after: no gap");
  const empty = roomStatus([stay("2025-03-01", "2026-10-01")], today);
  assert.equal(empty.state, "vacant");
  assert.equal(empty.vacantSince, "2026-10-01");
  assert.equal(roomStatus([], today, false).state, "unavailable");
  const booked = roomStatus([stay("2025-03-01", "2026-10-01"), stay("2026-12-10", undefined, "p2")], today);
  assert.equal(booked.state, "moving_in");
  assert.equal(booked.next?.participantId, "p2");
  assert.equal(roomStatus([stay(today)], today).state, "occupied", "moving in today counts as living there");
  assert.equal(roomStatus([stay("2025-03-01", today)], today).state, "vacant", "moving out today leaves the room empty");
});

test("homes: a lease is active, ending within 60 days, ended, or not started", () => {
  assert.equal(leaseState(undefined, undefined, today), "none");
  assert.equal(leaseState("2025-01-01", "2027-12-31", today), "active");
  assert.equal(leaseState("2025-01-01", "2027-01-10", today), "ending");
  assert.equal(leaseState("2025-01-01", "2026-11-01", today), "ended");
  assert.equal(leaseState("2027-01-01", "2029-01-01", today), "not_started");
});

test("homes: managers are told about ending leases and empty rooms", () => {
  const now = new Date("2026-11-25T00:00:00Z");
  const items = buildNotifications({ role: "roster_coordinator", shifts: [], homes: { leases: [{ id: "11111111-aaaa", name: "Banksia House", endsOn: "2027-01-10", ended: false }], vacant: 2, movingOut: 1, soonDays: 60 } }, now);
  const lease = items.find((item) => item.id.startsWith("home-leases:"));
  assert.ok(lease && lease.page === "homes" && lease.severity === "warning" && lease.title === "The lease on Banksia House ends soon", JSON.stringify(lease));
  const rooms = items.find((item) => item.id.startsWith("home-rooms:"));
  assert.equal(rooms?.title, "2 rooms are empty");
  const ended = buildNotifications({ role: "roster_coordinator", shifts: [], homes: { leases: [{ id: "x", name: "Wattle Court", endsOn: "2026-11-01", ended: true }], vacant: 0, movingOut: 0, soonDays: 60 } }, now);
  assert.equal(ended[0]?.severity, "urgent");
  assert.ok(!ended.some((item) => item.id.startsWith("home-rooms:")), "no room notice when every room is filled");
});
