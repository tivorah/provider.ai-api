/**
 * Who can take a shift. One set of rules for everything that picks a worker: the open-shift bot, Sage, the roster
 * builder's usual-worker check, and the warning on the roster when a coordinator assigns someone by hand.
 *
 * A worker is a match when they are active, have no clashing shift, are not away, are inside the hours they said they
 * can work (anyone who has not said yet counts as available), and stay at or under the weekly hours limit.
 * Matches are ranked: people who have supported this participant before come first (continuity of care), then the
 * fewest hours that week.
 */
import { addDays, localParts, minutesOf } from "./occurrences.js";

export interface AvailabilityWindow { weekday: number; starts: string; ends: string }
export interface LeavePeriod { id?: string; startsOn: string; endsOn: string; kind: "leave" | "unavailable"; note?: string }
export interface WorkerAvailability { set: boolean; windows: AvailabilityWindow[]; leave: LeavePeriod[] }
export interface TimeSpan { startsAt: string; endsAt: string }
export interface MatchCandidate {
  id: string; firstName: string; lastName: string; status: string;
  availability?: WorkerAvailability;
  /** Their other live shifts (not cancelled), for clashes and hours. */
  shifts: TimeSpan[];
  /** How many shifts they have worked with this participant before. */
  supportedBefore?: number;
}
export interface Match { id: string; name: string; firstName: string; hours: number; supportedBefore: number; availabilitySet: boolean; why: string }
export interface Skipped { id: string; name: string; reason: string }

export const WEEKLY_HOURS_LIMIT = 38;
const HOUR = 3_600_000;
const hoursOf = (span: TimeSpan) => (new Date(span.endsAt).getTime() - new Date(span.startsAt).getTime()) / HOUR;
export const overlaps = (a: TimeSpan, b: TimeSpan) => new Date(a.startsAt) < new Date(b.endsAt) && new Date(b.startsAt) < new Date(a.endsAt);
const dateWords = (date: string) => new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "short", timeZone: "UTC" }).format(new Date(`${date}T00:00:00Z`));
const span = (leave: LeavePeriod) => (leave.startsOn === leave.endsOn ? dateWords(leave.startsOn) : `${dateWords(leave.startsOn)} to ${dateWords(leave.endsOn)}`);

/** Whether a window covers a stretch of one day, in minutes from midnight (1440 is midnight at the end). */
const covers = (windows: AvailabilityWindow[], weekday: number, from: number, to: number) =>
  windows.some((window) => window.weekday === weekday && minutesOf(window.starts) <= from && (window.ends === "24:00" ? 1440 : minutesOf(window.ends)) >= to);

/**
 * Why a worker cannot do this shift as far as their availability goes, or undefined when they can.
 * `unset` is true when they have not said when they can work (they are treated as available).
 */
export function availabilityProblem(availability: WorkerAvailability | undefined, shift: TimeSpan, timeZone: string): string | undefined {
  if (!availability) return undefined;
  const start = localParts(shift.startsAt, timeZone);
  const end = localParts(shift.endsAt, timeZone);
  // The dates the shift touches (an overnight shift touches two), ignoring a shift that ends exactly at midnight.
  const lastDate = end.minutes === 0 && end.date !== start.date ? addDays(end.date, -1) : end.date;
  const dates = start.date === lastDate ? [start.date] : [start.date, lastDate];
  const away = availability.leave.find((leave) => dates.some((date) => date >= leave.startsOn && date <= leave.endsOn));
  if (away) return away.kind === "leave" ? `On leave ${span(away)}` : `Unavailable ${span(away)}`;
  if (!availability.set) return undefined;
  const ok = dates.length === 1
    ? covers(availability.windows, start.weekday, start.minutes, end.date === start.date ? end.minutes : 1440)
    : covers(availability.windows, start.weekday, start.minutes, 1440) && covers(availability.windows, end.weekday, 0, end.minutes);
  if (ok) return undefined;
  const names = ["Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays"];
  const theirs = availability.windows.filter((window) => window.weekday === start.weekday);
  return theirs.length ? `Outside their hours on ${names[start.weekday - 1]}` : `Not available on ${names[start.weekday - 1]}`;
}

/** Hours already rostered in the week around a shift (3.5 days either side), not counting the shift itself. */
export function weekHours(shifts: TimeSpan[], around: TimeSpan) {
  const start = new Date(around.startsAt).getTime();
  return shifts.filter((item) => Math.abs(new Date(item.startsAt).getTime() - start) < 3.5 * 24 * HOUR && !(item.startsAt === around.startsAt && item.endsAt === around.endsAt)).reduce((sum, item) => sum + hoursOf(item), 0);
}

/** Why one worker cannot take this shift, or undefined when they can. */
export function whyNot(candidate: MatchCandidate, shift: TimeSpan, timeZone: string, limit = WEEKLY_HOURS_LIMIT): string | undefined {
  if (candidate.status !== "active") return candidate.status === "onboarding" ? "Still onboarding" : "Not an active worker";
  if (candidate.shifts.some((other) => overlaps(other, shift))) return "Already rostered at that time";
  const problem = availabilityProblem(candidate.availability, shift, timeZone);
  if (problem) return problem;
  if (weekHours(candidate.shifts, shift) + hoursOf(shift) > limit) return `Would go over ${limit} hours that week`;
  return undefined;
}

/** Everyone who can take the shift, best first, and everyone who cannot, with the reason. */
export function rankWorkers(shift: TimeSpan, candidates: MatchCandidate[], timeZone: string, limit = WEEKLY_HOURS_LIMIT): { matches: Match[]; skipped: Skipped[] } {
  const matches: Match[] = [];
  const skipped: Skipped[] = [];
  for (const candidate of candidates) {
    const name = `${candidate.firstName} ${candidate.lastName}`.trim();
    const reason = whyNot(candidate, shift, timeZone, limit);
    if (reason) { skipped.push({ id: candidate.id, name, reason }); continue; }
    const hours = Math.round(weekHours(candidate.shifts, shift) * 10) / 10;
    const before = candidate.supportedBefore ?? 0;
    const why = [before ? `has supported them ${before === 1 ? "once" : `${before} times`} before` : "", candidate.availability?.set ? "available then" : "", `${hours} hours that week`].filter(Boolean).join(", ");
    matches.push({ id: candidate.id, name, firstName: candidate.firstName, hours, supportedBefore: before, availabilitySet: Boolean(candidate.availability?.set), why });
  }
  // Someone who knows the participant first; then someone who has said they are free; then the lightest week.
  matches.sort((a, b) => (b.supportedBefore > 0 ? 1 : 0) - (a.supportedBefore > 0 ? 1 : 0) || Number(b.availabilitySet) - Number(a.availabilitySet) || a.hours - b.hours || b.supportedBefore - a.supportedBefore);
  return { matches, skipped };
}
