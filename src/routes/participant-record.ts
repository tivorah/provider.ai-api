import { trashFor, trashReady } from "../trash/shared.js";
import multipart from "@fastify/multipart";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can, requirePermission } from "../auth/permissions.js";
import { documentCategories, noteCategories, planManagements } from "../domain.js";
import { requestTimeZone } from "../http/time-zone.js";
import { allowedDocumentExtensions, attachmentDisposition, MAX_DOCUMENT_BYTES, resolveDocumentType, sanitiseFileName } from "../participants/documents.js";
import { buildTimeline } from "../participants/timeline.js";
import { PARTICIPANT_DOCUMENTS_MAX } from "../repositories/repository.js";

const requireRead = requirePermission("participants", "read");
const requireWrite = requirePermission("participants", "manage");

const participantParams = z.object({ participantId: z.string().uuid() });
const planParams = participantParams.extend({ planId: z.string().uuid() });
const contactParams = participantParams.extend({ contactId: z.string().uuid() });
const agreementParams = participantParams.extend({ agreementId: z.string().uuid() });
const noteParams = participantParams.extend({ noteId: z.string().uuid() });
const documentParams = participantParams.extend({ documentId: z.string().uuid() });
/** An empty string from a cleared form field means "remove it". */
const clearable = (max: number) => z.string().trim().max(max).nullable().transform((value) => value || null);
const optionalEmail = z.union([z.literal("").transform(() => null), z.string().trim().toLowerCase().email().max(254)]).nullable();
const calendarDate = z.iso.date().refine((value) => value >= "2000-01-01" && value <= "2100-12-31", "Use a date between 2000 and 2100");
const endsAfterStart = (value: { startsOn?: string; endsOn?: string }) => !value.startsOn || !value.endsOn || value.endsOn > value.startsOn;
const endsAfterStartIssue = { message: "The end date must be after the start date", path: ["endsOn"] };
const notEmpty = (value: object) => Object.keys(value).length > 0;

const planFields = {
  planNumber: clearable(40),
  management: z.enum(planManagements),
  startsOn: calendarDate,
  endsOn: calendarDate,
  // Dollars with at most two decimal places; the column is numeric(14,2).
  totalBudget: z.number().finite().min(0, "The budget cannot be negative").max(100_000_000).transform((value) => Math.round(value * 100) / 100),
};
const planCreate = z.object({ ...planFields, planNumber: planFields.planNumber.optional() }).strict().refine(endsAfterStart, endsAfterStartIssue);
const planUpdate = z.object(planFields).partial().strict().refine(notEmpty, "Send at least one field to change").refine(endsAfterStart, endsAfterStartIssue);

const contactFields = {
  name: z.string().trim().min(1).max(120),
  relationship: z.string().trim().min(1).max(80),
  email: optionalEmail,
  phone: clearable(30),
  isPrimary: z.boolean(),
};
const contactCreate = z.object({ ...contactFields, email: contactFields.email.optional(), phone: contactFields.phone.optional(), isPrimary: contactFields.isPrimary.default(false) }).strict();
const contactUpdate = z.object(contactFields).partial().strict().refine(notEmpty, "Send at least one field to change");

const agreementCreate = z.object({
  version: z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "Use letters, numbers, dots or dashes"),
  startsOn: calendarDate,
  endsOn: calendarDate,
  planId: z.string().uuid().optional(),
}).strict().refine(endsAfterStart, endsAfterStartIssue);
const agreementStatus = z.object({ status: z.enum(["sent", "active", "ended"]), signedByName: z.string().trim().min(1).max(120).optional() }).strict();

const noteCreate = z.object({ category: z.enum(noteCategories).default("general"), body: z.string().trim().min(1, "Write the note before saving").max(4000) }).strict();
const documentFields = z.object({ category: z.enum(documentCategories).default("other") });

const notFound = (reply: FastifyReply, what = "Participant") => reply.code(404).send({ error: { code: "NOT_FOUND", message: `${what} not found` } });
const invalid = (reply: FastifyReply, message: string, error?: z.ZodError) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message, ...(error ? { fields: z.flattenError(error).fieldErrors } : {}) } });
/** A slightly larger allowance than the file cap, for the multipart boundaries and the category field around the file. */
const MAX_UPLOAD_REQUEST_BYTES = MAX_DOCUMENT_BYTES + 64 * 1024;
const megabytes = Math.round(MAX_DOCUMENT_BYTES / (1024 * 1024));

