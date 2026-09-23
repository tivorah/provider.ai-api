export const roles = ["owner", "administrator", "hr_manager", "roster_coordinator", "compliance_manager", "finance_officer", "support_worker", "auditor"] as const;
export type Role = typeof roles[number];
export const candidateStages = ["applied", "screening", "interview", "offer", "hired", "rejected", "withdrawn"] as const;
export type CandidateStage = typeof candidateStages[number];
export type JobStatus = "draft" | "open" | "paused" | "closed";

export interface AuthUser { id: string; email: string; firstName: string; lastName: string; }
export interface Organisation { id: string; name: string; slug: string; }
export interface Membership { organisationId: string; userId: string; role: Role; }
export interface SessionPrincipal extends AuthUser { organisation: Organisation; role: Role; }
export interface StoredUser extends AuthUser { passwordHash: string; isActive: boolean; }

export interface Job {
  id: string; organisationId: string; title: string; location: string; employmentType: string;
  description: string; status: JobStatus; channels: string[]; createdBy: string; createdAt: string;
}

export interface Candidate {
  id: string; organisationId: string; jobId?: string; firstName: string; lastName: string; email: string;
  phone?: string; location: string; stage: CandidateStage; score: number; source: string; notes?: string; createdAt: string;
}

export interface Employee {
  id: string; organisationId: string; candidateId?: string; firstName: string; lastName: string; email: string;
  phone?: string; jobTitle: string; employmentType: string; status: "onboarding" | "active" | "inactive" | "terminated"; createdAt: string;
}

export const participantStatuses = ["intake", "active", "inactive", "exited"] as const;
export type ParticipantStatus = typeof participantStatuses[number];
export interface Participant {
  id: string; organisationId: string; referralId?: string; firstName: string; lastName: string;
  preferredName?: string; dateOfBirth?: string; ndisNumber?: string; email?: string; phone?: string;
  status: ParticipantStatus; communicationPreferences: Record<string, unknown>; criticalAlerts: string[]; createdAt: string;
}

export interface AuditEvent { organisationId?: string; actorUserId?: string; action: string; entityType: string; entityId?: string; requestId?: string; ipAddress?: string; metadata?: Record<string, unknown>; }

export interface IntegrationConnection {
  id: string; organisationId: string; provider: "xero"; status: "connected" | "error";
  externalTenantId: string; externalTenantName?: string; accessTokenEncrypted: string; refreshTokenEncrypted: string;
  accessTokenExpiresAt: string; scopes: string[]; settings: Record<string, boolean>;
  lastSyncAt?: string; lastSyncStatus?: string; lastError?: string;
}

export interface DashboardWidget { id: string; title: string; value: string; detail: string; trend?: string; tone: "indigo" | "mint" | "amber" | "rose"; }
export interface FinanceSnapshot { invoices: Array<{ id: string; participant: string; payer: string; period: string; amount: number; status: string; items: number }>; payroll: Array<{ id: string; employee: string; classification: string; ordinaryHours: number; overtimeHours: number; penaltyHours: number; allowances: number; grossPay: number; tax: number; superannuation: number; deductions: number; netPay: number; leaveHours: number; status: string }>; payPeriod?: { id: string; periodStart: string; periodEnd: string; paymentDate: string; status: string }; }
