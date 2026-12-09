import { and, asc, count, desc, eq, gt, gte, ilike, inArray, isNull, lte, ne, notInArray, or, sql } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { createDatabaseClient } from "../db/connection.js";
import { agreementTransitions } from "../domain.js";
import type { AgreementStatus, AuditEvent, Candidate, CandidateStage, Employee, FinanceSnapshot, FinanceSummary, IntegrationConnection, Job, Participant, ParticipantContact, ParticipantDocument, ParticipantNote, ParticipantPlan, ParticipantRecordData, ParticipantStatus, ParticipantSummary, Role, ServiceAgreement, Shift, StoredUser, WorkforceSummary, InvitationLookup, MembershipStatus, OrganisationMember, OrganisationRole, OrganisationRoleInput, PendingInvitation, PermissionMap, ShiftNote } from "../domain.js";
import { auditEvents, candidates, employees, integrationConnections, invitations, invoices, jobs, memberships, notificationReads, organisationRoles, organisations, participantConsents, participantDocuments, participantNotes, participantPlans, participantRepresentatives, participants, payrollLines, payPeriods, referrals, serviceAgreements, shiftNotes, shifts, users } from "../db/schema.js";
import { databaseCode, isMissingRelation, isUniqueViolation } from "../http/errors.js";
import { builtInRoleLabels } from "../auth/permissions.js";
import { workspaceTimeZone } from "../http/time-zone.js";
import { listLimits, NOTIFICATION_READ_KEYS_MAX, PARTICIPANT_DOCUMENTS_MAX, RECORD_SHIFT_WINDOW_DAYS, recordLimits, resolvePage, resolveShiftWindow, timelineAuditActions } from "./repository.js";
import { jobWorkTypeWord, searchWords, type CreateShiftOfferResult, type PublicJobQuery, type RespondShiftOfferResult, type ShiftOffer, type ShiftOfferStatus, type UserWorkspace, type ApplyLevel, type ApplySettings, type CandidateDocument, type CandidateDocumentKind } from "./repository.js";
import type { AgreementInput, AgreementResult, AgreementStatusResult, ContactInput, CreateCandidateInput, CreateEmployeeInput, CreateJobInput, CreateParticipantInput, CreateShiftInput, DocumentInput, DocumentResult, ListPage, NoteInput, PlanInput, PlanResult, RegisterWorkspaceInput, Repository, ShiftQuery, UpdateJobInput, UpdateParticipantInput, UpdateShiftInput, UpdateShiftResult, AcceptInvitationInput, CreateShiftNoteInput, ReviseShiftNoteInput, ShiftNoteAudio, ShiftNoteQuery, SignInHold } from "./repository.js";

const iso = (value: Date | string) => value instanceof Date ? value.toISOString() : value;
/** Escapes LIKE wildcards so a search for "%" or "_" matches those characters instead of everything. The value itself is always a bound parameter. */
const likePattern = (value: string) => `%${value.replace(/[\\%_]/g, "\\$&")}%`;

const DAY_MS = 86_400_000;
const fullName = (firstName: string | null, lastName: string | null) => firstName || lastName ? `${firstName ?? ""} ${lastName ?? ""}`.trim() : undefined;
/** Today's calendar date (YYYY-MM-DD) in the workspace's zone: plans start and end on local dates, not UTC ones. */
const localToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: workspaceTimeZone }).format(new Date());

// Column lists are spelled out so a read can never pick up a column by accident — in particular the document bytes.
const planColumns = { id: participantPlans.id, participantId: participantPlans.participantId, planNumber: participantPlans.planNumber, management: participantPlans.management, startsOn: participantPlans.startsOn, endsOn: participantPlans.endsOn, totalBudget: participantPlans.totalBudget, createdAt: participantPlans.createdAt, updatedAt: participantPlans.updatedAt };
const contactColumns = { id: participantRepresentatives.id, participantId: participantRepresentatives.participantId, name: participantRepresentatives.name, relationship: participantRepresentatives.relationship, email: participantRepresentatives.email, phone: participantRepresentatives.phone, isPrimary: participantRepresentatives.isPrimary, createdAt: participantRepresentatives.createdAt };
const agreementColumns = { id: serviceAgreements.id, participantId: serviceAgreements.participantId, planId: serviceAgreements.planId, version: serviceAgreements.version, status: serviceAgreements.status, startsOn: serviceAgreements.startsOn, endsOn: serviceAgreements.endsOn, signedAt: serviceAgreements.signedAt, signedByName: serviceAgreements.signedByName, createdAt: serviceAgreements.createdAt, updatedAt: serviceAgreements.updatedAt };
const noteColumns = { id: participantNotes.id, participantId: participantNotes.participantId, authorUserId: participantNotes.authorUserId, category: participantNotes.category, body: participantNotes.body, createdAt: participantNotes.createdAt };
/** Document metadata only: `content` is deliberately absent. */
const documentColumns = { id: participantDocuments.id, participantId: participantDocuments.participantId, name: participantDocuments.name, category: participantDocuments.category, contentType: participantDocuments.contentType, sizeBytes: participantDocuments.sizeBytes, uploadedBy: participantDocuments.uploadedBy, createdAt: participantDocuments.createdAt };
type Row<T extends Record<string, { _: { data: unknown; notNull: boolean } }>> = { [K in keyof T]: T[K]["_"]["notNull"] extends true ? T[K]["_"]["data"] : T[K]["_"]["data"] | null };

const mapPlan = (row: Row<typeof planColumns>): ParticipantPlan => ({ id: row.id, participantId: row.participantId, planNumber: row.planNumber ?? undefined, management: row.management, startsOn: row.startsOn, endsOn: row.endsOn, totalBudget: Number(row.totalBudget), createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) });
const mapContact = (row: Row<typeof contactColumns>): ParticipantContact => ({ id: row.id, participantId: row.participantId, name: row.name, relationship: row.relationship, email: row.email ?? undefined, phone: row.phone ?? undefined, isPrimary: row.isPrimary, createdAt: iso(row.createdAt) });
const mapAgreement = (row: Row<typeof agreementColumns>): ServiceAgreement => ({ id: row.id, participantId: row.participantId, planId: row.planId ?? undefined, version: row.version, status: row.status, startsOn: row.startsOn, endsOn: row.endsOn, signedAt: row.signedAt ? iso(row.signedAt) : undefined, signedByName: row.signedByName ?? undefined, createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) });
const mapNote = (row: Row<typeof noteColumns>, authorName?: string): ParticipantNote => ({ id: row.id, participantId: row.participantId, authorUserId: row.authorUserId ?? undefined, authorName, category: row.category, body: row.body, createdAt: iso(row.createdAt) });
const mapDocument = (row: Row<typeof documentColumns>, uploadedByName?: string): ParticipantDocument => ({ id: row.id, participantId: row.participantId, name: row.name, category: row.category, contentType: row.contentType, sizeBytes: row.sizeBytes, uploadedBy: row.uploadedBy ?? undefined, uploadedByName, createdAt: iso(row.createdAt) });

const missingRelation = (error: unknown): boolean => { const seen = error as { code?: string; cause?: unknown } | undefined; return Boolean(seen) && (seen!.code === "42P01" || (seen!.cause !== undefined && missingRelation(seen!.cause))); };


/**
 * Whether the employee row is the signed-in worker with this email: the record tied to their sign-in, or a record not
 * tied to any sign-in yet that carries the email (0044).
 */
const isWorker = (email: string) => sql`employee_sign_in_email(${employees.userId}, ${employees.email}) = ${email.toLowerCase()}`;
export class PostgresRepository implements Repository {
  private readonly client;
  private readonly db;

  constructor(databaseUrl: string) {
    this.client = createDatabaseClient(databaseUrl, undefined, { shared: false });
    this.db = drizzle(this.client);
  }

  async registerWorkspace(input: RegisterWorkspaceInput) {
    return this.db.transaction(async (tx) => {
      const [user] = await tx.insert(users).values({ id: input.authUserId, email: input.email.toLowerCase(), firstName: input.firstName, lastName: input.lastName, passwordHash: "managed-by-better-auth" }).returning();
      if (!user) throw new Error("USER_CREATE_FAILED");
      const slug = `${input.organisationName.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "")}-${crypto.randomUUID().slice(0, 6)}`;
      const [organisation] = await tx.insert(organisations).values({ name: input.organisationName, slug }).returning();
      if (!organisation) throw new Error("ORGANISATION_CREATE_FAILED");
      const [membership] = await tx.insert(memberships).values({ organisationId: organisation.id, userId: user.id, role: "owner" }).returning();
      if (!membership) throw new Error("MEMBERSHIP_CREATE_FAILED");
      return { user: { ...user, email: user.email, passwordHash: user.passwordHash, isActive: user.isActive }, organisation: { id: organisation.id, name: organisation.name, slug: organisation.slug }, membership: { organisationId: membership.organisationId, userId: membership.userId, role: membership.role } };
    });
  }

  async listUserWorkspaces(userId: string): Promise<UserWorkspace[]> {
    const rows = await this.db.select({ organisation: organisations, membership: memberships }).from(memberships).innerJoin(organisations, eq(organisations.id, memberships.organisationId)).where(eq(memberships.userId, userId)).orderBy(memberships.createdAt);
    // The contact email arrived in a later migration: until it is applied, businesses are simply listed without one.
    const emails = new Map<string, string>();
    if (rows.length) {
      try {
        const found = await this.db.execute(sql`select id, contact_email from organisations where id in (${sql.join(rows.map((row) => sql`${row.organisation.id}`), sql`, `)})`) as unknown as Array<{ id: string; contact_email: string | null }>;
        for (const item of found) if (item.contact_email) emails.set(item.id, item.contact_email);
      } catch { /* column not there yet */ }
    }
    return rows.map((row) => ({ organisation: { id: row.organisation.id, name: row.organisation.name, slug: row.organisation.slug }, role: row.membership.role, status: row.membership.status, contactEmail: emails.get(row.organisation.id) }));
  }
  async createWorkspaceForUser(userId: string, organisationName: string, contactEmail?: string) {
    return this.db.transaction(async (tx) => {
      const slug = `${organisationName.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "")}-${crypto.randomUUID().slice(0, 6)}`;
      const [organisation] = await tx.insert(organisations).values({ name: organisationName, slug }).returning();
      if (!organisation) throw new Error("ORGANISATION_CREATE_FAILED");
      await tx.insert(memberships).values({ organisationId: organisation.id, userId, role: "owner" });
      if (contactEmail) await tx.execute(sql`update organisations set contact_email = ${contactEmail.toLowerCase()} where id = ${organisation.id}`);
      return { id: organisation.id, name: organisation.name, slug: organisation.slug };
    });
  }

  async findUserByEmail(email: string): Promise<StoredUser | undefined> {
    const [user] = await this.db.select().from(users).where(eq(users.email, email.toLowerCase())).limit(1);
    return user ? { id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName, passwordHash: user.passwordHash, isActive: user.isActive } : undefined;
  }

  /** Runs on every authenticated request, so it is one joined query rather than a membership lookup followed by a second read. */
  async getFirstPrincipal(userId: string) {
    const [result] = await this.principalQuery().where(and(eq(memberships.userId, userId), eq(users.isActive, true))).orderBy(memberships.createdAt).limit(1);
    return result ? this.mapPrincipal(result) : undefined;
  }

