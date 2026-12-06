import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { candidateStages, roles } from "../domain.js";
import { can, requirePermission } from "../auth/permissions.js";
import { pageQuery, pageSchema } from "../http/pagination.js";
import { attachmentDisposition } from "../participants/documents.js";
import { applyLevels, defaultApplySettings } from "../repositories/repository.js";
import { assessCandidate, assessMany } from "../recruitment/assess.js";
import { aiScoringAvailable, criteriaVersion, suggestScreening, type Criterion, type ScreeningQuestion } from "../recruitment/scoring.js";
import { screeningStoreFor } from "../recruitment/screening-store.js";
import { usageFor } from "../ai-usage/shared.js";

const requireRecruitmentRead = requirePermission("recruitment", "read");
const requireRecruitmentAccess = requirePermission("recruitment", "manage");
const requireWorkforceRead = requirePermission("workforce", "read");

const jobFields = { title: z.string().trim().min(2).max(120), location: z.string().trim().min(2).max(160), employmentType: z.string().trim().min(2).max(40), description: z.string().trim().min(10).max(10_000) };
const channels = z.array(z.string().trim().min(2).max(80)).max(12);
/** What applicants are asked for: each of resume and cover letter is required, optional or not asked. */
const apply = z.object({ resume: z.enum(applyLevels), coverLetter: z.enum(applyLevels) }).strict();

const criterionInput = z.object({ id: z.string().uuid().optional(), label: z.string().trim().min(3).max(160), kind: z.enum(["must", "nice"]) }).strict();
const questionInput = z.object({
  id: z.string().uuid().optional(), prompt: z.string().trim().min(5).max(240), kind: z.enum(["yes_no", "text"]), required: z.boolean().default(false),
  knockout: z.enum(["yes", "no"]).nullable().optional(), criterionId: z.string().uuid().nullable().optional(),
}).strict();
const DAY_MS = 86_400_000;

