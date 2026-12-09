/**
 * Document control rules. Pure: no I/O, so they are easy to test and the same everywhere.
 *
 * - A document is reviewed every `reviewMonths`. It is "overdue" after its review date and "due soon" within 30 days of it.
 * - The version people must read is the newest published version that asked for acknowledgement. A small correction can be
 *   published without asking again, so an acknowledgement of an earlier version still counts until a version asks again.
 * - Each person has `acknowledgeWithinDays` from that version's publication. After that they are overdue.
 */
import type { Role } from "../domain.js";

export const documentKinds = ["policy", "procedure", "form", "guide", "plan", "other"] as const;
export type DocumentKind = (typeof documentKinds)[number];
/** Areas follow the NDIS Practice Standards, so the register reads like the auditor's checklist. */
export const documentAreas = ["governance", "rights", "supports", "environment", "workforce", "incidents", "risk", "clinical", "privacy", "other"] as const;
export type DocumentArea = (typeof documentAreas)[number];
export const documentAudiences = ["everyone", "roles", "people", "nobody"] as const;
export type DocumentAudience = (typeof documentAudiences)[number];
export const documentStatuses = ["draft", "active", "archived"] as const;
export type DocumentStatus = (typeof documentStatuses)[number];
export const kindLabels: Record<DocumentKind, string> = { policy: "Policy", procedure: "Procedure", form: "Form", guide: "Guide", plan: "Plan", other: "Other" };
export const areaLabels: Record<DocumentArea, string> = {
  governance: "Governance and operations", rights: "Rights and responsibilities", supports: "Provision of supports", environment: "Support environment",
  workforce: "Workforce", incidents: "Incidents and complaints", risk: "Risk and emergencies", clinical: "High-intensity and clinical", privacy: "Information and privacy", other: "Other",
};

export const REVIEW_SOON_DAYS = 30;
const DAY = 86_400_000;

export type ReviewState = "not_set" | "overdue" | "due_soon" | "ok";
/** Where a document's review stands on `today` (YYYY-MM-DD). */
export function reviewState(nextReviewOn: string | undefined, today: string): ReviewState {
  if (!nextReviewOn) return "not_set";
  if (nextReviewOn < today) return "overdue";
  return daysBetween(today, nextReviewOn) <= REVIEW_SOON_DAYS ? "due_soon" : "ok";
}

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
export function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY);
}

/** `day` (YYYY-MM-DD) plus whole months, kept to the last day of a short month (31 Jan + 1 month = 28 or 29 Feb). */
export function addMonths(day: string, months: number) {
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  const target = new Date(Date.UTC(year, month - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(date, last));
  return target.toISOString().slice(0, 10);
}

export function addDays(day: string, days: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

/** Who a document is for. */
export interface Audience { audience: DocumentAudience; roles: string[]; userIds: string[] }
/** Whether a member of the business is someone this document is for. */
export function inAudience(audience: Audience, member: { userId: string; role: Role }) {
  if (audience.audience === "everyone") return true;
  if (audience.audience === "roles") return audience.roles.includes(member.role);
  if (audience.audience === "people") return audience.userIds.includes(member.userId);
  return false;
}

export interface PublishedVersion { id: string; versionNo: number; needsAcknowledgement: boolean; publishedAt: string }
/** The version people must have acknowledged: the newest published one that asked for it. */
export function acknowledgementVersion(versions: PublishedVersion[]): PublishedVersion | undefined {
  return [...versions].filter((version) => version.needsAcknowledgement).sort((a, b) => b.versionNo - a.versionNo)[0];
}

export type ReadState = "acknowledged" | "overdue" | "to_read" | "not_needed";
/**
 * Where one person stands. `acknowledgedNos` are the version numbers they have acknowledged; any at or after the version
 * that asked counts. `opened` only matters for the screen ("opened, not yet confirmed").
 */
export function readState(input: { required?: PublishedVersion; acknowledgedNos: number[]; withinDays: number; now: Date }): { state: ReadState; dueAt?: string } {
  const { required } = input;
  if (!required) return { state: "not_needed" };
  if (input.acknowledgedNos.some((no) => no >= required.versionNo)) return { state: "acknowledged" };
  const dueAt = new Date(Date.parse(required.publishedAt) + input.withinDays * DAY).toISOString();
  return { state: Date.parse(dueAt) < input.now.getTime() ? "overdue" : "to_read", dueAt };
}

/** Share of people who have acknowledged, as a whole percent; 100 when nobody needs to. */
export function completion(done: number, required: number) {
  return required <= 0 ? 100 : Math.floor((done / required) * 100);
}

/** A reference like "POL-007": the kind's prefix and the next free number. */
export function nextReference(kind: DocumentKind, taken: string[]) {
  const prefix = { policy: "POL", procedure: "PRO", form: "FRM", guide: "GDE", plan: "PLN", other: "DOC" }[kind];
  const numbers = taken.map((reference) => new RegExp(`^${prefix}-(\\d+)$`, "i").exec(reference)?.[1]).filter(Boolean).map(Number);
  return `${prefix}-${String((numbers.length ? Math.max(...numbers) : 0) + 1).padStart(3, "0")}`;
}

/** One cell of a CSV file, quoted when it needs to be, and never read as a formula by a spreadsheet. */
export function csvCell(value: string | number | undefined | null) {
  let text = value === undefined || value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
