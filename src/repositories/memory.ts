import { randomUUID } from "node:crypto";
import { agreementTransitions } from "../domain.js";
import { builtInRoleLabels } from "../auth/permissions.js";
import type { InvitationLookup, MembershipStatus, OrganisationMember, OrganisationRole, OrganisationRoleInput, PendingInvitation, ShiftNote } from "../domain.js";
import type { AgreementStatus, AuditEvent, Candidate, CandidateStage, Employee, FinanceSnapshot, FinanceSummary, IntegrationConnection, Job, Membership, Organisation, Participant, ParticipantContact, ParticipantConsent, ParticipantDocument, ParticipantNote, ParticipantPlan, ParticipantRecordData, ParticipantStatus, ParticipantSummary, Role, ServiceAgreement, Shift, StoredUser, WorkforceSummary } from "../domain.js";
import { listLimits, NOTIFICATION_READ_KEYS_MAX, PARTICIPANT_DOCUMENTS_MAX, RECORD_SHIFT_WINDOW_DAYS, recordLimits, resolvePage, resolveShiftWindow, timelineAuditActions } from "./repository.js";
import { jobWorkTypeWord, searchWords, type CreateShiftOfferResult, type PublicJobQuery, type RespondShiftOfferResult, type ShiftOffer, type ShiftOfferStatus, type UserWorkspace, type ApplySettings, type CandidateDocument, type CandidateDocumentKind } from "./repository.js";
import type { AgreementInput, AgreementResult, AgreementStatusResult, ContactInput, CreateCandidateInput, CreateEmployeeInput, CreateJobInput, CreateParticipantInput, CreateShiftInput, DocumentInput, DocumentResult, ListPage, NoteInput, PlanInput, PlanResult, RegisterWorkspaceInput, Repository, ShiftQuery, UpdateJobInput, UpdateParticipantInput, UpdateShiftInput, UpdateShiftResult , AcceptInvitationInput, CreateShiftNoteInput, ReviseShiftNoteInput, ShiftNoteAudio, ShiftNoteQuery, SignInHold } from "./repository.js";

