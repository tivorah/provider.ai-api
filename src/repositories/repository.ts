import type { AgreementStatus, AuditEvent, Candidate, CandidateStage, DocumentCategory, Employee, FinanceSnapshot, FinanceSummary, IntegrationConnection, Job, Membership, NoteCategory, Organisation, Participant, ParticipantContact, ParticipantDocument, ParticipantNote, ParticipantPlan, ParticipantRecordData, ParticipantStatus, ParticipantSummary, PlanManagement, Role, ServiceAgreement, Shift, StoredUser, WorkforceSummary , InvitationLookup, MembershipStatus, OrganisationMember, OrganisationRole, OrganisationRoleInput, PendingInvitation, ShiftNote, ShiftNoteKind, ShiftNoteSource, ShiftNoteStatus, Wellbeing } from "../domain.js";

export interface RegisterWorkspaceInput { authUserId: string; organisationName: string; firstName: string; lastName: string; email: string; }
export interface CreateJobInput { title: string; location: string; employmentType: string; description: string; status: "draft" | "open"; channels: string[]; }
export interface UpdateJobInput { title: string; location: string; employmentType: string; description: string; status: "draft" | "open" | "paused" | "closed"; channels?: string[]; }
export interface CreateCandidateInput { jobId?: string; firstName: string; lastName: string; email: string; phone?: string; location: string; score: number; source: string; notes?: string; }
export interface CreateParticipantInput { referralId?: string; firstName: string; lastName: string; preferredName?: string; dateOfBirth?: string; ndisNumber?: string; email?: string; phone?: string; status: ParticipantStatus; communicationPreferences: Record<string, unknown>; criticalAlerts: string[]; }
export const jobStates = ["NSW", "VIC", "QLD", "SA", "WA", "TAS", "NT", "ACT"] as const;
export const jobWorkTypes = ["casual", "part_time", "full_time", "contract"] as const;
/** The word each work type is recognised by, since employers write it freely ("Permanent part-time", "Full time"…). */
export const jobWorkTypeWord: Record<(typeof jobWorkTypes)[number], string> = { casual: "casual", part_time: "part", full_time: "full", contract: "contract" };
/** Filters for the public job board. Every search word must appear somewhere in the title, location, organisation or description. */
export interface PublicJobQuery {
  /** One job only (its public page). */
  id?: string;
  /** Only jobs that name one of the channels. Otherwise a job with no channels recorded counts as advertised everywhere. */
  explicitOnly?: boolean;
  search?: string; state?: (typeof jobStates)[number]; type?: (typeof jobWorkTypes)[number]; organisation?: string; postedWithinDays?: number; sort?: "newest" | "oldest" | "title"; limit: number; offset: number; }
