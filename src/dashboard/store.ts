/**
 * What the dashboard widgets show beyond the roster: worker credentials and how compliant each worker and participant
 * is, birthdays and work anniversaries, plans and reviews coming due, announcements, and each person's own layout.
 *
 * Compliance is worked out from records, not ticked by hand:
 *  - a worker needs a current NDIS worker screening check, the NDIS orientation module, first aid and CPR;
 *  - a participant needs an NDIS number, a date of birth, a current plan, an active service agreement, a granted
 *    consent and a contact person on file.
 */
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { createDatabaseClient } from "../db/connection.js";
import { MemoryRepository } from "../repositories/index.js";

export const credentialKinds = ["ndis_worker_screening", "ndis_orientation", "police_check", "wwcc", "first_aid", "cpr", "drivers_licence", "car_insurance", "manual_handling", "medication", "infection_control", "other"] as const;
export type CredentialKind = typeof credentialKinds[number];
export const credentialNames: Record<CredentialKind, string> = {
  ndis_worker_screening: "NDIS worker screening", ndis_orientation: "NDIS orientation module", police_check: "Police check", wwcc: "Working with children check",
  first_aid: "First aid certificate", cpr: "CPR certificate", drivers_licence: "Driver’s licence", car_insurance: "Car insurance",
  manual_handling: "Manual handling", medication: "Medication training", infection_control: "Infection control", other: "Other",
};
/** What every support worker must hold. */
export const requiredCredentials: CredentialKind[] = ["ndis_worker_screening", "ndis_orientation", "first_aid", "cpr"];
/** Credentials are flagged this many days before they run out. */
export const EXPIRY_WARNING_DAYS = 60;

export interface Credential { id: string; employeeId: string; kind: CredentialKind; label: string; reference?: string; issuedOn?: string; expiresOn?: string; createdAt: string }
export interface CredentialInput { kind: CredentialKind; label?: string; reference?: string | null; issuedOn?: string | null; expiresOn?: string | null }
export interface Announcement { id: string; title: string; body: string; pinned: boolean; authorName: string; createdAt: string }
export interface LayoutItem { id: string; size?: "small" | "medium" | "large" }

interface Person { id: string; name: string; status: string; dateOfBirth?: string; startDate?: string; nextReviewOn?: string }
interface ParticipantFacts extends Person { ndisNumber?: boolean; planEndsOn?: string; agreementActive: boolean; agreementEndsOn?: string; consent: boolean; contact: boolean }
export interface Snapshot {
  workers: Person[];
  participants: ParticipantFacts[];
  credentials: Credential[];
  incidents: { occurredAt: string; status: string; reportable: string }[];
  announcements: Announcement[];
}

const DAY = 86_400_000;
const dayKey = (date: Date) => date.toISOString().slice(0, 10);
const addDays = (key: string, days: number) => dayKey(new Date(Date.parse(`${key}T12:00:00Z`) + days * DAY));
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / DAY);
/** The next time a yearly date (birthday, start date) comes round, on or after `today`. 29 Feb falls on 28 Feb in other years. */
function nextYearly(date: string, today: string) {
  const [, month, day] = date.split("-").map(Number) as [number, number, number];
  const year = Number(today.slice(0, 4));
  const on = (y: number) => { const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; const d = month === 2 && day === 29 && !leap ? 28 : day; return `${y}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`; };
  const thisYear = on(year);
  return thisYear >= today ? thisYear : on(year + 1);
}

