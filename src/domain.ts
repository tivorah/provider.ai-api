export const roles = ["owner", "administrator", "hr_manager", "roster_coordinator", "compliance_manager", "finance_officer", "support_worker", "auditor"] as const;
export type Role = typeof roles[number];
export const candidateStages = ["applied", "screening", "interview", "offer", "hired", "rejected", "withdrawn"] as const;
export type CandidateStage = typeof candidateStages[number];
export type JobStatus = "draft" | "open" | "paused" | "closed";

export interface AuthUser { id: string; email: string; firstName: string; lastName: string; }
export interface Organisation { id: string; name: string; slug: string; }
/**
 * Everything a role can be allowed to do, grouped by area. Built-in roles and organisation-defined roles are both
 * expressed as a `PermissionMap` over this catalogue; the API checks permissions, never role names.
 */
export const permissionCatalogue = {
  organisation: ["admin"],
  access: ["read", "manage"],
  workforce: ["read", "manage"],
  recruitment: ["read", "manage"],
  participants: ["read", "manage"],
  leads: ["read", "manage"],
  roster: ["read", "manage", "perform"],
  shift_notes: ["read", "review"],
  finance: ["read", "manage"],
  integrations: ["read", "sync", "manage"],
  compliance: ["read", "manage"],
  reports: ["read"],
  audit: ["read"],
  ai_usage: ["read", "manage"],
} as const;
export type Resource = keyof typeof permissionCatalogue;
export type Action<R extends Resource = Resource> = (typeof permissionCatalogue)[R][number];
export type PermissionMap = { [R in Resource]?: Array<Action<R>> };
export const membershipStatuses = ["active", "suspended"] as const;
export type MembershipStatus = typeof membershipStatuses[number];
export interface CustomRoleRef { id: string; name: string; permissions: PermissionMap; }
export interface Membership { organisationId: string; userId: string; role: Role; customRole?: CustomRoleRef; status?: MembershipStatus; }
/**
 * `role` is the built-in role that decides record scoping (a custom role reports its base role here).
 * `permissions` is the effective permission map; `roleName` is what people see.
 */
export interface SessionPrincipal extends AuthUser { organisation: Organisation; role: Role; roleName: string; customRoleId?: string; permissions: PermissionMap; }
export interface OrganisationRole { id: string; name: string; description: string; baseRole: Exclude<Role, "owner">; permissions: PermissionMap; memberCount: number; createdAt: string; updatedAt: string; }
export interface OrganisationRoleInput { name: string; description: string; baseRole: Exclude<Role, "owner">; permissions: PermissionMap; }
export interface OrganisationMember { userId: string; email: string; firstName: string; lastName: string; role: Role; customRole?: { id: string; name: string }; status: MembershipStatus; joinedAt: string; lastLoginAt?: string; }
export interface PendingInvitation { id: string; email: string; role: Role; customRole?: { id: string; name: string }; invitedBy?: string; expiresAt: string; createdAt: string; }
export interface InvitationLookup { id: string; organisationId: string; organisationName: string; email: string; role: Role; customRoleId?: string; roleName: string; expiresAt: string; acceptedAt?: string; revokedAt?: string; }

export const shiftNoteKinds = ["progress", "completion"] as const;
export type ShiftNoteKind = typeof shiftNoteKinds[number];
export const wellbeingLevels = ["great", "good", "okay", "low", "distressed"] as const;
export type Wellbeing = typeof wellbeingLevels[number];
export const shiftNoteSources = ["manual", "ai_assisted", "voice"] as const;
export type ShiftNoteSource = typeof shiftNoteSources[number];
export const shiftNoteStatuses = ["submitted", "approved", "returned"] as const;
export type ShiftNoteStatus = typeof shiftNoteStatuses[number];
/** A shift note without its audio bytes; `hasAudio` says whether the recording endpoint will return one. */
export interface ShiftNote {
  id: string; shiftId: string; participantId: string; participantName: string; authorUserId?: string; authorName?: string;
  kind: ShiftNoteKind; body: string; wellbeing?: Wellbeing; goals?: string; incidentOccurred: boolean; source: ShiftNoteSource;
  transcript?: string; hasAudio: boolean; audioContentType?: string; audioSizeBytes?: number; audioDurationSeconds?: number;
  status: ShiftNoteStatus; reviewedByName?: string; reviewedAt?: string; reviewComment?: string;
  shiftStartsAt: string; shiftEndsAt: string; createdAt: string; updatedAt: string;
}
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

export interface Shift {
  id: string; organisationId: string; participantId: string; participantName: string;
  employeeId?: string; workerName?: string; startsAt: string; endsAt: string;
  status: "draft" | "published" | "in_progress" | "completed" | "cancelled";
  location: string; notes: string; clockedInAt?: string; clockedOutAt?: string; completionNote?: string; noteSource?: "manual" | "ai_assisted";
  /** Last change to the shift (ISO). Lets callers tell a recent cancellation from an old one. */
  updatedAt?: string;
  /** The repeating schedule this shift was made from, and the date it stands for. */
  scheduleId?: string; occursOn?: string;
}

export const participantStatuses = ["intake", "active", "inactive", "exited"] as const;
export type ParticipantStatus = typeof participantStatuses[number];
export interface Participant {
  id: string; organisationId: string; referralId?: string; firstName: string; lastName: string;
  preferredName?: string; dateOfBirth?: string; ndisNumber?: string; email?: string; phone?: string;
  status: ParticipantStatus; communicationPreferences: Record<string, unknown>; criticalAlerts: string[]; createdAt: string;
  /** Present only when the directory is asked for `include=summary`. */
  currentPlan?: ParticipantSummary["currentPlan"]; nextShiftAt?: string;
}

