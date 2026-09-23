import { and, desc, eq, ilike, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { AuditEvent, Candidate, CandidateStage, Employee, FinanceSnapshot, IntegrationConnection, Job, Participant, ParticipantStatus, Role, StoredUser } from "../domain.js";
import { auditEvents, candidates, employees, integrationConnections, invitations, invoices, jobs, memberships, organisations, participants, payrollLines, payPeriods, users } from "../db/schema.js";
import type { CreateCandidateInput, CreateJobInput, CreateParticipantInput, RegisterWorkspaceInput, Repository, UpdateJobInput } from "./repository.js";

const iso = (value: Date | string) => value instanceof Date ? value.toISOString() : value;

export class PostgresRepository implements Repository {
  private readonly client;
  private readonly db;

  constructor(databaseUrl: string) {
    this.client = postgres(databaseUrl, { max: 10, prepare: false });
    this.db = drizzle(this.client);
  }

  async registerWorkspace(input: RegisterWorkspaceInput) {
    return this.db.transaction(async (tx) => {
      const [user] = await tx.insert(users).values({ email: input.email.toLowerCase(), firstName: input.firstName, lastName: input.lastName, passwordHash: input.passwordHash }).returning();
      if (!user) throw new Error("USER_CREATE_FAILED");
      const slug = `${input.organisationName.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "")}-${crypto.randomUUID().slice(0, 6)}`;
      const [organisation] = await tx.insert(organisations).values({ name: input.organisationName, slug }).returning();
      if (!organisation) throw new Error("ORGANISATION_CREATE_FAILED");
      const [membership] = await tx.insert(memberships).values({ organisationId: organisation.id, userId: user.id, role: "owner" }).returning();
      if (!membership) throw new Error("MEMBERSHIP_CREATE_FAILED");
      return { user: { ...user, email: user.email, passwordHash: user.passwordHash, isActive: user.isActive }, organisation: { id: organisation.id, name: organisation.name, slug: organisation.slug }, membership: { organisationId: membership.organisationId, userId: membership.userId, role: membership.role } };
    });
  }

  async findUserByEmail(email: string): Promise<StoredUser | undefined> {
    const [user] = await this.db.select().from(users).where(eq(users.email, email.toLowerCase())).limit(1);
    return user ? { id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName, passwordHash: user.passwordHash, isActive: user.isActive } : undefined;
  }

  async getFirstPrincipal(userId: string) {
    const [membership] = await this.db.select().from(memberships).where(eq(memberships.userId, userId)).orderBy(memberships.createdAt).limit(1);
    return membership ? this.getPrincipal(userId, membership.organisationId) : undefined;
  }

  async getPrincipal(userId: string, organisationId: string) {
    const [result] = await this.db.select({ user: users, organisation: organisations, membership: memberships }).from(memberships).innerJoin(users, eq(users.id, memberships.userId)).innerJoin(organisations, eq(organisations.id, memberships.organisationId)).where(and(eq(memberships.userId, userId), eq(memberships.organisationId, organisationId), eq(users.isActive, true))).limit(1);
    return result ? { user: { id: result.user.id, email: result.user.email, firstName: result.user.firstName, lastName: result.user.lastName, passwordHash: result.user.passwordHash, isActive: result.user.isActive }, organisation: { id: result.organisation.id, name: result.organisation.name, slug: result.organisation.slug }, membership: { organisationId: result.membership.organisationId, userId: result.membership.userId, role: result.membership.role } } : undefined;
  }

  async listJobs(organisationId: string): Promise<Job[]> {
    const rows = await this.db.select().from(jobs).where(eq(jobs.organisationId, organisationId)).orderBy(desc(jobs.createdAt));
    return rows.map((row) => ({ ...row, status: row.status, createdAt: iso(row.createdAt) }));
  }
  async createJob(organisationId: string, actorUserId: string, input: CreateJobInput): Promise<Job> {
    const [row] = await this.db.insert(jobs).values({ organisationId, createdBy: actorUserId, ...input }).returning();
    if (!row) throw new Error("JOB_CREATE_FAILED"); return { ...row, createdAt: iso(row.createdAt) };
  }
  async updateJob(organisationId: string, jobId: string, input: UpdateJobInput): Promise<Job | undefined> {
    const [row] = await this.db.update(jobs).set({ ...input, updatedAt: new Date() }).where(and(eq(jobs.organisationId, organisationId), eq(jobs.id, jobId))).returning();
    return row ? { ...row, createdAt: iso(row.createdAt) } : undefined;
  }
  async listCandidates(organisationId: string, stage?: CandidateStage): Promise<Candidate[]> {
    const filter = stage ? and(eq(candidates.organisationId, organisationId), eq(candidates.stage, stage)) : eq(candidates.organisationId, organisationId);
    const rows = await this.db.select().from(candidates).where(filter).orderBy(desc(candidates.createdAt));
    return rows.map(this.mapCandidate);
  }
  async getCandidate(organisationId: string, candidateId: string): Promise<Candidate | undefined> {
    const [row] = await this.db.select().from(candidates).where(and(eq(candidates.organisationId, organisationId), eq(candidates.id, candidateId))).limit(1);
    return row ? this.mapCandidate(row) : undefined;
  }
  async createCandidate(organisationId: string, input: CreateCandidateInput): Promise<Candidate> {
    const [row] = await this.db.insert(candidates).values({ organisationId, ...input }).returning();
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
  async listEmployees(organisationId: string): Promise<Employee[]> { return (await this.db.select().from(employees).where(eq(employees.organisationId, organisationId)).orderBy(desc(employees.createdAt))).map(this.mapEmployee); }
  async listParticipants(organisationId: string, status?: ParticipantStatus, query?: string): Promise<Participant[]> {
    const conditions = [eq(participants.organisationId, organisationId)];
    if (status) conditions.push(eq(participants.status, status));
    if (query) conditions.push(or(ilike(participants.firstName, `%${query}%`), ilike(participants.lastName, `%${query}%`), ilike(participants.preferredName, `%${query}%`), ilike(participants.ndisNumber, `%${query}%`))!);
    return (await this.db.select().from(participants).where(and(...conditions)).orderBy(participants.lastName, participants.firstName)).map(this.mapParticipant);
  }
  async getParticipant(organisationId: string, participantId: string): Promise<Participant | undefined> {
    const [row] = await this.db.select().from(participants).where(and(eq(participants.organisationId, organisationId), eq(participants.id, participantId))).limit(1);
    return row ? this.mapParticipant(row) : undefined;
  }
  async createParticipant(organisationId: string, input: CreateParticipantInput): Promise<Participant> {
    const [row] = await this.db.insert(participants).values({ organisationId, ...input }).returning();
    if (!row) throw new Error("PARTICIPANT_CREATE_FAILED"); return this.mapParticipant(row);
  }
  async createInvitation(organisationId: string, actorUserId: string, email: string, role: Role, tokenHash: string, expiresAt: Date) {
    const [row] = await this.db.insert(invitations).values({ organisationId, invitedBy: actorUserId, email: email.toLowerCase(), role, tokenHash, expiresAt }).returning();
    if (!row) throw new Error("INVITATION_CREATE_FAILED"); return { id: row.id, email: row.email, role: row.role, expiresAt: row.expiresAt.toISOString() };
  }
  async appendAudit(event: AuditEvent) { await this.db.insert(auditEvents).values({ ...event, metadata: event.metadata ?? {} }); }
  async getIntegration(organisationId: string, provider: "xero") { const [row] = await this.db.select().from(integrationConnections).where(and(eq(integrationConnections.organisationId, organisationId), eq(integrationConnections.provider, provider), eq(integrationConnections.isActive, true))).limit(1); return row ? this.mapIntegration(row) : undefined; }
  async saveIntegration(connection: IntegrationConnection) { const values = { organisationId: connection.organisationId, provider: connection.provider, status: connection.status, externalTenantId: connection.externalTenantId, externalTenantName: connection.externalTenantName, accessTokenEncrypted: connection.accessTokenEncrypted, refreshTokenEncrypted: connection.refreshTokenEncrypted, accessTokenExpiresAt: new Date(connection.accessTokenExpiresAt), scopes: connection.scopes, settings: connection.settings, lastSyncAt: connection.lastSyncAt ? new Date(connection.lastSyncAt) : null, lastSyncStatus: connection.lastSyncStatus, lastError: connection.lastError, isActive: true, updatedAt: new Date() }; const [row] = await this.db.insert(integrationConnections).values({ id: connection.id, ...values }).onConflictDoUpdate({ target: [integrationConnections.organisationId, integrationConnections.provider], set: values }).returning(); if (!row) throw new Error("INTEGRATION_SAVE_FAILED"); return this.mapIntegration(row); }
  async deleteIntegration(organisationId: string, provider: "xero") { const rows = await this.db.delete(integrationConnections).where(and(eq(integrationConnections.organisationId, organisationId), eq(integrationConnections.provider, provider))).returning({ id: integrationConnections.id }); return rows.length > 0; }
  async getFinanceSnapshot(organisationId: string): Promise<FinanceSnapshot> { const invoiceRows = await this.db.select({ invoice: invoices, participant: participants }).from(invoices).leftJoin(participants, eq(invoices.participantId, participants.id)).where(eq(invoices.organisationId, organisationId)).orderBy(desc(invoices.createdAt)); const [period] = await this.db.select().from(payPeriods).where(eq(payPeriods.organisationId, organisationId)).orderBy(desc(payPeriods.periodEnd)).limit(1); const payrollRows = period ? await this.db.select({ line: payrollLines, employee: employees }).from(payrollLines).innerJoin(employees, eq(payrollLines.employeeId, employees.id)).where(and(eq(payrollLines.organisationId, organisationId), eq(payrollLines.payPeriodId, period.id))) : []; return { invoices: invoiceRows.map(({ invoice, participant }) => ({ id: invoice.reference, participant: participant ? `${participant.firstName} ${participant.lastName}` : "Unassigned", payer: invoice.payerName, period: `${invoice.servicePeriodStart} – ${invoice.servicePeriodEnd}`, amount: Number(invoice.total), status: invoice.status, items: 1 })), payroll: payrollRows.map(({ line, employee }) => ({ id: line.id, employee: `${employee.firstName} ${employee.lastName}`, classification: line.classification, ordinaryHours: Number(line.ordinaryHours), overtimeHours: Number(line.overtimeHours), penaltyHours: Number(line.penaltyHours), allowances: Number(line.allowances), grossPay: Number(line.grossPay), tax: Number(line.tax), superannuation: Number(line.superannuation), deductions: Number(line.deductions), netPay: Number(line.netPay), leaveHours: Number(line.leaveHours), status: line.status })), payPeriod: period ? { id: period.id, periodStart: period.periodStart, periodEnd: period.periodEnd, paymentDate: period.paymentDate, status: period.status } : undefined }; }
  async close() { await this.client.end(); }

  private mapCandidate = (row: typeof candidates.$inferSelect): Candidate => ({ id: row.id, organisationId: row.organisationId, jobId: row.jobId ?? undefined, firstName: row.firstName, lastName: row.lastName, email: row.email, phone: row.phone ?? undefined, location: row.location, stage: row.stage, score: row.score, source: row.source, notes: row.notes ?? undefined, createdAt: iso(row.createdAt) });
  private mapEmployee = (row: typeof employees.$inferSelect): Employee => ({ id: row.id, organisationId: row.organisationId, candidateId: row.candidateId ?? undefined, firstName: row.firstName, lastName: row.lastName, email: row.email, phone: row.phone ?? undefined, jobTitle: row.jobTitle, employmentType: row.employmentType, status: row.status, createdAt: iso(row.createdAt) });
  private mapParticipant = (row: typeof participants.$inferSelect): Participant => ({ id: row.id, organisationId: row.organisationId, referralId: row.referralId ?? undefined, firstName: row.firstName, lastName: row.lastName, preferredName: row.preferredName ?? undefined, dateOfBirth: row.dateOfBirth ?? undefined, ndisNumber: row.ndisNumber ?? undefined, email: row.email ?? undefined, phone: row.phone ?? undefined, status: row.status, communicationPreferences: row.communicationPreferences, criticalAlerts: row.criticalAlerts, createdAt: iso(row.createdAt) });
  private mapIntegration = (row: typeof integrationConnections.$inferSelect): IntegrationConnection => ({ id: row.id, organisationId: row.organisationId, provider: "xero", status: row.status as "connected" | "error", externalTenantId: row.externalTenantId ?? "", externalTenantName: row.externalTenantName ?? undefined, accessTokenEncrypted: row.accessTokenEncrypted ?? "", refreshTokenEncrypted: row.refreshTokenEncrypted ?? "", accessTokenExpiresAt: row.accessTokenExpiresAt?.toISOString() ?? new Date(0).toISOString(), scopes: row.scopes, settings: row.settings, lastSyncAt: row.lastSyncAt?.toISOString(), lastSyncStatus: row.lastSyncStatus ?? undefined, lastError: row.lastError ?? undefined });
}