/** Turns raw records into what each widget shows. Pure, so the in-memory and database stores agree. */
export function buildInsights(snapshot: Snapshot, today: string) {
  const current = (credential: Credential) => !credential.expiresOn || credential.expiresOn >= today;
  const byWorker = new Map<string, Credential[]>();
  for (const credential of snapshot.credentials) byWorker.set(credential.employeeId, [...(byWorker.get(credential.employeeId) ?? []), credential]);
  const activeWorkers = snapshot.workers.filter((worker) => worker.status === "active" || worker.status === "onboarding");
  const workerNames = new Map(snapshot.workers.map((worker) => [worker.id, worker.name]));

  const workerCompliance = activeWorkers.map((worker) => {
    const held = byWorker.get(worker.id) ?? [];
    const missing = requiredCredentials.filter((kind) => !held.some((credential) => credential.kind === kind && current(credential)));
    return { employeeId: worker.id, name: worker.name, status: worker.status, percent: Math.round(((requiredCredentials.length - missing.length) / requiredCredentials.length) * 100), missing: missing.map((kind) => credentialNames[kind]) };
  }).sort((a, b) => a.percent - b.percent || a.name.localeCompare(b.name));

  const expiring = snapshot.credentials
    .filter((credential) => credential.expiresOn && credential.expiresOn <= addDays(today, EXPIRY_WARNING_DAYS) && workerNames.has(credential.employeeId) && activeWorkers.some((worker) => worker.id === credential.employeeId))
    .map((credential) => ({ id: credential.id, employeeId: credential.employeeId, name: workerNames.get(credential.employeeId)!, document: credential.kind === "other" && credential.label ? credential.label : credentialNames[credential.kind], expiresOn: credential.expiresOn!, daysLeft: daysBetween(today, credential.expiresOn!), expired: credential.expiresOn! < today }))
    .sort((a, b) => a.expiresOn.localeCompare(b.expiresOn));

  const activeParticipants = snapshot.participants.filter((participant) => participant.status === "active" || participant.status === "intake");
  const participantCompliance = activeParticipants.map((participant) => {
    const checks: Array<[boolean, string]> = [
      [Boolean(participant.ndisNumber), "NDIS number"], [Boolean(participant.dateOfBirth), "Date of birth"],
      [Boolean(participant.planEndsOn && participant.planEndsOn >= today), "Current NDIS plan"], [participant.agreementActive, "Active service agreement"],
      [participant.consent, "Consent on file"], [participant.contact, "Contact person"],
    ];
    const missing = checks.filter(([ok]) => !ok).map(([, label]) => label);
    return { participantId: participant.id, name: participant.name, status: participant.status, percent: Math.round(((checks.length - missing.length) / checks.length) * 100), missing };
  }).sort((a, b) => a.percent - b.percent || a.name.localeCompare(b.name));

  const horizon = addDays(today, 30);
  const celebrations = [
    ...activeWorkers.filter((worker) => worker.dateOfBirth).map((worker) => ({ kind: "birthday" as const, who: "worker" as const, id: worker.id, name: worker.name, on: nextYearly(worker.dateOfBirth!, today) })),
    ...activeParticipants.filter((participant) => participant.dateOfBirth).map((participant) => ({ kind: "birthday" as const, who: "participant" as const, id: participant.id, name: participant.name, on: nextYearly(participant.dateOfBirth!, today) })),
    ...activeWorkers.filter((worker) => worker.startDate && worker.startDate < today).map((worker) => {
      const on = nextYearly(worker.startDate!, today);
      return { kind: "anniversary" as const, who: "worker" as const, id: worker.id, name: worker.name, on, years: Number(on.slice(0, 4)) - Number(worker.startDate!.slice(0, 4)) };
    }).filter((item) => item.years > 0),
  ].filter((item) => item.on <= horizon).map((item) => ({ ...item, inDays: daysBetween(today, item.on) })).sort((a, b) => a.on.localeCompare(b.on));

  const plansEnding = activeParticipants.flatMap((participant) => [
    ...(participant.planEndsOn && participant.planEndsOn >= addDays(today, -14) && participant.planEndsOn <= horizon ? [{ participantId: participant.id, name: participant.name, what: "NDIS plan", endsOn: participant.planEndsOn }] : []),
    ...(participant.agreementEndsOn && participant.agreementEndsOn >= addDays(today, -14) && participant.agreementEndsOn <= horizon ? [{ participantId: participant.id, name: participant.name, what: "Service agreement", endsOn: participant.agreementEndsOn }] : []),
  ]).map((item) => ({ ...item, daysLeft: daysBetween(today, item.endsOn) })).sort((a, b) => a.endsOn.localeCompare(b.endsOn));

  const reviews = activeWorkers.filter((worker) => worker.nextReviewOn && worker.nextReviewOn <= horizon)
    .map((worker) => ({ employeeId: worker.id, name: worker.name, dueOn: worker.nextReviewOn!, overdue: worker.nextReviewOn! < today, daysLeft: daysBetween(today, worker.nextReviewOn!) }))
    .sort((a, b) => a.dueOn.localeCompare(b.dueOn));

  const onboarding = workerCompliance.filter((worker) => worker.status === "onboarding");
  const weekAgo = Date.parse(`${addDays(today, -6)}T00:00:00Z`);
  const counts = {
    activeStaff: snapshot.workers.filter((worker) => worker.status === "active").length,
    onboardingStaff: onboarding.length,
    activeParticipants: snapshot.participants.filter((participant) => participant.status === "active").length,
    intakeParticipants: snapshot.participants.filter((participant) => participant.status === "intake").length,
    incidentsThisWeek: snapshot.incidents.filter((incident) => Date.parse(incident.occurredAt) >= weekAgo).length,
    openIncidents: snapshot.incidents.filter((incident) => incident.status !== "closed").length,
    reportablePending: snapshot.incidents.filter((incident) => incident.status !== "closed" && incident.reportable !== "no").length,
    expiredDocuments: expiring.filter((item) => item.expired).length,
  };
  const average = (items: { percent: number }[]) => items.length ? Math.round(items.reduce((sum, item) => sum + item.percent, 0) / items.length) : 100;
  return {
    counts,
    workerCompliance: { average: average(workerCompliance), people: workerCompliance.slice(0, 40) },
    participantCompliance: { average: average(participantCompliance), people: participantCompliance.slice(0, 40) },
    expiring: expiring.slice(0, 40),
    celebrations: celebrations.slice(0, 20),
    plansEnding: plansEnding.slice(0, 20),
    reviews: reviews.slice(0, 20),
    onboarding: onboarding.slice(0, 20),
    announcements: snapshot.announcements.slice(0, 10),
  };
}
export type Insights = ReturnType<typeof buildInsights>;