export const participantRecordRoutes: FastifyPluginAsync = async (app) => {
  // Scoped to this plugin: no other route accepts multipart bodies. Busboy stops reading a file at the cap, so an oversized
  // upload is cut off while streaming rather than buffered and measured afterwards.
  await app.register(multipart, { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 4, fieldSize: 200, fieldNameSize: 40, parts: 6, headerPairs: 40 } });
  app.addHook("preHandler", app.requireAuth);

  /** Every change to a participant's record is logged against the participant, so the timeline can find it with one indexed read. */
  const audit = (request: FastifyRequest, action: string, participantId: string, metadata?: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType: "participant", entityId: participantId, requestId: request.id, ipAddress: request.ip, metadata });

  app.get("/participants/:participantId/record", { preHandler: requireRead }, async (request, reply) => {
    const params = participantParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid participant identifier");
    const principal = request.principal!;
    // Shifts are roster data: roles that may read participants but not the roster get the record without them.
    const data = await app.repository.getParticipantRecord(principal.organisation.id, params.data.participantId, { includeShifts: can(principal, "roster", "read") });
    if (!data) return notFound(reply);
    await audit(request, "participant.viewed", data.participant.id);
    const { activity: _activity, ...record } = data;
    return { data: { ...record, timeline: buildTimeline(data, requestTimeZone(request.query)) } };
  });

  // ── Plans ──────────────────────────────────────────────────────────────────
  app.post("/participants/:participantId/plans", { preHandler: requireWrite }, async (request, reply) => {
    const params = participantParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid participant identifier");
    const parsed = planCreate.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the plan details", parsed.error);
    const plan = await app.repository.createParticipantPlan(request.principal!.organisation.id, params.data.participantId, parsed.data);
    if (!plan) return notFound(reply);
    await audit(request, "participant.plan_created", plan.participantId, { planId: plan.id });
    return reply.code(201).send({ data: plan });
  });

  app.patch("/participants/:participantId/plans/:planId", { preHandler: requireWrite }, async (request, reply) => {
    const params = planParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid plan identifier");
    const parsed = planUpdate.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the plan details", parsed.error);
    const result = await app.repository.updateParticipantPlan(request.principal!.organisation.id, params.data.participantId, params.data.planId, parsed.data);
    if (!result.ok) return result.reason === "not_found" ? notFound(reply, "Plan") : reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the plan details", fields: { endsOn: [endsAfterStartIssue.message] } } });
    await audit(request, "participant.plan_updated", result.plan.participantId, { planId: result.plan.id, summary: `Changed ${Object.keys(parsed.data).map((key) => key.replace(/([A-Z])/g, " $1").toLowerCase()).join(", ")}` });
    return { data: result.plan };
  });

  // ── Contacts (representatives) ─────────────────────────────────────────────
  app.post("/participants/:participantId/contacts", { preHandler: requireWrite }, async (request, reply) => {
    const params = participantParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid participant identifier");
    const parsed = contactCreate.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the contact details", parsed.error);
    const contact = await app.repository.createParticipantContact(request.principal!.organisation.id, params.data.participantId, parsed.data);
    if (!contact) return notFound(reply);
    await audit(request, "participant.contact_added", contact.participantId, { contactId: contact.id });
    return reply.code(201).send({ data: contact });
  });

  app.patch("/participants/:participantId/contacts/:contactId", { preHandler: requireWrite }, async (request, reply) => {
    const params = contactParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid contact identifier");
    const parsed = contactUpdate.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the contact details", parsed.error);
    const contact = await app.repository.updateParticipantContact(request.principal!.organisation.id, params.data.participantId, params.data.contactId, parsed.data);
    if (!contact) return notFound(reply, "Contact");
    await audit(request, "participant.contact_updated", contact.participantId, { contactId: contact.id, name: contact.name });
    return { data: contact };
  });

  app.delete("/participants/:participantId/contacts/:contactId", { preHandler: requireWrite }, async (request, reply) => {
    const params = contactParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid contact identifier");
    const trash = trashFor(app);
    if (trash && !(await trashReady(trash, reply))) return reply;
    const kept = await trash?.capture(request.principal!.organisation.id, "participant_contact", params.data.contactId, request.principal!.id);
    const contact = await app.repository.deleteParticipantContact(request.principal!.organisation.id, params.data.participantId, params.data.contactId);
    if (!contact) { await trash?.discard(kept); return notFound(reply, "Contact"); }
    await audit(request, "participant.contact_removed", contact.participantId, { contactId: contact.id, name: contact.name });
    return reply.code(204).send();
  });

  // ── Service agreements ─────────────────────────────────────────────────────
  app.post("/participants/:participantId/agreements", { preHandler: requireWrite }, async (request, reply) => {
    const params = participantParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid participant identifier");
    const parsed = agreementCreate.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the agreement details", parsed.error);
    const principal = request.principal!;
    const result = await app.repository.createServiceAgreement(principal.organisation.id, params.data.participantId, principal.id, parsed.data);
    if (!result.ok) {
      if (result.reason === "duplicate_version") return reply.code(409).send({ error: { code: "AGREEMENT_VERSION_EXISTS", message: "This participant already has an agreement with that version", fields: { version: ["Use a version that has not been used for this participant"] } } });
      return notFound(reply, result.reason === "plan_not_found" ? "Plan" : "Participant");
    }
    await audit(request, "participant.agreement_created", result.agreement.participantId, { agreementId: result.agreement.id, version: result.agreement.version });
    return reply.code(201).send({ data: result.agreement });
  });

  app.patch("/participants/:participantId/agreements/:agreementId/status", { preHandler: requireWrite }, async (request, reply) => {
    const params = agreementParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid agreement identifier");
    const parsed = agreementStatus.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the agreement status", parsed.error);
    const result = await app.repository.advanceServiceAgreement(request.principal!.organisation.id, params.data.participantId, params.data.agreementId, parsed.data.status, parsed.data.status === "active" ? parsed.data.signedByName : undefined);
    if (!result.ok) {
      if (result.reason === "not_found") return notFound(reply, "Agreement");
      return reply.code(409).send({ error: { code: "INVALID_STATUS_CHANGE", message: `An agreement that is ${result.current} cannot be marked ${parsed.data.status}. Agreements move from draft to sent, then active, then ended.` } });
    }
    await audit(request, "participant.agreement_status_changed", result.agreement.participantId, { agreementId: result.agreement.id, version: result.agreement.version, from: result.from, status: result.agreement.status, ...(result.agreement.signedByName ? { signedByName: result.agreement.signedByName } : {}) });
    return { data: result.agreement };
  });

  // ── Notes ──────────────────────────────────────────────────────────────────
  app.post("/participants/:participantId/notes", { preHandler: requireWrite }, async (request, reply) => {
    const params = participantParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid participant identifier");
    const parsed = noteCreate.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the note", parsed.error);
    const principal = request.principal!;
    const note = await app.repository.createParticipantNote(principal.organisation.id, params.data.participantId, principal.id, parsed.data);
    if (!note) return notFound(reply);
    // The note text is health-related: the audit entry records that a note was written, not what it says.
    await audit(request, "participant.note_added", note.participantId, { noteId: note.id, category: note.category });
    return reply.code(201).send({ data: note });
  });

  app.delete("/participants/:participantId/notes/:noteId", { preHandler: requireWrite }, async (request, reply) => {
    const params = noteParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid note identifier");
    const principal = request.principal!;
    const trash = trashFor(app);
    if (trash && !(await trashReady(trash, reply))) return reply;
    const kept = await trash?.capture(principal.organisation.id, "participant_note", params.data.noteId, principal.id);
    const outcome = await app.repository.deleteParticipantNote(principal.organisation.id, params.data.participantId, params.data.noteId, { userId: principal.id, canDeleteAny: can(principal, "organisation", "admin") });
    if (outcome !== "deleted") await trash?.discard(kept);
    if (outcome === "not_found") return notFound(reply, "Note");
    if (outcome === "forbidden") return reply.code(403).send({ error: { code: "NOT_NOTE_AUTHOR", message: "Only the person who wrote this note, or an administrator, can delete it" } });
    await audit(request, "participant.note_deleted", params.data.participantId, { noteId: params.data.noteId });
    return reply.code(204).send();
  });

  // ── Documents ──────────────────────────────────────────────────────────────
  app.post("/participants/:participantId/documents", { preHandler: requireWrite, bodyLimit: MAX_UPLOAD_REQUEST_BYTES, config: { rateLimit: { max: 30, timeWindow: "5 minutes" } } }, async (request, reply) => {
    const params = participantParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid participant identifier");
    if (!request.isMultipart()) return reply.code(415).send({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send the file as multipart form data" } });
    const tooLarge = () => reply.code(413).send({ error: { code: "DOCUMENT_TOO_LARGE", message: `Files can be up to ${megabytes} MB` } });
    // Refuse on the declared size before reading a single byte of the body…
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_REQUEST_BYTES) return tooLarge();
    const principal = request.principal!;
    // …and do not read the body at all for a participant the caller cannot reach.
    if (!await app.repository.getParticipant(principal.organisation.id, params.data.participantId)) return notFound(reply);

    let file: { filename: string; mimetype: string; content: Buffer } | undefined;
    const fields: Record<string, unknown> = {};
    try {
      for await (const part of request.parts()) {
        if (part.type === "file") {
          if (part.fieldname !== "file" || file) { part.file.resume(); continue; }
          // Throws once the stream passes the cap: at most MAX_DOCUMENT_BYTES are ever held.
          file = { filename: part.filename, mimetype: part.mimetype, content: await part.toBuffer() };
        } else if (typeof part.value === "string") fields[part.fieldname] = part.value;
      }
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      if (code === "FST_REQ_FILE_TOO_LARGE") return tooLarge();
      if (code.startsWith("FST_")) return invalid(reply, "Send one file with a category");
      throw error;
    }
    if (!file || file.content.length === 0) return invalid(reply, "Choose a file to upload");
    const parsed = documentFields.safeParse(fields);
    if (!parsed.success) return invalid(reply, "Choose a document category", parsed.error);
    const name = sanitiseFileName(file.filename);
    const type = name ? resolveDocumentType(name, file.mimetype, file.content) : undefined;
    if (!name || !type || !type.ok) {
      const message = type && !type.ok && type.reason === "content_mismatch" ? "This file's contents do not match its type. Export it again and retry." : `Upload a ${allowedDocumentExtensions.map((extension) => extension.toUpperCase()).join(", ")} file`;
      return reply.code(415).send({ error: { code: type && !type.ok && type.reason === "content_mismatch" ? "DOCUMENT_CONTENT_MISMATCH" : "DOCUMENT_TYPE_NOT_ALLOWED", message } });
    }
    const result = await app.repository.createParticipantDocument(principal.organisation.id, params.data.participantId, principal.id, { name, category: parsed.data.category, contentType: type.contentType, content: file.content });
    if (!result.ok) return result.reason === "not_found" ? notFound(reply) : reply.code(409).send({ error: { code: "DOCUMENT_LIMIT_REACHED", message: `A participant can hold up to ${PARTICIPANT_DOCUMENTS_MAX} documents. Delete one you no longer need first.` } });
    await audit(request, "participant.document_uploaded", result.document.participantId, { documentId: result.document.id, name: result.document.name, category: result.document.category, sizeBytes: result.document.sizeBytes });
    return reply.code(201).send({ data: result.document });
  });

  app.get("/participants/:participantId/documents/:documentId/download", { preHandler: requireRead }, async (request, reply) => {
    const params = documentParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid document identifier");
    const found = await app.repository.getParticipantDocumentContent(request.principal!.organisation.id, params.data.participantId, params.data.documentId);
    if (!found) return notFound(reply, "Document");
    await audit(request, "participant.document_downloaded", found.document.participantId, { documentId: found.document.id, name: found.document.name });
    // Always a download, never a page: the stored type (from the allow-list), no sniffing, and a sandbox in case a browser opens it anyway.
    return reply
      .header("content-type", found.document.contentType)
      .header("content-length", found.content.length)
      .header("content-disposition", attachmentDisposition(found.document.name))
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .send(found.content);
  });

  app.delete("/participants/:participantId/documents/:documentId", { preHandler: requireWrite }, async (request, reply) => {
    const params = documentParams.safeParse(request.params);
    if (!params.success) return invalid(reply, "Invalid document identifier");
    const trash = trashFor(app);
    if (trash && !(await trashReady(trash, reply))) return reply;
    const kept = await trash?.capture(request.principal!.organisation.id, "participant_document", params.data.documentId, request.principal!.id);
    const document = await app.repository.deleteParticipantDocument(request.principal!.organisation.id, params.data.participantId, params.data.documentId);
    if (!document) { await trash?.discard(kept); return notFound(reply, "Document"); }
    await audit(request, "participant.document_deleted", document.participantId, { documentId: document.id, name: document.name });
    return reply.code(204).send();
  });
};
