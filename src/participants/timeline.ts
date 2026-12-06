import type { ParticipantRecordData, Shift, TimelineItem } from "../domain.js";

/** Most items a timeline returns. */
export const TIMELINE_MAX = 60;
/** Upcoming shifts shown at the top of the timeline; the rest of the roster lives on the Shifts tab. */
const TIMELINE_UPCOMING_MAX = 5;

const sentence = (value: string) => value.replaceAll("_", " ").replace(/^\w/, (letter) => letter.toUpperCase());
const clip = (value: string, max = 180) => value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
const text = (value: unknown, max = 160) => typeof value === "string" ? clip(value, max) : "";
const managementLabel = { agency: "NDIA managed", plan: "Plan managed", self: "Self managed" } as const;

/**
 * One merged, newest-first feed for a participant: notes, shifts, documents, plans, agreements, contacts and recorded changes.
 * Creations come from the records themselves; edits, status changes and removals come from the audit log (`activity`).
 * Shift times and plan dates are written in `timeZone` (the viewer's zone) because `detail` is display text.
 */
export function buildTimeline(record: ParticipantRecordData, timeZone: string, now = new Date()): TimelineItem[] {
  const day = new Intl.DateTimeFormat("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  const date = (value: string) => day.format(new Date(`${value}T00:00:00Z`));
  const clock = new Intl.DateTimeFormat("en-AU", { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", timeZone });
  const when = (shift: Shift) => clock.format(new Date(shift.startsAt));
  const withWorker = (shift: Shift) => `${shift.workerName ? `with ${shift.workerName}` : "no worker assigned"}${shift.location ? ` · ${shift.location}` : ""}`;
  const items: TimelineItem[] = [{ id: `record:${record.participant.id}`, kind: "record", title: "Record created", detail: "Added to the workspace", at: record.participant.createdAt }];

  for (const note of record.notes) items.push({ id: `note:${note.id}`, kind: "note", title: `${sentence(note.category)} note`, detail: clip(note.body), at: note.createdAt, actor: note.authorName });
  for (const document of record.documents) items.push({ id: `document:${document.id}`, kind: "document", title: "Document uploaded", detail: `${document.name} · ${sentence(document.category)}`, at: document.createdAt, actor: document.uploadedByName });
  for (const plan of record.plans) items.push({ id: `plan:${plan.id}`, kind: "plan", title: "Plan added", detail: `${managementLabel[plan.management]} · ${date(plan.startsOn)} to ${date(plan.endsOn)}`, at: plan.createdAt });
  for (const agreement of record.agreements) items.push({ id: `agreement:${agreement.id}`, kind: "agreement", title: `Service agreement ${agreement.version} created`, detail: `${date(agreement.startsOn)} to ${date(agreement.endsOn)}`, at: agreement.createdAt });
  for (const contact of record.contacts) items.push({ id: `contact:${contact.id}`, kind: "contact", title: "Contact added", detail: `${contact.name} · ${contact.relationship}${contact.isPrimary ? " · primary" : ""}`, at: contact.createdAt });

  const upcoming: TimelineItem[] = [];
  for (const shift of record.shifts) {
    if (shift.status === "completed") items.push({ id: `shift:${shift.id}`, kind: "shift_completed", title: "Shift completed", detail: `${when(shift)} ${withWorker(shift)}`, at: shift.clockedOutAt ?? shift.endsAt, actor: shift.workerName });
    else if (shift.status === "cancelled") items.push({ id: `shift:${shift.id}`, kind: "shift_cancelled", title: "Shift cancelled", detail: `${when(shift)} ${withWorker(shift)}`, at: shift.updatedAt && shift.updatedAt < shift.startsAt ? shift.updatedAt : shift.startsAt });
    else if (shift.status === "in_progress") upcoming.push({ id: `shift:${shift.id}`, kind: "shift_upcoming", title: "Shift in progress", detail: `${when(shift)} ${withWorker(shift)}`, at: shift.startsAt });
    else if (new Date(shift.startsAt).getTime() > now.getTime()) upcoming.push({ id: `shift:${shift.id}`, kind: "shift_upcoming", title: shift.status === "draft" ? "Shift drafted" : "Shift scheduled", detail: `${when(shift)} ${withWorker(shift)}`, at: shift.startsAt });
  }
  items.push(...upcoming.sort((a, b) => a.at.localeCompare(b.at)).slice(0, TIMELINE_UPCOMING_MAX));

  for (const event of record.activity) {
    const base = { id: `activity:${event.id}`, at: event.at, actor: event.actor };
    switch (event.action) {
      case "participant.updated": items.push({ ...base, kind: "record", title: "Details updated", detail: Array.isArray(event.metadata.fields) ? clip(event.metadata.fields.filter((field) => typeof field === "string").map((field) => sentence(field.replace(/([A-Z])/g, " $1").toLowerCase())).join(", ")) : "" }); break;
      case "participant.plan_updated": items.push({ ...base, kind: "plan", title: "Plan updated", detail: text(event.metadata.summary) }); break;
      case "participant.agreement_status_changed": items.push({ ...base, kind: "agreement", title: `Service agreement ${text(event.metadata.version, 20)} marked ${text(event.metadata.status, 20)}`.replace(/\s+/g, " "), detail: text(event.metadata.signedByName) ? `Signed by ${text(event.metadata.signedByName)}` : "" }); break;
      case "participant.contact_updated": items.push({ ...base, kind: "contact", title: "Contact updated", detail: text(event.metadata.name) }); break;
      case "participant.contact_removed": items.push({ ...base, kind: "contact", title: "Contact removed", detail: text(event.metadata.name) }); break;
      case "participant.document_deleted": items.push({ ...base, kind: "document", title: "Document deleted", detail: text(event.metadata.name) }); break;
      case "participant.note_deleted": items.push({ ...base, kind: "note", title: "Note deleted", detail: text(event.metadata.category) ? `${sentence(text(event.metadata.category))} note` : "" }); break;
    }
  }
  return items.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()).slice(0, TIMELINE_MAX);
}