export interface DashboardStore {
  close(): Promise<void>;
  ready(): Promise<boolean>;
  snapshot(organisationId: string): Promise<Snapshot>;
  layout(userId: string, organisationId: string): Promise<LayoutItem[] | undefined>;
  saveLayout(userId: string, organisationId: string, widgets: LayoutItem[]): Promise<void>;
  credentials(organisationId: string, employeeId: string): Promise<Credential[]>;
  addCredential(organisationId: string, employeeId: string, input: CredentialInput, actorId: string): Promise<Credential | undefined>;
  updateCredential(organisationId: string, credentialId: string, input: Partial<CredentialInput>): Promise<Credential | undefined>;
  removeCredential(organisationId: string, credentialId: string): Promise<boolean>;
  workerDates(organisationId: string, employeeId: string): Promise<{ dateOfBirth?: string; nextReviewOn?: string } | undefined>;
  setWorkerDates(organisationId: string, employeeId: string, input: { dateOfBirth?: string | null; nextReviewOn?: string | null }): Promise<boolean>;
  addAnnouncement(organisationId: string, input: { title: string; body: string; pinned: boolean; authorId: string; authorName: string }): Promise<Announcement>;
  removeAnnouncement(organisationId: string, announcementId: string): Promise<boolean>;
}

const missingTable = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
const day = (value: unknown) => (value ? (value instanceof Date ? dayKey(value) : String(value).slice(0, 10)) : undefined);
const iso = (value: unknown) => new Date(value as string | Date).toISOString();

