import assert from "node:assert/strict";
import test from "node:test";
import { mergeWindows } from "../routes/availability.js";
import { availabilityProblem, rankWorkers, whyNot, type MatchCandidate, type WorkerAvailability } from "./matching.js";
import { describePattern, dueOccurrences, isoWeekday, landsOn, localParts, nextDates, occurrencesBetween, zonedMoment, type SchedulePattern } from "./occurrences.js";

const SYD = "Australia/Sydney";
const PERTH = "Australia/Perth";
const weekly: SchedulePattern = { days: [2, 4], startTime: "09:00", endTime: "12:00", everyWeeks: 1, startsOn: "2026-11-02" };

test("weekdays are ISO: Monday is 1, Sunday is 7", () => {
  assert.equal(isoWeekday("2026-11-23"), 1);
  assert.equal(isoWeekday("2026-11-29"), 7);
});

test("a weekly schedule lands on its days only", () => {
  const dates = occurrencesBetween(weekly, "2026-11-02", "2026-11-15", SYD).map((item) => item.occursOn);
  assert.deepEqual(dates, ["2026-11-03", "2026-11-05", "2026-11-10", "2026-11-12"]);
});

test("times are wall-clock times in the organisation's zone", () => {
  const [first] = occurrencesBetween(weekly, "2026-11-03", "2026-11-03", SYD);
  // November in Sydney is daylight time (+11): 9:00 local is 22:00 UTC the day before.
  assert.equal(first!.startsAt, "2026-11-02T22:00:00.000Z");
  assert.equal(first!.endsAt, "2026-11-03T01:00:00.000Z");
  const [perth] = occurrencesBetween(weekly, "2026-11-03", "2026-11-03", PERTH);
  assert.equal(perth!.startsAt, "2026-11-03T01:00:00.000Z");
});

test("a fortnightly schedule alternates weeks, counted from the week it starts", () => {
  const fortnightly: SchedulePattern = { ...weekly, days: [3], everyWeeks: 2, startsOn: "2026-11-05" }; // a Thursday; its week starts Mon 2 Nov
  const dates = occurrencesBetween(fortnightly, "2026-11-01", "2026-12-31", SYD).map((item) => item.occursOn);
  // Wed 4 Nov is before the start date; then every second Wednesday from the week of 2 Nov.
  assert.deepEqual(dates, ["2026-11-18", "2026-12-02", "2026-12-16", "2026-12-30"]);
  assert.equal(landsOn(fortnightly, "2026-11-25"), false);
});

test("a schedule stops after its end date and does not start before its start date", () => {
  const ending: SchedulePattern = { ...weekly, startsOn: "2026-11-05", endsOn: "2026-11-12" };
  assert.deepEqual(occurrencesBetween(ending, "2026-11-01", "2026-11-30", SYD).map((item) => item.occursOn), ["2026-11-05", "2026-11-10", "2026-11-12"]);
});

test("daylight saving: a 9:00 shift stays at 9:00 either side of the change", () => {
  // Sydney clocks go forward on Sunday 4 October 2026 and back on Sunday 5 April 2026.
  const mondays: SchedulePattern = { days: [1], startTime: "09:00", endTime: "11:00", everyWeeks: 1, startsOn: "2026-09-01" };
  const spring = occurrencesBetween(mondays, "2026-09-28", "2026-10-05", SYD);
  assert.deepEqual(spring.map((item) => item.startsAt), ["2026-09-27T23:00:00.000Z", "2026-10-04T22:00:00.000Z"]);
  for (const item of spring) assert.equal(localParts(item.startsAt, SYD).minutes, 9 * 60);
  const autumn = occurrencesBetween({ ...mondays, startsOn: "2026-03-01" }, "2026-03-30", "2026-04-06", SYD);
  assert.deepEqual(autumn.map((item) => item.startsAt), ["2026-03-29T22:00:00.000Z", "2026-04-05T23:00:00.000Z"]);
});

test("daylight saving: the skipped hour moves forward, the repeated hour takes the first", () => {
  assert.equal(localParts(zonedMoment("2026-10-04", "02:30", SYD), SYD).minutes, 3 * 60 + 30);
  assert.equal(zonedMoment("2026-04-05", "02:30", SYD).toISOString(), "2026-04-04T15:30:00.000Z");
});

test("an overnight shift ends the next morning, and keeps its length across a clock change", () => {
  const nights: SchedulePattern = { days: [6], startTime: "22:00", endTime: "07:00", everyWeeks: 1, startsOn: "2026-10-01" };
  const [saturday] = occurrencesBetween(nights, "2026-10-03", "2026-10-03", SYD);
  // The clocks go forward that night, so 22:00 to 07:00 is 8 hours, not 9.
  assert.equal(localParts(saturday!.endsAt, SYD).date, "2026-10-04");
  assert.equal((new Date(saturday!.endsAt).getTime() - new Date(saturday!.startsAt).getTime()) / 3_600_000, 8);
  assert.match(describePattern(nights), /overnight/);
});

test("a build never makes an occurrence twice, never remakes a skipped or cancelled one, and never makes one in the past", () => {
  const now = new Date("2026-11-10T00:00:00Z"); // 11 am Tuesday 10 Nov in Sydney: that morning's shift has started
  const all = dueOccurrences(weekly, new Set(), "2026-11-10", "2026-11-24", SYD, now).map((item) => item.occursOn);
  assert.deepEqual(all, ["2026-11-12", "2026-11-17", "2026-11-19", "2026-11-24"]);
  // 12 Nov already has a shift (perhaps moved to another time, or cancelled), 17 Nov was skipped.
  const left = dueOccurrences(weekly, new Set(["2026-11-12", "2026-11-17"]), "2026-11-10", "2026-11-24", SYD, now).map((item) => item.occursOn);
  assert.deepEqual(left, ["2026-11-19", "2026-11-24"]);
});

