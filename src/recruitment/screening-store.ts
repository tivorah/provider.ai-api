/** Where job criteria, applicants' answers and assessments are kept (see scoring.ts for what they mean). */
import type { FastifyInstance } from "fastify";
import { createDatabaseClient } from "../db/connection.js";
import { MemoryRepository } from "../repositories/index.js";
import type { Assessment, Criterion, ScreeningAnswer, ScreeningQuestion } from "./scoring.js";

export interface Screening { criteria: Criterion[]; questions: ScreeningQuestion[]; version: string; updatedAt?: string }
export interface StoredAssessment extends Assessment { candidateId: string; jobId?: string }

export interface ApplicantFacts { jobId?: string; notes?: string; job?: { title: string; description: string; location: string; employmentType: string } }

export interface ScreeningStore {
  close(): Promise<void>;
  /** The applicant's job and message, for assessing them. Undefined when the candidate is not in this organisation. */
  applicant(organisationId: string, candidateId: string): Promise<ApplicantFacts | undefined>;
  /** Candidates on a job (ids only), for assessing everyone after criteria change. */
  candidatesForJob(organisationId: string, jobId: string): Promise<string[]>;
  ready(): Promise<boolean>;
  screening(organisationId: string, jobId: string): Promise<Screening>;
  saveScreening(organisationId: string, jobId: string, screening: Screening, actorId?: string): Promise<void>;
  /** Questions for jobs shown publicly (no organisation check: the caller already found the job is public). */
  publicQuestions(jobIds: string[]): Promise<Record<string, ScreeningQuestion[]>>;
  answers(organisationId: string, candidateId: string): Promise<ScreeningAnswer[]>;
  saveAnswers(organisationId: string, candidateId: string, answers: ScreeningAnswer[]): Promise<void>;
  assessment(organisationId: string, candidateId: string): Promise<StoredAssessment | undefined>;
  /** Saves the assessment and puts its score on the candidate, so the pipeline sorts and shows it. */
  saveAssessment(organisationId: string, candidateId: string, jobId: string | undefined, assessment: Assessment): Promise<void>;
  assessmentsForJob(organisationId: string, jobId: string): Promise<StoredAssessment[]>;
}

const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");
const empty: Screening = { criteria: [], questions: [], version: "" };

export function createPostgresScreeningStore(databaseUrl: string): ScreeningStore {
  const sql = createDatabaseClient(databaseUrl, 1);
  const assessment = (row: Record<string, unknown>): StoredAssessment => ({
    candidateId: String(row.candidate_id), jobId: row.job_id ? String(row.job_id) : undefined, score: Number(row.score), recommendation: row.recommendation as Assessment["recommendation"],
    summary: String(row.summary ?? ""), highlights: row.highlights as string[], concerns: row.concerns as string[], interviewQuestions: row.interview_questions as string[],
    findings: row.findings as Assessment["findings"], source: row.source as Assessment["source"], model: (row.model as string) ?? undefined, criteriaVersion: String(row.criteria_version ?? ""),
    assessedAt: new Date(row.assessed_at as string).toISOString(),
  });
  return {
    close: () => sql.end({ timeout: 2 }),
    async applicant(organisationId, candidateId) {
      const [row] = await sql`select c.job_id, c.notes, j.title, j.description, j.location, j.employment_type from candidates c left join jobs j on j.id = c.job_id and j.organisation_id = c.organisation_id
        where c.organisation_id = ${organisationId} and c.id = ${candidateId}`;
      if (!row) return undefined;
      return { jobId: row.job_id ? String(row.job_id) : undefined, notes: (row.notes as string) ?? undefined, job: row.title ? { title: String(row.title), description: String(row.description), location: String(row.location), employmentType: String(row.employment_type) } : undefined };
    },
    async candidatesForJob(organisationId, jobId) { return (await sql`select id from candidates where organisation_id = ${organisationId} and job_id = ${jobId} and stage not in ('hired', 'rejected', 'withdrawn') order by created_at desc limit 300`).map((row) => String(row.id)); },
    async ready() { try { await sql`select 1 from candidate_assessments limit 1`; await sql`select screening_answers from candidates limit 1`; return true; } catch (error) { if (missing(error)) return false; throw error; } },
    async screening(organisationId, jobId) {
      const [row] = await sql`select criteria, questions, version, updated_at from job_screening where organisation_id = ${organisationId} and job_id = ${jobId}`;
      return row ? { criteria: row.criteria as Criterion[], questions: row.questions as ScreeningQuestion[], version: String(row.version), updatedAt: new Date(row.updated_at as string).toISOString() } : { ...empty };
    },
    async saveScreening(organisationId, jobId, screening, actorId) {
      await sql`insert into job_screening (job_id, organisation_id, criteria, questions, version, updated_by) values (${jobId}, ${organisationId}, ${sql.json(screening.criteria as never)}, ${sql.json(screening.questions as never)}, ${screening.version}, ${actorId ?? null})
        on conflict (job_id) do update set criteria = excluded.criteria, questions = excluded.questions, version = excluded.version, updated_by = excluded.updated_by, updated_at = now()`;
    },
    async publicQuestions(jobIds) {
      if (!jobIds.length) return {};
      try {
        const rows = await sql`select job_id, questions from job_screening where job_id in ${sql(jobIds)}`;
        return Object.fromEntries(rows.map((row) => [String(row.job_id), row.questions as ScreeningQuestion[]]));
      } catch (error) { if (missing(error)) return {}; throw error; }
    },
    async answers(organisationId, candidateId) { const [row] = await sql`select screening_answers from candidates where organisation_id = ${organisationId} and id = ${candidateId}`; return (row?.screening_answers as ScreeningAnswer[]) ?? []; },
    async saveAnswers(organisationId, candidateId, answers) { await sql`update candidates set screening_answers = ${sql.json(answers as never)} where organisation_id = ${organisationId} and id = ${candidateId}`; },
    async assessment(organisationId, candidateId) { const [row] = await sql`select * from candidate_assessments where organisation_id = ${organisationId} and candidate_id = ${candidateId}`; return row ? assessment(row) : undefined; },
    async saveAssessment(organisationId, candidateId, jobId, value) {
      await sql.begin(async (tx) => {
        await tx`insert into candidate_assessments (candidate_id, organisation_id, job_id, score, recommendation, summary, highlights, concerns, interview_questions, findings, source, model, criteria_version, assessed_at)
          values (${candidateId}, ${organisationId}, ${jobId ?? null}, ${value.score}, ${value.recommendation}, ${value.summary}, ${tx.json(value.highlights as never)}, ${tx.json(value.concerns as never)}, ${tx.json(value.interviewQuestions as never)}, ${tx.json(value.findings as never)}, ${value.source}, ${value.model ?? null}, ${value.criteriaVersion}, ${value.assessedAt})
          on conflict (candidate_id) do update set job_id = excluded.job_id, score = excluded.score, recommendation = excluded.recommendation, summary = excluded.summary, highlights = excluded.highlights, concerns = excluded.concerns,
            interview_questions = excluded.interview_questions, findings = excluded.findings, source = excluded.source, model = excluded.model, criteria_version = excluded.criteria_version, assessed_at = excluded.assessed_at`;
        await tx`update candidates set score = ${value.score}, updated_at = now() where organisation_id = ${organisationId} and id = ${candidateId}`;
      });
    },
    async assessmentsForJob(organisationId, jobId) { return (await sql`select * from candidate_assessments where organisation_id = ${organisationId} and job_id = ${jobId}`).map(assessment); },
  };
}