export const searchWords = (search?: string) => (search ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
export interface PublicJobListing { id: string; title: string; location: string; employmentType: string; description: string; createdAt: string; organisationName: string; organisationSlug: string; }
export interface CreateEmployeeInput { firstName: string; lastName: string; email: string; phone?: string; jobTitle: string; employmentType: string; status: "onboarding" | "active"; }
/** `null` clears an optional field; a key that is absent is left as it is. */
export interface UpdateParticipantInput { preferredName?: string | null; dateOfBirth?: string | null; email?: string | null; phone?: string | null; status?: ParticipantStatus; criticalAlerts?: string[]; communicationPreferences?: Record<string, unknown>; }
export interface PlanInput { planNumber?: string | null; management: PlanManagement; startsOn: string; endsOn: string; totalBudget: number; }
/** `invalid_dates`: after merging with the stored plan the end is not after the start. */
export type PlanResult = { ok: true; plan: ParticipantPlan } | { ok: false; reason: "not_found" | "invalid_dates" };
export interface ContactInput { name: string; relationship: string; email?: string | null; phone?: string | null; isPrimary: boolean; }
export interface AgreementInput { version: string; startsOn: string; endsOn: string; planId?: string; }
/** `plan_not_found`: planId is not a plan of this participant. `duplicate_version`: the participant already has that version. */
export type AgreementResult = { ok: true; agreement: ServiceAgreement } | { ok: false; reason: "not_found" | "plan_not_found" | "duplicate_version" };
export type AgreementStatusResult = { ok: true; agreement: ServiceAgreement; from: AgreementStatus } | { ok: false; reason: "not_found" } | { ok: false; reason: "invalid_transition"; current: AgreementStatus };
export interface NoteInput { category: NoteCategory; body: string; }
export interface DocumentInput { name: string; category: DocumentCategory; contentType: string; content: Buffer; }
/** `limit_reached`: the participant already holds `PARTICIPANT_DOCUMENTS_MAX` files. */
export type DocumentResult = { ok: true; document: ParticipantDocument } | { ok: false; reason: "not_found" | "limit_reached" };
export const PARTICIPANT_DOCUMENTS_MAX = 200;
/** The record page shows a participant's shifts this far back and ahead. */
export const RECORD_SHIFT_WINDOW_DAYS = 60;
/** Ceilings for the lists inside one participant record. */
export const recordLimits = { plans: 50, contacts: 50, consents: 100, agreements: 100, documents: PARTICIPANT_DOCUMENTS_MAX, notes: 200, shifts: 400, activity: 60 } as const;
/** Audit actions that appear in a participant's timeline (creations are read from the records themselves). */
export const timelineAuditActions = ["participant.updated", "participant.plan_updated", "participant.agreement_status_changed", "participant.contact_updated", "participant.contact_removed", "participant.document_deleted", "participant.note_deleted"] as const;
export interface UpdateShiftInput { startsAt?: string; endsAt?: string; employeeId?: string | null; status?: "draft" | "published"; location?: string; notes?: string; }
/** `not_editable`: cancelled or completed shifts cannot be changed. `worker_not_found`: employeeId is not in this workspace. */
export const applyLevels = ["required", "optional", "off"] as const;
export type ApplyLevel = (typeof applyLevels)[number];
/** What an applicant is asked for on one job. "off" means the form does not ask at all (easy apply when both are off). */
export interface ApplySettings { resume: ApplyLevel; coverLetter: ApplyLevel }
export const defaultApplySettings: ApplySettings = { resume: "optional", coverLetter: "optional" };
export type CandidateDocumentKind = "resume" | "cover_letter";
export interface CandidateDocument { id: string; candidateId: string; kind: CandidateDocumentKind; fileName: string; contentType: string; sizeBytes: number; createdAt: string; /** The words themselves, for a cover letter that was typed instead of uploaded. */ text?: string }
export interface UserWorkspace { organisation: Organisation; role: Membership["role"]; status: "active" | "suspended"; /** The business's own contact email, when it has one. */ contactEmail?: string }
export type ShiftOfferStatus = "pending" | "accepted" | "declined" | "withdrawn" | "expired";
/** An offer of one shift to one worker, with enough of the shift to show it without a second lookup. */
export interface ShiftOffer { id: string; shiftId: string; employeeId: string; workerName: string; status: ShiftOfferStatus; message: string; createdAt: string; respondedAt?: string; expiresAt: string; participantName: string; startsAt: string; endsAt: string; location: string; }
export type CreateShiftOfferResult = { ok: true; offer: ShiftOffer } | { ok: false; reason: "shift_not_found" | "shift_unavailable" | "worker_not_found" | "already_offered" | "clash" };
export type RespondShiftOfferResult = { ok: true; offer: ShiftOffer } | { ok: false; reason: "not_found" | "not_pending" | "expired" | "shift_taken" | "clash" };
export type UpdateShiftResult = { ok: true; shift: Shift } | { ok: false; reason: "not_found" | "not_editable" | "worker_not_found" };
export interface CreateShiftInput { participantId: string; employeeId?: string; startsAt: string; endsAt: string; location: string; notes: string; status: "draft" | "published"; }

export interface AcceptInvitationInput { invitationId: string; authUserId: string; email: string; firstName: string; lastName: string; }
export interface ShiftNoteAudio { contentType: string; content: Buffer; durationSeconds?: number; }
export interface CreateShiftNoteInput {
  shiftId: string; participantId: string; authorUserId: string; kind: ShiftNoteKind; body: string; wellbeing?: Wellbeing; goals?: string;
  incidentOccurred: boolean; source: ShiftNoteSource; transcript?: string;
}
export interface ReviseShiftNoteInput { body: string; wellbeing?: Wellbeing | null; goals?: string | null; incidentOccurred?: boolean; source?: ShiftNoteSource; transcript?: string | null; }
export interface ShiftNoteQuery { shiftId?: string; status?: ShiftNoteStatus; authorUserId?: string; participantId?: string; limit: number; offset: number; }
/** Largest voice recording accepted for a shift note, and the longest the clients may record. */
export const MAX_SHIFT_NOTE_AUDIO_BYTES = 15 * 1024 * 1024;
export const MAX_SHIFT_NOTE_AUDIO_SECONDS = 600;

/** Optional paging for list reads. Every list is capped (see `listLimits`) even when no page is given. */
export interface ListPage { limit?: number; offset?: number; }
/** Hard ceilings per list read, so no endpoint can return an unbounded result set. */
export const listLimits = { participants: 1000, employees: 1000, candidates: 1000, jobs: 500, invoices: 1000, shifts: 2000 } as const;
export function resolvePage(page: ListPage | undefined, ceiling: number) {
  const limit = Math.min(Math.max(1, Math.trunc(page?.limit ?? ceiling)), ceiling);
  const offset = Math.max(0, Math.trunc(page?.offset ?? 0));
  return { limit, offset };
}

/**
 * Shifts are always read through a window on `starts_at` (inclusive), never "all shifts ever".
 * Callers that omit `from`/`to` get `defaultShiftWindow()`.
 */
export interface ShiftQuery { workerEmail?: string; participantId?: string; from?: Date; to?: Date; }
export const SHIFT_WINDOW_BACK_DAYS = 60;
export const SHIFT_WINDOW_AHEAD_DAYS = 120;
export const SHIFT_WINDOW_MAX_DAYS = 400;
const DAY_MS = 86_400_000;
export function defaultShiftWindow(now = new Date()) {
  return { from: new Date(now.getTime() - SHIFT_WINDOW_BACK_DAYS * DAY_MS), to: new Date(now.getTime() + SHIFT_WINDOW_AHEAD_DAYS * DAY_MS) };
}
export function resolveShiftWindow(query?: ShiftQuery, now = new Date()) {
  const fallback = defaultShiftWindow(now);
  return { from: query?.from ?? fallback.from, to: query?.to ?? fallback.to };
}

/** How many read fingerprints are kept per user per organisation (oldest are dropped first). */
export const NOTIFICATION_READ_KEYS_MAX = 200;

export interface Repository {
  registerWorkspace(input: RegisterWorkspaceInput): Promise<{ user: StoredUser; organisation: Organisation; membership: Membership }>;
  findUserByEmail(email: string): Promise<StoredUser | undefined>;
  getFirstPrincipal(userId: string): Promise<{ user: StoredUser; organisation: Organisation; membership: Membership } | undefined>;
  getPrincipal(userId: string, organisationId: string): Promise<{ user: StoredUser; organisation: Organisation; membership: Membership } | undefined>;
  /** Every business this person belongs to, oldest first. Used by the business selector. */
  listUserWorkspaces(userId: string): Promise<UserWorkspace[]>;
  /** A further business for someone who already has an account. They become its owner. */
  createWorkspaceForUser(userId: string, organisationName: string, contactEmail?: string): Promise<Organisation>;
  /** Open roles across every organisation that are advertised on the given channel (or predate channel selection), newest first. One query. */
  listPublicJobs(channels: string[], query: PublicJobQuery): Promise<PublicJobListing[]>;
  /** Public lookup for the careers page; returns undefined for an unknown slug. */
  getOrganisationBySlug(slug: string): Promise<Organisation | undefined>;
  listJobs(organisationId: string, page?: ListPage): Promise<Job[]>;
  /** Application settings by job id. Jobs without their own settings are simply absent (callers use the default). */
  getJobApplySettings(jobIds: string[]): Promise<Record<string, ApplySettings>>;
  setJobApplySettings(organisationId: string, jobId: string, settings: ApplySettings): Promise<void>;
  addCandidateDocument(organisationId: string, candidateId: string, input: { kind: CandidateDocumentKind; fileName: string; contentType: string; content: Buffer }): Promise<void>;
  listCandidateDocuments(organisationId: string, candidateId: string): Promise<CandidateDocument[]>;
  getCandidateDocument(organisationId: string, candidateId: string, documentId: string): Promise<{ document: CandidateDocument; content: Buffer } | undefined>;
  createJob(organisationId: string, actorUserId: string, input: CreateJobInput): Promise<Job>;
  updateJob(organisationId: string, jobId: string, input: UpdateJobInput): Promise<Job | undefined>;
  listCandidates(organisationId: string, stage?: CandidateStage, page?: ListPage): Promise<Candidate[]>;
  getCandidate(organisationId: string, candidateId: string): Promise<Candidate | undefined>;
  /** Returns `undefined` when `jobId` is not a job in this organisation. */
  createCandidate(organisationId: string, input: CreateCandidateInput): Promise<Candidate | undefined>;
  moveCandidate(organisationId: string, candidateId: string, stage: CandidateStage): Promise<Candidate | undefined>;
  convertCandidate(organisationId: string, candidateId: string, actorUserId: string): Promise<{ candidate: Candidate; employee: Employee } | undefined>;
  listEmployees(organisationId: string, page?: ListPage): Promise<Employee[]>;
  /** Returns `undefined` when someone with that email is already on file in this organisation. */
  createEmployee(organisationId: string, input: CreateEmployeeInput): Promise<Employee | undefined>;
  getWorkforceSummary(organisationId: string): Promise<WorkforceSummary>;
  listParticipants(organisationId: string, status?: ParticipantStatus, query?: string, page?: ListPage): Promise<Participant[]>;
  getParticipant(organisationId: string, participantId: string): Promise<Participant | undefined>;
  /** Returns `undefined` when `referralId` is not a referral in this organisation. */
  createParticipant(organisationId: string, input: CreateParticipantInput): Promise<Participant | undefined>;
  /** Plan and next-shift summary for the given participants, in a fixed number of queries. `includeShifts: false` leaves `nextShiftAt` out. */
  getParticipantSummaries(organisationId: string, participantIds: string[], options: { includeShifts: boolean }): Promise<ParticipantSummary[]>;
  /** The whole record in a fixed number of queries. Document rows never include file bytes. `includeShifts: false` skips the shift read. */
  getParticipantRecord(organisationId: string, participantId: string, options: { includeShifts: boolean }): Promise<ParticipantRecordData | undefined>;
  updateParticipant(organisationId: string, participantId: string, input: UpdateParticipantInput): Promise<Participant | undefined>;
  createParticipantPlan(organisationId: string, participantId: string, input: PlanInput): Promise<ParticipantPlan | undefined>;
  updateParticipantPlan(organisationId: string, participantId: string, planId: string, input: Partial<PlanInput>): Promise<PlanResult>;
  /** Making a contact primary demotes the participant's other contacts in the same transaction. */
  createParticipantContact(organisationId: string, participantId: string, input: ContactInput): Promise<ParticipantContact | undefined>;
  updateParticipantContact(organisationId: string, participantId: string, contactId: string, input: Partial<ContactInput>): Promise<ParticipantContact | undefined>;
  deleteParticipantContact(organisationId: string, participantId: string, contactId: string): Promise<ParticipantContact | undefined>;
  createServiceAgreement(organisationId: string, participantId: string, actorUserId: string, input: AgreementInput): Promise<AgreementResult>;
  /** Moves an agreement one step along draft → sent → active → ended; anything else is `invalid_transition`. */
  advanceServiceAgreement(organisationId: string, participantId: string, agreementId: string, status: AgreementStatus, signedByName?: string): Promise<AgreementStatusResult>;
  createParticipantNote(organisationId: string, participantId: string, authorUserId: string, input: NoteInput): Promise<ParticipantNote | undefined>;
  /** Authors delete their own notes; `canDeleteAny` (organisation admins) lifts that. */
  deleteParticipantNote(organisationId: string, participantId: string, noteId: string, actor: { userId: string; canDeleteAny: boolean }): Promise<"deleted" | "not_found" | "forbidden">;
  createParticipantDocument(organisationId: string, participantId: string, uploaderUserId: string, input: DocumentInput): Promise<DocumentResult>;
  /** The only read that returns file bytes. */
  getParticipantDocumentContent(organisationId: string, participantId: string, documentId: string): Promise<{ document: ParticipantDocument; content: Buffer } | undefined>;
  deleteParticipantDocument(organisationId: string, participantId: string, documentId: string): Promise<ParticipantDocument | undefined>;
  listShifts(organisationId: string, query?: ShiftQuery): Promise<Shift[]>;
  /** Offer an unassigned, upcoming shift to a worker. Refused if the shift is taken or closed, or the worker already has a shift then. */
  createShiftOffer(organisationId: string, actorUserId: string, input: { shiftId: string; employeeId: string; message: string; expiresAt: Date }): Promise<CreateShiftOfferResult>;
  /** Offers for a shift (coordinators) or for the worker with this email (their own offers). Pending offers past their expiry are reported as expired. */
  listShiftOffers(organisationId: string, filter: { shiftId?: string; workerEmail?: string; status?: ShiftOfferStatus }): Promise<ShiftOffer[]>;
  /** The worker's answer. Accepting assigns the shift to them and withdraws the shift's other offers, all in one step. */
  respondShiftOffer(organisationId: string, offerId: string, workerEmail: string, decision: "accept" | "decline"): Promise<RespondShiftOfferResult>;
  withdrawShiftOffer(organisationId: string, offerId: string): Promise<boolean>;
  getWorkerShift(organisationId: string, shiftId: string, workerEmail: string): Promise<Shift | undefined>;
  createShift(organisationId: string, actorUserId: string, input: CreateShiftInput): Promise<Shift | undefined>;
  updateShift(organisationId: string, shiftId: string, input: UpdateShiftInput): Promise<UpdateShiftResult>;
  transitionShift(organisationId: string, shiftId: string, action: "clock-in" | "clock-out", workerEmail: string, completionNote?: string, noteSource?: "manual" | "ai_assisted"): Promise<Shift | undefined>;
  /** `customRoleId` must already have been checked to belong to this organisation. */
  createInvitation(organisationId: string, actorUserId: string, email: string, role: Role, tokenHash: string, expiresAt: Date, customRoleId?: string): Promise<{ id: string; email: string; role: Role; expiresAt: string }>;
  /** Invitations not yet accepted, revoked or expired, newest first. */
  listInvitations(organisationId: string): Promise<PendingInvitation[]>;
  /** Revokes a pending invitation; false when there is no pending invitation with that id. */
  revokeInvitation(organisationId: string, invitationId: string): Promise<boolean>;
  /** Public lookup by token hash (any state; the caller decides what is still usable). */
  findInvitationByTokenHash(tokenHash: string): Promise<InvitationLookup | undefined>;
  /**
   * Creates the user and membership for a pending invitation and marks it accepted, atomically.
   * `unavailable`: accepted, revoked or expired meanwhile. `email_exists`: that email already has an account.
   */
  acceptInvitation(input: AcceptInvitationInput): Promise<{ ok: true; user: StoredUser; organisation: Organisation; membership: Membership } | { ok: false; reason: "unavailable" | "email_exists" }>;

  listMembers(organisationId: string): Promise<OrganisationMember[]>;
  getMember(organisationId: string, userId: string): Promise<OrganisationMember | undefined>;
  /** Sets the built-in role and (optionally) a custom role. `role_not_found`: customRoleId is not a role of this organisation. */
  updateMemberRole(organisationId: string, userId: string, input: { role: Role; customRoleId: string | null }): Promise<{ ok: true; member: OrganisationMember } | { ok: false; reason: "not_found" | "role_not_found" }>;
  setMemberStatus(organisationId: string, userId: string, status: MembershipStatus): Promise<OrganisationMember | undefined>;
  /** Active owners left in the organisation (to stop the last one being removed). */
  countActiveOwners(organisationId: string): Promise<number>;
  listRoles(organisationId: string): Promise<OrganisationRole[]>;
  getRole(organisationId: string, roleId: string): Promise<OrganisationRole | undefined>;
  createRole(organisationId: string, actorUserId: string, input: OrganisationRoleInput): Promise<{ ok: true; role: OrganisationRole } | { ok: false; reason: "duplicate_name" }>;
  updateRole(organisationId: string, roleId: string, input: OrganisationRoleInput): Promise<{ ok: true; role: OrganisationRole } | { ok: false; reason: "not_found" | "duplicate_name" }>;
  /** `in_use`: still assigned to a member or offered by a pending invitation. */
  deleteRole(organisationId: string, roleId: string): Promise<"deleted" | "not_found" | "in_use">;

  createShiftNote(organisationId: string, input: CreateShiftNoteInput): Promise<ShiftNote>;
  listShiftNotes(organisationId: string, query: ShiftNoteQuery): Promise<{ items: ShiftNote[]; total: number }>;
  getShiftNote(organisationId: string, noteId: string): Promise<ShiftNote | undefined>;
  /** The author revises a note: it goes back to `submitted` and the previous review is cleared. */
  reviseShiftNote(organisationId: string, noteId: string, input: ReviseShiftNoteInput): Promise<ShiftNote | undefined>;
  attachShiftNoteAudio(organisationId: string, noteId: string, audio: ShiftNoteAudio): Promise<ShiftNote | undefined>;
  /** The only read that returns recording bytes. */
  getShiftNoteAudio(organisationId: string, noteId: string): Promise<{ contentType: string; content: Buffer } | undefined>;
  /** `not_reviewable`: the note is not awaiting review (already approved, or returned and not yet revised). */
  reviewShiftNote(organisationId: string, noteId: string, reviewerUserId: string, decision: "approved" | "returned", comment?: string): Promise<{ ok: true; note: ShiftNote } | { ok: false; reason: "not_found" | "not_reviewable" }>;
  getIntegration(organisationId: string, provider: string): Promise<IntegrationConnection | undefined>;
  saveIntegration(connection: IntegrationConnection): Promise<IntegrationConnection>;
  deleteIntegration(organisationId: string, provider: string): Promise<boolean>;
  /** A finished sign-in at another service, held (encrypted) until the person who started it confirms it. */
  holdSignIn(hold: SignInHold): Promise<void>;
  /** Takes a held sign-in out, once: it is gone after this whoever asked. Expired holds are cleared on the way. */
  takeSignIn(id: string, purpose: string): Promise<SignInHold | undefined>;
  getFinanceSnapshot(organisationId: string): Promise<FinanceSnapshot>;
  getFinanceSummary(organisationId: string): Promise<FinanceSummary>;
  /** Notification fingerprints this user has marked read in this organisation. */
  getNotificationReads(organisationId: string, userId: string): Promise<string[]>;
  /** Adds fingerprints to the user's read set (deduplicated, newest `NOTIFICATION_READ_KEYS_MAX` kept). */
  markNotificationsRead(organisationId: string, userId: string, keys: string[]): Promise<void>;
  appendAudit(event: AuditEvent): Promise<void>;
  close(): Promise<void>;
}

/** See holdSignIn. `payload` is already encrypted. */
export interface SignInHold { id: string; purpose: string; organisationId: string; userId: string; payload: string; expiresAt: string }