test("next dates skip what has already started", () => {
  assert.deepEqual(nextDates(weekly, SYD, 2, new Date("2026-11-10T00:00:00Z")), ["2026-11-12", "2026-11-17"]);
});

const free: WorkerAvailability = { set: true, windows: [{ weekday: 2, starts: "08:00", ends: "15:00" }, { weekday: 6, starts: "18:00", ends: "24:00" }, { weekday: 7, starts: "00:00", ends: "09:00" }], leave: [] };
const tuesday = { startsAt: "2026-11-09T22:00:00.000Z", endsAt: "2026-11-10T01:00:00.000Z" }; // Tue 10 Nov, 9:00 to 12:00 Sydney

test("availability: inside the hours is fine, outside or another day is not", () => {
  assert.equal(availabilityProblem(free, tuesday, SYD), undefined);
  assert.equal(availabilityProblem(free, { startsAt: "2026-11-10T03:00:00.000Z", endsAt: "2026-11-10T06:00:00.000Z" }, SYD), "Outside their hours on Tuesdays");
  assert.equal(availabilityProblem(free, { startsAt: "2026-11-10T22:00:00.000Z", endsAt: "2026-11-11T01:00:00.000Z" }, SYD), "Not available on Wednesdays");
});

test("availability: someone who has not said when they work counts as available, unless they are on leave", () => {
  assert.equal(availabilityProblem({ set: false, windows: [], leave: [] }, tuesday, SYD), undefined);
  assert.equal(availabilityProblem({ set: false, windows: [], leave: [{ startsOn: "2026-11-09", endsOn: "2026-11-13", kind: "leave" }] }, tuesday, SYD), "On leave 9 Nov to 13 Nov");
  assert.equal(availabilityProblem({ ...free, leave: [{ startsOn: "2026-11-10", endsOn: "2026-11-10", kind: "unavailable" }] }, tuesday, SYD), "Unavailable 10 Nov");
});

test("availability: an overnight shift needs both evenings covered", () => {
  const saturdayNight = { startsAt: "2026-11-14T09:00:00.000Z", endsAt: "2026-11-14T19:00:00.000Z" }; // Sat 20:00 to Sun 06:00 Sydney
  assert.equal(availabilityProblem(free, saturdayNight, SYD), undefined);
  assert.equal(availabilityProblem({ ...free, windows: free.windows.filter((window) => window.weekday !== 7) }, saturdayNight, SYD), "Outside their hours on Saturdays");
});

test("matching: people who know the participant come first, then the lightest week; away and busy people are left out", () => {
  const base = { status: "active", availability: { set: false, windows: [], leave: [] }, shifts: [] } satisfies Partial<MatchCandidate>;
  const people: MatchCandidate[] = [
    { ...base, id: "a", firstName: "Ava", lastName: "W", shifts: [{ startsAt: "2026-11-08T22:00:00.000Z", endsAt: "2026-11-09T06:00:00.000Z" }] },
    { ...base, id: "b", firstName: "Ben", lastName: "K" },
    { ...base, id: "c", firstName: "Cam", lastName: "L", supportedBefore: 4, shifts: [{ startsAt: "2026-11-08T22:00:00.000Z", endsAt: "2026-11-09T08:00:00.000Z" }] },
    { ...base, id: "d", firstName: "Dee", lastName: "M", availability: { set: false, windows: [], leave: [{ startsOn: "2026-11-10", endsOn: "2026-11-11", kind: "leave" }] } },
    { ...base, id: "e", firstName: "Eli", lastName: "N", shifts: [tuesday] },
    { ...base, id: "f", firstName: "Fay", lastName: "O", status: "onboarding" },
  ];
  const { matches, skipped } = rankWorkers(tuesday, people, SYD);
  assert.deepEqual(matches.map((match) => match.id), ["c", "b", "a"]);
  assert.match(matches[0]!.why, /supported them 4 times/);
  assert.deepEqual(Object.fromEntries(skipped.map((item) => [item.id, item.reason])), { d: "On leave 10 Nov to 11 Nov", e: "Already rostered at that time", f: "Still onboarding" });
});

test("matching: nobody is given more than 38 hours that week", () => {
  // Four 9-hour shifts that week (36 hours) plus this 3-hour one is 39.
  const shifts = [["2026-11-06T20:00:00.000Z", "2026-11-07T05:00:00.000Z"], ["2026-11-07T20:00:00.000Z", "2026-11-08T05:00:00.000Z"], ["2026-11-10T20:00:00.000Z", "2026-11-11T05:00:00.000Z"], ["2026-11-11T20:00:00.000Z", "2026-11-12T05:00:00.000Z"]].map(([startsAt, endsAt]) => ({ startsAt: startsAt!, endsAt: endsAt! }));
  const person: MatchCandidate = { id: "x", firstName: "X", lastName: "Y", status: "active", shifts };
  assert.match(whyNot(person, tuesday, SYD) ?? "", /over 38 hours/);
});

test("availability windows on the same day merge when they overlap or touch", () => {
  assert.deepEqual(mergeWindows([{ weekday: 1, starts: "12:00", ends: "17:00" }, { weekday: 1, starts: "08:00", ends: "12:00" }, { weekday: 2, starts: "09:00", ends: "10:00" }, { weekday: 1, starts: "16:00", ends: "18:00" }]),
    [{ weekday: 1, starts: "08:00", ends: "18:00" }, { weekday: 2, starts: "09:00", ends: "10:00" }]);
});