export function createMemoryScreeningStore(repository: MemoryRepository): ScreeningStore {
  const screenings = new Map<string, Screening & { organisationId: string }>();
  const answers = new Map<string, ScreeningAnswer[]>();
  const assessments = new Map<string, StoredAssessment & { organisationId: string }>();
  const owns = (organisationId: string, candidateId: string) => repository.candidates.some((item) => item.organisationId === organisationId && item.id === candidateId);
  return {
    async close() {},
    async applicant(organisationId, candidateId) {
      const candidate = repository.candidates.find((item) => item.organisationId === organisationId && item.id === candidateId);
      if (!candidate) return undefined;
      const job = repository.jobs.find((item) => item.id === candidate.jobId && item.organisationId === organisationId);
      return { jobId: candidate.jobId, notes: candidate.notes, job: job ? { title: job.title, description: job.description, location: job.location, employmentType: job.employmentType } : undefined };
    },
    async candidatesForJob(organisationId, jobId) { return repository.candidates.filter((item) => item.organisationId === organisationId && item.jobId === jobId && !["hired", "rejected", "withdrawn"].includes(item.stage)).map((item) => item.id); },
    async ready() { return true; },
    async screening(organisationId, jobId) { const found = screenings.get(jobId); return found && found.organisationId === organisationId ? { criteria: found.criteria, questions: found.questions, version: found.version, updatedAt: found.updatedAt } : { ...empty }; },
    async saveScreening(organisationId, jobId, screening) { screenings.set(jobId, { ...screening, organisationId, updatedAt: new Date().toISOString() }); },
    async publicQuestions(jobIds) { return Object.fromEntries(jobIds.flatMap((id) => (screenings.has(id) ? [[id, screenings.get(id)!.questions]] : []))); },
    async answers(organisationId, candidateId) { return owns(organisationId, candidateId) ? answers.get(candidateId) ?? [] : []; },
    async saveAnswers(organisationId, candidateId, list) { if (owns(organisationId, candidateId)) answers.set(candidateId, list); },
    async assessment(organisationId, candidateId) { const found = assessments.get(candidateId); if (!found || found.organisationId !== organisationId) return undefined; const { organisationId: _organisationId, ...rest } = found; return rest; },
    async saveAssessment(organisationId, candidateId, jobId, value) {
      const candidate = repository.candidates.find((item) => item.organisationId === organisationId && item.id === candidateId);
      if (!candidate) return;
      assessments.set(candidateId, { ...value, candidateId, jobId, organisationId });
      candidate.score = value.score;
    },
    async assessmentsForJob(organisationId, jobId) { return [...assessments.values()].filter((item) => item.organisationId === organisationId && item.jobId === jobId).map(({ organisationId: _organisationId, ...rest }) => rest); },
  };
}

const stores = new WeakMap<object, ScreeningStore>();
export function screeningStoreFor(app: FastifyInstance): ScreeningStore {
  const key = app.repository as object;
  let store = stores.get(key);
  if (!store) {
    store = app.repository instanceof MemoryRepository || !process.env.DATABASE_URL ? createMemoryScreeningStore(app.repository as MemoryRepository) : createPostgresScreeningStore(process.env.DATABASE_URL);
    stores.set(key, store);
    app.addHook("onClose", async () => { await store!.close(); });
  }
  return store;
}
