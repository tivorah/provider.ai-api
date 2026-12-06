/**
 * Turning a repeating schedule into dated shifts, in the organisation's own time zone.
 *
 * A schedule says "Tuesdays and Thursdays, 9:00 to 12:00, every week (or every second week), from this date". Each date
 * it lands on is an occurrence. Times are wall-clock times where the participant lives, so a 9:00 shift stays at 9:00
 * when daylight saving starts or ends. An end time at or before the start means the shift runs past midnight.
 */

export interface SchedulePattern {
  /** ISO weekdays: 1 is Monday, 7 is Sunday. */
  days: number[];
  startTime: string; // "HH:MM"
  endTime: string; // "HH:MM"
  everyWeeks: 1 | 2;
  startsOn: string; // "YYYY-MM-DD"
  endsOn?: string;
}
export interface Occurrence { occursOn: string; startsAt: string; endsAt: string }

const DAY = 86_400_000;
const pad = (value: number) => String(value).padStart(2, "0");
/** A calendar date as a number of days, with no time zone in it. */
const dayNumber = (date: string) => { const [y, m, d] = date.split("-").map(Number); return Math.round(Date.UTC(y!, m! - 1, d!) / DAY); };
const fromDayNumber = (value: number) => { const date = new Date(value * DAY); return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`; };
export const addDays = (date: string, days: number) => fromDayNumber(dayNumber(date) + days);
/** 1 (Monday) to 7 (Sunday). */
export const isoWeekday = (date: string) => ((new Date(dayNumber(date) * DAY).getUTCDay() + 6) % 7) + 1;
export const minutesOf = (time: string) => { const [h, m] = time.split(":").map(Number); return h! * 60 + m!; };

/** The wall-clock date and time at a moment, in a time zone. */
export function localParts(at: Date | string, timeZone: string) {
  const moment = typeof at === "string" ? new Date(at) : at;
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-AU", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(moment).map((part) => [part.type, part.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, minutes: Number(parts.hour) * 60 + Number(parts.minute), weekday: isoWeekday(date) };
}
/** Today's date where the organisation is. */
export const localToday = (timeZone: string, now = new Date()) => localParts(now, timeZone).date;

/** How far the zone is ahead of UTC at a moment, in milliseconds. */
function offsetAt(ms: number, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-AU", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(ms)).map((part) => [part.type, part.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)) - Math.floor(ms / 1000) * 1000;
}
/**
 * The moment a wall-clock time happens in a zone. A time skipped when the clocks go forward lands just after the gap
 * (2:30 becomes 3:30); a time that happens twice when they go back takes the first.
 */
export function zonedMoment(date: string, time: string, timeZone: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const wall = Date.UTC(y!, m! - 1, d!) + minutesOf(time) * 60_000;
  // The offset a day either side covers any change of clocks near this time.
  const before = offsetAt(wall - DAY, timeZone), after = offsetAt(wall + DAY, timeZone);
  const valid = [...new Set([before, after])].map((offset) => wall - offset).filter((moment) => moment + offsetAt(moment, timeZone) === wall);
  if (valid.length) return new Date(Math.min(...valid));
  // In the hour skipped when clocks go forward: the same distance past the change.
  return new Date(wall - before);
}

/** Whether the schedule lands on this date (its weekday, its every-second-week rhythm, inside its dates). */
export function landsOn(pattern: SchedulePattern, date: string) {
  if (dayNumber(date) < dayNumber(pattern.startsOn) || (pattern.endsOn && dayNumber(date) > dayNumber(pattern.endsOn))) return false;
  if (!pattern.days.includes(isoWeekday(date))) return false;
  if (pattern.everyWeeks === 2) {
    // Weeks are counted from the Monday of the week the schedule starts in: that week is "on", the next is "off".
    const firstMonday = dayNumber(pattern.startsOn) - (isoWeekday(pattern.startsOn) - 1);
    if (Math.floor((dayNumber(date) - firstMonday) / 7) % 2 !== 0) return false;
  }
  return true;
}

/** The start and end of the shift for one date. */
export function occurrenceOn(pattern: SchedulePattern, date: string, timeZone: string): Occurrence {
  const overnight = minutesOf(pattern.endTime) <= minutesOf(pattern.startTime);
  return { occursOn: date, startsAt: zonedMoment(date, pattern.startTime, timeZone).toISOString(), endsAt: zonedMoment(overnight ? addDays(date, 1) : date, pattern.endTime, timeZone).toISOString() };
}

/** Every occurrence from one date to another (both included), in date order. */
export function occurrencesBetween(pattern: SchedulePattern, from: string, to: string, timeZone: string): Occurrence[] {
  const list: Occurrence[] = [];
  for (let day = dayNumber(from); day <= dayNumber(to); day += 1) {
    const date = fromDayNumber(day);
    if (landsOn(pattern, date)) list.push(occurrenceOn(pattern, date, timeZone));
  }
  return list;
}

/**
 * The occurrences a build still has to make: inside the dates, still ahead of now, and not already made or skipped.
 * `done` holds the dates that already have a shift (even a moved or cancelled one) or were skipped.
 */
export function dueOccurrences(pattern: SchedulePattern, done: ReadonlySet<string>, from: string, to: string, timeZone: string, now = new Date()): Occurrence[] {
  return occurrencesBetween(pattern, from, to, timeZone).filter((occurrence) => !done.has(occurrence.occursOn) && new Date(occurrence.startsAt).getTime() > now.getTime());
}

/** The next few dates a schedule lands on, from today, for showing on screen. */
export function nextDates(pattern: SchedulePattern, timeZone: string, count = 3, now = new Date()): string[] {
  const today = localToday(timeZone, now);
  const dates: string[] = [];
  for (let day = 0; day < 7 * 20 && dates.length < count; day += 1) {
    const date = addDays(today, day);
    if (landsOn(pattern, date) && new Date(occurrenceOn(pattern, date, timeZone).startsAt).getTime() > now.getTime()) dates.push(date);
  }
  return dates;
}

/** Plain words for a schedule: "Tue and Thu, 9:00 am to 12:00 pm, every week". */
const dayNames = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export function clock(time: string) { const minutes = minutesOf(time); const h = Math.floor(minutes / 60), m = minutes % 60; return `${h % 12 || 12}:${pad(m)} ${h < 12 ? "am" : "pm"}`; }
export function describePattern(pattern: Pick<SchedulePattern, "days" | "startTime" | "endTime" | "everyWeeks">) {
  const days = [...pattern.days].sort((a, b) => a - b).map((day) => dayNames[day - 1]);
  const list = days.length === 7 ? "Every day" : days.length > 1 ? `${days.slice(0, -1).join(", ")} and ${days.at(-1)}` : days[0]!;
  return `${list}, ${clock(pattern.startTime)} to ${clock(pattern.endTime)}${minutesOf(pattern.endTime) <= minutesOf(pattern.startTime) ? " (overnight)" : ""}, ${pattern.everyWeeks === 2 ? "every second week" : "every week"}`;
}
