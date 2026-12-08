import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { engineFor } from "../bots/engine.js";
import multipart from "@fastify/multipart";
import { resolveDocumentType, sanitiseFileName } from "../participants/documents.js";
import { defaultApplySettings, jobStates, jobWorkTypes, jobWorkTypeWord, type ApplySettings, type CandidateDocumentKind, type PublicJobListing } from "../repositories/repository.js";
import type { Job } from "../domain.js";
import { assessCandidate } from "../recruitment/assess.js";
import type { ScreeningAnswer, ScreeningQuestion } from "../recruitment/scoring.js";
import { screeningStoreFor } from "../recruitment/screening-store.js";

/**
 * Public careers pages: no sign-in. Only open roles that are advertised on the
 * business's "Careers page" channel are exposed, with nothing but the role itself
 * and the organisation's name. Applications land in the recruitment pipeline.
 */
/** The business's own careers page. Roles saved before the rename carry "Provider careers page", so both count. */
export const CAREERS_CHANNELS = ["careers page", "provider careers page"];
/** The shared board where every business can list roles; a business opts a role in by ticking this channel. Roles saved under the platform's earlier names (Provider.ai, then SupraCare) carry those channel names, so all three count. */
export const BOARD_CHANNELS = ["vivaworkbench job board", "supracare job board", "provider.ai job board"];
/** Roles listed on Indeed through VivaWorkbench's feed. Indeed sends applicants to the role on the careers page. */
export const INDEED_CHANNELS = ["indeed"];
const slug = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,62}$/);
const application = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  email: z.string().trim().toLowerCase().email().max(254),
  phone: z.string().trim().max(40).optional(),
  location: z.string().trim().min(2).max(120),
  message: z.string().trim().max(1500).optional(),
  /** A cover letter typed into the form (it can be attached as a file instead). */
  coverLetter: z.string().trim().max(5000).optional(),
  /** Answers to the job's own questions: an array, or the same as JSON text from a multipart form. */
  answers: z.union([z.string().max(12_000), z.array(z.object({ questionId: z.string().uuid(), answer: z.string().trim().max(800) }).strict()).max(12)]).optional(),
  // Honeypot: real people never see or fill this field.
  website: z.string().max(0).optional(),
}).strict();

// A role with no channels recorded predates channel selection and is treated as advertised everywhere.
const advertisedOn = (job: Job, ...names: string[]) => job.status === "open" && (!job.channels?.length || job.channels.some((channel) => names.includes(channel.trim().toLowerCase())));
const onCareersPage = (job: Job) => advertisedOn(job, ...CAREERS_CHANNELS);
// A candidate may apply from the organisation's own page or from the shared board.
const acceptsApplications = (job: Job) => advertisedOn(job, ...CAREERS_CHANNELS, ...BOARD_CHANNELS, ...INDEED_CHANNELS);
/** Only listed on Indeed (so not on the careers page itself): shown when an applicant follows a link to that one role. */
const indeedOnly = (job: Job) => job.status === "open" && Boolean(job.channels?.some((channel) => INDEED_CHANNELS.includes(channel.trim().toLowerCase())));
/** What an applicant sees of a question: never which answer is required or what it is checked against. */
const publicQuestion = (question: ScreeningQuestion) => ({ id: question.id, prompt: question.prompt, kind: question.kind, required: question.required });
const publicJob = (job: Job, apply: ApplySettings = defaultApplySettings, questions: ScreeningQuestion[] = []) => ({ id: job.id, title: job.title, location: job.location, employmentType: job.employmentType, description: job.description, postedAt: job.createdAt, apply, questions: questions.map(publicQuestion) });

/** Files an applicant may attach: a resume and a cover letter, as PDF, Word or plain text, up to 5 MB each. */
const MAX_APPLICATION_FILE_BYTES = 5 * 1024 * 1024;
const applicationFileTypes = ["pdf", "doc", "docx", "txt"];
type Attachment = { kind: CandidateDocumentKind; fileName: string; contentType: string; content: Buffer };