  async getPrincipal(userId: string, organisationId: string) {
    const [result] = await this.principalQuery().where(and(eq(memberships.userId, userId), eq(memberships.organisationId, organisationId), eq(users.isActive, true))).limit(1);
    return result ? this.mapPrincipal(result) : undefined;
  }

  private principalQuery() {
    return this.db.select({ user: users, organisation: organisations, membership: memberships, customRole: { id: organisationRoles.id, name: organisationRoles.name, permissions: organisationRoles.permissions } }).from(memberships).innerJoin(users, eq(users.id, memberships.userId)).innerJoin(organisations, eq(organisations.id, memberships.organisationId)).leftJoin(organisationRoles, eq(organisationRoles.id, memberships.customRoleId)).$dynamic();
  }
  private mapPrincipal(result: { user: typeof users.$inferSelect; organisation: typeof organisations.$inferSelect; membership: typeof memberships.$inferSelect; customRole: { id: string; name: string; permissions: PermissionMap } | null }) {
    return { user: { id: result.user.id, email: result.user.email, firstName: result.user.firstName, lastName: result.user.lastName, passwordHash: result.user.passwordHash, isActive: result.user.isActive }, organisation: { id: result.organisation.id, name: result.organisation.name, slug: result.organisation.slug }, membership: { organisationId: result.membership.organisationId, userId: result.membership.userId, role: result.membership.role, status: result.membership.status, ...(result.customRole ? { customRole: result.customRole } : {}) } };
  }

