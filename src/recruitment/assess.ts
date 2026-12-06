/** Assess one applicant against their job's criteria, and save the result. Shared by the careers form and the recruiter's buttons. */
import type { FastifyInstance } from "fastify";
import { assessApplication, type ApplicationDocument } from "./scoring.js";
import { screeningStoreFor, type StoredAssessment } from "./screening-store.js";
import { usageFor } from "../ai-usage/shared.js";

export async function assessCandidate(app: FastifyInstance, organisationId: string, candidateId: string): Promise<StoredAssessment | undefined> {
  const store = screeningStoreFor(app);
  if (!(await store.ready().catch(() => false))) return undefined;
  const facts = await store.applicant(organisationId, candidateId);
  if (!facts?.jobId || !facts.job) return undefined;
  const screening = await store.screening(organisationId, facts.jobId);
  if (!screening.criteria.length) return undefined;
  const documents: ApplicationDocument[] = [];
  for (const document of await app.repository.listCandidateDocuments(organisationId, candidateId)) {
    if (documents.some((item) => item.kind === document.kind)) continue;
    const found = await app.repository.getCandidateDocument(organisationId, candidateId, document.id);
    if (found) documents.push({ kind: document.kind, fileName: document.fileName, contentType: document.contentType, content: found.content });
  }
  const answers = await store.answers(organisationId, candidateId);
  // Counted against the business's AI credits; with them paused or used up, the rules score the applicant instead.
  const assessment = await usageFor(app).run({ organisationId, feature: "recruitment" }, () => assessApplication({ job: facts.job!, criteria: screening.criteria, questions: screening.questions, answers, documents, notes: facts.notes }, app.log));
  await store.saveAssessment(organisationId, candidateId, facts.jobId, assessment);
  return { ...assessment, candidateId, jobId: facts.jobId };
}

/** Assess several applicants, a few at a time so a big job does not flood the AI service. */
export async function assessMany(app: FastifyInstance, organisationId: string, candidateIds: string[], parallel = 3) {
  let done = 0;
  const queue = [...candidateIds];
  await Promise.all(Array.from({ length: Math.min(parallel, queue.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      try { if (await assessCandidate(app, organisationId, next)) done += 1; } catch (error) { app.log.warn({ candidateId: next, reason: error instanceof Error ? error.message.slice(0, 160) : "unknown" }, "Could not assess an applicant"); }
    }
  }));
  return done;
}
