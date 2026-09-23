import { randomUUID } from "node:crypto";
import type { AuditEvent, Candidate, CandidateStage, Employee, FinanceSnapshot, IntegrationConnection, Job, Membership, Organisation, Participant, ParticipantStatus, Role, StoredUser } from "../domain.js";
import type { CreateCandidateInput, CreateJobInput, CreateParticipantInput, RegisterWorkspaceInput, Repository, UpdateJobInput } from "./repository.js";

const now = () => new Date().toISOString();
const slugify = (value: string) => `${value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "")}-${randomUUID().slice(0, 6)}`;

export class MemoryRepository implements Repository {
  readonly users: StoredUser[] = [];
  readonly organisations: Organisation[] = [];
  readonly memberships: Membership[] = [];
  readonly jobs: Job[] = [];
  readonly candidates: Candidate[] = [];
  readonly employees: Employee[] = [];
  readonly participants: Participant[] = [];
  readonly audits: AuditEvent[] = [];
  readonly invitations: Array<{ id: string; organisationId: string; email: string; role: Role; expiresAt: string }> = [];
  readonly integrations: IntegrationConnection[] = [];

  async registerWorkspace(input: RegisterWorkspaceInput) {
    if (this.users.some((user) => user.email === input.email.toLowerCase())) throw new Error("EMAIL_EXISTS");
    const user: StoredUser = { id: randomUUID(), email: input.email.toLowerCase(), firstName: input.firstName, lastName: input.lastName, passwordHash: input.passwordHash, isActive: true };
    const organisation: Organisation = { id: randomUUID(), name: input.organisationName, slug: slugify(input.organisationName) };
    const membership: Membership = { organisationId: organisation.id, userId: user.id, role: "owner" };
    this.users.push(user); this.organisations.push(organisation); this.memberships.push(membership);
    return { user, organisation, membership };
  }
  async findUserByEmail(email: string) { return this.users.find((user) => user.email === email.toLowerCase()); }
  async getFirstPrincipal(userId: string) {
    const membership = this.memberships.find((item) => item.userId === userId);
    return membership ? this.getPrincipal(userId, membership.organisationId) : undefined;
  }
  async getPrincipal(userId: string, organisationId: string) {
    const user = this.users.find((item) => item.id === userId && item.isActive);
    const organisation = this.organisations.find((item) => item.id === organisationId);
    const membership = this.memberships.find((item) => item.userId === userId && item.organisationId === organisationId);
    return user && organisation && membership ? { user, organisation, membership } : undefined;
  }
  async listJobs(organisationId: string) { return this.jobs.filter((job) => job.organisationId === organisationId); }
  async createJob(organisationId: string, actorUserId: string, input: CreateJobInput) {
    const job: Job = { id: randomUUID(), organisationId, createdBy: actorUserId, createdAt: now(), ...input };
    this.jobs.push(job); return job;
  }
  async updateJob(organisationId: string, jobId: string, input: UpdateJobInput) {
    const job = this.jobs.find((item) => item.organisationId === organisationId && item.id === jobId);
    if (!job) return undefined;
    Object.assign(job, input);
    return job;
  }
  async listCandidates(organisationId: string, stage?: CandidateStage) { return this.candidates.filter((candidate) => candidate.organisationId === organisationId && (!stage || candidate.stage === stage)); }
  async getCandidate(organisationId: string, candidateId: string) { return this.candidates.find((candidate) => candidate.organisationId === organisationId && candidate.id === candidateId); }
  async createCandidate(organisationId: string, input: CreateCandidateInput) {
    const candidate: Candidate = { id: randomUUID(), organisationId, stage: "applied", createdAt: now(), ...input };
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
  async listEmployees(organisationId: string) { return this.employees.filter((employee) => employee.organisationId === organisationId); }
  async listParticipants(organisationId: string, status?: ParticipantStatus, query?: string) {
    const needle = query?.trim().toLowerCase();
    return this.participants.filter((participant) => participant.organisationId === organisationId && (!status || participant.status === status) && (!needle || `${participant.firstName} ${participant.lastName} ${participant.preferredName ?? ""} ${participant.ndisNumber ?? ""}`.toLowerCase().includes(needle)));
  }
  async getParticipant(organisationId: string, participantId: string) { return this.participants.find((participant) => participant.organisationId === organisationId && participant.id === participantId); }
  async createParticipant(organisationId: string, input: CreateParticipantInput) {
    const participant: Participant = { id: randomUUID(), organisationId, createdAt: now(), ...input };
    this.participants.push(participant); return participant;
  }
  async createInvitation(organisationId: string, _actorUserId: string, email: string, role: Role, _tokenHash: string, expiresAt: Date) {
    const invitation = { id: randomUUID(), organisationId, email: email.toLowerCase(), role, expiresAt: expiresAt.toISOString() }; this.invitations.push(invitation); return invitation;
  }
  async getIntegration(organisationId: string, provider: "xero") { return this.integrations.find((item) => item.organisationId === organisationId && item.provider === provider); }
  async saveIntegration(connection: IntegrationConnection) { const index = this.integrations.findIndex((item) => item.organisationId === connection.organisationId && item.provider === connection.provider); if (index >= 0) this.integrations[index] = connection; else this.integrations.push(connection); return connection; }
  async deleteIntegration(organisationId: string, provider: "xero") { const index = this.integrations.findIndex((item) => item.organisationId === organisationId && item.provider === provider); if (index < 0) return false; this.integrations.splice(index, 1); return true; }
  async getFinanceSnapshot(_organisationId: string): Promise<FinanceSnapshot> { return { invoices: [], payroll: [] }; }
  async appendAudit(event: AuditEvent) { this.audits.push(event); }
  async close() {}
}