  async listPublicJobs(channels: string[], query: PublicJobQuery) {
    const named = sql`exists (select 1 from unnest(${jobs.channels}) as advertised(name) where lower(trim(advertised.name)) in (${sql.join(channels.map((channel) => sql`${channel}`), sql`, `)}))`;
    const conditions = [eq(jobs.status, "open"), query.explicitOnly ? named : sql`(coalesce(cardinality(${jobs.channels}), 0) = 0 or ${named})`];
    if (query.id) conditions.push(eq(jobs.id, query.id));
    // Every word must match somewhere, so "nurse liverpool" narrows instead of widening.
    for (const word of searchWords(query.search)) { const pattern = likePattern(word.slice(0, 60)); conditions.push(or(ilike(jobs.title, pattern), ilike(jobs.location, pattern), ilike(organisations.name, pattern), ilike(jobs.description, pattern))!); }
    if (query.state) conditions.push(sql`${jobs.location} ~* ${`\\m${query.state}\\M`}`);
    if (query.type) conditions.push(ilike(jobs.employmentType, `%${jobWorkTypeWord[query.type]}%`));
    if (query.organisation) conditions.push(eq(organisations.slug, query.organisation));
    if (query.postedWithinDays) conditions.push(gte(jobs.createdAt, new Date(Date.now() - query.postedWithinDays * 86_400_000)));
    const order = query.sort === "oldest" ? [jobs.createdAt, jobs.id] : query.sort === "title" ? [sql`lower(${jobs.title})`, desc(jobs.createdAt)] : [desc(jobs.createdAt), jobs.id];
    const rows = await this.db.select({ id: jobs.id, title: jobs.title, location: jobs.location, employmentType: jobs.employmentType, description: jobs.description, createdAt: jobs.createdAt, organisationName: organisations.name, organisationSlug: organisations.slug })
      .from(jobs).innerJoin(organisations, eq(organisations.id, jobs.organisationId)).where(and(...conditions)).orderBy(...order).limit(query.limit).offset(query.offset);
    return rows.map((row) => ({ ...row, createdAt: iso(row.createdAt) }));
  }
  // ── Job applications: per-job settings and the files candidates send ───────────
  // These tables arrived in a later migration. Until it is applied, reads answer "nothing set" so jobs keep working.
  async getJobApplySettings(jobIds: string[]): Promise<Record<string, ApplySettings>> {
    if (!jobIds.length) return {};
    try {
      const rows = await this.db.execute(sql`select job_id, resume, cover_letter from job_application_settings where job_id in (${sql.join(jobIds.map((id) => sql`${id}`), sql`, `)})`) as unknown as Array<{ job_id: string; resume: ApplyLevel; cover_letter: ApplyLevel }>;
      return Object.fromEntries(rows.map((row) => [row.job_id, { resume: row.resume, coverLetter: row.cover_letter }]));
    } catch (error) { if (missingRelation(error)) return {}; throw error; }
  }
  async setJobApplySettings(organisationId: string, jobId: string, settings: ApplySettings) {
    await this.db.execute(sql`insert into job_application_settings (job_id, organisation_id, resume, cover_letter)
      select j.id, j.organisation_id, ${settings.resume}, ${settings.coverLetter} from jobs j where j.id = ${jobId} and j.organisation_id = ${organisationId}
      on conflict (job_id) do update set resume = excluded.resume, cover_letter = excluded.cover_letter, updated_at = now()`);
  }
  async addCandidateDocument(organisationId: string, candidateId: string, input: { kind: CandidateDocumentKind; fileName: string; contentType: string; content: Buffer }) {
    await this.db.execute(sql`insert into candidate_documents (organisation_id, candidate_id, kind, file_name, content_type, size_bytes, content)
      select c.organisation_id, c.id, ${input.kind}, ${input.fileName}, ${input.contentType}, ${input.content.length}, decode(${input.content.toString("base64")}, 'base64')
      from candidates c where c.id = ${candidateId} and c.organisation_id = ${organisationId}`);
  }
  private candidateDocument(row: Record<string, unknown>): CandidateDocument {
    return { id: row.id as string, candidateId: row.candidate_id as string, kind: row.kind as CandidateDocumentKind, fileName: row.file_name as string, contentType: row.content_type as string, sizeBytes: Number(row.size_bytes), createdAt: new Date(row.created_at as string | Date).toISOString(), ...(typeof row.typed === "string" ? { text: row.typed } : {}) };
  }
  async listCandidateDocuments(organisationId: string, candidateId: string): Promise<CandidateDocument[]> {
    try {
      // A typed cover letter is short plain text: hand the words back with the list so it can be read in place.
      const rows = await this.db.execute(sql`select id, candidate_id, kind, file_name, content_type, size_bytes, created_at,
          case when content_type = 'text/plain' and size_bytes <= 20000 then convert_from(content, 'UTF8') end as typed
        from candidate_documents where organisation_id = ${organisationId} and candidate_id = ${candidateId} order by kind desc, created_at`) as unknown as Record<string, unknown>[];
      return rows.map((row) => this.candidateDocument(row));
    } catch (error) { if (missingRelation(error)) return []; throw error; }
  }
  async getCandidateDocument(organisationId: string, candidateId: string, documentId: string) {
    const rows = await this.db.execute(sql`select id, candidate_id, kind, file_name, content_type, size_bytes, created_at, encode(content, 'base64') as body
      from candidate_documents where organisation_id = ${organisationId} and candidate_id = ${candidateId} and id = ${documentId}`) as unknown as Record<string, unknown>[];
    return rows[0] ? { document: this.candidateDocument(rows[0]), content: Buffer.from(rows[0].body as string, "base64") } : undefined;
  }
  async getOrganisationBySlug(slug: string) {
    const [row] = await this.db.select({ id: organisations.id, name: organisations.name, slug: organisations.slug }).from(organisations).where(eq(organisations.slug, slug)).limit(1);
    return row;
  }
  async listJobs(organisationId: string, page?: ListPage): Promise<Job[]> {
    const { limit, offset } = resolvePage(page, listLimits.jobs);
    const rows = await this.db.select().from(jobs).where(eq(jobs.organisationId, organisationId)).orderBy(desc(jobs.createdAt)).limit(limit).offset(offset);
    return rows.map((row) => ({ ...row, status: row.status, createdAt: iso(row.createdAt) }));
  }
  async createJob(organisationId: string, actorUserId: string, input: CreateJobInput): Promise<Job> {
    // Columns are named one by one: nothing from a request body can reach a column it was not validated for.
    const [row] = await this.db.insert(jobs).values({ organisationId, createdBy: actorUserId, title: input.title, location: input.location, employmentType: input.employmentType, description: input.description, status: input.status, channels: input.channels }).returning();
    if (!row) throw new Error("JOB_CREATE_FAILED"); return { ...row, createdAt: iso(row.createdAt) };
  }
  async updateJob(organisationId: string, jobId: string, input: UpdateJobInput): Promise<Job | undefined> {
    const [row] = await this.db.update(jobs).set({ title: input.title, location: input.location, employmentType: input.employmentType, description: input.description, status: input.status, ...(input.channels ? { channels: input.channels } : {}), updatedAt: new Date() }).where(and(eq(jobs.organisationId, organisationId), eq(jobs.id, jobId))).returning();
    return row ? { ...row, createdAt: iso(row.createdAt) } : undefined;
  }
  async listCandidates(organisationId: string, stage?: CandidateStage, page?: ListPage): Promise<Candidate[]> {
    const filter = stage ? and(eq(candidates.organisationId, organisationId), eq(candidates.stage, stage)) : eq(candidates.organisationId, organisationId);
    const { limit, offset } = resolvePage(page, listLimits.candidates);
    const rows = await this.db.select().from(candidates).where(filter).orderBy(desc(candidates.createdAt)).limit(limit).offset(offset);
    return rows.map(this.mapCandidate);
  }
  async getCandidate(organisationId: string, candidateId: string): Promise<Candidate | undefined> {
    const [row] = await this.db.select().from(candidates).where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId))).limit(1);
    return row ? this.mapCandidate(row) : undefined;
  }
  async createCandidate(organisationId: string, input: CreateCandidateInput): Promise<Candidate | undefined> {
    // The foreign key only proves the job exists; this proves it belongs to the caller's organisation.
    if (input.jobId) {
      const [job] = await this.db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.organisationId, organisationId), eq(jobs.id, input.jobId))).limit(1);
      if (!job) return undefined;
    }
    const [row] = await this.db.insert(candidates).values({ organisationId, jobId: input.jobId, firstName: input.firstName, lastName: input.lastName, email: input.email, phone: input.phone, location: input.location, score: input.score, source: input.source, notes: input.notes }).returning();
    if (!row) throw new Error("CANDIDATE_CREATE_FAILED"); return this.mapCandidate(row);
  }
  async moveCandidate(organisationId: string, candidateId: string, stage: CandidateStage): Promise<Candidate | undefined> {
    const [row] = await this.db.update(candidates).set({ stage, updatedAt: new Date() }).where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId))).returning();
    return row ? this.mapCandidate(row) : undefined;
  }
  async convertCandidate(organisationId: string, candidateId: string, _actorUserId: string): Promise<{ candidate: Candidate; employee: Employee } | undefined> {
    return this.db.transaction(async (tx) => {
      const [candidateRow] = await tx.select().from(candidates).where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId))).limit(1);
      if (!candidateRow || candidateRow.stage === "hired") return undefined;
      const [job] = candidateRow.jobId ? await tx.select().from(jobs).where(and(eq(jobs.organisationId, organisationId), eq(jobs.id, candidateRow.jobId))).limit(1) : [];
      const [employeeRow] = await tx.insert(employees).values({ organisationId, candidateId, firstName: candidateRow.firstName, lastName: candidateRow.lastName, email: candidateRow.email, phone: candidateRow.phone, jobTitle: job?.title ?? "Support Worker", employmentType: job?.employmentType ?? "casual" }).returning();
      if (!employeeRow) throw new Error("EMPLOYEE_CREATE_FAILED");
      const [updated] = await tx.update(candidates).set({ stage: "hired", updatedAt: new Date() }).where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId))).returning();
      if (!updated) throw new Error("CANDIDATE_UPDATE_FAILED");
      return { candidate: this.mapCandidate(updated), employee: this.mapEmployee(employeeRow) };
    });
  }
  async listEmployees(organisationId: string, page?: ListPage): Promise<Employee[]> {
    const { limit, offset } = resolvePage(page, listLimits.employees);
    return (await this.db.select().from(employees).where(eq(employees.organisationId, organisationId)).orderBy(desc(employees.createdAt)).limit(limit).offset(offset)).map(this.mapEmployee);
  }
  async createEmployee(organisationId: string, input: CreateEmployeeInput): Promise<Employee | undefined> {
    // The unique (organisation, email) index decides: a second person with the same email inserts nothing.
    const [row] = await this.db.insert(employees).values({ organisationId, firstName: input.firstName, lastName: input.lastName, email: input.email, phone: input.phone, jobTitle: input.jobTitle, employmentType: input.employmentType, status: input.status })
      .onConflictDoNothing({ target: [employees.organisationId, employees.email] }).returning();
    return row ? this.mapEmployee(row) : undefined;
  }
  /** Two queries whatever the head-count: a count per status and the three newest people still onboarding. */
  async getWorkforceSummary(organisationId: string): Promise<WorkforceSummary> {
    const [counts, recent] = await Promise.all([
      this.db.select({ status: employees.status, total: count() }).from(employees).where(eq(employees.organisationId, organisationId)).groupBy(employees.status),
      this.db.select({ id: employees.id, firstName: employees.firstName, lastName: employees.lastName, createdAt: employees.createdAt }).from(employees).where(and(eq(employees.organisationId, organisationId), eq(employees.status, "onboarding"))).orderBy(desc(employees.createdAt)).limit(3),
    ]);
    const of = (status: Employee["status"]) => counts.find((row) => row.status === status)?.total ?? 0;
    return { total: counts.reduce((sum, row) => sum + row.total, 0), active: of("active"), onboarding: of("onboarding"), recentOnboarding: recent.map((row) => ({ id: row.id, name: `${row.firstName} ${row.lastName}`, createdAt: iso(row.createdAt) })) };
  }
  async listParticipants(organisationId: string, status?: ParticipantStatus, query?: string, page?: ListPage): Promise<Participant[]> {
    const conditions = [eq(participants.organisationId, organisationId)];
    if (status) conditions.push(eq(participants.status, status));
    if (query) { const pattern = likePattern(query.slice(0, 120)); conditions.push(or(ilike(participants.firstName, pattern), ilike(participants.lastName, pattern), ilike(participants.preferredName, pattern), ilike(participants.ndisNumber, pattern))!); }
    const { limit, offset } = resolvePage(page, listLimits.participants);
    return (await this.db.select().from(participants).where(and(...conditions)).orderBy(participants.lastName, participants.firstName).limit(limit).offset(offset)).map(this.mapParticipant);
  }
  async getParticipant(organisationId: string, participantId: string): Promise<Participant | undefined> {
    const [row] = await this.db.select().from(participants).where(and(eq(participants.organisationId, organisationId), eq(participants.id, participantId))).limit(1);
    return row ? this.mapParticipant(row) : undefined;
  }
  async createParticipant(organisationId: string, input: CreateParticipantInput): Promise<Participant | undefined> {
    if (input.referralId) {
      const [referral] = await this.db.select({ id: referrals.id }).from(referrals).where(and(eq(referrals.organisationId, organisationId), eq(referrals.id, input.referralId))).limit(1);
      if (!referral) return undefined;
    }
    const [row] = await this.db.insert(participants).values({ organisationId, referralId: input.referralId, firstName: input.firstName, lastName: input.lastName, preferredName: input.preferredName, dateOfBirth: input.dateOfBirth, ndisNumber: input.ndisNumber, email: input.email, phone: input.phone, status: input.status, communicationPreferences: input.communicationPreferences, criticalAlerts: input.criticalAlerts }).returning();
    if (!row) throw new Error("PARTICIPANT_CREATE_FAILED"); return this.mapParticipant(row);
  }
  /** Two queries whatever the number of participants: one plan per participant (the one covering today, else the latest) and each participant's next shift. */
  async getParticipantSummaries(organisationId: string, participantIds: string[], options: { includeShifts: boolean }): Promise<ParticipantSummary[]> {
    if (!participantIds.length) return [];
    const ids = participantIds.slice(0, listLimits.participants);
    const today = localToday();
    const [plans, nextShifts] = await Promise.all([
      this.db.selectDistinctOn([participantPlans.participantId], { participantId: participantPlans.participantId, management: participantPlans.management, startsOn: participantPlans.startsOn, endsOn: participantPlans.endsOn, totalBudget: participantPlans.totalBudget })
        .from(participantPlans).where(and(eq(participantPlans.organisationId, organisationId), inArray(participantPlans.participantId, ids)))
        .orderBy(participantPlans.participantId, sql`(${participantPlans.startsOn} <= ${today}::date and ${participantPlans.endsOn} >= ${today}::date) desc`, desc(participantPlans.endsOn)),
      options.includeShifts
        ? this.db.select({ participantId: shifts.participantId, nextShiftAt: sql<Date>`min(${shifts.startsAt})`.mapWith(shifts.startsAt) }).from(shifts)
          .where(and(eq(shifts.organisationId, organisationId), inArray(shifts.participantId, ids), gt(shifts.startsAt, new Date()), notInArray(shifts.status, ["cancelled", "completed"]))).groupBy(shifts.participantId)
        : Promise.resolve([]),
    ]);
    const summaries = new Map<string, ParticipantSummary>();
    for (const plan of plans) summaries.set(plan.participantId, { participantId: plan.participantId, currentPlan: { management: plan.management, startsOn: plan.startsOn, endsOn: plan.endsOn, totalBudget: Number(plan.totalBudget) } });
    for (const shift of nextShifts) summaries.set(shift.participantId, { ...(summaries.get(shift.participantId) ?? { participantId: shift.participantId }), nextShiftAt: iso(shift.nextShiftAt) });
    return [...summaries.values()];
  }
  /**
   * Nine queries, run together, whatever the participant has on file: the participant, plans, contacts, consents, agreements,
   * document metadata, notes, shifts in the record window and recorded changes. No per-row lookups; names come from joins.
   * Notes and documents report `available: false` instead of failing when their tables have not been migrated in yet.
   */
  async getParticipantRecord(organisationId: string, participantId: string, options: { includeShifts: boolean }): Promise<ParticipantRecordData | undefined> {
    const mine = (table: { organisationId: AnyPgColumn; participantId: AnyPgColumn }) => and(eq(table.organisationId, organisationId), eq(table.participantId, participantId));
    const optional = <T>(query: Promise<T[]>) => query.catch((error: unknown) => { if (isMissingRelation(error)) return undefined; throw error; });
    const now = Date.now();
    const [participantRows, plans, contacts, consents, agreements, documents, notes, shiftRows, activity] = await Promise.all([
      this.db.select().from(participants).where(and(eq(participants.organisationId, organisationId), eq(participants.id, participantId))).limit(1),
      this.db.select(planColumns).from(participantPlans).where(mine(participantPlans)).orderBy(desc(participantPlans.startsOn)).limit(recordLimits.plans),
      this.db.select(contactColumns).from(participantRepresentatives).where(mine(participantRepresentatives)).orderBy(desc(participantRepresentatives.isPrimary), asc(participantRepresentatives.name)).limit(recordLimits.contacts),
      this.db.select({ id: participantConsents.id, participantId: participantConsents.participantId, purpose: participantConsents.purpose, granted: participantConsents.granted, effectiveAt: participantConsents.effectiveAt, revokedAt: participantConsents.revokedAt })
        .from(participantConsents).where(mine(participantConsents)).orderBy(desc(participantConsents.effectiveAt)).limit(recordLimits.consents),
      this.db.select(agreementColumns).from(serviceAgreements).where(mine(serviceAgreements)).orderBy(desc(serviceAgreements.startsOn), desc(serviceAgreements.createdAt)).limit(recordLimits.agreements),
      optional(this.db.select({ ...documentColumns, uploaderFirstName: users.firstName, uploaderLastName: users.lastName }).from(participantDocuments).leftJoin(users, eq(users.id, participantDocuments.uploadedBy))
        .where(mine(participantDocuments)).orderBy(desc(participantDocuments.createdAt)).limit(recordLimits.documents)),
      optional(this.db.select({ ...noteColumns, authorFirstName: users.firstName, authorLastName: users.lastName }).from(participantNotes).leftJoin(users, eq(users.id, participantNotes.authorUserId))
        .where(mine(participantNotes)).orderBy(desc(participantNotes.createdAt)).limit(recordLimits.notes)),
      options.includeShifts ? this.listShifts(organisationId, { participantId, from: new Date(now - RECORD_SHIFT_WINDOW_DAYS * DAY_MS), to: new Date(now + RECORD_SHIFT_WINDOW_DAYS * DAY_MS) }) : Promise.resolve([]),
      this.db.select({ id: auditEvents.id, action: auditEvents.action, createdAt: auditEvents.createdAt, metadata: auditEvents.metadata, actorFirstName: users.firstName, actorLastName: users.lastName }).from(auditEvents).leftJoin(users, eq(users.id, auditEvents.actorUserId))
        .where(and(eq(auditEvents.organisationId, organisationId), eq(auditEvents.entityType, "participant"), eq(auditEvents.entityId, participantId), inArray(auditEvents.action, [...timelineAuditActions])))
        .orderBy(desc(auditEvents.createdAt)).limit(recordLimits.activity),
    ]);
    const [participant] = participantRows;
    if (!participant) return undefined;
    return {
      participant: this.mapParticipant(participant),
      plans: plans.map(mapPlan),
      contacts: contacts.map(mapContact),
      consents: consents.map((row) => ({ id: row.id, participantId: row.participantId, purpose: row.purpose, granted: row.granted, effectiveAt: iso(row.effectiveAt), revokedAt: row.revokedAt ? iso(row.revokedAt) : undefined })),
      agreements: agreements.map(mapAgreement),
      documents: (documents ?? []).map((row) => mapDocument(row, fullName(row.uploaderFirstName, row.uploaderLastName))),
      notes: (notes ?? []).map((row) => mapNote(row, fullName(row.authorFirstName, row.authorLastName))),
      shifts: shiftRows.slice(0, recordLimits.shifts),
      activity: activity.map((row) => ({ id: row.id, action: row.action, at: iso(row.createdAt), actor: fullName(row.actorFirstName, row.actorLastName), metadata: row.metadata })),
      available: { notes: notes !== undefined, documents: documents !== undefined, shifts: options.includeShifts },
    };
  }
  async updateParticipant(organisationId: string, participantId: string, input: UpdateParticipantInput): Promise<Participant | undefined> {
    // Only the validated fields that were sent are written; `null` clears an optional one.
    const [row] = await this.db.update(participants).set({
      ...(input.preferredName !== undefined ? { preferredName: input.preferredName } : {}),
      ...(input.dateOfBirth !== undefined ? { dateOfBirth: input.dateOfBirth } : {}),
      ...(input.email !== undefined ? { email: input.email } : {}),
      ...(input.phone !== undefined ? { phone: input.phone } : {}),
      ...(input.status !== undefined ? { status: input.status, exitedAt: input.status === "exited" ? sql`coalesce(${participants.exitedAt}, now())` : null } : {}),
      ...(input.criticalAlerts !== undefined ? { criticalAlerts: input.criticalAlerts } : {}),
      ...(input.communicationPreferences !== undefined ? { communicationPreferences: input.communicationPreferences } : {}),
      updatedAt: new Date(),
    }).where(and(eq(participants.organisationId, organisationId), eq(participants.id, participantId))).returning();
    return row ? this.mapParticipant(row) : undefined;
  }
  /** The foreign key only proves the participant exists; this proves it belongs to the caller's organisation. */
  private async participantExists(organisationId: string, participantId: string, db: Pick<typeof this.db, "select"> = this.db) {
    const [row] = await db.select({ id: participants.id }).from(participants).where(and(eq(participants.organisationId, organisationId), eq(participants.id, participantId))).limit(1);
    return Boolean(row);
  }
  async createParticipantPlan(organisationId: string, participantId: string, input: PlanInput): Promise<ParticipantPlan | undefined> {
    if (!await this.participantExists(organisationId, participantId)) return undefined;
    const [row] = await this.db.insert(participantPlans).values({ organisationId, participantId, planNumber: input.planNumber ?? null, management: input.management, startsOn: input.startsOn, endsOn: input.endsOn, totalBudget: input.totalBudget.toFixed(2) }).returning(planColumns);
    if (!row) throw new Error("PLAN_CREATE_FAILED"); return mapPlan(row);
  }
  async updateParticipantPlan(organisationId: string, participantId: string, planId: string, input: Partial<PlanInput>): Promise<PlanResult> {
    const scope = and(eq(participantPlans.organisationId, organisationId), eq(participantPlans.participantId, participantId), eq(participantPlans.id, planId));
    const [existing] = await this.db.select({ startsOn: participantPlans.startsOn, endsOn: participantPlans.endsOn }).from(participantPlans).where(scope).limit(1);
    if (!existing) return { ok: false, reason: "not_found" };
    if ((input.endsOn ?? existing.endsOn) <= (input.startsOn ?? existing.startsOn)) return { ok: false, reason: "invalid_dates" };
    const [row] = await this.db.update(participantPlans).set({
      ...(input.planNumber !== undefined ? { planNumber: input.planNumber } : {}),
      ...(input.management !== undefined ? { management: input.management } : {}),
      ...(input.startsOn !== undefined ? { startsOn: input.startsOn } : {}),
      ...(input.endsOn !== undefined ? { endsOn: input.endsOn } : {}),
      ...(input.totalBudget !== undefined ? { totalBudget: input.totalBudget.toFixed(2) } : {}),
      updatedAt: new Date(),
    }).where(scope).returning(planColumns);
    return row ? { ok: true, plan: mapPlan(row) } : { ok: false, reason: "not_found" };
  }
  async createParticipantContact(organisationId: string, participantId: string, input: ContactInput): Promise<ParticipantContact | undefined> {
    return this.db.transaction(async (tx) => {
      if (!await this.participantExists(organisationId, participantId, tx)) return undefined;
      // Demote first: the partial unique index allows one primary contact per participant at any moment.
      if (input.isPrimary) await tx.update(participantRepresentatives).set({ isPrimary: false, updatedAt: new Date() }).where(and(eq(participantRepresentatives.organisationId, organisationId), eq(participantRepresentatives.participantId, participantId), eq(participantRepresentatives.isPrimary, true)));
      const [row] = await tx.insert(participantRepresentatives).values({ organisationId, participantId, name: input.name, relationship: input.relationship, email: input.email ?? null, phone: input.phone ?? null, isPrimary: input.isPrimary }).returning(contactColumns);
      if (!row) throw new Error("CONTACT_CREATE_FAILED"); return mapContact(row);
    });
  }
  async updateParticipantContact(organisationId: string, participantId: string, contactId: string, input: Partial<ContactInput>): Promise<ParticipantContact | undefined> {
    return this.db.transaction(async (tx) => {
      const scope = and(eq(participantRepresentatives.organisationId, organisationId), eq(participantRepresentatives.participantId, participantId));
      const [existing] = await tx.select({ id: participantRepresentatives.id }).from(participantRepresentatives).where(and(scope, eq(participantRepresentatives.id, contactId))).limit(1);
      if (!existing) return undefined;
      if (input.isPrimary) await tx.update(participantRepresentatives).set({ isPrimary: false, updatedAt: new Date() }).where(and(scope, eq(participantRepresentatives.isPrimary, true), ne(participantRepresentatives.id, contactId)));
      const [row] = await tx.update(participantRepresentatives).set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.relationship !== undefined ? { relationship: input.relationship } : {}),
        ...(input.email !== undefined ? { email: input.email } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.isPrimary !== undefined ? { isPrimary: input.isPrimary } : {}),
        updatedAt: new Date(),
      }).where(and(scope, eq(participantRepresentatives.id, contactId))).returning(contactColumns);
      return row ? mapContact(row) : undefined;
    });
  }
  async deleteParticipantContact(organisationId: string, participantId: string, contactId: string): Promise<ParticipantContact | undefined> {
    const [row] = await this.db.delete(participantRepresentatives).where(and(eq(participantRepresentatives.organisationId, organisationId), eq(participantRepresentatives.participantId, participantId), eq(participantRepresentatives.id, contactId))).returning(contactColumns);
    return row ? mapContact(row) : undefined;
  }
  async createServiceAgreement(organisationId: string, participantId: string, actorUserId: string, input: AgreementInput): Promise<AgreementResult> {
    if (!await this.participantExists(organisationId, participantId)) return { ok: false, reason: "not_found" };
    if (input.planId) {
      const [plan] = await this.db.select({ id: participantPlans.id }).from(participantPlans).where(and(eq(participantPlans.organisationId, organisationId), eq(participantPlans.participantId, participantId), eq(participantPlans.id, input.planId))).limit(1);
      if (!plan) return { ok: false, reason: "plan_not_found" };
    }
    try {
      const [row] = await this.db.insert(serviceAgreements).values({ organisationId, participantId, planId: input.planId, version: input.version, status: "draft", startsOn: input.startsOn, endsOn: input.endsOn, createdBy: actorUserId }).returning(agreementColumns);
      if (!row) throw new Error("AGREEMENT_CREATE_FAILED");
      return { ok: true, agreement: mapAgreement(row) };
    } catch (error) {
      if (isUniqueViolation(error)) return { ok: false, reason: "duplicate_version" };
      throw error;
    }
  }
  async advanceServiceAgreement(organisationId: string, participantId: string, agreementId: string, status: AgreementStatus, signedByName?: string): Promise<AgreementStatusResult> {
    const scope = and(eq(serviceAgreements.organisationId, organisationId), eq(serviceAgreements.participantId, participantId), eq(serviceAgreements.id, agreementId));
    const [existing] = await this.db.select({ status: serviceAgreements.status }).from(serviceAgreements).where(scope).limit(1);
    if (!existing) return { ok: false, reason: "not_found" };
    if (agreementTransitions[existing.status] !== status) return { ok: false, reason: "invalid_transition", current: existing.status };
    // The status is part of the filter, so two people pressing the button at once cannot both move it.
    const [row] = await this.db.update(serviceAgreements).set({ status, ...(status === "active" ? { signedAt: new Date(), signedByName: signedByName ?? null } : {}), updatedAt: new Date() }).where(and(scope, eq(serviceAgreements.status, existing.status))).returning(agreementColumns);
    return row ? { ok: true, agreement: mapAgreement(row), from: existing.status } : { ok: false, reason: "invalid_transition", current: existing.status };
  }
  private async userName(userId: string) {
    const [user] = await this.db.select({ firstName: users.firstName, lastName: users.lastName }).from(users).where(eq(users.id, userId)).limit(1);
    return user ? fullName(user.firstName, user.lastName) : undefined;
  }
  async createParticipantNote(organisationId: string, participantId: string, authorUserId: string, input: NoteInput): Promise<ParticipantNote | undefined> {
    if (!await this.participantExists(organisationId, participantId)) return undefined;
    const [row] = await this.db.insert(participantNotes).values({ organisationId, participantId, authorUserId, category: input.category, body: input.body }).returning(noteColumns);
    if (!row) throw new Error("NOTE_CREATE_FAILED");
    return mapNote(row, await this.userName(authorUserId));
  }
  async deleteParticipantNote(organisationId: string, participantId: string, noteId: string, actor: { userId: string; canDeleteAny: boolean }) {
    const scope = and(eq(participantNotes.organisationId, organisationId), eq(participantNotes.participantId, participantId), eq(participantNotes.id, noteId));
    const [existing] = await this.db.select({ authorUserId: participantNotes.authorUserId }).from(participantNotes).where(scope).limit(1);
    if (!existing) return "not_found" as const;
    if (!actor.canDeleteAny && existing.authorUserId !== actor.userId) return "forbidden" as const;
    await this.db.delete(participantNotes).where(scope);
    return "deleted" as const;
  }
  async createParticipantDocument(organisationId: string, participantId: string, uploaderUserId: string, input: DocumentInput): Promise<DocumentResult> {
    if (!await this.participantExists(organisationId, participantId)) return { ok: false, reason: "not_found" };
    const [held] = await this.db.select({ total: count() }).from(participantDocuments).where(and(eq(participantDocuments.organisationId, organisationId), eq(participantDocuments.participantId, participantId)));
    if ((held?.total ?? 0) >= PARTICIPANT_DOCUMENTS_MAX) return { ok: false, reason: "limit_reached" };
    // `returning` names the metadata columns: the bytes just written are not sent back.
    const [row] = await this.db.insert(participantDocuments).values({ organisationId, participantId, name: input.name, category: input.category, contentType: input.contentType, sizeBytes: input.content.length, content: input.content, uploadedBy: uploaderUserId }).returning(documentColumns);
    if (!row) throw new Error("DOCUMENT_CREATE_FAILED");
    return { ok: true, document: mapDocument(row, await this.userName(uploaderUserId)) };
  }
  async getParticipantDocumentContent(organisationId: string, participantId: string, documentId: string) {
    const [row] = await this.db.select({ ...documentColumns, content: participantDocuments.content, uploaderFirstName: users.firstName, uploaderLastName: users.lastName }).from(participantDocuments).leftJoin(users, eq(users.id, participantDocuments.uploadedBy))
      .where(and(eq(participantDocuments.organisationId, organisationId), eq(participantDocuments.participantId, participantId), eq(participantDocuments.id, documentId))).limit(1);
    return row ? { document: mapDocument(row, fullName(row.uploaderFirstName, row.uploaderLastName)), content: Buffer.from(row.content) } : undefined;
  }
  async deleteParticipantDocument(organisationId: string, participantId: string, documentId: string): Promise<ParticipantDocument | undefined> {
    const [row] = await this.db.delete(participantDocuments).where(and(eq(participantDocuments.organisationId, organisationId), eq(participantDocuments.participantId, participantId), eq(participantDocuments.id, documentId))).returning(documentColumns);
    return row ? mapDocument(row) : undefined;
  }
  /** One joined query over a bounded `starts_at` window (served by shifts_org_start_idx); participant and worker names come from the joins, never a per-shift lookup. */
  async listShifts(organisationId: string, query?: ShiftQuery): Promise<Shift[]> {
    const { from, to } = resolveShiftWindow(query);
    const workerEmail = query?.workerEmail;
    const conditions = [eq(shifts.organisationId, organisationId), gte(shifts.startsAt, from), lte(shifts.startsAt, to)];
    if (query?.participantId) conditions.push(eq(shifts.participantId, query.participantId));
    if (workerEmail) { conditions.push(isWorker(workerEmail)); conditions.push(ne(shifts.status, "draft")); conditions.push(ne(shifts.status, "cancelled")); }
    const rows = await this.db.select({ shift: shifts, participant: participants, employee: employees })
      .from(shifts).innerJoin(participants, and(eq(shifts.participantId, participants.id), eq(participants.organisationId, organisationId)))
      .leftJoin(employees, and(eq(shifts.employeeId, employees.id), eq(employees.organisationId, organisationId)))
      .where(and(...conditions)).orderBy(shifts.startsAt).limit(listLimits.shifts);
    return rows.map(({ shift, participant, employee }) => this.mapShift(shift, participant, employee));
  }
  async getWorkerShift(organisationId: string, shiftId: string, workerEmail: string): Promise<Shift | undefined> {
    const [result] = await this.db.select({ shift: shifts, participant: participants, employee: employees }).from(shifts)
      .innerJoin(participants, and(eq(shifts.participantId, participants.id), eq(participants.organisationId, organisationId)))
      .innerJoin(employees, and(eq(shifts.employeeId, employees.id), eq(employees.organisationId, organisationId)))
      .where(and(eq(shifts.id, shiftId), eq(shifts.organisationId, organisationId), isWorker(workerEmail))).limit(1);
    return result ? this.mapShift(result.shift, result.participant, result.employee) : undefined;
  }
  async createShift(organisationId: string, actorUserId: string, input: CreateShiftInput): Promise<Shift | undefined> {
    const [participant] = await this.db.select().from(participants).where(and(eq(participants.organisationId, organisationId), eq(participants.id, input.participantId))).limit(1);
    const [employee] = input.employeeId ? await this.db.select().from(employees).where(and(eq(employees.organisationId, organisationId), eq(employees.id, input.employeeId))).limit(1) : [];
    if (!participant || (input.employeeId && !employee)) return undefined;
    const [row] = await this.db.insert(shifts).values({ organisationId, participantId: input.participantId, employeeId: input.employeeId, startsAt: new Date(input.startsAt), endsAt: new Date(input.endsAt), status: input.status, location: input.location, notes: input.notes, createdBy: actorUserId }).returning();
    return row ? this.mapShift(row, participant, employee ?? null) : undefined;
  }
  async updateShift(organisationId: string, shiftId: string, input: UpdateShiftInput): Promise<UpdateShiftResult> {
    const [existing] = await this.db.select().from(shifts).where(and(eq(shifts.id, shiftId), eq(shifts.organisationId, organisationId))).limit(1);
    if (!existing) return { ok: false, reason: "not_found" };
    if (existing.status === "cancelled" || existing.status === "completed") return { ok: false, reason: "not_editable" };
    const [employee] = input.employeeId ? await this.db.select().from(employees).where(and(eq(employees.organisationId, organisationId), eq(employees.id, input.employeeId))).limit(1) : [];
    if (input.employeeId && !employee) return { ok: false, reason: "worker_not_found" };
    const [row] = await this.db.update(shifts).set({
      ...(input.startsAt && input.endsAt ? { startsAt: new Date(input.startsAt), endsAt: new Date(input.endsAt) } : {}),
      ...(input.employeeId !== undefined ? { employeeId: input.employeeId } : {}),
      ...(input.status && existing.status !== "in_progress" ? { status: input.status } : {}),
      ...(input.location !== undefined ? { location: input.location } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      updatedAt: new Date(),
    }).where(and(eq(shifts.id, shiftId), eq(shifts.organisationId, organisationId), notInArray(shifts.status, ["cancelled", "completed"]))).returning();
    if (!row) return { ok: false, reason: "not_editable" };
    const [participant] = await this.db.select().from(participants).where(and(eq(participants.id, row.participantId), eq(participants.organisationId, organisationId))).limit(1);
    const [assigned] = row.employeeId ? await this.db.select().from(employees).where(and(eq(employees.id, row.employeeId), eq(employees.organisationId, organisationId))).limit(1) : [];
    if (!participant) return { ok: false, reason: "not_found" };
    return { ok: true, shift: this.mapShift(row, participant, assigned ?? null) };
  }
  // ── Shift offers ───────────────────────────────────────────────────────────
  private offerSelect = sql`select o.id, o.shift_id, o.employee_id, o.status, o.message, o.created_at, o.responded_at, o.expires_at,
      trim(e.first_name || ' ' || e.last_name) as worker_name, trim(coalesce(nullif(p.preferred_name, ''), p.first_name) || ' ' || p.last_name) as participant_name,
      s.starts_at, s.ends_at, s.location
    from shift_offers o join shifts s on s.id = o.shift_id join employees e on e.id = o.employee_id join participants p on p.id = s.participant_id`;
  private mapOffer(row: Record<string, unknown>): ShiftOffer {
    // Raw queries hand timestamps back as text or Date depending on the driver setting: normalise both to ISO.
    const stamp = (value: unknown) => new Date(value as string | Date).toISOString();
    const expired = row.status === "pending" && new Date(row.expires_at as string).getTime() <= Date.now();
    return { id: row.id as string, shiftId: row.shift_id as string, employeeId: row.employee_id as string, workerName: row.worker_name as string, status: expired ? "expired" : (row.status as ShiftOfferStatus), message: row.message as string, createdAt: stamp(row.created_at), respondedAt: row.responded_at ? stamp(row.responded_at) : undefined, expiresAt: stamp(row.expires_at), participantName: row.participant_name as string, startsAt: stamp(row.starts_at), endsAt: stamp(row.ends_at), location: row.location as string };
  }
  private async offerById(db: { execute: PostgresRepository["db"]["execute"] }, organisationId: string, offerId: string) {
    const rows = await db.execute(sql`${this.offerSelect} where o.organisation_id = ${organisationId} and o.id = ${offerId}`) as unknown as Record<string, unknown>[];
    return rows[0] ? this.mapOffer(rows[0]) : undefined;
  }
  /** True when the worker already has a live shift overlapping this one. */
  private async workerClash(db: { execute: PostgresRepository["db"]["execute"] }, organisationId: string, employeeId: string, shiftId: string) {
    const rows = await db.execute(sql`select 1 from shifts mine join shifts wanted on wanted.id = ${shiftId}
      where mine.organisation_id = ${organisationId} and mine.employee_id = ${employeeId} and mine.id <> wanted.id
        and mine.status in ('draft', 'published', 'in_progress') and mine.starts_at < wanted.ends_at and wanted.starts_at < mine.ends_at limit 1`) as unknown as unknown[];
    return rows.length > 0;
  }
  async createShiftOffer(organisationId: string, actorUserId: string, input: { shiftId: string; employeeId: string; message: string; expiresAt: Date }): Promise<CreateShiftOfferResult> {
    return this.db.transaction(async (tx) => {
      const [shift] = await tx.select().from(shifts).where(and(eq(shifts.id, input.shiftId), eq(shifts.organisationId, organisationId))).limit(1);
      if (!shift) return { ok: false, reason: "shift_not_found" } as const;
      if (shift.employeeId || !["draft", "published"].includes(shift.status) || shift.endsAt.getTime() <= Date.now()) return { ok: false, reason: "shift_unavailable" } as const;
      const [employee] = await tx.select().from(employees).where(and(eq(employees.id, input.employeeId), eq(employees.organisationId, organisationId))).limit(1);
      if (!employee) return { ok: false, reason: "worker_not_found" } as const;
      if (await this.workerClash(tx, organisationId, input.employeeId, input.shiftId)) return { ok: false, reason: "clash" } as const;
      // An earlier offer that ran out no longer blocks a new one.
      await tx.execute(sql`update shift_offers set status = 'expired' where shift_id = ${input.shiftId} and employee_id = ${input.employeeId} and status = 'pending' and expires_at <= now()`);
      const created = await tx.execute(sql`insert into shift_offers (organisation_id, shift_id, employee_id, message, created_by, expires_at)
        values (${organisationId}, ${input.shiftId}, ${input.employeeId}, ${input.message}, ${actorUserId}, ${input.expiresAt.toISOString()}::timestamptz)
        on conflict (shift_id, employee_id) where status = 'pending' do nothing returning id`) as unknown as Array<{ id: string }>;
      if (!created[0]) return { ok: false, reason: "already_offered" } as const;
      return { ok: true, offer: (await this.offerById(tx, organisationId, created[0].id))! } as const;
    });
  }
  async listShiftOffers(organisationId: string, filter: { shiftId?: string; workerEmail?: string; status?: ShiftOfferStatus }) {
    const rows = await this.db.execute(sql`${this.offerSelect} where o.organisation_id = ${organisationId}
      ${filter.shiftId ? sql`and o.shift_id = ${filter.shiftId}` : sql``}
      ${filter.workerEmail ? sql`and employee_sign_in_email(e.user_id, e.email) = ${filter.workerEmail.toLowerCase()}` : sql``}
      order by o.created_at desc limit 200`) as unknown as Record<string, unknown>[];
    const offers = rows.map((row) => this.mapOffer(row));
    return filter.status ? offers.filter((offer) => offer.status === filter.status) : offers;
  }
  async respondShiftOffer(organisationId: string, offerId: string, workerEmail: string, decision: "accept" | "decline"): Promise<RespondShiftOfferResult> {
    return this.db.transaction(async (tx) => {
      // Lock the offer and its shift, so two workers accepting at the same moment cannot both win.
      const locked = await tx.execute(sql`select o.id, o.status, o.expires_at, o.shift_id, o.employee_id, s.employee_id as assigned, s.status as shift_status, s.ends_at
        from shift_offers o join shifts s on s.id = o.shift_id join employees e on e.id = o.employee_id
        where o.organisation_id = ${organisationId} and o.id = ${offerId} and employee_sign_in_email(e.user_id, e.email) = ${workerEmail.toLowerCase()} for update of o, s`) as unknown as Array<{ status: string; expires_at: Date; shift_id: string; employee_id: string; assigned: string | null; shift_status: string; ends_at: Date }>;
      const offer = locked[0];
      if (!offer) return { ok: false, reason: "not_found" } as const;
      if (offer.status !== "pending") return { ok: false, reason: "not_pending" } as const;
      if (new Date(offer.expires_at).getTime() <= Date.now()) { await tx.execute(sql`update shift_offers set status = 'expired' where id = ${offerId}`); return { ok: false, reason: "expired" } as const; }
      if (decision === "decline") {
        await tx.execute(sql`update shift_offers set status = 'declined', responded_at = now() where id = ${offerId}`);
        return { ok: true, offer: (await this.offerById(tx, organisationId, offerId))! } as const;
      }
      if (offer.assigned || !["draft", "published"].includes(offer.shift_status) || new Date(offer.ends_at).getTime() <= Date.now()) {
        await tx.execute(sql`update shift_offers set status = 'withdrawn', responded_at = now() where id = ${offerId}`);
        return { ok: false, reason: "shift_taken" } as const;
      }
      if (await this.workerClash(tx, organisationId, offer.employee_id, offer.shift_id)) return { ok: false, reason: "clash" } as const;
      // Accepting makes the shift theirs and visible to them, and closes every other offer for it.
      await tx.execute(sql`update shifts set employee_id = ${offer.employee_id}, status = 'published', updated_at = now() where id = ${offer.shift_id} and organisation_id = ${organisationId}`);
      await tx.execute(sql`update shift_offers set status = 'accepted', responded_at = now() where id = ${offerId}`);
      await tx.execute(sql`update shift_offers set status = 'withdrawn', responded_at = now() where shift_id = ${offer.shift_id} and id <> ${offerId} and status = 'pending'`);
      return { ok: true, offer: (await this.offerById(tx, organisationId, offerId))! } as const;
    });
  }
  async withdrawShiftOffer(organisationId: string, offerId: string) {
    const rows = await this.db.execute(sql`update shift_offers set status = 'withdrawn', responded_at = now() where organisation_id = ${organisationId} and id = ${offerId} and status = 'pending' returning id`) as unknown as unknown[];
    return rows.length > 0;
  }
  async transitionShift(organisationId: string, shiftId: string, action: "clock-in" | "clock-out", workerEmail: string, completionNote?: string, noteSource?: "manual" | "ai_assisted"): Promise<Shift | undefined> {
    const [employee] = await this.db.select().from(employees).where(and(eq(employees.organisationId, organisationId), isWorker(workerEmail))).orderBy(sql`${employees.userId} is null`).limit(1);
    if (!employee) return undefined;
    const expected = action === "clock-in" ? "published" : "in_progress";
    const [row] = await this.db.update(shifts).set(action === "clock-in"
      ? { status: "in_progress", clockedInAt: new Date(), updatedAt: new Date() }
      : { status: "completed", clockedOutAt: new Date(), completionNote, noteSource: noteSource ?? "manual", updatedAt: new Date() })
      .where(and(eq(shifts.id, shiftId), eq(shifts.organisationId, organisationId), eq(shifts.employeeId, employee.id), eq(shifts.status, expected), ...(action === "clock-in" ? [lte(shifts.startsAt, new Date(Date.now() + 30 * 60_000)), gte(shifts.endsAt, new Date())] : []))).returning();
    if (!row) return undefined;
    const [participant] = await this.db.select().from(participants).where(and(eq(participants.id, row.participantId), eq(participants.organisationId, organisationId))).limit(1);
    return participant ? this.mapShift(row, participant, employee) : undefined;
  }
  async createInvitation(organisationId: string, actorUserId: string, email: string, role: Role, tokenHash: string, expiresAt: Date, customRoleId?: string) {
    const [row] = await this.db.insert(invitations).values({ organisationId, invitedBy: actorUserId, email: email.toLowerCase(), role, tokenHash, expiresAt, customRoleId: customRoleId ?? null }).returning();
    if (!row) throw new Error("INVITATION_CREATE_FAILED"); return { id: row.id, email: row.email, role: row.role, expiresAt: row.expiresAt.toISOString() };
  }
  async appendAudit(event: AuditEvent) { await this.db.insert(auditEvents).values({ organisationId: event.organisationId, actorUserId: event.actorUserId, action: event.action, entityType: event.entityType, entityId: event.entityId, requestId: event.requestId, ipAddress: event.ipAddress, metadata: event.metadata ?? {} }); }
  async getIntegration(organisationId: string, provider: string) { const [row] = await this.db.select().from(integrationConnections).where(and(eq(integrationConnections.organisationId, organisationId), eq(integrationConnections.provider, provider), eq(integrationConnections.isActive, true))).limit(1); return row ? this.mapIntegration(row) : undefined; }
  async saveIntegration(connection: IntegrationConnection) { const values = { organisationId: connection.organisationId, provider: connection.provider, status: connection.status, externalTenantId: connection.externalTenantId, externalTenantName: connection.externalTenantName, accessTokenEncrypted: connection.accessTokenEncrypted, refreshTokenEncrypted: connection.refreshTokenEncrypted, accessTokenExpiresAt: new Date(connection.accessTokenExpiresAt), scopes: connection.scopes, settings: connection.settings, lastSyncAt: connection.lastSyncAt ? new Date(connection.lastSyncAt) : null, lastSyncStatus: connection.lastSyncStatus, lastError: connection.lastError, isActive: true, updatedAt: new Date() }; const [row] = await this.db.insert(integrationConnections).values({ id: connection.id, ...values }).onConflictDoUpdate({ target: [integrationConnections.organisationId, integrationConnections.provider], set: values }).returning(); if (!row) throw new Error("INTEGRATION_SAVE_FAILED"); return this.mapIntegration(row); }
  async holdSignIn(hold: SignInHold) {
    await this.db.execute(sql`insert into sign_in_holds (id, purpose, organisation_id, user_id, payload, expires_at) values (${hold.id}, ${hold.purpose}, ${hold.organisationId}, ${hold.userId}, ${hold.payload}, ${hold.expiresAt})`);
  }
  async takeSignIn(id: string, purpose: string) {
    await this.db.execute(sql`delete from sign_in_holds where expires_at < now() - interval '1 hour'`);
    const rows = await this.db.execute(sql`delete from sign_in_holds where id = ${id} and purpose = ${purpose} returning id, purpose, organisation_id, user_id, payload, expires_at`) as unknown as Array<Record<string, unknown>>;
    const row = rows[0];
    return row ? { id: String(row.id), purpose: String(row.purpose), organisationId: String(row.organisation_id), userId: String(row.user_id), payload: String(row.payload), expiresAt: new Date(row.expires_at as string).toISOString() } : undefined;
  }
  async deleteIntegration(organisationId: string, provider: string) { const rows = await this.db.delete(integrationConnections).where(and(eq(integrationConnections.organisationId, organisationId), eq(integrationConnections.provider, provider))).returning({ id: integrationConnections.id }); return rows.length > 0; }
  /** Three queries whatever the volume: newest invoices (capped), the latest pay period, and that period's lines. */
  async getFinanceSnapshot(organisationId: string): Promise<FinanceSnapshot> {
    const invoiceRows = await this.db.select({ invoice: invoices, participant: participants }).from(invoices)
      .leftJoin(participants, and(eq(invoices.participantId, participants.id), eq(participants.organisationId, organisationId)))
      .where(eq(invoices.organisationId, organisationId)).orderBy(desc(invoices.createdAt)).limit(listLimits.invoices);
    const [period] = await this.db.select().from(payPeriods).where(eq(payPeriods.organisationId, organisationId)).orderBy(desc(payPeriods.periodEnd)).limit(1);
    const payrollRows = period ? await this.db.select({ line: payrollLines, employee: employees }).from(payrollLines)
      .innerJoin(employees, and(eq(payrollLines.employeeId, employees.id), eq(employees.organisationId, organisationId)))
      .where(and(eq(payrollLines.organisationId, organisationId), eq(payrollLines.payPeriodId, period.id))) : [];
    return {
      invoices: invoiceRows.map(({ invoice, participant }) => ({ id: invoice.reference, participant: participant ? `${participant.firstName} ${participant.lastName}` : "Unassigned", payer: invoice.payerName, period: `${invoice.servicePeriodStart} – ${invoice.servicePeriodEnd}`, amount: Number(invoice.total), status: invoice.status, items: 1 })),
      payroll: payrollRows.map(({ line, employee }) => ({ id: line.id, employee: `${employee.firstName} ${employee.lastName}`, classification: line.classification, ordinaryHours: Number(line.ordinaryHours), overtimeHours: Number(line.overtimeHours), penaltyHours: Number(line.penaltyHours), allowances: Number(line.allowances), grossPay: Number(line.grossPay), tax: Number(line.tax), superannuation: Number(line.superannuation), deductions: Number(line.deductions), netPay: Number(line.netPay), leaveHours: Number(line.leaveHours), status: line.status })),
      payPeriod: period ? { id: period.id, periodStart: period.periodStart, periodEnd: period.periodEnd, paymentDate: period.paymentDate, status: period.status } : undefined,
    };
  }
  /** Two aggregate queries whatever the number of invoices or payroll lines; the dashboard and notifications use this instead of loading rows. */
  async getFinanceSummary(organisationId: string): Promise<FinanceSummary> {
    const unpaid = sql`lower(${invoices.status}) not in ('paid', 'void', 'voided', 'cancelled', 'written_off')`;
    const draft = sql`lower(${invoices.status}) = 'draft'`;
    const review = sql`lower(${payrollLines.status}) = 'review'`;
    const latestPeriod = this.db.select({ id: payPeriods.id }).from(payPeriods).where(eq(payPeriods.organisationId, organisationId)).orderBy(desc(payPeriods.periodEnd)).limit(1).as("latest_period");
    const [[invoiceRow], [periodRow]] = await Promise.all([
      this.db.select({
        unpaidCount: sql<number>`count(*) filter (where ${unpaid})`.mapWith(Number),
        unpaidTotal: sql<number>`coalesce(sum(${invoices.total}) filter (where ${unpaid}), 0)`.mapWith(Number),
        draftCount: sql<number>`count(*) filter (where ${draft})`.mapWith(Number),
        draftTotal: sql<number>`coalesce(sum(${invoices.total}) filter (where ${draft}), 0)`.mapWith(Number),
        draftLatest: sql<Date | null>`max(${invoices.updatedAt}) filter (where ${draft})`.mapWith(invoices.updatedAt),
      }).from(invoices).where(eq(invoices.organisationId, organisationId)),
      this.db.select({
        id: payPeriods.id, paymentDate: payPeriods.paymentDate,
        reviewCount: sql<number>`count(${payrollLines.id}) filter (where ${review})`.mapWith(Number),
        reviewLatest: sql<Date | null>`max(${payrollLines.updatedAt}) filter (where ${review})`.mapWith(payrollLines.updatedAt),
      }).from(payPeriods).innerJoin(latestPeriod, eq(latestPeriod.id, payPeriods.id))
        .leftJoin(payrollLines, and(eq(payrollLines.payPeriodId, payPeriods.id), eq(payrollLines.organisationId, organisationId)))
        .where(eq(payPeriods.organisationId, organisationId)).groupBy(payPeriods.id, payPeriods.paymentDate),
    ]);
    return {
      unpaid: { count: invoiceRow?.unpaidCount ?? 0, total: invoiceRow?.unpaidTotal ?? 0 },
      drafts: { count: invoiceRow?.draftCount ?? 0, total: invoiceRow?.draftTotal ?? 0, latestAt: invoiceRow?.draftLatest ? iso(invoiceRow.draftLatest) : undefined },
      payrollReview: { count: periodRow?.reviewCount ?? 0, payPeriodId: periodRow?.id, paymentDate: periodRow?.paymentDate, latestAt: periodRow?.reviewLatest ? iso(periodRow.reviewLatest) : undefined },
    };
  }
  async getNotificationReads(organisationId: string, userId: string): Promise<string[]> {
    const [row] = await this.db.select({ keys: notificationReads.keys }).from(notificationReads).where(and(eq(notificationReads.organisationId, organisationId), eq(notificationReads.userId, userId))).limit(1);
    return row?.keys ?? [];
  }
  /** One atomic upsert: merges with the stored set, de-duplicates and keeps only the newest fingerprints, so concurrent tabs cannot lose each other's writes. */
  async markNotificationsRead(organisationId: string, userId: string, keys: string[]): Promise<void> {
    const unique = [...new Set(keys)].slice(-NOTIFICATION_READ_KEYS_MAX);
    if (!unique.length) return;
    await this.db.insert(notificationReads).values({ organisationId, userId, keys: unique }).onConflictDoUpdate({
      target: [notificationReads.organisationId, notificationReads.userId],
      set: {
        keys: sql`array(select k from (select k, max(ord) as ord from unnest(notification_reads.keys || excluded.keys) with ordinality as merged(k, ord) group by k order by max(ord) desc limit ${NOTIFICATION_READ_KEYS_MAX}) as latest order by ord)`,
        updatedAt: new Date(),
      },
    });
  }
  async close() { await this.client.end(); }


  // ── Access: members, roles and invitations ──────────────────────────────────────────────────────────────
  async listInvitations(organisationId: string): Promise<PendingInvitation[]> {
    const inviter = alias(users, "inviter");
    const rows = await this.db.select({ invitation: invitations, roleName: organisationRoles.name, inviterFirst: inviter.firstName, inviterLast: inviter.lastName })
      .from(invitations).leftJoin(organisationRoles, eq(organisationRoles.id, invitations.customRoleId)).leftJoin(inviter, eq(inviter.id, invitations.invitedBy))
      .where(and(eq(invitations.organisationId, organisationId), isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, new Date())))
      .orderBy(desc(invitations.createdAt)).limit(500);
    return rows.map(({ invitation, roleName, inviterFirst, inviterLast }) => ({ id: invitation.id, email: invitation.email, role: invitation.role, ...(invitation.customRoleId && roleName ? { customRole: { id: invitation.customRoleId, name: roleName } } : {}), invitedBy: fullName(inviterFirst, inviterLast), expiresAt: iso(invitation.expiresAt), createdAt: iso(invitation.createdAt) }));
  }
  async revokeInvitation(organisationId: string, invitationId: string) {
    const rows = await this.db.update(invitations).set({ revokedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(invitations.organisationId, organisationId), eq(invitations.id, invitationId), isNull(invitations.acceptedAt), isNull(invitations.revokedAt))).returning({ id: invitations.id });
    return rows.length > 0;
  }
  async findInvitationByTokenHash(tokenHash: string): Promise<InvitationLookup | undefined> {
    const [row] = await this.db.select({ invitation: invitations, organisationName: organisations.name, roleName: organisationRoles.name })
      .from(invitations).innerJoin(organisations, eq(organisations.id, invitations.organisationId)).leftJoin(organisationRoles, eq(organisationRoles.id, invitations.customRoleId))
      .where(eq(invitations.tokenHash, tokenHash)).limit(1);
    if (!row) return undefined;
    const { invitation } = row;
    return { id: invitation.id, organisationId: invitation.organisationId, organisationName: row.organisationName, email: invitation.email, role: invitation.role, customRoleId: invitation.customRoleId ?? undefined, roleName: row.roleName ?? builtInRoleLabels[invitation.role].name, expiresAt: iso(invitation.expiresAt), acceptedAt: invitation.acceptedAt ? iso(invitation.acceptedAt) : undefined, revokedAt: invitation.revokedAt ? iso(invitation.revokedAt) : undefined };
  }
  async acceptInvitation(input: AcceptInvitationInput) {
    try {
      return await this.db.transaction(async (tx) => {
        // Claiming the invitation first (with every condition in the WHERE) makes a concurrent second accept a no-op.
        const [invitation] = await tx.update(invitations).set({ acceptedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(invitations.id, input.invitationId), isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, new Date()))).returning();
        if (!invitation) return { ok: false as const, reason: "unavailable" as const };
        const [user] = await tx.insert(users).values({ id: input.authUserId, email: input.email.toLowerCase(), firstName: input.firstName, lastName: input.lastName, passwordHash: "managed-by-better-auth" }).returning();
        if (!user) throw new Error("USER_CREATE_FAILED");
        await tx.insert(memberships).values({ organisationId: invitation.organisationId, userId: user.id, role: invitation.role, customRoleId: invitation.customRoleId });
        const principal = await this.principalQueryWith(tx).where(and(eq(memberships.userId, user.id), eq(memberships.organisationId, invitation.organisationId))).limit(1);
        const mapped = principal[0] ? this.mapPrincipal(principal[0]) : undefined;
        if (!mapped) throw new Error("MEMBERSHIP_CREATE_FAILED");
        return { ok: true as const, ...mapped };
      });
    } catch (error) {
      if (isUniqueViolation(error, "users_email_unique")) return { ok: false as const, reason: "email_exists" as const };
      throw error;
    }
  }
  private principalQueryWith(tx: Parameters<Parameters<typeof this.db.transaction>[0]>[0]) {
    return tx.select({ user: users, organisation: organisations, membership: memberships, customRole: { id: organisationRoles.id, name: organisationRoles.name, permissions: organisationRoles.permissions } }).from(memberships).innerJoin(users, eq(users.id, memberships.userId)).innerJoin(organisations, eq(organisations.id, memberships.organisationId)).leftJoin(organisationRoles, eq(organisationRoles.id, memberships.customRoleId)).$dynamic();
  }

  private memberQuery() {
    return this.db.select({ membership: memberships, user: users, roleName: organisationRoles.name }).from(memberships).innerJoin(users, eq(users.id, memberships.userId)).leftJoin(organisationRoles, eq(organisationRoles.id, memberships.customRoleId)).$dynamic();
  }
  private mapMember = (row: { membership: typeof memberships.$inferSelect; user: typeof users.$inferSelect; roleName: string | null }): OrganisationMember => ({
    userId: row.user.id, email: row.user.email, firstName: row.user.firstName, lastName: row.user.lastName, role: row.membership.role,
    ...(row.membership.customRoleId && row.roleName ? { customRole: { id: row.membership.customRoleId, name: row.roleName } } : {}),
    status: row.user.isActive ? row.membership.status : "suspended", joinedAt: iso(row.membership.createdAt), lastLoginAt: row.user.lastLoginAt ? iso(row.user.lastLoginAt) : undefined,
  });
  async listMembers(organisationId: string) {
    return (await this.memberQuery().where(eq(memberships.organisationId, organisationId)).orderBy(asc(users.firstName), asc(users.lastName)).limit(2000)).map(this.mapMember);
  }
  async getMember(organisationId: string, userId: string) {
    const [row] = await this.memberQuery().where(and(eq(memberships.organisationId, organisationId), eq(memberships.userId, userId))).limit(1);
    return row ? this.mapMember(row) : undefined;
  }
  async updateMemberRole(organisationId: string, userId: string, input: { role: Role; customRoleId: string | null }) {
    if (input.customRoleId && !(await this.getRole(organisationId, input.customRoleId))) return { ok: false as const, reason: "role_not_found" as const };
    const rows = await this.db.update(memberships).set({ role: input.role, customRoleId: input.customRoleId, updatedAt: new Date() }).where(and(eq(memberships.organisationId, organisationId), eq(memberships.userId, userId))).returning({ userId: memberships.userId });
    const member = rows.length ? await this.getMember(organisationId, userId) : undefined;
    return member ? { ok: true as const, member } : { ok: false as const, reason: "not_found" as const };
  }
  async setMemberStatus(organisationId: string, userId: string, status: MembershipStatus) {
    const rows = await this.db.update(memberships).set({ status, updatedAt: new Date() }).where(and(eq(memberships.organisationId, organisationId), eq(memberships.userId, userId))).returning({ userId: memberships.userId });
    return rows.length ? this.getMember(organisationId, userId) : undefined;
  }
  async countActiveOwners(organisationId: string) {
    const [row] = await this.db.select({ value: count() }).from(memberships).innerJoin(users, eq(users.id, memberships.userId))
      .where(and(eq(memberships.organisationId, organisationId), eq(memberships.role, "owner"), eq(memberships.status, "active"), eq(users.isActive, true)));
    return Number(row?.value ?? 0);
  }

  private roleQuery() {
    // Written out with explicit aliases: interpolated columns render unqualified inside a subquery, which would compare memberships.custom_role_id to memberships.id.
    const assigned = sql<number>`(select count(*)::int from memberships assigned where assigned.custom_role_id = "organisation_roles"."id")`;
    return this.db.select({ role: organisationRoles, memberCount: assigned }).from(organisationRoles).$dynamic();
  }
  private mapRole = (row: { role: typeof organisationRoles.$inferSelect; memberCount: number }): OrganisationRole => ({
    id: row.role.id, name: row.role.name, description: row.role.description, baseRole: row.role.baseRole as OrganisationRole["baseRole"], permissions: row.role.permissions, memberCount: Number(row.memberCount), createdAt: iso(row.role.createdAt), updatedAt: iso(row.role.updatedAt),
  });
  async listRoles(organisationId: string) {
    return (await this.roleQuery().where(eq(organisationRoles.organisationId, organisationId)).orderBy(asc(organisationRoles.name)).limit(200)).map(this.mapRole);
  }
  async getRole(organisationId: string, roleId: string) {
    const [row] = await this.roleQuery().where(and(eq(organisationRoles.organisationId, organisationId), eq(organisationRoles.id, roleId))).limit(1);
    return row ? this.mapRole(row) : undefined;
  }
  async createRole(organisationId: string, actorUserId: string, input: OrganisationRoleInput) {
    try {
      const [row] = await this.db.insert(organisationRoles).values({ organisationId, createdBy: actorUserId, ...input }).returning();
      if (!row) throw new Error("ROLE_CREATE_FAILED");
      return { ok: true as const, role: this.mapRole({ role: row, memberCount: 0 }) };
    } catch (error) {
      if (isUniqueViolation(error, "organisation_roles_org_name_unique")) return { ok: false as const, reason: "duplicate_name" as const };
      throw error;
    }
  }
  async updateRole(organisationId: string, roleId: string, input: OrganisationRoleInput) {
    try {
      const rows = await this.db.update(organisationRoles).set({ ...input, updatedAt: new Date() }).where(and(eq(organisationRoles.organisationId, organisationId), eq(organisationRoles.id, roleId))).returning({ id: organisationRoles.id });
      const role = rows.length ? await this.getRole(organisationId, roleId) : undefined;
      return role ? { ok: true as const, role } : { ok: false as const, reason: "not_found" as const };
    } catch (error) {
      if (isUniqueViolation(error, "organisation_roles_org_name_unique")) return { ok: false as const, reason: "duplicate_name" as const };
      throw error;
    }
  }
  async deleteRole(organisationId: string, roleId: string) {
    const role = await this.getRole(organisationId, roleId);
    if (!role) return "not_found" as const;
    const [pending] = await this.db.select({ value: count() }).from(invitations).where(and(eq(invitations.customRoleId, roleId), isNull(invitations.acceptedAt), isNull(invitations.revokedAt), gt(invitations.expiresAt, new Date())));
    if (role.memberCount > 0 || Number(pending?.value ?? 0) > 0) return "in_use" as const;
    try {
      // Expired, revoked or accepted invitations may still reference the role: detach them so the foreign key allows the delete.
      await this.db.transaction(async (tx) => {
        await tx.update(invitations).set({ customRoleId: null }).where(and(eq(invitations.organisationId, organisationId), eq(invitations.customRoleId, roleId)));
        await tx.delete(organisationRoles).where(and(eq(organisationRoles.organisationId, organisationId), eq(organisationRoles.id, roleId)));
      });
      return "deleted" as const;
    } catch (error) {
      if (databaseCode(error) === "23503") return "in_use" as const;
      throw error;
    }
  }

  // ── Shift notes ───────────────────────────────────────────────────────────────────────────────────────
  private shiftNoteQuery() {
    const author = alias(users, "note_author");
    const reviewer = alias(users, "note_reviewer");
    return this.db.select({
      id: shiftNotes.id, shiftId: shiftNotes.shiftId, participantId: shiftNotes.participantId, authorUserId: shiftNotes.authorUserId, kind: shiftNotes.kind, body: shiftNotes.body,
      wellbeing: shiftNotes.wellbeing, goals: shiftNotes.goals, incidentOccurred: shiftNotes.incidentOccurred, source: shiftNotes.source, transcript: shiftNotes.transcript,
      hasAudio: sql<boolean>`${shiftNotes.audio} is not null`, audioContentType: shiftNotes.audioContentType, audioSizeBytes: shiftNotes.audioSizeBytes, audioDurationSeconds: shiftNotes.audioDurationSeconds,
      status: shiftNotes.status, reviewedAt: shiftNotes.reviewedAt, reviewComment: shiftNotes.reviewComment, createdAt: shiftNotes.createdAt, updatedAt: shiftNotes.updatedAt,
      participantFirst: participants.firstName, participantLast: participants.lastName, participantPreferred: participants.preferredName,
      authorFirst: author.firstName, authorLast: author.lastName, reviewerFirst: reviewer.firstName, reviewerLast: reviewer.lastName,
      shiftStartsAt: shifts.startsAt, shiftEndsAt: shifts.endsAt,
    }).from(shiftNotes)
      .innerJoin(participants, eq(participants.id, shiftNotes.participantId))
      .innerJoin(shifts, eq(shifts.id, shiftNotes.shiftId))
      .leftJoin(author, eq(author.id, shiftNotes.authorUserId))
      .leftJoin(reviewer, eq(reviewer.id, shiftNotes.reviewedBy)).$dynamic();
  }
  private mapShiftNote = (row: Awaited<ReturnType<PostgresRepository["shiftNoteQuery"]>>[number]): ShiftNote => ({
    id: row.id, shiftId: row.shiftId, participantId: row.participantId, participantName: `${row.participantPreferred || row.participantFirst} ${row.participantLast}`.trim(),
    authorUserId: row.authorUserId ?? undefined, authorName: fullName(row.authorFirst, row.authorLast), kind: row.kind, body: row.body,
    wellbeing: row.wellbeing ?? undefined, goals: row.goals ?? undefined, incidentOccurred: row.incidentOccurred, source: row.source, transcript: row.transcript ?? undefined,
    hasAudio: Boolean(row.hasAudio), audioContentType: row.audioContentType ?? undefined, audioSizeBytes: row.audioSizeBytes ?? undefined, audioDurationSeconds: row.audioDurationSeconds ?? undefined,
    status: row.status, reviewedByName: fullName(row.reviewerFirst, row.reviewerLast), reviewedAt: row.reviewedAt ? iso(row.reviewedAt) : undefined, reviewComment: row.reviewComment ?? undefined,
    shiftStartsAt: iso(row.shiftStartsAt), shiftEndsAt: iso(row.shiftEndsAt), createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt),
  });
  async createShiftNote(organisationId: string, input: CreateShiftNoteInput) {
    const [row] = await this.db.insert(shiftNotes).values({ organisationId, ...input }).returning({ id: shiftNotes.id });
    const note = row ? await this.getShiftNote(organisationId, row.id) : undefined;
    if (!note) throw new Error("SHIFT_NOTE_CREATE_FAILED");
    return note;
  }
  async listShiftNotes(organisationId: string, query: ShiftNoteQuery) {
    const conditions = [eq(shiftNotes.organisationId, organisationId)];
    if (query.shiftId) conditions.push(eq(shiftNotes.shiftId, query.shiftId));
    if (query.status) conditions.push(eq(shiftNotes.status, query.status));
    if (query.authorUserId) conditions.push(eq(shiftNotes.authorUserId, query.authorUserId));
    if (query.participantId) conditions.push(eq(shiftNotes.participantId, query.participantId));
    const where = and(...conditions);
    const [rows, [total]] = await Promise.all([
      this.shiftNoteQuery().where(where).orderBy(query.shiftId ? asc(shiftNotes.createdAt) : desc(shiftNotes.createdAt)).limit(query.limit).offset(query.offset),
      this.db.select({ value: count() }).from(shiftNotes).where(where),
    ]);
    return { items: rows.map(this.mapShiftNote), total: Number(total?.value ?? 0) };
  }
  async getShiftNote(organisationId: string, noteId: string) {
    const [row] = await this.shiftNoteQuery().where(and(eq(shiftNotes.organisationId, organisationId), eq(shiftNotes.id, noteId))).limit(1);
    return row ? this.mapShiftNote(row) : undefined;
  }
  async reviseShiftNote(organisationId: string, noteId: string, input: ReviseShiftNoteInput) {
    const rows = await this.db.update(shiftNotes).set({ ...input, status: "submitted", reviewedBy: null, reviewedAt: null, updatedAt: new Date() })
      .where(and(eq(shiftNotes.organisationId, organisationId), eq(shiftNotes.id, noteId))).returning({ id: shiftNotes.id });
    return rows.length ? this.getShiftNote(organisationId, noteId) : undefined;
  }
  async attachShiftNoteAudio(organisationId: string, noteId: string, audio: ShiftNoteAudio) {
    const rows = await this.db.update(shiftNotes).set({ audio: audio.content, audioContentType: audio.contentType, audioSizeBytes: audio.content.length, audioDurationSeconds: audio.durationSeconds ?? null, updatedAt: new Date() })
      .where(and(eq(shiftNotes.organisationId, organisationId), eq(shiftNotes.id, noteId))).returning({ id: shiftNotes.id });
    return rows.length ? this.getShiftNote(organisationId, noteId) : undefined;
  }
  async getShiftNoteAudio(organisationId: string, noteId: string) {
    const [row] = await this.db.select({ content: shiftNotes.audio, contentType: shiftNotes.audioContentType }).from(shiftNotes).where(and(eq(shiftNotes.organisationId, organisationId), eq(shiftNotes.id, noteId))).limit(1);
    return row?.content && row.contentType ? { content: row.content, contentType: row.contentType } : undefined;
  }
  async reviewShiftNote(organisationId: string, noteId: string, reviewerUserId: string, decision: "approved" | "returned", comment?: string) {
    const rows = await this.db.update(shiftNotes).set({ status: decision, reviewedBy: reviewerUserId, reviewedAt: new Date(), reviewComment: comment ?? null, updatedAt: new Date() })
      .where(and(eq(shiftNotes.organisationId, organisationId), eq(shiftNotes.id, noteId), eq(shiftNotes.status, "submitted"))).returning({ id: shiftNotes.id });
    if (rows.length) { const note = await this.getShiftNote(organisationId, noteId); if (note) return { ok: true as const, note }; }
    return { ok: false as const, reason: (await this.getShiftNote(organisationId, noteId)) ? "not_reviewable" as const : "not_found" as const };
  }

  private mapCandidate = (row: typeof candidates.$inferSelect): Candidate => ({ id: row.id, organisationId: row.organisationId, jobId: row.jobId ?? undefined, firstName: row.firstName, lastName: row.lastName, email: row.email, phone: row.phone ?? undefined, location: row.location, stage: row.stage, score: row.score, source: row.source, notes: row.notes ?? undefined, createdAt: iso(row.createdAt) });
  private mapEmployee = (row: typeof employees.$inferSelect): Employee => ({ id: row.id, organisationId: row.organisationId, candidateId: row.candidateId ?? undefined, firstName: row.firstName, lastName: row.lastName, email: row.email, phone: row.phone ?? undefined, jobTitle: row.jobTitle, employmentType: row.employmentType, status: row.status, createdAt: iso(row.createdAt) });
  private mapParticipant = (row: typeof participants.$inferSelect): Participant => ({ id: row.id, organisationId: row.organisationId, referralId: row.referralId ?? undefined, firstName: row.firstName, lastName: row.lastName, preferredName: row.preferredName ?? undefined, dateOfBirth: row.dateOfBirth ?? undefined, ndisNumber: row.ndisNumber ?? undefined, email: row.email ?? undefined, phone: row.phone ?? undefined, status: row.status, communicationPreferences: row.communicationPreferences, criticalAlerts: row.criticalAlerts, createdAt: iso(row.createdAt) });
  private mapIntegration = (row: typeof integrationConnections.$inferSelect): IntegrationConnection => ({ id: row.id, organisationId: row.organisationId, provider: row.provider, status: row.status as "connected" | "error", externalTenantId: row.externalTenantId ?? "", externalTenantName: row.externalTenantName ?? undefined, accessTokenEncrypted: row.accessTokenEncrypted ?? "", refreshTokenEncrypted: row.refreshTokenEncrypted ?? "", accessTokenExpiresAt: row.accessTokenExpiresAt?.toISOString() ?? new Date(0).toISOString(), scopes: row.scopes, settings: row.settings, lastSyncAt: row.lastSyncAt?.toISOString(), lastSyncStatus: row.lastSyncStatus ?? undefined, lastError: row.lastError ?? undefined });
  private mapShift = (row: typeof shifts.$inferSelect, participant: typeof participants.$inferSelect, employee: typeof employees.$inferSelect | null): Shift => ({ id: row.id, organisationId: row.organisationId, participantId: row.participantId, participantName: `${participant.firstName} ${participant.lastName}`, employeeId: row.employeeId ?? undefined, workerName: employee ? `${employee.firstName} ${employee.lastName}` : undefined, startsAt: row.startsAt.toISOString(), endsAt: row.endsAt.toISOString(), status: row.status, location: row.location, notes: row.notes, clockedInAt: row.clockedInAt?.toISOString(), clockedOutAt: row.clockedOutAt?.toISOString(), completionNote: row.completionNote ?? undefined, noteSource: row.noteSource ?? undefined, updatedAt: row.updatedAt.toISOString() });
}