export const careersRoutes: FastifyPluginAsync = async (app) => {
  // Applications may carry files. The limits apply while the upload streams in, so nothing larger is ever held in memory.
  const screening = screeningStoreFor(app);
  const questionsFor = (jobIds: string[]) => screening.publicQuestions(jobIds).catch(() => ({} as Record<string, ScreeningQuestion[]>));
  await app.register(multipart, { limits: { fileSize: MAX_APPLICATION_FILE_BYTES, files: 2, fields: 12, fieldSize: 12_000, fieldNameSize: 40, parts: 16, headerPairs: 40 } });

  app.get("/public/careers/:slug", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.object({ slug }).safeParse(request.params);
    const organisation = params.success ? await app.repository.getOrganisationBySlug(params.data.slug) : undefined;
    if (!organisation) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "This careers page does not exist" } });
    const linked = z.object({ job: z.string().uuid().optional() }).safeParse(request.query);
    const linkedJob = linked.success ? linked.data.job : undefined;
    const jobs = (await app.repository.listJobs(organisation.id)).filter((job) => onCareersPage(job) || (job.id === linkedJob && indeedOnly(job)));
    // Role listings are public by design; allow short caching.
    reply.header("cache-control", "public, max-age=60");
    const settings = await app.repository.getJobApplySettings(jobs.map((job) => job.id));
    const questions = await questionsFor(jobs.map((job) => job.id));
    return { data: { organisation: { name: organisation.name, slug: organisation.slug }, jobs: jobs.map((job) => publicJob(job, settings[job.id], questions[job.id])) } };
  });

  const boardJob = (job: PublicJobListing) => ({ id: job.id, title: job.title, location: job.location, employmentType: job.employmentType, description: job.description, postedAt: job.createdAt, organisation: { name: job.organisationName, slug: job.organisationSlug } });
  const boardFilters = z.object({
    search: z.string().trim().max(120).optional(),
    state: z.enum(jobStates).optional(),
    type: z.enum(jobWorkTypes).optional(),
    organisation: slug.optional(),
    postedWithin: z.coerce.number().int().min(1).max(90).optional(),
    sort: z.enum(["newest", "oldest", "title"]).default("newest"),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    offset: z.coerce.number().int().min(0).max(5000).default(0),
  });

  // Shared job board: open roles from every business that opted in. Search and every filter combine (all must match).
  app.get("/public/jobs", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (request, reply) => {
    const parsed = boardFilters.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: "Check the search, filter and paging values" } });
    const { search, postedWithin, limit, offset, ...filters } = parsed.data;
    // Fetch one extra row to know whether another page exists, without a count query.
    const rows = await app.repository.listPublicJobs(BOARD_CHANNELS, { ...filters, search: search || undefined, postedWithinDays: postedWithin, limit: limit + 1, offset });
    reply.header("cache-control", "public, max-age=60");
    const shown = rows.slice(0, limit);
    const settings = await app.repository.getJobApplySettings(shown.map((job) => job.id));
    const questions = await questionsFor(shown.map((job) => job.id));
    return { data: { jobs: shown.map((job) => ({ ...boardJob(job), apply: settings[job.id] ?? defaultApplySettings, questions: (questions[job.id] ?? []).map(publicQuestion) })), hasMore: rows.length > limit } };
  });

  // What the board can be filtered by right now, with how many open roles sit under each choice.
  app.get("/public/jobs/filters", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (_request, reply) => {
    const rows = await app.repository.listPublicJobs(BOARD_CHANNELS, { limit: 1000, offset: 0 });
    const tally = <Key extends string>(keys: Array<Key | undefined>) => { const counts = new Map<Key, number>(); for (const key of keys) if (key) counts.set(key, (counts.get(key) ?? 0) + 1); return counts; };
    const states = tally(rows.map((job) => jobStates.find((state) => new RegExp(`\\b${state}\\b`, "i").test(job.location))));
    const types = tally(rows.flatMap((job) => jobWorkTypes.filter((type) => job.employmentType.toLowerCase().includes(jobWorkTypeWord[type]))));
    const organisations = new Map<string, { name: string; slug: string; count: number }>();
    for (const job of rows) { const entry = organisations.get(job.organisationSlug) ?? { name: job.organisationName, slug: job.organisationSlug, count: 0 }; entry.count += 1; organisations.set(job.organisationSlug, entry); }
    reply.header("cache-control", "public, max-age=60");
    return { data: {
      total: rows.length,
      states: jobStates.filter((state) => states.has(state)).map((state) => ({ value: state, count: states.get(state)! })),
      types: jobWorkTypes.filter((type) => types.has(type)).map((type) => ({ value: type, count: types.get(type)! })),
      organisations: [...organisations.values()].sort((a, b) => a.name.localeCompare(b.name)),
    } };
  });

  app.post("/public/careers/:slug/jobs/:jobId/apply", { config: { rateLimit: { max: 5, timeWindow: "1 hour" } }, bodyLimit: MAX_APPLICATION_FILE_BYTES * 2 + 64 * 1024 }, async (request, reply) => {
    const params = z.object({ slug, jobId: z.string().uuid() }).safeParse(request.params);
    const organisation = params.success ? await app.repository.getOrganisationBySlug(params.data.slug) : undefined;
    const job = organisation && params.success ? (await app.repository.listJobs(organisation.id)).find((item) => item.id === params.data.jobId && acceptsApplications(item)) : undefined;
    if (!organisation || !job) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "This role is no longer open" } });
    const settings = (await app.repository.getJobApplySettings([job.id]))[job.id] ?? defaultApplySettings;
    const problem = (fields: Record<string, string[]>, message = "Check your details and try again") => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message, fields } });

    // Read the details, and any files, from either a plain JSON body or a multipart form.
    let body: unknown = request.body;
    const attachments: Attachment[] = [];
    if (request.isMultipart()) {
      const fields: Record<string, string> = {};
      try {
        for await (const part of request.parts()) {
          if (part.type !== "file") { if (typeof part.value === "string") fields[part.fieldname] = part.value; continue; }
          const kind = part.fieldname === "resume" ? "resume" : part.fieldname === "coverLetterFile" ? "cover_letter" : undefined;
          const content = await part.toBuffer();
          if (!kind || !content.length || attachments.some((item) => item.kind === kind)) continue;
          const fileName = sanitiseFileName(part.filename ?? "");
          const type = fileName && applicationFileTypes.includes(fileName.split(".").pop()!.toLowerCase()) ? resolveDocumentType(fileName, part.mimetype, content) : undefined;
          if (!fileName || !type?.ok) return problem({ [part.fieldname]: ["Attach a PDF, Word document or text file"] });
          attachments.push({ kind, fileName, contentType: type.contentType, content });
        }
      } catch (error) {
        const code = (error as { code?: string }).code ?? "";
        if (code === "FST_REQ_FILE_TOO_LARGE") return reply.code(413).send({ error: { code: "FILE_TOO_LARGE", message: "Each file can be up to 5 MB" } });
        if (code.startsWith("FST_")) return problem({}, "We could not read that form. Try again.");
        throw error;
      }
      body = fields;
    } else if (JSON.stringify(request.body ?? "").length > 16_384) return reply.code(413).send({ error: { code: "TOO_LARGE", message: "That application is too long" } });

    const parsed = application.safeParse(body);
    if (!parsed.success) return problem(parsed.error.flatten().fieldErrors as Record<string, string[]>);
    const { website: _honeypot, message, coverLetter, answers: rawAnswers, ...details } = parsed.data;
    // The job's own questions: keep only answers to them, and require the required ones.
    const questions = (await questionsFor([job.id]))[job.id] ?? [];
    let answers: ScreeningAnswer[] = [];
    if (typeof rawAnswers === "string" && rawAnswers.trim()) {
      const decoded = z.array(z.object({ questionId: z.string().uuid(), answer: z.string().trim().max(800) }).strict()).max(12).safeParse((() => { try { return JSON.parse(rawAnswers); } catch { return undefined; } })());
      if (!decoded.success) return problem({ answers: ["We could not read your answers. Try again."] });
      answers = decoded.data;
    } else if (Array.isArray(rawAnswers)) answers = rawAnswers;
    answers = questions.flatMap((question) => {
      const given = answers.find((answer) => answer.questionId === question.id)?.answer.trim() ?? "";
      const value = question.kind === "yes_no" ? (/^(yes|no)$/i.test(given) ? given.toLowerCase() : "") : given;
      return value ? [{ questionId: question.id, answer: value }] : [];
    });
    const unanswered = questions.filter((question) => question.required && !answers.some((answer) => answer.questionId === question.id));
    if (unanswered.length) return problem({ answers: unanswered.map((question) => `Answer: ${question.prompt}`) }, "Answer the required questions to apply");
    // What this employer asked for decides what is kept and what is required.
    const resume = settings.resume === "off" ? undefined : attachments.find((item) => item.kind === "resume");
    const letterFile = settings.coverLetter === "off" ? undefined : attachments.find((item) => item.kind === "cover_letter");
    const letterText = settings.coverLetter === "off" ? "" : (coverLetter ?? "");
    if (settings.resume === "required" && !resume) return problem({ resume: ["Attach your resume to apply for this role"] });
    if (settings.coverLetter === "required" && !letterFile && letterText.length < 20) return problem({ coverLetter: ["Write or attach a cover letter to apply for this role"] });

    // Applying twice for the same role is acknowledged without creating a second record (and without confirming the first).
    const existing = (await app.repository.listCandidates(organisation.id)).some((candidate) => candidate.jobId === job.id && candidate.email.toLowerCase() === details.email);
    if (!existing) {
      const candidate = await app.repository.createCandidate(organisation.id, { ...details, jobId: job.id, score: 0, source: "careers", notes: message || undefined });
      // createCandidate returns nothing when the role no longer belongs to this organisation.
      if (!candidate) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "This role is no longer open" } });
      if (resume) await app.repository.addCandidateDocument(organisation.id, candidate.id, resume);
      if (letterFile) await app.repository.addCandidateDocument(organisation.id, candidate.id, letterFile);
      else if (letterText) await app.repository.addCandidateDocument(organisation.id, candidate.id, { kind: "cover_letter", fileName: "Cover letter.txt", contentType: "text/plain", content: Buffer.from(letterText, "utf8") });
      await app.repository.appendAudit({ organisationId: organisation.id, action: "candidate.applied", entityType: "candidate", entityId: candidate.id, requestId: request.id, ipAddress: request.ip, metadata: { jobId: job.id, channel: "careers", resume: Boolean(resume), coverLetter: Boolean(letterFile || letterText) } });
      if (answers.length) await screening.saveAnswers(organisation.id, candidate.id, answers).catch(() => undefined);
      // Scored against the job's criteria straight away, without holding up the applicant's reply.
      void assessCandidate(app, organisation.id, candidate.id).catch((error) => request.log.warn({ reason: error instanceof Error ? error.message.slice(0, 160) : "unknown" }, "Could not score a new application"));
      engineFor(app)?.emit(organisation.id, "candidate.applied");
    }
    return reply.code(201).send({ data: { received: true } });
  });
};