const now = () => new Date().toISOString();
const paged = <T>(rows: T[], page: ListPage | undefined, ceiling: number) => { const { limit, offset } = resolvePage(page, ceiling); return rows.slice(offset, offset + limit); };
const settledInvoice = (status: string) => ["paid", "void", "voided", "cancelled", "written_off"].includes(status.toLowerCase());
const DAY_MS = 86_400_000;
const today = () => new Date().toISOString().slice(0, 10);
const newestFirst = <T extends { createdAt: string }>(rows: T[]) => [...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
/** Rows carry the organisation so every read can be scoped; it is stripped before a row leaves the repository. */
type Owned<T> = T & { organisationId: string };
const strip = <T extends { organisationId: string }>(row: T) => { const { organisationId: _organisationId, ...rest } = row; return rest; };
const slugify = (value: string) => `${value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "")}-${randomUUID().slice(0, 6)}`;

export class MemoryRepository implements Repository {
  readonly users: StoredUser[] = [];
  readonly organisations: Organisation[] = [];
  /** Memberships may carry a custom role id and a status; tests can still push the plain `{ organisationId, userId, role }` shape. */
  readonly memberships: Array<Membership & { customRoleId?: string; createdAt?: string }> = [];
  readonly jobs: Job[] = [];
  readonly candidates: Candidate[] = [];
  readonly employees: Employee[] = [];
  readonly participants: Participant[] = [];
  readonly shifts: Shift[] = [];
  readonly audits: Array<AuditEvent & { id?: string; createdAt?: string }> = [];
  readonly plans: Array<Owned<ParticipantPlan>> = [];
  readonly contacts: Array<Owned<ParticipantContact>> = [];
  readonly consents: Array<Owned<ParticipantConsent>> = [];
  readonly agreements: Array<Owned<ServiceAgreement>> = [];
  readonly notes: Array<Owned<ParticipantNote>> = [];
  readonly documents: Array<Owned<ParticipantDocument> & { content: Buffer }> = [];
  readonly invitations: Array<{ id: string; organisationId: string; email: string; role: Role; expiresAt: string; tokenHash?: string; customRoleId?: string; invitedBy?: string; createdAt?: string; acceptedAt?: string; revokedAt?: string }> = [];
  /** Memberships may carry a custom role id and a status; tests can still push the plain `{ organisationId, userId, role }` shape. */
  readonly roles: Array<Owned<Omit<OrganisationRole, "memberCount">>> = [];
  readonly shiftNotes: Array<Owned<Omit<ShiftNote, "participantName" | "authorName" | "reviewedByName" | "shiftStartsAt" | "shiftEndsAt" | "hasAudio">> & { reviewedBy?: string; audio?: Buffer }> = [];
  readonly integrations: IntegrationConnection[] = [];
  /** Read notification fingerprints, keyed by `${organisationId}:${userId}`. */
  readonly notificationReads = new Map<string, string[]>();

  async registerWorkspace(input: RegisterWorkspaceInput) {
    if (this.users.some((user) => user.email === input.email.toLowerCase())) throw new Error("EMAIL_EXISTS");
    const user: StoredUser = { id: input.authUserId, email: input.email.toLowerCase(), firstName: input.firstName, lastName: input.lastName, passwordHash: "managed-by-better-auth", isActive: true };
    const organisation: Organisation = { id: randomUUID(), name: input.organisationName, slug: slugify(input.organisationName) };
    const membership: Membership = { organisationId: organisation.id, userId: user.id, role: "owner" };
    this.users.push(user); this.organisations.push(organisation); this.memberships.push(membership);
    return { user, organisation, membership };
  }
  readonly contactEmails = new Map<string, string>();
  async listUserWorkspaces(userId: string): Promise<UserWorkspace[]> {
    return this.memberships.filter((item) => item.userId === userId).flatMap((item) => { const organisation = this.organisations.find((entry) => entry.id === item.organisationId); return organisation ? [{ organisation, role: item.role, status: (item as { status?: "active" | "suspended" }).status ?? "active", contactEmail: this.contactEmails.get(organisation.id) }] : []; });
  }
  async createWorkspaceForUser(userId: string, organisationName: string, contactEmail?: string) {
    const organisation: Organisation = { id: randomUUID(), name: organisationName, slug: slugify(organisationName) };
    this.organisations.push(organisation); this.memberships.push({ organisationId: organisation.id, userId, role: "owner" });
    if (contactEmail) this.contactEmails.set(organisation.id, contactEmail.toLowerCase());
    return organisation;
  }
  async findUserByEmail(email: string) { return this.users.find((user) => user.email === email.toLowerCase()); }
  async getFirstPrincipal(userId: string) {
    const membership = this.memberships.find((item) => item.userId === userId);
    return membership ? this.getPrincipal(userId, membership.organisationId) : undefined;
  }
  async getPrincipal(userId: string, organisationId: string) {
    const user = this.users.find((item) => item.id === userId && item.isActive);
    const organisation = this.organisations.find((item) => item.id === organisationId);
    const stored = this.memberships.find((item) => item.userId === userId && item.organisationId === organisationId);
    if (!user || !organisation || !stored) return undefined;
    const role = stored.customRoleId ? this.roles.find((item) => item.id === stored.customRoleId) : undefined;
    const membership: Membership = { organisationId: stored.organisationId, userId: stored.userId, role: stored.role, status: stored.status ?? "active", ...(role ? { customRole: { id: role.id, name: role.name, permissions: role.permissions } } : {}) };
    return { user, organisation, membership };
  }
  async listPublicJobs(channels: string[], query: PublicJobQuery) {
    const words = searchWords(query.search);
    const since = query.postedWithinDays ? new Date(Date.now() - query.postedWithinDays * 86_400_000).toISOString() : undefined;
    return this.jobs
      .filter((job) => job.status === "open" && (!query.id || job.id === query.id) && ((!query.explicitOnly && !job.channels?.length) || (job.channels ?? []).some((item) => channels.includes(item.trim().toLowerCase()))))
      .map((job) => { const organisation = this.organisations.find((item) => item.id === job.organisationId)!; return { id: job.id, title: job.title, location: job.location, employmentType: job.employmentType, description: job.description, createdAt: job.createdAt, organisationName: organisation.name, organisationSlug: organisation.slug }; })
      .filter((job) => words.every((word) => `${job.title} ${job.location} ${job.organisationName} ${job.description}`.toLowerCase().includes(word)))
      .filter((job) => !query.state || new RegExp(`\\b${query.state}\\b`, "i").test(job.location))
      .filter((job) => !query.type || job.employmentType.toLowerCase().includes(jobWorkTypeWord[query.type]))
      .filter((job) => !query.organisation || job.organisationSlug === query.organisation)
      .filter((job) => !since || job.createdAt >= since)
      .sort((a, b) => query.sort === "oldest" ? a.createdAt.localeCompare(b.createdAt) : query.sort === "title" ? a.title.toLowerCase().localeCompare(b.title.toLowerCase()) : b.createdAt.localeCompare(a.createdAt))
      .slice(query.offset, query.offset + query.limit);
  }
  readonly applySettings = new Map<string, ApplySettings>();
  readonly candidateDocuments: Array<CandidateDocument & { organisationId: string; content: Buffer }> = [];
  async getJobApplySettings(jobIds: string[]) { return Object.fromEntries(jobIds.flatMap((id) => (this.applySettings.has(id) ? [[id, this.applySettings.get(id)!]] : []))); }
  async setJobApplySettings(organisationId: string, jobId: string, settings: ApplySettings) { if (this.jobs.some((job) => job.id === jobId && job.organisationId === organisationId)) this.applySettings.set(jobId, settings); }
  async addCandidateDocument(organisationId: string, candidateId: string, input: { kind: CandidateDocumentKind; fileName: string; contentType: string; content: Buffer }) {
    if (!this.candidates.some((candidate) => candidate.id === candidateId && candidate.organisationId === organisationId)) return;
    this.candidateDocuments.push({ id: randomUUID(), organisationId, candidateId, kind: input.kind, fileName: input.fileName, contentType: input.contentType, sizeBytes: input.content.length, createdAt: now(), content: input.content });
  }
  async listCandidateDocuments(organisationId: string, candidateId: string): Promise<CandidateDocument[]> {
    return this.candidateDocuments.filter((item) => item.organisationId === organisationId && item.candidateId === candidateId).map(({ content, organisationId: _organisation, ...document }) => ({ ...document, ...(document.contentType === "text/plain" && content.length <= 20_000 ? { text: content.toString("utf8") } : {}) }));
  }
  async getCandidateDocument(organisationId: string, candidateId: string, documentId: string) {
    const found = this.candidateDocuments.find((item) => item.organisationId === organisationId && item.candidateId === candidateId && item.id === documentId);
    if (!found) return undefined;
    const { content, organisationId: _organisation, ...document } = found;
    return { document, content };
  }
  async getOrganisationBySlug(slug: string) { return this.organisations.find((item) => item.slug === slug); }
  async listJobs(organisationId: string, page?: ListPage) { return paged(this.jobs.filter((job) => job.organisationId === organisationId), page, listLimits.jobs); }
  async createJob(organisationId: string, actorUserId: string, input: CreateJobInput) {
    const job: Job = { id: randomUUID(), organisationId, createdBy: actorUserId, createdAt: now(), title: input.title, location: input.location, employmentType: input.employmentType, description: input.description, status: input.status, channels: input.channels };
    this.jobs.push(job); return job;
  }
  async updateJob(organisationId: string, jobId: string, input: UpdateJobInput) {
    const job = this.jobs.find((item) => item.organisationId === organisationId && item.id === jobId);
    if (!job) return undefined;
    job.title = input.title; job.location = input.location; job.employmentType = input.employmentType; job.description = input.description; job.status = input.status;
    if (input.channels) job.channels = input.channels;
    return job;
  }
  async listCandidates(organisationId: string, stage?: CandidateStage, page?: ListPage) { return paged(this.candidates.filter((candidate) => candidate.organisationId === organisationId && (!stage || candidate.stage === stage)), page, listLimits.candidates); }
  async getCandidate(organisationId: string, candidateId: string) { return this.candidates.find((candidate) => candidate.organisationId === organisationId && candidate.id === candidateId); }
  async createCandidate(organisationId: string, input: CreateCandidateInput) {
    if (input.jobId && !this.jobs.some((job) => job.organisationId === organisationId && job.id === input.jobId)) return undefined;
    const candidate: Candidate = { id: randomUUID(), organisationId, stage: "applied", createdAt: now(), jobId: input.jobId, firstName: input.firstName, lastName: input.lastName, email: input.email, phone: input.phone, location: input.location, score: input.score, source: input.source, notes: input.notes };
    this.candidates.push(candidate); return candidate;
  }
  async moveCandidate(organisationId: string, candidateId: string, stage: CandidateStage) {
    const candidate = await this.getCandidate(organisationId, candidateId); if (!candidate) return undefined;
    candidate.stage = stage; return candidate;
  }
  async convertCandidate(organisationId: string, candidateId: string, _actorUserId: string) {
    const candidate = await this.getCandidate(organisationId, candidateId); if (!candidate || candidate.stage === "hired") return undefined;
    const job = candidate.jobId ? this.jobs.find((item) => item.id === candidate.jobId && item.organisationId === organisationId) : undefined;
    const employee: Employee = { id: randomUUID(), organisationId, candidateId, firstName: candidate.firstName, lastName: candidate.lastName, email: candidate.email, phone: candidate.phone, jobTitle: job?.title ?? "Support Worker", employmentType: job?.employmentType ?? "casual", status: "onboarding", createdAt: now() };
    this.employees.push(employee); candidate.stage = "hired"; return { candidate, employee };
  }
  async listEmployees(organisationId: string, page?: ListPage) { return paged(this.employees.filter((employee) => employee.organisationId === organisationId), page, listLimits.employees); }
  async createEmployee(organisationId: string, input: CreateEmployeeInput) {
    if (this.employees.some((employee) => employee.organisationId === organisationId && employee.email.toLowerCase() === input.email.toLowerCase())) return undefined;
    const employee: Employee = { id: randomUUID(), organisationId, firstName: input.firstName, lastName: input.lastName, email: input.email, phone: input.phone, jobTitle: input.jobTitle, employmentType: input.employmentType, status: input.status, createdAt: now() };
    this.employees.push(employee); return employee;
  }
  async getWorkforceSummary(organisationId: string): Promise<WorkforceSummary> {
    const team = this.employees.filter((employee) => employee.organisationId === organisationId);
    const onboarding = team.filter((employee) => employee.status === "onboarding").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { total: team.length, active: team.filter((employee) => employee.status === "active").length, onboarding: onboarding.length, recentOnboarding: onboarding.slice(0, 3).map((employee) => ({ id: employee.id, name: `${employee.firstName} ${employee.lastName}`, createdAt: employee.createdAt })) };
  }
  async listParticipants(organisationId: string, status?: ParticipantStatus, query?: string, page?: ListPage) {
    const needle = query?.trim().toLowerCase();
    return paged(this.participants.filter((participant) => participant.organisationId === organisationId && (!status || participant.status === status) && (!needle || `${participant.firstName} ${participant.lastName} ${participant.preferredName ?? ""} ${participant.ndisNumber ?? ""}`.toLowerCase().includes(needle))), page, listLimits.participants);
  }
  async getParticipant(organisationId: string, participantId: string) { return this.participants.find((participant) => participant.organisationId === organisationId && participant.id === participantId); }
  async createParticipant(organisationId: string, input: CreateParticipantInput) {
    if (input.referralId) return undefined; // No referrals exist in the in-memory store, so none can belong to this organisation.
    const participant: Participant = { id: randomUUID(), organisationId, createdAt: now(), firstName: input.firstName, lastName: input.lastName, preferredName: input.preferredName, dateOfBirth: input.dateOfBirth, ndisNumber: input.ndisNumber, email: input.email, phone: input.phone, status: input.status, communicationPreferences: input.communicationPreferences, criticalAlerts: input.criticalAlerts };
    this.participants.push(participant); return participant;
  }
  async getParticipantSummaries(organisationId: string, participantIds: string[], options: { includeShifts: boolean }): Promise<ParticipantSummary[]> {
    const day = today(); const nowMs = Date.now();
    return participantIds.filter((id) => this.participants.some((participant) => participant.organisationId === organisationId && participant.id === id)).map((participantId) => {
      const plans = this.plans.filter((plan) => plan.organisationId === organisationId && plan.participantId === participantId);
      const plan = plans.filter((item) => item.startsOn <= day && item.endsOn >= day).sort((a, b) => b.endsOn.localeCompare(a.endsOn))[0] ?? [...plans].sort((a, b) => b.endsOn.localeCompare(a.endsOn))[0];
      const next = options.includeShifts ? this.shifts.filter((shift) => shift.organisationId === organisationId && shift.participantId === participantId && shift.status !== "cancelled" && shift.status !== "completed" && new Date(shift.startsAt).getTime() > nowMs).sort((a, b) => a.startsAt.localeCompare(b.startsAt))[0] : undefined;
      return { participantId, currentPlan: plan ? { management: plan.management, startsOn: plan.startsOn, endsOn: plan.endsOn, totalBudget: plan.totalBudget } : undefined, nextShiftAt: next?.startsAt };
    });
  }
  async getParticipantRecord(organisationId: string, participantId: string, options: { includeShifts: boolean }): Promise<ParticipantRecordData | undefined> {
    const participant = await this.getParticipant(organisationId, participantId);
    if (!participant) return undefined;
    const mine = <T extends { organisationId: string; participantId: string }>(rows: T[]) => rows.filter((row) => row.organisationId === organisationId && row.participantId === participantId);
    const userName = (id?: string) => { const user = this.users.find((item) => item.id === id); return user ? `${user.firstName} ${user.lastName}` : undefined; };
    const window = { from: new Date(Date.now() - RECORD_SHIFT_WINDOW_DAYS * DAY_MS), to: new Date(Date.now() + RECORD_SHIFT_WINDOW_DAYS * DAY_MS) };
    return {
      participant,
      plans: mine(this.plans).sort((a, b) => b.startsOn.localeCompare(a.startsOn)).slice(0, recordLimits.plans).map(strip),
      contacts: mine(this.contacts).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name)).slice(0, recordLimits.contacts).map(strip),
      consents: mine(this.consents).sort((a, b) => b.effectiveAt.localeCompare(a.effectiveAt)).slice(0, recordLimits.consents).map(strip),
      agreements: mine(this.agreements).sort((a, b) => b.startsOn.localeCompare(a.startsOn)).slice(0, recordLimits.agreements).map(strip),
      documents: newestFirst(mine(this.documents)).slice(0, recordLimits.documents).map(({ content: _content, ...document }) => strip(document)),
      notes: newestFirst(mine(this.notes)).slice(0, recordLimits.notes).map(strip),
      shifts: options.includeShifts ? (await this.listShifts(organisationId, { participantId, ...window })).slice(0, recordLimits.shifts) : [],
      activity: this.audits.filter((event) => event.organisationId === organisationId && event.entityType === "participant" && event.entityId === participantId && (timelineAuditActions as readonly string[]).includes(event.action))
        .map((event, index) => ({ id: event.id ?? String(index), action: event.action, at: event.createdAt ?? now(), actor: userName(event.actorUserId), metadata: event.metadata ?? {} })).sort((a, b) => b.at.localeCompare(a.at)).slice(0, recordLimits.activity),
      available: { notes: true, documents: true, shifts: options.includeShifts },
    };
  }
  async updateParticipant(organisationId: string, participantId: string, input: UpdateParticipantInput) {
    const participant = await this.getParticipant(organisationId, participantId);
    if (!participant) return undefined;
    if (input.preferredName !== undefined) participant.preferredName = input.preferredName ?? undefined;
    if (input.dateOfBirth !== undefined) participant.dateOfBirth = input.dateOfBirth ?? undefined;
    if (input.email !== undefined) participant.email = input.email ?? undefined;
    if (input.phone !== undefined) participant.phone = input.phone ?? undefined;
    if (input.status !== undefined) participant.status = input.status;
    if (input.criticalAlerts !== undefined) participant.criticalAlerts = input.criticalAlerts;
    if (input.communicationPreferences !== undefined) participant.communicationPreferences = input.communicationPreferences;
    return participant;
  }
  async createParticipantPlan(organisationId: string, participantId: string, input: PlanInput) {
    if (!await this.getParticipant(organisationId, participantId)) return undefined;
    const plan: Owned<ParticipantPlan> = { id: randomUUID(), organisationId, participantId, planNumber: input.planNumber ?? undefined, management: input.management, startsOn: input.startsOn, endsOn: input.endsOn, totalBudget: input.totalBudget, createdAt: now(), updatedAt: now() };
    this.plans.push(plan); return strip(plan);
  }
  async updateParticipantPlan(organisationId: string, participantId: string, planId: string, input: Partial<PlanInput>): Promise<PlanResult> {
    const plan = this.plans.find((item) => item.organisationId === organisationId && item.participantId === participantId && item.id === planId);
    if (!plan) return { ok: false, reason: "not_found" };
    if ((input.endsOn ?? plan.endsOn) <= (input.startsOn ?? plan.startsOn)) return { ok: false, reason: "invalid_dates" };
    if (input.planNumber !== undefined) plan.planNumber = input.planNumber ?? undefined;
    if (input.management !== undefined) plan.management = input.management;
    if (input.startsOn !== undefined) plan.startsOn = input.startsOn;
    if (input.endsOn !== undefined) plan.endsOn = input.endsOn;
    if (input.totalBudget !== undefined) plan.totalBudget = input.totalBudget;
    plan.updatedAt = now();
    return { ok: true, plan: strip(plan) };
  }
  async createParticipantContact(organisationId: string, participantId: string, input: ContactInput) {
    if (!await this.getParticipant(organisationId, participantId)) return undefined;
    if (input.isPrimary) for (const other of this.contacts) if (other.organisationId === organisationId && other.participantId === participantId) other.isPrimary = false;
    const contact: Owned<ParticipantContact> = { id: randomUUID(), organisationId, participantId, name: input.name, relationship: input.relationship, email: input.email ?? undefined, phone: input.phone ?? undefined, isPrimary: input.isPrimary, createdAt: now() };
    this.contacts.push(contact); return strip(contact);
  }
  async updateParticipantContact(organisationId: string, participantId: string, contactId: string, input: Partial<ContactInput>) {
    const contact = this.contacts.find((item) => item.organisationId === organisationId && item.participantId === participantId && item.id === contactId);
    if (!contact) return undefined;
    if (input.isPrimary) for (const other of this.contacts) if (other.organisationId === organisationId && other.participantId === participantId) other.isPrimary = false;
    if (input.name !== undefined) contact.name = input.name;
    if (input.relationship !== undefined) contact.relationship = input.relationship;
    if (input.email !== undefined) contact.email = input.email ?? undefined;
    if (input.phone !== undefined) contact.phone = input.phone ?? undefined;
    if (input.isPrimary !== undefined) contact.isPrimary = input.isPrimary;
    return strip(contact);
  }
  async deleteParticipantContact(organisationId: string, participantId: string, contactId: string) {
    const index = this.contacts.findIndex((item) => item.organisationId === organisationId && item.participantId === participantId && item.id === contactId);
    if (index < 0) return undefined;
    return strip(this.contacts.splice(index, 1)[0]!);
  }
  async createServiceAgreement(organisationId: string, participantId: string, _actorUserId: string, input: AgreementInput): Promise<AgreementResult> {
    if (!await this.getParticipant(organisationId, participantId)) return { ok: false, reason: "not_found" };
    if (input.planId && !this.plans.some((plan) => plan.organisationId === organisationId && plan.participantId === participantId && plan.id === input.planId)) return { ok: false, reason: "plan_not_found" };
    if (this.agreements.some((item) => item.organisationId === organisationId && item.participantId === participantId && item.version === input.version)) return { ok: false, reason: "duplicate_version" };
    const agreement: Owned<ServiceAgreement> = { id: randomUUID(), organisationId, participantId, planId: input.planId, version: input.version, status: "draft", startsOn: input.startsOn, endsOn: input.endsOn, createdAt: now(), updatedAt: now() };
    this.agreements.push(agreement); return { ok: true, agreement: strip(agreement) };
  }
  async advanceServiceAgreement(organisationId: string, participantId: string, agreementId: string, status: AgreementStatus, signedByName?: string): Promise<AgreementStatusResult> {
    const agreement = this.agreements.find((item) => item.organisationId === organisationId && item.participantId === participantId && item.id === agreementId);
    if (!agreement) return { ok: false, reason: "not_found" };
    const from = agreement.status;
    if (agreementTransitions[from] !== status) return { ok: false, reason: "invalid_transition", current: from };
    agreement.status = status; agreement.updatedAt = now();
    if (status === "active") { agreement.signedAt = now(); agreement.signedByName = signedByName; }
    return { ok: true, agreement: strip(agreement), from };
  }
  async createParticipantNote(organisationId: string, participantId: string, authorUserId: string, input: NoteInput) {
    if (!await this.getParticipant(organisationId, participantId)) return undefined;
    const author = this.users.find((user) => user.id === authorUserId);
    const note: Owned<ParticipantNote> = { id: randomUUID(), organisationId, participantId, authorUserId, authorName: author ? `${author.firstName} ${author.lastName}` : undefined, category: input.category, body: input.body, createdAt: now() };
    this.notes.push(note); return strip(note);
  }
  async deleteParticipantNote(organisationId: string, participantId: string, noteId: string, actor: { userId: string; canDeleteAny: boolean }) {
    const index = this.notes.findIndex((item) => item.organisationId === organisationId && item.participantId === participantId && item.id === noteId);
    if (index < 0) return "not_found" as const;
    if (!actor.canDeleteAny && this.notes[index]!.authorUserId !== actor.userId) return "forbidden" as const;
    this.notes.splice(index, 1); return "deleted" as const;
  }
  async createParticipantDocument(organisationId: string, participantId: string, uploaderUserId: string, input: DocumentInput): Promise<DocumentResult> {
    if (!await this.getParticipant(organisationId, participantId)) return { ok: false, reason: "not_found" };
    if (this.documents.filter((item) => item.organisationId === organisationId && item.participantId === participantId).length >= PARTICIPANT_DOCUMENTS_MAX) return { ok: false, reason: "limit_reached" };
    const uploader = this.users.find((user) => user.id === uploaderUserId);
    const stored = { id: randomUUID(), organisationId, participantId, name: input.name, category: input.category, contentType: input.contentType, sizeBytes: input.content.length, uploadedBy: uploaderUserId, uploadedByName: uploader ? `${uploader.firstName} ${uploader.lastName}` : undefined, createdAt: now(), content: Buffer.from(input.content) };
    this.documents.push(stored);
    const { content: _content, ...document } = stored;
    return { ok: true, document: strip(document) };
  }
  async getParticipantDocumentContent(organisationId: string, participantId: string, documentId: string) {
    const stored = this.documents.find((item) => item.organisationId === organisationId && item.participantId === participantId && item.id === documentId);
    if (!stored) return undefined;
    const { content, ...document } = stored;
    return { document: strip(document), content };
  }
  async deleteParticipantDocument(organisationId: string, participantId: string, documentId: string) {
    const index = this.documents.findIndex((item) => item.organisationId === organisationId && item.participantId === participantId && item.id === documentId);
    if (index < 0) return undefined;
    const { content: _content, ...document } = this.documents.splice(index, 1)[0]!;
    return strip(document);
  }
  async listShifts(organisationId: string, query?: ShiftQuery) {
    const workerEmail = query?.workerEmail;
    const window = resolveShiftWindow(query);
    const [from, to] = [window.from.getTime(), window.to.getTime()];
    const employee = workerEmail ? this.employees.find((item) => item.organisationId === organisationId && item.email.toLowerCase() === workerEmail.toLowerCase()) : undefined;
    return this.shifts.filter((shift) => {
      const start = new Date(shift.startsAt).getTime();
      return shift.organisationId === organisationId && start >= from && start <= to && (!query?.participantId || shift.participantId === query.participantId) && (!workerEmail || (Boolean(employee) && shift.employeeId === employee?.id && shift.status !== "draft" && shift.status !== "cancelled"));
    }).sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime()).slice(0, listLimits.shifts);
  }
  async getWorkerShift(organisationId: string, shiftId: string, workerEmail: string) {
    const employee = this.employees.find((item) => item.organisationId === organisationId && item.email.toLowerCase() === workerEmail.toLowerCase());
    return this.shifts.find((item) => item.organisationId === organisationId && item.id === shiftId && item.employeeId === employee?.id);
  }
  async createShift(organisationId: string, _actorUserId: string, input: CreateShiftInput) {
    const participant = this.participants.find((item) => item.organisationId === organisationId && item.id === input.participantId);
    const employee = input.employeeId ? this.employees.find((item) => item.organisationId === organisationId && item.id === input.employeeId) : undefined;
    if (!participant || (input.employeeId && !employee)) return undefined;
    const shift: Shift = { id: randomUUID(), organisationId, participantId: participant.id, participantName: `${participant.firstName} ${participant.lastName}`, employeeId: employee?.id, workerName: employee ? `${employee.firstName} ${employee.lastName}` : undefined, startsAt: input.startsAt, endsAt: input.endsAt, status: input.status, location: input.location, notes: input.notes, updatedAt: now() };
    this.shifts.push(shift); return shift;
  }
  async updateShift(organisationId: string, shiftId: string, input: UpdateShiftInput): Promise<UpdateShiftResult> {
    const shift = this.shifts.find((item) => item.organisationId === organisationId && item.id === shiftId);
    if (!shift) return { ok: false, reason: "not_found" };
    if (shift.status === "cancelled" || shift.status === "completed") return { ok: false, reason: "not_editable" };
    const employee = input.employeeId ? this.employees.find((item) => item.organisationId === organisationId && item.id === input.employeeId) : undefined;
    if (input.employeeId && !employee) return { ok: false, reason: "worker_not_found" };
    if (input.startsAt && input.endsAt) { shift.startsAt = input.startsAt; shift.endsAt = input.endsAt; }
    if (input.employeeId !== undefined) { shift.employeeId = employee?.id; shift.workerName = employee ? `${employee.firstName} ${employee.lastName}` : undefined; }
    if (input.status && shift.status !== "in_progress") shift.status = input.status;
    if (input.location !== undefined) shift.location = input.location;
    if (input.notes !== undefined) shift.notes = input.notes;
    shift.updatedAt = now();
    return { ok: true, shift };
  }
  // ── Shift offers ───────────────────────────────────────────────────────────
  readonly shiftOffers: Array<{ id: string; organisationId: string; shiftId: string; employeeId: string; status: ShiftOfferStatus; message: string; createdAt: string; respondedAt?: string; expiresAt: string }> = [];
  private toOffer(stored: MemoryRepository["shiftOffers"][number]): ShiftOffer {
    const shift = this.shifts.find((item) => item.id === stored.shiftId)!;
    const employee = this.employees.find((item) => item.id === stored.employeeId)!;
    const expired = stored.status === "pending" && new Date(stored.expiresAt).getTime() <= Date.now();
    return { id: stored.id, shiftId: stored.shiftId, employeeId: stored.employeeId, workerName: `${employee.firstName} ${employee.lastName}`, status: expired ? "expired" : stored.status, message: stored.message, createdAt: stored.createdAt, respondedAt: stored.respondedAt, expiresAt: stored.expiresAt, participantName: shift.participantName, startsAt: shift.startsAt, endsAt: shift.endsAt, location: shift.location };
  }
  private workerClash(organisationId: string, employeeId: string, wanted: Shift) {
    return this.shifts.some((item) => item.organisationId === organisationId && item.employeeId === employeeId && item.id !== wanted.id && ["draft", "published", "in_progress"].includes(item.status) && item.startsAt < wanted.endsAt && wanted.startsAt < item.endsAt);
  }
  private openForOffer = (shift: Shift) => !shift.employeeId && ["draft", "published"].includes(shift.status) && new Date(shift.endsAt).getTime() > Date.now();
  async createShiftOffer(organisationId: string, _actorUserId: string, input: { shiftId: string; employeeId: string; message: string; expiresAt: Date }): Promise<CreateShiftOfferResult> {
    const shift = this.shifts.find((item) => item.organisationId === organisationId && item.id === input.shiftId);
    if (!shift) return { ok: false, reason: "shift_not_found" };
    if (!this.openForOffer(shift)) return { ok: false, reason: "shift_unavailable" };
    if (!this.employees.some((item) => item.organisationId === organisationId && item.id === input.employeeId)) return { ok: false, reason: "worker_not_found" };
    if (this.workerClash(organisationId, input.employeeId, shift)) return { ok: false, reason: "clash" };
    for (const item of this.shiftOffers) if (item.shiftId === input.shiftId && item.employeeId === input.employeeId && item.status === "pending" && new Date(item.expiresAt).getTime() <= Date.now()) item.status = "expired";
    if (this.shiftOffers.some((item) => item.shiftId === input.shiftId && item.employeeId === input.employeeId && item.status === "pending")) return { ok: false, reason: "already_offered" };
    const stored = { id: randomUUID(), organisationId, shiftId: input.shiftId, employeeId: input.employeeId, status: "pending" as ShiftOfferStatus, message: input.message, createdAt: now(), expiresAt: input.expiresAt.toISOString() };
    this.shiftOffers.push(stored);
    return { ok: true, offer: this.toOffer(stored) };
  }
  async listShiftOffers(organisationId: string, filter: { shiftId?: string; workerEmail?: string; status?: ShiftOfferStatus }) {
    const worker = filter.workerEmail ? this.employees.find((item) => item.organisationId === organisationId && item.email.toLowerCase() === filter.workerEmail!.toLowerCase()) : undefined;
    if (filter.workerEmail && !worker) return [];
    return this.shiftOffers.filter((item) => item.organisationId === organisationId && (!filter.shiftId || item.shiftId === filter.shiftId) && (!worker || item.employeeId === worker.id))
      .map((item) => this.toOffer(item)).filter((offer) => !filter.status || offer.status === filter.status).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  async respondShiftOffer(organisationId: string, offerId: string, workerEmail: string, decision: "accept" | "decline"): Promise<RespondShiftOfferResult> {
    const stored = this.shiftOffers.find((item) => item.organisationId === organisationId && item.id === offerId);
    const employee = stored && this.employees.find((item) => item.id === stored.employeeId);
    if (!stored || !employee || employee.email.toLowerCase() !== workerEmail.toLowerCase()) return { ok: false, reason: "not_found" };
    if (stored.status !== "pending") return { ok: false, reason: "not_pending" };
    if (new Date(stored.expiresAt).getTime() <= Date.now()) { stored.status = "expired"; return { ok: false, reason: "expired" }; }
    if (decision === "decline") { stored.status = "declined"; stored.respondedAt = now(); return { ok: true, offer: this.toOffer(stored) }; }
    const shift = this.shifts.find((item) => item.id === stored.shiftId)!;
    if (!this.openForOffer(shift)) { stored.status = "withdrawn"; stored.respondedAt = now(); return { ok: false, reason: "shift_taken" }; }
    if (this.workerClash(organisationId, stored.employeeId, shift)) return { ok: false, reason: "clash" };
    shift.employeeId = employee.id; shift.workerName = `${employee.firstName} ${employee.lastName}`; shift.status = "published"; shift.updatedAt = now();
    stored.status = "accepted"; stored.respondedAt = now();
    for (const other of this.shiftOffers) if (other.shiftId === stored.shiftId && other.id !== stored.id && other.status === "pending") { other.status = "withdrawn"; other.respondedAt = now(); }
    return { ok: true, offer: this.toOffer(stored) };
  }
  async withdrawShiftOffer(organisationId: string, offerId: string) {
    const stored = this.shiftOffers.find((item) => item.organisationId === organisationId && item.id === offerId && item.status === "pending");
    if (stored) { stored.status = "withdrawn"; stored.respondedAt = now(); }
    return Boolean(stored);
  }
  async transitionShift(organisationId: string, shiftId: string, action: "clock-in" | "clock-out", workerEmail: string, completionNote?: string, noteSource?: "manual" | "ai_assisted") {
    const employee = this.employees.find((item) => item.organisationId === organisationId && item.email.toLowerCase() === workerEmail.toLowerCase());
    const shift = this.shifts.find((item) => item.organisationId === organisationId && item.id === shiftId && item.employeeId === employee?.id && item.status === (action === "clock-in" ? "published" : "in_progress"));
    if (!shift || (action === "clock-in" && (new Date(shift.startsAt).getTime() > Date.now() + 30 * 60_000 || new Date(shift.endsAt).getTime() < Date.now()))) return undefined;
    if (action === "clock-in") { shift.status = "in_progress"; shift.clockedInAt = now(); }
    else { shift.status = "completed"; shift.clockedOutAt = now(); shift.completionNote = completionNote; shift.noteSource = noteSource ?? "manual"; }
    shift.updatedAt = now();
    return shift;
  }
  async createInvitation(organisationId: string, actorUserId: string, email: string, role: Role, tokenHash: string, expiresAt: Date, customRoleId?: string) {
    const invitation = { id: randomUUID(), organisationId, email: email.toLowerCase(), role, expiresAt: expiresAt.toISOString(), tokenHash, customRoleId, invitedBy: actorUserId, createdAt: now() };
    this.invitations.push(invitation);
    return { id: invitation.id, email: invitation.email, role, expiresAt: invitation.expiresAt };
  }
  private pending = (item: MemoryRepository["invitations"][number]) => !item.acceptedAt && !item.revokedAt && new Date(item.expiresAt).getTime() > Date.now();
  async listInvitations(organisationId: string): Promise<PendingInvitation[]> {
    return newestFirst(this.invitations.filter((item) => item.organisationId === organisationId && this.pending(item)).map((item) => ({ ...item, createdAt: item.createdAt ?? now() }))).map((item) => {
      const role = item.customRoleId ? this.roles.find((entry) => entry.id === item.customRoleId) : undefined;
      const inviter = this.users.find((user) => user.id === item.invitedBy);
      return { id: item.id, email: item.email, role: item.role, ...(role ? { customRole: { id: role.id, name: role.name } } : {}), invitedBy: inviter ? `${inviter.firstName} ${inviter.lastName}` : undefined, expiresAt: item.expiresAt, createdAt: item.createdAt };
    });
  }
  async revokeInvitation(organisationId: string, invitationId: string) {
    const item = this.invitations.find((entry) => entry.organisationId === organisationId && entry.id === invitationId && !entry.acceptedAt && !entry.revokedAt);
    if (!item) return false; item.revokedAt = now(); return true;
  }
  async findInvitationByTokenHash(tokenHash: string): Promise<InvitationLookup | undefined> {
    const item = this.invitations.find((entry) => entry.tokenHash === tokenHash);
    const organisation = item && this.organisations.find((entry) => entry.id === item.organisationId);
    if (!item || !organisation) return undefined;
    const role = item.customRoleId ? this.roles.find((entry) => entry.id === item.customRoleId) : undefined;
    return { id: item.id, organisationId: item.organisationId, organisationName: organisation.name, email: item.email, role: item.role, customRoleId: item.customRoleId, roleName: role?.name ?? builtInRoleLabels[item.role].name, expiresAt: item.expiresAt, acceptedAt: item.acceptedAt, revokedAt: item.revokedAt };
  }
  async acceptInvitation(input: AcceptInvitationInput) {
    const item = this.invitations.find((entry) => entry.id === input.invitationId);
    if (!item || !this.pending(item)) return { ok: false as const, reason: "unavailable" as const };
    if (this.users.some((user) => user.email === input.email.toLowerCase())) return { ok: false as const, reason: "email_exists" as const };
    item.acceptedAt = now();
    this.users.push({ id: input.authUserId, email: input.email.toLowerCase(), firstName: input.firstName, lastName: input.lastName, passwordHash: "managed-by-better-auth", isActive: true });
    this.memberships.push({ organisationId: item.organisationId, userId: input.authUserId, role: item.role, status: "active", customRoleId: item.customRoleId, createdAt: now() });
    const principal = await this.getPrincipal(input.authUserId, item.organisationId);
    if (!principal) throw new Error("MEMBERSHIP_CREATE_FAILED");
    return { ok: true as const, ...principal };
  }

  private toMember(stored: MemoryRepository["memberships"][number]): OrganisationMember | undefined {
    const user = this.users.find((entry) => entry.id === stored.userId);
    if (!user) return undefined;
    const role = stored.customRoleId ? this.roles.find((entry) => entry.id === stored.customRoleId) : undefined;
    return { userId: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName, role: stored.role, ...(role ? { customRole: { id: role.id, name: role.name } } : {}), status: user.isActive ? stored.status ?? "active" : "suspended", joinedAt: stored.createdAt ?? now() };
  }
  async listMembers(organisationId: string) {
    return this.memberships.filter((item) => item.organisationId === organisationId).map((item) => this.toMember(item)).filter((item): item is OrganisationMember => Boolean(item))
      .sort((a, b) => `${a.firstName} ${a.lastName}`.localeCompare(`${b.firstName} ${b.lastName}`));
  }
  async getMember(organisationId: string, userId: string) {
    const stored = this.memberships.find((item) => item.organisationId === organisationId && item.userId === userId);
    return stored ? this.toMember(stored) : undefined;
  }
  async updateMemberRole(organisationId: string, userId: string, input: { role: Role; customRoleId: string | null }) {
    if (input.customRoleId && !this.roles.some((item) => item.organisationId === organisationId && item.id === input.customRoleId)) return { ok: false as const, reason: "role_not_found" as const };
    const stored = this.memberships.find((item) => item.organisationId === organisationId && item.userId === userId);
    if (!stored) return { ok: false as const, reason: "not_found" as const };
    stored.role = input.role; stored.customRoleId = input.customRoleId ?? undefined;
    return { ok: true as const, member: this.toMember(stored)! };
  }
  async setMemberStatus(organisationId: string, userId: string, status: MembershipStatus) {
    const stored = this.memberships.find((item) => item.organisationId === organisationId && item.userId === userId);
    if (!stored) return undefined; stored.status = status; return this.toMember(stored);
  }
  async countActiveOwners(organisationId: string) {
    return this.memberships.filter((item) => item.organisationId === organisationId && item.role === "owner" && (item.status ?? "active") === "active" && this.users.some((user) => user.id === item.userId && user.isActive)).length;
  }
  private withCount = (role: MemoryRepository["roles"][number]): OrganisationRole => ({ ...strip(role), memberCount: this.memberships.filter((item) => item.customRoleId === role.id).length });
  async listRoles(organisationId: string) { return this.roles.filter((item) => item.organisationId === organisationId).map(this.withCount).sort((a, b) => a.name.localeCompare(b.name)); }
  async getRole(organisationId: string, roleId: string) { const role = this.roles.find((item) => item.organisationId === organisationId && item.id === roleId); return role ? this.withCount(role) : undefined; }
  private nameTaken(organisationId: string, name: string, exceptId?: string) { return this.roles.some((item) => item.organisationId === organisationId && item.id !== exceptId && item.name.toLowerCase() === name.toLowerCase()); }
  async createRole(organisationId: string, _actorUserId: string, input: OrganisationRoleInput) {
    if (this.nameTaken(organisationId, input.name)) return { ok: false as const, reason: "duplicate_name" as const };
    const role = { id: randomUUID(), organisationId, ...input, createdAt: now(), updatedAt: now() };
    this.roles.push(role); return { ok: true as const, role: this.withCount(role) };
  }
  async updateRole(organisationId: string, roleId: string, input: OrganisationRoleInput) {
    const role = this.roles.find((item) => item.organisationId === organisationId && item.id === roleId);
    if (!role) return { ok: false as const, reason: "not_found" as const };
    if (this.nameTaken(organisationId, input.name, roleId)) return { ok: false as const, reason: "duplicate_name" as const };
    Object.assign(role, input, { updatedAt: now() }); return { ok: true as const, role: this.withCount(role) };
  }
  async deleteRole(organisationId: string, roleId: string) {
    const index = this.roles.findIndex((item) => item.organisationId === organisationId && item.id === roleId);
    if (index < 0) return "not_found" as const;
    if (this.memberships.some((item) => item.customRoleId === roleId) || this.invitations.some((item) => item.customRoleId === roleId && this.pending(item))) return "in_use" as const;
    this.roles.splice(index, 1); return "deleted" as const;
  }

  private toShiftNote(row: MemoryRepository["shiftNotes"][number]): ShiftNote | undefined {
    const shift = this.shifts.find((item) => item.id === row.shiftId);
    const participant = this.participants.find((item) => item.id === row.participantId);
    if (!shift || !participant) return undefined;
    const person = (id?: string) => { const user = id ? this.users.find((item) => item.id === id) : undefined; return user ? `${user.firstName} ${user.lastName}` : undefined; };
    const { audio, reviewedBy, ...rest } = strip(row);
    return { ...rest, participantName: `${participant.preferredName || participant.firstName} ${participant.lastName}`, authorName: person(row.authorUserId), reviewedByName: person(reviewedBy), hasAudio: Boolean(audio), shiftStartsAt: shift.startsAt, shiftEndsAt: shift.endsAt };
  }
  async createShiftNote(organisationId: string, input: CreateShiftNoteInput) {
    const row = { id: randomUUID(), organisationId, ...input, status: "submitted" as const, createdAt: now(), updatedAt: now() };
    this.shiftNotes.push(row);
    const note = this.toShiftNote(row); if (!note) throw new Error("SHIFT_NOTE_CREATE_FAILED"); return note;
  }
  async listShiftNotes(organisationId: string, query: ShiftNoteQuery) {
    const rows = this.shiftNotes.filter((row) => row.organisationId === organisationId && (!query.shiftId || row.shiftId === query.shiftId) && (!query.status || row.status === query.status) && (!query.authorUserId || row.authorUserId === query.authorUserId) && (!query.participantId || row.participantId === query.participantId));
    const ordered = query.shiftId ? [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) : newestFirst(rows);
    return { items: ordered.slice(query.offset, query.offset + query.limit).map((row) => this.toShiftNote(row)).filter((note): note is ShiftNote => Boolean(note)), total: rows.length };
  }
  async getShiftNote(organisationId: string, noteId: string) { const row = this.shiftNotes.find((item) => item.organisationId === organisationId && item.id === noteId); return row ? this.toShiftNote(row) : undefined; }
  async reviseShiftNote(organisationId: string, noteId: string, input: ReviseShiftNoteInput) {
    const row = this.shiftNotes.find((item) => item.organisationId === organisationId && item.id === noteId);
    if (!row) return undefined;
    row.body = input.body;
    if (input.wellbeing !== undefined) row.wellbeing = input.wellbeing ?? undefined;
    if (input.goals !== undefined) row.goals = input.goals ?? undefined;
    if (input.incidentOccurred !== undefined) row.incidentOccurred = input.incidentOccurred;
    if (input.source !== undefined) row.source = input.source;
    if (input.transcript !== undefined) row.transcript = input.transcript ?? undefined;
    row.status = "submitted"; row.reviewedBy = undefined; row.reviewedAt = undefined; row.updatedAt = now();
    return this.toShiftNote(row);
  }
  async attachShiftNoteAudio(organisationId: string, noteId: string, audio: ShiftNoteAudio) {
    const row = this.shiftNotes.find((item) => item.organisationId === organisationId && item.id === noteId);
    if (!row) return undefined;
    row.audio = audio.content; row.audioContentType = audio.contentType; row.audioSizeBytes = audio.content.length; row.audioDurationSeconds = audio.durationSeconds; row.updatedAt = now();
    return this.toShiftNote(row);
  }
  async getShiftNoteAudio(organisationId: string, noteId: string) {
    const row = this.shiftNotes.find((item) => item.organisationId === organisationId && item.id === noteId);
    return row?.audio && row.audioContentType ? { content: row.audio, contentType: row.audioContentType } : undefined;
  }
  async reviewShiftNote(organisationId: string, noteId: string, reviewerUserId: string, decision: "approved" | "returned", comment?: string) {
    const row = this.shiftNotes.find((item) => item.organisationId === organisationId && item.id === noteId);
    if (!row) return { ok: false as const, reason: "not_found" as const };
    if (row.status !== "submitted") return { ok: false as const, reason: "not_reviewable" as const };
    row.status = decision; row.reviewedBy = reviewerUserId; row.reviewedAt = now(); row.reviewComment = comment; row.updatedAt = now();
    return { ok: true as const, note: this.toShiftNote(row)! };
  }
  async getIntegration(organisationId: string, provider: string) { return this.integrations.find((item) => item.organisationId === organisationId && item.provider === provider); }
  async saveIntegration(connection: IntegrationConnection) { const index = this.integrations.findIndex((item) => item.organisationId === connection.organisationId && item.provider === connection.provider); if (index >= 0) this.integrations[index] = connection; else this.integrations.push(connection); return connection; }
  readonly signInHolds = new Map<string, SignInHold>();
  async holdSignIn(hold: SignInHold) { this.signInHolds.set(hold.id, hold); }
  async takeSignIn(id: string, purpose: string) {
    for (const [key, hold] of this.signInHolds) if (Date.parse(hold.expiresAt) < Date.now()) this.signInHolds.delete(key);
    const hold = this.signInHolds.get(id);
    if (!hold || hold.purpose !== purpose) return undefined;
    this.signInHolds.delete(id);
    return hold;
  }
  async deleteIntegration(organisationId: string, provider: string) { const index = this.integrations.findIndex((item) => item.organisationId === organisationId && item.provider === provider); if (index < 0) return false; this.integrations.splice(index, 1); return true; }
  async getFinanceSnapshot(_organisationId: string): Promise<FinanceSnapshot> { return { invoices: [], payroll: [] }; }
  async getFinanceSummary(organisationId: string): Promise<FinanceSummary> {
    const finance = await this.getFinanceSnapshot(organisationId);
    const sum = (rows: Array<{ amount: number }>) => rows.reduce((total, row) => total + row.amount, 0);
    const unpaid = finance.invoices.filter((invoice) => !settledInvoice(invoice.status));
    const drafts = finance.invoices.filter((invoice) => invoice.status.toLowerCase() === "draft");
    const review = finance.payroll.filter((line) => line.status.toLowerCase() === "review");
    return { unpaid: { count: unpaid.length, total: sum(unpaid) }, drafts: { count: drafts.length, total: sum(drafts) }, payrollReview: { count: review.length, payPeriodId: finance.payPeriod?.id, paymentDate: finance.payPeriod?.paymentDate } };
  }
  async getNotificationReads(organisationId: string, userId: string) { return [...(this.notificationReads.get(`${organisationId}:${userId}`) ?? [])]; }
  async markNotificationsRead(organisationId: string, userId: string, keys: string[]) {
    const key = `${organisationId}:${userId}`;
    const existing = (this.notificationReads.get(key) ?? []).filter((item) => !keys.includes(item));
    this.notificationReads.set(key, [...existing, ...new Set(keys)].slice(-NOTIFICATION_READ_KEYS_MAX));
  }
  async appendAudit(event: AuditEvent) { this.audits.push({ ...event, id: randomUUID(), createdAt: now() }); }
  async close() {}
}