export const recruitmentRoutes: FastifyPluginAsync = async (app) => {
  const screening = screeningStoreFor(app);
  const screeningReady = () => screening.ready().catch(() => false);
  const notReady = { error: { code: "FEATURE_UNAVAILABLE", message: "Scoring needs the latest database update. Ask your administrator to apply it." } };
  const jobIn = async (organisationId: string, jobId: string) => (await app.repository.listJobs(organisationId)).find((job) => job.id === jobId);
  app.addHook("preHandler", app.requireAuth);

  // Job ads and candidates (names, emails, phone numbers, notes) are recruitment data: workforce access alone does not open them.
  app.get("/jobs", { preHandler: requireRecruitmentRead }, async (request, reply) => {
    const page = pageSchema.safeParse(request.query);
    if (!page.success) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: "Check the paging values" } });
    const jobs = await app.repository.listJobs(request.principal!.organisation.id, page.data);
    const settings = await app.repository.getJobApplySettings(jobs.map((job) => job.id));
    return { data: jobs.map((job) => ({ ...job, apply: settings[job.id] ?? defaultApplySettings })) };
  });
  app.post("/jobs", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const parsed = z.object({ ...jobFields, status: z.enum(["draft", "open"]).default("draft"), channels: channels.default([]), apply: apply.optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the job details", fields: parsed.error.flatten().fieldErrors } });
    const { apply: applySettings, ...input } = parsed.data;
    const job = await app.repository.createJob(request.principal!.organisation.id, request.principal!.id, input);
    if (applySettings) await app.repository.setJobApplySettings(request.principal!.organisation.id, job.id, applySettings);
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "job.created", entityType: "job", entityId: job.id, requestId: request.id, ipAddress: request.ip });
    return reply.code(201).send({ data: { ...job, apply: applySettings ?? defaultApplySettings } });
  });
  app.patch("/jobs/:jobId", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const params = z.object({ jobId: z.string().uuid() }).safeParse(request.params);
    const body = z.object({ ...jobFields, status: z.enum(["draft", "open", "paused", "closed"]), channels: channels.optional(), apply: apply.optional() }).safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the job details" } });
    const { apply: applySettings, ...changes } = body.data;
    const job = await app.repository.updateJob(request.principal!.organisation.id, params.data.jobId, changes);
    if (!job) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Job not found" } });
    if (applySettings) await app.repository.setJobApplySettings(request.principal!.organisation.id, job.id, applySettings);
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "job.updated", entityType: "job", entityId: job.id, requestId: request.id, ipAddress: request.ip, metadata: { status: job.status } });
    const settings = applySettings ?? (await app.repository.getJobApplySettings([job.id]))[job.id] ?? defaultApplySettings;
    return { data: { ...job, apply: settings } };
  });

  // What a candidate sent with their application. Recruitment access only; files are only ever handed back as downloads.
  app.get("/candidates/:candidateId/documents", { preHandler: requireRecruitmentRead }, async (request, reply) => {
    const params = z.object({ candidateId: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Candidate not found" } });
    return { data: await app.repository.listCandidateDocuments(request.principal!.organisation.id, params.data.candidateId) };
  });
  app.get("/candidates/:candidateId/documents/:documentId", { preHandler: requireRecruitmentRead }, async (request, reply) => {
    const params = z.object({ candidateId: z.string().uuid(), documentId: z.string().uuid() }).safeParse(request.params);
    const found = params.success ? await app.repository.getCandidateDocument(request.principal!.organisation.id, params.data.candidateId, params.data.documentId) : undefined;
    if (!found) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Document not found" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "candidate.document_downloaded", entityType: "candidate", entityId: found.document.candidateId, requestId: request.id, ipAddress: request.ip, metadata: { documentId: found.document.id, kind: found.document.kind } });
    return reply.header("content-type", found.document.contentType).header("content-disposition", attachmentDisposition(found.document.fileName)).header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'; sandbox").send(found.content);
  });

  app.get("/candidates", { preHandler: requireRecruitmentRead }, async (request, reply) => {
    const parsed = z.object({ stage: z.enum(candidateStages).optional(), ...pageQuery }).safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: "Invalid candidate filter" } });
    return { data: await app.repository.listCandidates(request.principal!.organisation.id, parsed.data.stage, parsed.data) };
  });
  app.post("/candidates", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const parsed = z.object({ jobId: z.string().uuid().optional(), firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80), email: z.string().trim().toLowerCase().email().max(254), phone: z.string().trim().max(30).optional(), location: z.string().trim().min(2).max(160), score: z.number().int().min(0).max(100).default(0), source: z.string().trim().min(2).max(80).default("direct"), notes: z.string().trim().max(5000).optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the candidate details", fields: parsed.error.flatten().fieldErrors } });
    const candidate = await app.repository.createCandidate(request.principal!.organisation.id, parsed.data);
    if (!candidate) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Job was not found in this workspace" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "candidate.created", entityType: "candidate", entityId: candidate.id, requestId: request.id, ipAddress: request.ip });
    return reply.code(201).send({ data: candidate });
  });
  app.patch("/candidates/:candidateId/stage", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const params = z.object({ candidateId: z.string().uuid() }).safeParse(request.params);
    const body = z.object({ stage: z.enum(candidateStages) }).safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Invalid candidate update" } });
    const candidate = await app.repository.moveCandidate(request.principal!.organisation.id, params.data.candidateId, body.data.stage);
    if (!candidate) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Candidate not found" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "candidate.stage_changed", entityType: "candidate", entityId: candidate.id, requestId: request.id, ipAddress: request.ip, metadata: { stage: body.data.stage } });
    return { data: candidate };
  });
  app.post("/candidates/:candidateId/convert", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const params = z.object({ candidateId: z.string().uuid() }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Invalid candidate" } });
    const result = await app.repository.convertCandidate(request.principal!.organisation.id, params.data.candidateId, request.principal!.id);
    if (!result) return reply.code(409).send({ error: { code: "CONVERSION_UNAVAILABLE", message: "Candidate was not found or has already been hired" } });
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "candidate.converted", entityType: "employee", entityId: result.employee.id, requestId: request.id, ipAddress: request.ip, metadata: { candidateId: result.candidate.id } });
    return reply.code(201).send({ data: result });
  });

  // ── What a job looks for, and how each applicant measures up (see recruitment/scoring.ts) ──────────────
  const jobParam = z.object({ jobId: z.string().uuid() });
  const candidateParam = z.object({ candidateId: z.string().uuid() });

  app.get("/jobs/:jobId/screening", { preHandler: requireRecruitmentRead }, async (request, reply) => {
    const params = jobParam.safeParse(request.params);
    if (!params.success || !(await jobIn(request.principal!.organisation.id, params.data.jobId))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Job not found" } });
    if (!(await screeningReady())) return reply.code(503).send(notReady);
    return { data: { ...(await screening.screening(request.principal!.organisation.id, params.data.jobId)), aiAvailable: aiScoringAvailable() } };
  });

  app.put("/jobs/:jobId/screening", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const params = jobParam.safeParse(request.params);
    const body = z.object({ criteria: z.array(criterionInput).max(15), questions: z.array(questionInput).max(12), rescore: z.boolean().default(true) }).strict().safeParse(request.body);
    if (!params.success) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Job not found" } });
    if (!body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the criteria and questions", fields: body.error.flatten().fieldErrors } });
    const organisationId = request.principal!.organisation.id;
    if (!(await jobIn(organisationId, params.data.jobId))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Job not found" } });
    if (!(await screeningReady())) return reply.code(503).send(notReady);
    const criteria: Criterion[] = body.data.criteria.map((item) => ({ id: item.id ?? randomUUID(), label: item.label, kind: item.kind }));
    const questions: ScreeningQuestion[] = body.data.questions.map((item) => {
      const linked = item.criterionId ? criteria.find((criterion) => criterion.id === item.criterionId) : undefined;
      // A knock-out only makes sense on a yes/no question that settles a must-have.
      const knockout = item.kind === "yes_no" && item.knockout && linked?.kind === "must" ? item.knockout : undefined;
      return { id: item.id ?? randomUUID(), prompt: item.prompt, kind: item.kind, required: item.required || Boolean(knockout), knockout, criterionId: linked?.id };
    });
    const version = criteriaVersion(criteria, questions);
    await screening.saveScreening(organisationId, params.data.jobId, { criteria, questions, version }, request.principal!.id);
    await app.repository.appendAudit({ organisationId, actorUserId: request.principal!.id, action: "job.screening_updated", entityType: "job", entityId: params.data.jobId, requestId: request.id, ipAddress: request.ip, metadata: { criteria: criteria.length, questions: questions.length } });
    // Everyone on the job is reassessed against the new criteria, in the background.
    let queued = 0;
    if (body.data.rescore && criteria.length) {
      const ids = await screening.candidatesForJob(organisationId, params.data.jobId);
      queued = ids.length;
      void assessMany(app, organisationId, ids).catch(() => undefined);
    }
    return { data: { criteria, questions, version, aiAvailable: aiScoringAvailable(), queued } };
  });

  app.post("/jobs/:jobId/screening/suggest", { preHandler: requireRecruitmentAccess, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = jobParam.safeParse(request.params);
    const job = params.success ? await jobIn(request.principal!.organisation.id, params.data.jobId) : undefined;
    if (!job) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Job not found" } });
    // A suggestion only: nothing is saved until the recruiter saves it.
    return { data: await usageFor(app).run({ organisationId: request.principal!.organisation.id, feature: "recruitment", userId: request.principal!.id }, () => suggestScreening(job, app.log)) };
  });

  app.post("/jobs/:jobId/assess", { preHandler: requireRecruitmentAccess, config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = jobParam.safeParse(request.params);
    const organisationId = request.principal!.organisation.id;
    if (!params.success || !(await jobIn(organisationId, params.data.jobId))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Job not found" } });
    if (!(await screeningReady())) return reply.code(503).send(notReady);
    if (!(await screening.screening(organisationId, params.data.jobId)).criteria.length) return reply.code(409).send({ error: { code: "NO_CRITERIA", message: "Add what this job looks for first, then applicants can be scored against it." } });
    const ids = await screening.candidatesForJob(organisationId, params.data.jobId);
    void assessMany(app, organisationId, ids).catch(() => undefined);
    return reply.code(202).send({ data: { queued: ids.length } });
  });

  app.get("/candidates/:candidateId/assessment", { preHandler: requireRecruitmentRead }, async (request, reply) => {
    const params = candidateParam.safeParse(request.params);
    const organisationId = request.principal!.organisation.id;
    if (!params.success) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Candidate not found" } });
    if (!(await screeningReady())) return reply.code(503).send(notReady);
    const facts = await screening.applicant(organisationId, params.data.candidateId);
    if (!facts) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Candidate not found" } });
    const current = facts.jobId ? await screening.screening(organisationId, facts.jobId) : undefined;
    const assessment = await screening.assessment(organisationId, params.data.candidateId);
    const answers = await screening.answers(organisationId, params.data.candidateId);
    return { data: {
      assessment, stale: Boolean(assessment && current && assessment.criteriaVersion !== current.version),
      hasCriteria: Boolean(current?.criteria.length), aiAvailable: aiScoringAvailable(),
      answers: (current?.questions ?? []).map((question) => ({ questionId: question.id, prompt: question.prompt, kind: question.kind, knockout: question.knockout, answer: answers.find((answer) => answer.questionId === question.id)?.answer ?? "" })),
    } };
  });

  app.post("/candidates/:candidateId/assess", { preHandler: requireRecruitmentAccess, config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = candidateParam.safeParse(request.params);
    const organisationId = request.principal!.organisation.id;
    if (!params.success) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Candidate not found" } });
    if (!(await screeningReady())) return reply.code(503).send(notReady);
    const facts = await screening.applicant(organisationId, params.data.candidateId);
    if (!facts) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Candidate not found" } });
    if (!facts.jobId) return reply.code(409).send({ error: { code: "NO_JOB", message: "This person isn’t applying for a job, so there is nothing to score them against." } });
    const assessment = await assessCandidate(app, organisationId, params.data.candidateId);
    if (!assessment) return reply.code(409).send({ error: { code: "NO_CRITERIA", message: "Add what this job looks for first, then applicants can be scored against it." } });
    await app.repository.appendAudit({ organisationId, actorUserId: request.principal!.id, action: "candidate.assessed", entityType: "candidate", entityId: params.data.candidateId, requestId: request.id, ipAddress: request.ip, metadata: { score: assessment.score, source: assessment.source } });
    return { data: assessment };
  });

  /** Everything about one job's recruitment at a glance: pipeline, flow of applications, sources, scores and criteria. */
  app.get("/jobs/:jobId/analysis", { preHandler: requireRecruitmentRead }, async (request, reply) => {
    const params = jobParam.safeParse(request.params);
    const organisationId = request.principal!.organisation.id;
    const job = params.success ? await jobIn(organisationId, params.data.jobId) : undefined;
    if (!job) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Job not found" } });
    const ready = await screeningReady();
    const applicants = (await app.repository.listCandidates(organisationId)).filter((candidate) => candidate.jobId === job.id);
    const current = ready ? await screening.screening(organisationId, job.id) : { criteria: [], questions: [], version: "" };
    const assessments = ready ? await screening.assessmentsForJob(organisationId, job.id) : [];
    const byCandidate = new Map(assessments.map((item) => [item.candidateId, item]));
    const scored = applicants.filter((candidate) => byCandidate.has(candidate.id));
    const now = Date.now();
    const daily = Array.from({ length: 30 }, (_, index) => {
      const date = new Date(now - (29 - index) * DAY_MS).toISOString().slice(0, 10);
      return { date, count: applicants.filter((candidate) => candidate.createdAt.slice(0, 10) === date).length };
    });
    const sourceTotals = new Map<string, { count: number; scoreSum: number; scored: number; hired: number }>();
    for (const candidate of applicants) {
      const entry = sourceTotals.get(candidate.source) ?? { count: 0, scoreSum: 0, scored: 0, hired: 0 };
      entry.count += 1;
      const assessment = byCandidate.get(candidate.id);
      if (assessment) { entry.scored += 1; entry.scoreSum += assessment.score; }
      if (candidate.stage === "hired") entry.hired += 1;
      sourceTotals.set(candidate.source, entry);
    }
    const scores = scored.map((candidate) => byCandidate.get(candidate.id)!.score);
    const recommendation = (value: string) => scored.filter((candidate) => byCandidate.get(candidate.id)!.recommendation === value).length;
    return { data: {
      job: { id: job.id, title: job.title, location: job.location, employmentType: job.employmentType, status: job.status, createdAt: job.createdAt },
      daysOpen: Math.max(0, Math.floor((now - Date.parse(job.createdAt)) / DAY_MS)),
      totals: { applicants: applicants.length, active: applicants.filter((candidate) => !["hired", "rejected", "withdrawn"].includes(candidate.stage)).length, hired: applicants.filter((candidate) => candidate.stage === "hired").length, archived: applicants.filter((candidate) => ["rejected", "withdrawn"].includes(candidate.stage)).length, lastSevenDays: daily.slice(-7).reduce((sum, day) => sum + day.count, 0) },
      funnel: candidateStages.map((stage) => ({ stage, count: applicants.filter((candidate) => candidate.stage === stage).length })),
      daily,
      sources: [...sourceTotals.entries()].map(([source, entry]) => ({ source, count: entry.count, hired: entry.hired, averageScore: entry.scored ? Math.round(entry.scoreSum / entry.scored) : undefined })).sort((a, b) => b.count - a.count),
      scores: {
        assessed: scored.length, unassessed: applicants.length - scored.length,
        stale: assessments.filter((item) => item.criteriaVersion !== current.version).length,
        average: scores.length ? Math.round(scores.reduce((sum, value) => sum + value, 0) / scores.length) : undefined,
        buckets: [[0, 39], [40, 59], [60, 79], [80, 100]].map(([from, to]) => ({ from, to, count: scores.filter((value) => value >= from! && value <= to!).length })),
        recommendations: { strong: recommendation("strong"), possible: recommendation("possible"), unlikely: recommendation("unlikely"), notEnoughInformation: recommendation("not_enough_information") },
      },
      criteria: current.criteria.map((criterion) => {
        const verdicts = assessments.filter((item) => item.criteriaVersion === current.version).map((item) => item.findings.find((finding) => finding.criterionId === criterion.id)?.verdict ?? "unknown");
        return { id: criterion.id, label: criterion.label, kind: criterion.kind, met: verdicts.filter((value) => value === "met").length, partly: verdicts.filter((value) => value === "partly").length, notMet: verdicts.filter((value) => value === "not_met").length, unknown: verdicts.filter((value) => value === "unknown").length };
      }),
      ranked: scored.map((candidate) => {
        const assessment = byCandidate.get(candidate.id)!;
        return { candidateId: candidate.id, name: `${candidate.firstName} ${candidate.lastName}`, stage: candidate.stage, source: candidate.source, appliedAt: candidate.createdAt, score: assessment.score, recommendation: assessment.recommendation, summary: assessment.summary, stale: assessment.criteriaVersion !== current.version,
          met: assessment.findings.filter((finding) => finding.verdict === "met").length, total: assessment.findings.length };
      }).sort((a, b) => b.score - a.score).slice(0, 50),
      hasCriteria: current.criteria.length > 0,
      aiAvailable: aiScoringAvailable(),
    } };
  });

  // The staff directory (names, emails, phone numbers) needs workforce access; support workers do not have it.
  app.get("/employees", { preHandler: requireWorkforceRead }, async (request, reply) => {
    const page = pageSchema.safeParse(request.query);
    if (!page.success) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: "Check the paging values" } });
    return { data: await app.repository.listEmployees(request.principal!.organisation.id, page.data) };
  });

  // Adds someone to the workforce directly (no candidate). The same people who run recruitment may do it.
  app.post("/employees", { preHandler: requireRecruitmentAccess }, async (request, reply) => {
    const parsed = z.object({
      firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80),
      email: z.string().trim().toLowerCase().email().max(254), phone: z.string().trim().max(40).optional().transform((value) => value || undefined),
      jobTitle: z.string().trim().min(1).max(120), employmentType: z.string().trim().min(1).max(60),
      status: z.enum(["onboarding", "active"]).default("onboarding"),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the person's details", fields: parsed.error.flatten().fieldErrors } });
    const principal = request.principal!;
    const employee = await app.repository.createEmployee(principal.organisation.id, parsed.data);
    if (!employee) return reply.code(409).send({ error: { code: "EMPLOYEE_EXISTS", message: "Someone with this email address is already on your team", fields: { email: ["This email address is already on file"] } } });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "employee.created", entityType: "employee", entityId: employee.id, requestId: request.id, ipAddress: request.ip, metadata: { status: employee.status } });
    return reply.code(201).send({ data: employee });
  });

  app.post("/invitations", { preHandler: requireRecruitmentAccess, config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    const parsed = z.object({ email: z.string().trim().toLowerCase().email().max(254), role: z.enum(roles).refine((role) => role !== "owner", "Owner cannot be assigned by invitation") }).strict().safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the invitation details" } });
    // Recruiters may invite support workers. Any role with office access can only be granted by an organisation owner or administrator,
    // otherwise an HR manager could invite themselves a second account with administrator rights.
    if (parsed.data.role !== "support_worker" && !can(request.principal!, "organisation", "admin")) return reply.code(403).send({ error: { code: "ADMIN_REQUIRED", message: "Only an organisation owner or administrator can invite this role" } });
    const token = randomBytes(32).toString("base64url");
    const invitation = await app.repository.createInvitation(request.principal!.organisation.id, request.principal!.id, parsed.data.email, parsed.data.role, createHash("sha256").update(token).digest("hex"), new Date(Date.now() + 7 * 86400000));
    await app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action: "invitation.created", entityType: "invitation", entityId: invitation.id, requestId: request.id, ipAddress: request.ip, metadata: { role: parsed.data.role } });
    return reply.code(201).send({ data: { ...invitation, token: process.env.NODE_ENV === "production" ? undefined : token } });
  });
};
