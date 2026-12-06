/**
 * The rules for who lives where, without a database, so they can be tested on their own.
 *
 * A residency runs from its move-in date up to (not including) its move-out date; no move-out date means it is open.
 * Dates are calendar dates ("2026-11-25") in the organisation's time zone, so they compare as strings.
 */
export const homeKinds = ["sil", "sda", "sil_sda", "respite", "other"] as const;
export const sdaCategories = ["basic", "improved_liveability", "fully_accessible", "robust", "high_physical_support"] as const;
export const homeNoteCategories = ["general", "maintenance", "safety", "handover"] as const;
export const homeDocumentCategories = ["lease", "sda", "safety", "inspection", "insurance", "floor_plan", "other"] as const;
export type HomeKind = (typeof homeKinds)[number];
export type SdaCategory = (typeof sdaCategories)[number];
export type HomeNoteCategory = (typeof homeNoteCategories)[number];
export type HomeDocumentCategory = (typeof homeDocumentCategories)[number];

export interface Stay { id?: string; participantId: string; movesInOn: string; movesOutOn?: string | null }

/** Whether two stays share at least one night. */
export const overlaps = (a: Pick<Stay, "movesInOn" | "movesOutOn">, b: Pick<Stay, "movesInOn" | "movesOutOn">) =>
  a.movesInOn < (b.movesOutOn ?? "9999-12-31") && b.movesInOn < (a.movesOutOn ?? "9999-12-31");

/** The stay that clashes with `next` in the same room, if any. */
export const roomClash = <T extends Stay>(stays: T[], next: Stay) => stays.find((stay) => stay.id !== next.id && overlaps(stay, next));
/** Another room the same person is already living in over those dates, if any. */
export const personClash = <T extends Stay>(stays: T[], next: Stay) => stays.find((stay) => stay.id !== next.id && stay.participantId === next.participantId && overlaps(stay, next));

/** How many days from `from` to `to` (both calendar dates). */
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
export const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Within this many days, a move-out shows as a coming vacancy and a lease end as one to act on. */
export const SOON_DAYS = 60;

export type RoomState = "occupied" | "moving_out" | "vacant" | "moving_in" | "unavailable";
export interface RoomStatus<T extends Stay> { state: RoomState; current?: T; next?: T; vacantSince?: string; vacantFrom?: string }

/**
 * Where a room is up to today:
 * - occupied: someone lives there with no move-out within SOON_DAYS;
 * - moving_out: someone lives there and leaves within SOON_DAYS, with nobody booked straight after;
 * - moving_in: empty today, someone is booked to move in;
 * - vacant: empty, and nobody booked (an unavailable room is "unavailable" instead);
 */
export function roomStatus<T extends Stay>(stays: T[], today: string, available = true): RoomStatus<T> {
  const ordered = [...stays].sort((a, b) => a.movesInOn.localeCompare(b.movesInOn));
  const current = ordered.find((stay) => stay.movesInOn <= today && (!stay.movesOutOn || stay.movesOutOn > today));
  const next = ordered.find((stay) => stay.movesInOn > today);
  if (current) {
    const leaving = current.movesOutOn && daysBetween(today, current.movesOutOn) <= SOON_DAYS;
    const followedOn = leaving && next && next.movesInOn <= current.movesOutOn!;
    return { state: leaving && !followedOn ? "moving_out" : "occupied", current, next, vacantFrom: leaving && !followedOn ? current.movesOutOn! : undefined };
  }
  const last = ordered.filter((stay) => stay.movesOutOn && stay.movesOutOn <= today).at(-1);
  if (next) return { state: "moving_in", next, vacantSince: last?.movesOutOn ?? undefined };
  return { state: available ? "vacant" : "unavailable", vacantSince: last?.movesOutOn ?? undefined };
}

export type LeaseState = "none" | "active" | "ending" | "ended" | "not_started";
/** Where the lease is up to: ending means it ends within SOON_DAYS. */
export function leaseState(startsOn: string | undefined, endsOn: string | undefined, today: string): LeaseState {
  if (!startsOn && !endsOn) return "none";
  if (startsOn && startsOn > today) return "not_started";
  if (endsOn && endsOn <= today) return "ended";
  if (endsOn && daysBetween(today, endsOn) <= SOON_DAYS) return "ending";
  return "active";
}