export function createPostgresDashboardStore(databaseUrl: string): DashboardStore {
  const sql = createDatabaseClient(databaseUrl, 1);
  const credential = (row: Record<string, unknown>): Credential => ({ id: String(row.id), employeeId: String(row.employee_id), kind: row.kind as CredentialKind, label: String(row.label ?? ""), reference: (row.reference as string) ?? undefined, issuedOn: day(row.issued_on), expiresOn: day(row.expires_on), createdAt: iso(row.created_at) });
  const announcement = (row: Record<string, unknown>): Announcement => ({ id: String(row.id), title: String(row.title), body: String(row.body), pinned: Boolean(row.pinned), authorName: String(row.author_name ?? ""), createdAt: iso(row.created_at) });
  return {
    close: () => sql.end({ timeout: 2 }),
    async ready() { try { await sql`select 1 from worker_credentials limit 1`; await sql`select date_of_birth from employees limit 1`; return true; } catch (error) { if (missingTable(error)) return false; throw error; } },
    async snapshot(organisationId) {
      const [workers, participants, credentials, incidents, announcements] = await Promise.all([
        sql`select id, first_name, last_name, status, date_of_birth, start_date, next_review_on from employees where organisation_id = ${organisationId} and status in ('active', 'onboarding')`,
        sql`select p.id, p.first_name, p.last_name, p.preferred_name, p.status, p.date_of_birth, p.ndis_number is not null and p.ndis_number <> '' as has_ndis,
              (select max(pl.ends_on) from participant_plans pl where pl.participant_id = p.id and pl.starts_on <= current_date) as plan_ends_on,
              exists(select 1 from service_agreements a where a.participant_id = p.id and a.status = 'active' and a.ends_on >= current_date) as agreement_active,
              (select max(a.ends_on) from service_agreements a where a.participant_id = p.id and a.status = 'active') as agreement_ends_on,
              exists(select 1 from participant_consents c where c.participant_id = p.id and c.granted and c.revoked_at is null) as consent,
              exists(select 1 from participant_representatives r where r.participant_id = p.id) or (p.phone is not null and p.phone <> '') as contact
            from participants p where p.organisation_id = ${organisationId} and p.status in ('active', 'intake')`,
        sql`select c.* from worker_credentials c join employees e on e.id = c.employee_id where c.organisation_id = ${organisationId} and e.status in ('active', 'onboarding')`,
        sql`select occurred_at, status, reportable from incidents where organisation_id = ${organisationId} and (status <> 'closed' or occurred_at > now() - interval '8 days')`.catch((error) => { if (missingTable(error)) return []; throw error; }),
        sql`select * from announcements where organisation_id = ${organisationId} order by pinned desc, created_at desc limit 10`,
      ]);
      return {
        workers: workers.map((row) => ({ id: String(row.id), name: `${row.first_name} ${row.last_name}`, status: String(row.status), dateOfBirth: day(row.date_of_birth), startDate: day(row.start_date), nextReviewOn: day(row.next_review_on) })),
        participants: participants.map((row) => ({ id: String(row.id), name: `${row.preferred_name || row.first_name} ${row.last_name}`, status: String(row.status), dateOfBirth: day(row.date_of_birth), ndisNumber: Boolean(row.has_ndis), planEndsOn: day(row.plan_ends_on), agreementActive: Boolean(row.agreement_active), agreementEndsOn: day(row.agreement_ends_on), consent: Boolean(row.consent), contact: Boolean(row.contact) })),
        credentials: credentials.map(credential),
        incidents: (incidents as Record<string, unknown>[]).map((row) => ({ occurredAt: iso(row.occurred_at), status: String(row.status), reportable: String(row.reportable) })),
        announcements: announcements.map(announcement),
      };
    },
    async layout(userId, organisationId) { const [row] = await sql`select widgets from dashboard_layouts where user_id = ${userId} and organisation_id = ${organisationId}`; return row ? (row.widgets as LayoutItem[]) : undefined; },
    async saveLayout(userId, organisationId, widgets) {
      await sql`insert into dashboard_layouts (user_id, organisation_id, widgets) values (${userId}, ${organisationId}, ${sql.json(widgets as never)})
        on conflict (user_id, organisation_id) do update set widgets = excluded.widgets, updated_at = now()`;
    },
    async credentials(organisationId, employeeId) { return (await sql`select * from worker_credentials where organisation_id = ${organisationId} and employee_id = ${employeeId} order by expires_on nulls last, created_at`).map(credential); },
    async addCredential(organisationId, employeeId, input, actorId) {
      const [owner] = await sql`select id from employees where organisation_id = ${organisationId} and id = ${employeeId}`;
      if (!owner) return undefined;
      const [row] = await sql`insert into worker_credentials (organisation_id, employee_id, kind, label, reference, issued_on, expires_on, created_by)
        values (${organisationId}, ${employeeId}, ${input.kind}, ${input.label ?? ""}, ${input.reference ?? null}, ${input.issuedOn ?? null}, ${input.expiresOn ?? null}, ${actorId}) returning *`;
      return credential(row!);
    },
    async updateCredential(organisationId, credentialId, input) {
      const [existing] = await sql`select * from worker_credentials where organisation_id = ${organisationId} and id = ${credentialId}`;
      if (!existing) return undefined;
      const next = { ...credential(existing), ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) } as Credential & CredentialInput;
      const [row] = await sql`update worker_credentials set kind = ${next.kind}, label = ${next.label ?? ""}, reference = ${next.reference ?? null}, issued_on = ${next.issuedOn ?? null}, expires_on = ${next.expiresOn ?? null}, updated_at = now()
        where organisation_id = ${organisationId} and id = ${credentialId} returning *`;
      return credential(row!);
    },
    async removeCredential(organisationId, credentialId) { const rows = await sql`delete from worker_credentials where organisation_id = ${organisationId} and id = ${credentialId} returning id`; return rows.length > 0; },
    async workerDates(organisationId, employeeId) { const [row] = await sql`select date_of_birth, next_review_on from employees where organisation_id = ${organisationId} and id = ${employeeId}`; return row ? { dateOfBirth: day(row.date_of_birth), nextReviewOn: day(row.next_review_on) } : undefined; },
    async setWorkerDates(organisationId, employeeId, input) {
      const current = await this.workerDates(organisationId, employeeId);
      if (!current) return false;
      const dateOfBirth = input.dateOfBirth === undefined ? current.dateOfBirth ?? null : input.dateOfBirth;
      const nextReviewOn = input.nextReviewOn === undefined ? current.nextReviewOn ?? null : input.nextReviewOn;
      await sql`update employees set date_of_birth = ${dateOfBirth}, next_review_on = ${nextReviewOn}, updated_at = now() where organisation_id = ${organisationId} and id = ${employeeId}`;
      return true;
    },
    async addAnnouncement(organisationId, input) {
      const [row] = await sql`insert into announcements (organisation_id, author_id, author_name, title, body, pinned) values (${organisationId}, ${input.authorId}, ${input.authorName}, ${input.title}, ${input.body}, ${input.pinned}) returning *`;
      return announcement(row!);
    },
    async removeAnnouncement(organisationId, announcementId) { const rows = await sql`delete from announcements where organisation_id = ${organisationId} and id = ${announcementId} returning id`; return rows.length > 0; },
  };
}