export const planManagements = ["agency", "plan", "self"] as const;
export type PlanManagement = typeof planManagements[number];
export const agreementStatuses = ["draft", "sent", "active", "superseded", "ended"] as const;
export type AgreementStatus = typeof agreementStatuses[number];
/** The only moves a person can make through the API: draft → sent → active → ended. */
export const agreementTransitions: Record<AgreementStatus, AgreementStatus | undefined> = { draft: "sent", sent: "active", active: "ended", superseded: undefined, ended: undefined };
export const noteCategories = ["general", "support", "health", "incident", "family"] as const;
export type NoteCategory = typeof noteCategories[number];
export const documentCategories = ["plan", "agreement", "assessment", "consent", "identity", "report", "other"] as const;
export type DocumentCategory = typeof documentCategories[number];

export interface ParticipantPlan { id: string; participantId: string; planNumber?: string; management: PlanManagement; startsOn: string; endsOn: string; totalBudget: number; createdAt: string; updatedAt: string; }
export interface ParticipantContact { id: string; participantId: string; name: string; relationship: string; email?: string; phone?: string; isPrimary: boolean; createdAt: string; }
export interface ParticipantConsent { id: string; participantId: string; purpose: string; granted: boolean; effectiveAt: string; revokedAt?: string; }
export interface ServiceAgreement { id: string; participantId: string; planId?: string; version: string; status: AgreementStatus; startsOn: string; endsOn: string; signedAt?: string; signedByName?: string; createdAt: string; updatedAt: string; }
export interface ParticipantNote { id: string; participantId: string; authorUserId?: string; authorName?: string; category: NoteCategory; body: string; createdAt: string; }
/** Document metadata. The file bytes are only ever returned by the download endpoint. */
export interface ParticipantDocument { id: string; participantId: string; name: string; category: DocumentCategory; contentType: string; sizeBytes: number; uploadedBy?: string; uploadedByName?: string; createdAt: string; }
/** A change recorded in the audit log against a participant (edits, status changes, removals). */
export interface ParticipantActivity { id: string; action: string; at: string; actor?: string; metadata: Record<string, unknown>; }
export type TimelineKind = "note" | "shift_completed" | "shift_cancelled" | "shift_upcoming" | "document" | "agreement" | "plan" | "contact" | "record";
export interface TimelineItem { id: string; kind: TimelineKind; title: string; detail: string; at: string; actor?: string; }
/** Everything the record page needs, read in a fixed number of queries. `available` is false for a section the workspace cannot serve yet (database not migrated) or the caller may not see. */
export interface ParticipantRecordData {
  participant: Participant; plans: ParticipantPlan[]; contacts: ParticipantContact[]; consents: ParticipantConsent[]; agreements: ServiceAgreement[];
  documents: ParticipantDocument[]; notes: ParticipantNote[]; shifts: Shift[]; activity: ParticipantActivity[];
  available: { notes: boolean; documents: boolean; shifts: boolean };
}
export interface ParticipantRecord extends Omit<ParticipantRecordData, "activity"> { timeline: TimelineItem[]; }
/** Optional directory enrichment: the plan that covers today (or the most recent one) and the next shift that has not started. */
export interface ParticipantSummary { participantId: string; currentPlan?: { management: PlanManagement; startsOn: string; endsOn: string; totalBudget: number }; nextShiftAt?: string; }

export interface AuditEvent { organisationId?: string; actorUserId?: string; action: string; entityType: string; entityId?: string; requestId?: string; ipAddress?: string; metadata?: Record<string, unknown>; }

export interface IntegrationConnection {
  id: string; organisationId: string; provider: string; status: "connected" | "error";
  externalTenantId: string; externalTenantName?: string; accessTokenEncrypted: string; refreshTokenEncrypted: string;
  accessTokenExpiresAt: string; scopes: string[]; settings: Record<string, boolean>;
  lastSyncAt?: string; lastSyncStatus?: string; lastError?: string;
}

export interface DashboardWidget { id: string; title: string; value: string; detail: string; trend?: string; tone: "indigo" | "mint" | "amber" | "rose"; }
export interface FinanceSnapshot { invoices: Array<{ id: string; participant: string; payer: string; period: string; amount: number; status: string; items: number }>; payroll: Array<{ id: string; employee: string; classification: string; ordinaryHours: number; overtimeHours: number; penaltyHours: number; allowances: number; grossPay: number; tax: number; superannuation: number; deductions: number; netPay: number; leaveHours: number; status: string }>; payPeriod?: { id: string; periodStart: string; periodEnd: string; paymentDate: string; status: string }; }

/** Money and counts for the dashboard and notifications, aggregated in the database rather than by loading every invoice. */
export interface FinanceSummary {
  unpaid: { count: number; total: number };
  drafts: { count: number; total: number; latestAt?: string };
  payrollReview: { count: number; payPeriodId?: string; paymentDate?: string; latestAt?: string };
}
/** Head-count by status plus the most recent people still onboarding (newest first, at most 3). */
export interface WorkforceSummary { total: number; active: number; onboarding: number; recentOnboarding: Array<{ id: string; name: string; createdAt: string }>; }

export type NotificationKind = "roster" | "finance" | "workforce" | "bots" | "incidents" | "homes" | "leads" | "tasks" | "budgets" | "documents";
export type NotificationSeverity = "info" | "warning" | "urgent";
export interface AppNotification {
  /** Fingerprint of the underlying facts: changes (and so becomes unread again) when the facts change. */
  id: string; kind: NotificationKind; severity: NotificationSeverity; title: string; detail: string;
  page: "dashboard" | "roster" | "finance" | "people" | "notes" | "shifts" | "bots" | "incidents" | "homes" | "leads" | "settings" | "budgets" | "documents"; at: string; read: boolean;
}
