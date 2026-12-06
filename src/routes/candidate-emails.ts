/**
 * Emailing a job applicant from the recruitment board when they move to a new step.
 *
 *   POST /candidates/:id/email/draft  {stage, note?} → a suggested subject and body (Sage, or ready-made wording)
 *   POST /candidates/:id/email        {stage, subject, body, draftedByAi?} → sent from the business, kept on their record
 *   GET  /candidates/:id/emails       → what has been sent to them
 *
 * Nothing is sent without a person reading it and pressing Send. Replies go to the business's contact email.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import { assistantConfigured } from "../ai/assistant.js";
import { createDatabaseClient } from "../db/connection.js";
import { emailConfigured, sendEmail } from "../email/send.js";
import { draftCandidateEmail, emailStages, templateEmail, type EmailStage } from "../recruitment/emails.js";
import { MemoryRepository } from "../repositories/index.js";
import { usageFor } from "../ai-usage/shared.js";
import { isCreditsRefusal, refusalMessage } from "../ai-usage/meter.js";

const params = z.object({ id: z.string().uuid() });
const missing = (error: unknown) => ["42P01", "42703"].includes((error as { code?: string }).code ?? "");

export const candidateEmailRoutes: FastifyPluginAsync = async (app) => {
  const live = Boolean(process.env.DATABASE_URL) && !(app.repository instanceof MemoryRepository);
  const sql = live ? createDatabaseClient(process.env.DATABASE_URL!, 2) : undefined;
  app.addHook("onClose", async () => { await sql?.end({ timeout: 2 }); });
  app.addHook("preHandler", app.requireAuth);
  const forbidden = (reply: FastifyReply) => reply.code(403).send({ error: { code: "FORBIDDEN", message: "You need permission to manage recruitment to email applicants." } });
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "Candidate not found" } });

  /** The applicant, their job and the business, for writing to them. */
  const facts = async (organisationId: string, candidateId: string) => {
    if (!sql) return undefined;
    const [row] = await sql`select c.id, c.first_name, c.last_name, c.email, c.stage, j.title as job_title, o.name as organisation_name from candidates c join organisations o on o.id = c.organisation_id left join jobs j on j.id = c.job_id
      where c.organisation_id = ${organisationId} and c.id = ${candidateId}`;
    if (!row) return undefined;
    const contact = await sql`select contact_email from organisations where id = ${organisationId}`.then(([found]) => (found?.contact_email as string) || undefined).catch(() => undefined);
    return { id: row.id as string, firstName: row.first_name as string, email: row.email as string, stage: row.stage as string, jobTitle: (row.job_title as string) || undefined, organisation: row.organisation_name as string, contactEmail: contact };
  };

  app.post("/candidates/:id/email/draft", { config: { rateLimit: { max: 120, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "recruitment", "manage")) return forbidden(reply);
    const id = params.safeParse(request.params);
    const body = z.object({ stage: z.enum(emailStages), note: z.string().trim().max(500).optional() }).strict().safeParse(request.body);
    if (!id.success || !body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose which step the email is for" } });
    const candidate = await facts(principal.organisation.id, id.data.id);
    if (!candidate) return notFound(reply);
    const context = { stage: body.data.stage as EmailStage, firstName: candidate.firstName, jobTitle: candidate.jobTitle, organisation: candidate.organisation, senderName: `${principal.firstName} ${principal.lastName}`.trim(), note: body.data.note };
    let draft: { subject: string; body: string; source: "ai" | "template" } = { ...templateEmail(context), source: "template" };
    let creditsNote: string | undefined;
    if (assistantConfigured()) {
      // With the business's AI credits paused or used up, the ready-made wording is used and the person is told why.
      try { draft = await usageFor(app).run({ organisationId: principal.organisation.id, feature: "recruitment", userId: principal.id }, () => draftCandidateEmail(context)); }
      catch (error) { if (!(error instanceof Anthropic.APIError)) throw error; if (isCreditsRefusal(error)) creditsNote = refusalMessage(error); else request.log.warn({ status: error.status }, "candidate email draft fell back to the template"); }
      await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "assistant.drafted_candidate_email", entityType: "candidate", entityId: candidate.id, requestId: request.id, ipAddress: request.ip, metadata: { stage: body.data.stage, source: draft.source } });
    }
    return { data: { ...draft, to: candidate.email, emailReady: emailConfigured(), aiReady: assistantConfigured() && !creditsNote, ...(creditsNote ? { creditsNote } : {}) } };
  });

  app.post("/candidates/:id/email", { config: { rateLimit: { max: 60, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "recruitment", "manage")) return forbidden(reply);
    const id = params.safeParse(request.params);
    const body = z.object({ stage: z.enum(emailStages), subject: z.string().trim().min(2, "Add a subject").max(200), body: z.string().trim().min(10, "Write the email").max(8000), draftedByAi: z.boolean().default(false) }).strict().safeParse(request.body);
    if (!id.success) return notFound(reply);
    if (!body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the email", fields: z.flattenError(body.error).fieldErrors } });
    // A placeholder left in square brackets would reach the applicant as it is.
    const placeholder = /\[[^\]\n]{2,60}\]/.exec(`${body.data.subject}\n${body.data.body}`);
    if (placeholder) return reply.code(400).send({ error: { code: "PLACEHOLDER_LEFT", message: `Fill in ${placeholder[0]} before sending.`, fields: { body: [`Fill in ${placeholder[0]}`] } } });
    if (!emailConfigured()) return reply.code(503).send({ error: { code: "EMAIL_NOT_SET_UP", message: "Email sending is not set up yet. Copy the text into your own email instead." } });
    const candidate = await facts(principal.organisation.id, id.data.id);
    if (!candidate) return notFound(reply);
    const paragraphs = body.data.body.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
    const outcome = await sendEmail({ to: [candidate.email], subject: body.data.subject, heading: body.data.subject, paragraphs, organisation: candidate.organisation, external: true, replyTo: candidate.contactEmail ?? principal.email }, app.log);
    const status = outcome.status === "sent" ? "sent" : "failed";
    try {
      await sql!`insert into candidate_emails (organisation_id, candidate_id, stage, to_email, subject, body, status, drafted_by_ai, sent_by)
        values (${principal.organisation.id}, ${candidate.id}, ${body.data.stage}, ${candidate.email}, ${body.data.subject}, ${body.data.body}, ${status}, ${body.data.draftedByAi}, ${principal.id})`;
    } catch (error) { if (!missing(error)) throw error; }
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: status === "sent" ? "candidate.emailed" : "candidate.email_failed", entityType: "candidate", entityId: candidate.id, requestId: request.id, ipAddress: request.ip, metadata: { stage: body.data.stage, draftedByAi: body.data.draftedByAi } });
    if (status !== "sent") return reply.code(502).send({ error: { code: "EMAIL_FAILED", message: "The email could not be sent. Try again, or copy the text into your own email." } });
    return reply.code(201).send({ data: { sent: true, to: candidate.email } });
  });

  app.get("/candidates/:id/emails", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "recruitment", "read")) return forbidden(reply);
    const id = params.safeParse(request.params);
    if (!id.success || !sql) return notFound(reply);
    try {
      const rows = await sql`select e.id, e.stage, e.subject, e.body, e.status, e.drafted_by_ai, e.created_at, trim(coalesce(u.first_name, '') || ' ' || coalesce(u.last_name, '')) as sender
        from candidate_emails e left join users u on u.id = e.sent_by where e.organisation_id = ${principal.organisation.id} and e.candidate_id = ${id.data.id} order by e.created_at desc limit 50`;
      return { data: rows.map((row) => ({ id: row.id as string, stage: row.stage as string, subject: row.subject as string, body: row.body as string, status: row.status as string, draftedByAi: Boolean(row.drafted_by_ai), sentBy: (row.sender as string) || undefined, at: new Date(row.created_at as string).toISOString() })) };
    } catch (error) { if (missing(error)) return { data: [] }; throw error; }
  });
};