/** The same store over the in-memory repository, for tests. */
export function createMemoryDashboardStore(repository: MemoryRepository): DashboardStore {
  const credentials: Array<Credential & { organisationId: string }> = [];
  const announcements: Array<Announcement & { organisationId: string }> = [];
  const layouts = new Map<string, LayoutItem[]>();
  const dates = new Map<string, { dateOfBirth?: string; nextReviewOn?: string }>();
  const employee = (organisationId: string, id: string) => repository.employees.find((item) => item.organisationId === organisationId && item.id === id);
  const strip = <T extends { organisationId: string }>({ organisationId: _organisationId, ...rest }: T) => rest;
  return {
    async close() {},
    async ready() { return true; },
    async snapshot(organisationId) {
      return {
        workers: repository.employees.filter((item) => item.organisationId === organisationId && (item.status === "active" || item.status === "onboarding"))
          .map((item) => ({ id: item.id, name: `${item.firstName} ${item.lastName}`, status: item.status, startDate: (item as { startDate?: string }).startDate?.slice(0, 10), ...dates.get(item.id) })),
        participants: repository.participants.filter((item) => item.organisationId === organisationId && (item.status === "active" || item.status === "intake"))
          .map((item) => ({ id: item.id, name: `${item.preferredName || item.firstName} ${item.lastName}`, status: item.status, dateOfBirth: item.dateOfBirth ?? undefined, ndisNumber: Boolean(item.ndisNumber), agreementActive: false, consent: false, contact: Boolean(item.phone) })),
        credentials: credentials.filter((item) => item.organisationId === organisationId).map(strip),
        incidents: [],
        announcements: announcements.filter((item) => item.organisationId === organisationId).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.createdAt.localeCompare(a.createdAt)).map(strip),
      };
    },
    async layout(userId, organisationId) { return layouts.get(`${userId}:${organisationId}`); },
    async saveLayout(userId, organisationId, widgets) { layouts.set(`${userId}:${organisationId}`, widgets); },
    async credentials(organisationId, employeeId) { return credentials.filter((item) => item.organisationId === organisationId && item.employeeId === employeeId).map(strip); },
    async addCredential(organisationId, employeeId, input) {
      if (!employee(organisationId, employeeId)) return undefined;
      const created = { id: randomUUID(), organisationId, employeeId, kind: input.kind, label: input.label ?? "", reference: input.reference ?? undefined, issuedOn: input.issuedOn ?? undefined, expiresOn: input.expiresOn ?? undefined, createdAt: new Date().toISOString() };
      credentials.push(created);
      return strip(created);
    },
    async updateCredential(organisationId, credentialId, input) {
      const found = credentials.find((item) => item.organisationId === organisationId && item.id === credentialId);
      if (!found) return undefined;
      for (const [key, value] of Object.entries(input)) if (value !== undefined) (found as unknown as Record<string, unknown>)[key] = value ?? undefined;
      return strip(found);
    },
    async removeCredential(organisationId, credentialId) { const index = credentials.findIndex((item) => item.organisationId === organisationId && item.id === credentialId); if (index < 0) return false; credentials.splice(index, 1); return true; },
    async workerDates(organisationId, employeeId) { return employee(organisationId, employeeId) ? { ...dates.get(employeeId) } : undefined; },
    async setWorkerDates(organisationId, employeeId, input) {
      if (!employee(organisationId, employeeId)) return false;
      const current = dates.get(employeeId) ?? {};
      dates.set(employeeId, { dateOfBirth: input.dateOfBirth === undefined ? current.dateOfBirth : input.dateOfBirth ?? undefined, nextReviewOn: input.nextReviewOn === undefined ? current.nextReviewOn : input.nextReviewOn ?? undefined });
      return true;
    },
    async addAnnouncement(organisationId, input) {
      const created = { id: randomUUID(), organisationId, title: input.title, body: input.body, pinned: input.pinned, authorName: input.authorName, createdAt: new Date().toISOString() };
      announcements.push(created);
      return strip(created);
    },
    async removeAnnouncement(organisationId, announcementId) { const index = announcements.findIndex((item) => item.organisationId === organisationId && item.id === announcementId); if (index < 0) return false; announcements.splice(index, 1); return true; },
  };
}

const stores = new WeakMap<object, DashboardStore>();
export function dashboardStoreFor(app: FastifyInstance): DashboardStore {
  const key = app.repository as object;
  let store = stores.get(key);
  if (!store) {
    store = app.repository instanceof MemoryRepository || !process.env.DATABASE_URL ? createMemoryDashboardStore(app.repository as MemoryRepository) : createPostgresDashboardStore(process.env.DATABASE_URL);
    stores.set(key, store);
    app.addHook("onClose", async () => { await store!.close(); });
  }
  return store;
}
