/**
 * Document control: the business's policies and procedures.
 *
 * Who can do what:
 * - everyone signed in sees the policy library (every document in use), opens the version in use, and acknowledges
 *   the documents they are asked to read;
 * - people who can see compliance see the register, every version, and who has read what (and can export it as evidence);
 * - people who manage compliance add documents, upload and publish versions, record reviews, archive, and send reminders.
 */
import multipart from "@fastify/multipart";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can, requirePermission } from "../auth/permissions.js";
import { roles } from "../domain.js";
import { documentsFor } from "../documents/shared.js";
import { areaLabels, csvCell, documentAreas, documentAudiences, documentKinds, kindLabels } from "../documents/rules.js";
import { DocumentRefusal, DocumentsUpdateNeeded, type DocumentStore } from "../documents/store.js";
import { documentsToReadEmail } from "../email/messages.js";
import { emailConfigured, sendEmail } from "../email/send.js";
import { allowedDocumentExtensions, attachmentDisposition, MAX_DOCUMENT_BYTES, resolveDocumentType, sanitiseFileName } from "../participants/documents.js";

const requireRead = requirePermission("compliance", "read");
const requireWrite = requirePermission("compliance", "manage");

const documentParams = z.object({ documentId: z.uuid() });
const versionParams = documentParams.extend({ versionId: z.uuid() });
const calendarDate = z.iso.date().refine((value) => value >= "2000-01-01" && value <= "2100-12-31", "Use a date between 2000 and 2100");
const clearable = (max: number) => z.string().trim().max(max).nullable().transform((value) => value || null);

const fields = {
  title: z.string().trim().min(2, "Give the document a title").max(160),
  kind: z.enum(documentKinds),
  area: z.enum(documentAreas),
  reference: z.string().trim().max(30).regex(/^[A-Za-z0-9][A-Za-z0-9 ._\-/]*$/, "Use letters, numbers, dashes and dots").or(z.literal("")),
  summary: clearable(1000),
  ownerId: z.uuid().nullable(),
  reviewMonths: z.number().int().min(1, "Review at least every 5 years").max(60, "Review at least every 5 years"),
  audience: z.enum(documentAudiences),
  audienceRoles: z.array(z.enum(roles)).max(roles.length).transform((list) => [...new Set(list)]),
  audienceUserIds: z.array(z.uuid()).max(1000).transform((list) => [...new Set(list)]),
  acknowledgeWithinDays: z.number().int().min(1).max(90),
};
const audienceCheck = (value: { audience?: string; audienceRoles?: string[]; audienceUserIds?: string[] }) =>
  !(value.audience === "roles" && value.audienceRoles !== undefined && !value.audienceRoles.length) && !(value.audience === "people" && value.audienceUserIds !== undefined && !value.audienceUserIds.length);
const audienceIssue = { message: "Choose who needs to read it", path: ["audience"] };
const createSchema = z.object({
  ...fields, kind: fields.kind.default("policy"), area: fields.area.default("governance"), reference: fields.reference.optional(), summary: fields.summary.optional(), ownerId: fields.ownerId.optional(),
  reviewMonths: fields.reviewMonths.default(12), audience: fields.audience.default("everyone"), audienceRoles: fields.audienceRoles.default([]), audienceUserIds: fields.audienceUserIds.default([]),
  acknowledgeWithinDays: fields.acknowledgeWithinDays.default(14),
}).strict().refine(audienceCheck, audienceIssue);
const changeSchema = z.object({ ...fields, nextReviewOn: calendarDate.nullable() }).partial().strict()
  .refine((value) => Object.keys(value).length > 0, "Send at least one field to change").refine(audienceCheck, audienceIssue);
const publishSchema = z.object({ nextReviewOn: calendarDate.optional(), notify: z.boolean().default(true) }).strict();
const reviewedSchema = z.object({ nextReviewOn: calendarDate.optional() }).strict();
const archiveSchema = z.object({ archived: z.boolean() }).strict();
const versionFields = z.object({
  changeSummary: z.string().trim().max(500).optional().transform((value) => value || undefined),
  needsAcknowledgement: z.enum(["true", "false"]).default("true").transform((value) => value === "true"),
});

const MAX_UPLOAD_REQUEST_BYTES = MAX_DOCUMENT_BYTES + 64 * 1024;
const megabytes = Math.round(MAX_DOCUMENT_BYTES / (1024 * 1024));
const shortDay = (timeZone: string) => new Intl.DateTimeFormat("en-AU", { timeZone, day: "numeric", month: "short", year: "numeric" });

/**
 * Emails everyone still to read `documentId` (or only `userIds`). Returns how many were sent, and how many could not be.
 * Used when a version is published and when a manager presses "Remind them".
 */
export async function emailReaders(store: DocumentStore, organisationId: string, documentId: string, kind: "new" | "reminder", log?: { error(details: object, text: string): void }) {
  const [watch, organisation] = await Promise.all([store.watch(organisationId), store.organisation(organisationId)]);
  const day = shortDay(organisation.timeZone);
  let sent = 0, failed = 0;
  for (const reader of watch.readers) {
    const document = reader.documents.find((item) => item.id === documentId);
    if (!document) continue;
    const outcome = await sendEmail(documentsToReadEmail({ to: reader.email, firstName: reader.firstName, organisation: organisation.name, kind, replyTo: organisation.contactEmail,
      documents: [{ reference: document.reference, title: document.title, due: day.format(new Date(document.dueAt)), overdue: document.state === "overdue" }] }), log);
    if (outcome.status === "sent") sent += 1; else failed += 1;
  }
  return { sent, failed };
}

export const documentRoutes: FastifyPluginAsync = async (app) => {
  await app.register(multipart, { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 4, fieldSize: 600, fieldNameSize: 40, parts: 6, headerPairs: 40 } });
  const store = documentsFor(app);
  app.addHook("preHandler", app.requireAuth);

  const invalid = (reply: FastifyReply, message: string, error?: z.ZodError) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message, ...(error ? { fields: z.flattenError(error).fieldErrors } : {}) } });
  const notFound = (reply: FastifyReply, what = "Document") => reply.code(404).send({ error: { code: "NOT_FOUND", message: `${what} not found` } });
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Policies and procedures need the database to be set up." } });
  const audit = (request: FastifyRequest, action: string, documentId: string, metadata?: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType: "controlled_document", entityId: documentId, requestId: request.id, ipAddress: request.ip, metadata });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof DocumentsUpdateNeeded) return reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Policies and procedures need a database update first. Ask whoever runs your VivaWorkbench to apply it." } });
    if (error instanceof DocumentRefusal) return reply.code(error.code === "NOT_FOUND" ? 404 : 409).send({ error: { code: error.code, message: error.message } });
    throw error;
  });

  app.get("/documents/access", async (request) => {
    const principal = request.principal!;
    return { data: { read: can(principal, "compliance", "read"), manage: can(principal, "compliance", "manage"), ready: store ? await store.ready() : false, emailReady: emailConfigured() } };
  });

  // ── The register (compliance) ──
  app.get("/documents", { preHandler: requireRead }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const result = await store.list(request.principal!.organisation.id);
    return { data: result.items, meta: { today: result.today, manage: can(request.principal!, "compliance", "manage") } };
  });

  app.get("/documents/options", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    return { data: await store.options(request.principal!.organisation.id) };
  });

  // ── The library (everyone) ──
  app.get("/documents/mine", async (request, reply) => {
    if (!store) return unavailable(reply);
    const principal = request.principal!;
    const result = await store.mine(principal.organisation.id, principal.id);
    return { data: result.items, meta: { today: result.today } };
  });

  app.get("/documents/:documentId", { preHandler: requireRead }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const document = await store.get(request.principal!.organisation.id, params.data.documentId);
    return document ? { data: document } : notFound(reply);
  });

  app.post("/documents", { preHandler: requireWrite, config: { rateLimit: { max: 60, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the document's details", parsed.error);
    const principal = request.principal!;
    const created = await store.create(principal.organisation.id, principal.id, { ...parsed.data, reference: parsed.data.reference || undefined });
    await audit(request, "document.created", created.id, { reference: created.reference, title: parsed.data.title });
    return reply.code(201).send({ data: await store.get(principal.organisation.id, created.id) });
  });

  app.patch("/documents/:documentId", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = changeSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the document's details", parsed.error);
    const organisationId = request.principal!.organisation.id;
    await store.update(organisationId, params.data.documentId, parsed.data);
    await audit(request, "document.updated", params.data.documentId, { fields: Object.keys(parsed.data) });
    return { data: await store.get(organisationId, params.data.documentId) };
  });

  app.delete("/documents/:documentId", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const removed = await store.remove(request.principal!.organisation.id, params.data.documentId);
    await audit(request, "document.deleted", params.data.documentId, removed);
    return reply.code(204).send();
  });

  // ── Versions ──
  app.post("/documents/:documentId/versions", { preHandler: requireWrite, bodyLimit: MAX_UPLOAD_REQUEST_BYTES, config: { rateLimit: { max: 30, timeWindow: "5 minutes" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    if (!request.isMultipart()) return reply.code(415).send({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send the file as multipart form data" } });
    const tooLarge = () => reply.code(413).send({ error: { code: "DOCUMENT_TOO_LARGE", message: `Files can be up to ${megabytes} MB` } });
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_REQUEST_BYTES) return tooLarge();
    let file: { filename: string; mimetype: string; content: Buffer } | undefined;
    const values: Record<string, unknown> = {};
    try {
      for await (const part of request.parts()) {
        if (part.type === "file") {
          if (part.fieldname !== "file" || file) { part.file.resume(); continue; }
          file = { filename: part.filename, mimetype: part.mimetype, content: await part.toBuffer() };
        } else if (typeof part.value === "string") values[part.fieldname] = part.value;
      }
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      if (code === "FST_REQ_FILE_TOO_LARGE") return tooLarge();
      if (code.startsWith("FST_")) return invalid(reply, "Send one file, with what changed");
      throw error;
    }
    if (!file || file.content.length === 0) return invalid(reply, "Choose a file to upload");
    const parsed = versionFields.safeParse(values);
    if (!parsed.success) return invalid(reply, "Check what changed in this version", parsed.error);
    const name = sanitiseFileName(file.filename);
    const type = name ? resolveDocumentType(name, file.mimetype, file.content) : undefined;
    if (!name || !type || !type.ok) {
      const mismatch = type && !type.ok && type.reason === "content_mismatch";
      return reply.code(415).send({ error: { code: mismatch ? "DOCUMENT_CONTENT_MISMATCH" : "DOCUMENT_TYPE_NOT_ALLOWED", message: mismatch ? "This file's contents do not match its type. Export it again and retry." : `Upload a ${allowedDocumentExtensions.map((extension) => extension.toUpperCase()).join(", ")} file` } });
    }
    const principal = request.principal!;
    const version = await store.addVersion(principal.organisation.id, params.data.documentId, principal.id, { name, contentType: type.contentType, content: file.content }, parsed.data);
    await audit(request, "document.version_uploaded", params.data.documentId, { versionId: version.id, versionNo: version.versionNo, name, sizeBytes: file.content.length, needsAcknowledgement: parsed.data.needsAcknowledgement });
    return reply.code(201).send({ data: await store.get(principal.organisation.id, params.data.documentId) });
  });

  app.delete("/documents/:documentId/draft", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const versionNo = await store.discardDraft(request.principal!.organisation.id, params.data.documentId);
    await audit(request, "document.draft_discarded", params.data.documentId, { versionNo });
    return { data: await store.get(request.principal!.organisation.id, params.data.documentId) };
  });

  app.post("/documents/:documentId/publish", { preHandler: requireWrite, config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = publishSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalid(reply, "Check the next review date", parsed.error);
    const principal = request.principal!;
    const organisationId = principal.organisation.id;
    const published = await store.publish(organisationId, params.data.documentId, principal.id, parsed.data.nextReviewOn);
    const emailed = published.needsAcknowledgement && parsed.data.notify && emailConfigured() ? await emailReaders(store, organisationId, params.data.documentId, "new", app.log) : undefined;
    await audit(request, "document.published", params.data.documentId, { versionId: published.versionId, versionNo: published.versionNo, needsAcknowledgement: published.needsAcknowledgement, emailed: emailed?.sent ?? 0 });
    return { data: await store.get(organisationId, params.data.documentId), meta: { emailed: emailed?.sent ?? 0, emailFailed: emailed?.failed ?? 0 } };
  });

  app.post("/documents/:documentId/reviewed", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = reviewedSchema.safeParse(request.body ?? {});
    if (!parsed.success) return invalid(reply, "Check the next review date", parsed.error);
    const result = await store.markReviewed(request.principal!.organisation.id, params.data.documentId, parsed.data.nextReviewOn);
    await audit(request, "document.reviewed", params.data.documentId, result);
    return { data: await store.get(request.principal!.organisation.id, params.data.documentId) };
  });

  app.post("/documents/:documentId/archive", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = archiveSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Say whether to archive or restore it", parsed.error);
    const status = await store.setArchived(request.principal!.organisation.id, params.data.documentId, parsed.data.archived);
    await audit(request, parsed.data.archived ? "document.archived" : "document.restored", params.data.documentId, { status });
    return { data: await store.get(request.principal!.organisation.id, params.data.documentId) };
  });

  app.post("/documents/:documentId/remind", { preHandler: requireWrite, config: { rateLimit: { max: 10, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    if (!emailConfigured()) return reply.code(503).send({ error: { code: "EMAIL_NOT_SET_UP", message: "Email is not set up, so reminders cannot be sent." } });
    const result = await emailReaders(store, request.principal!.organisation.id, params.data.documentId, "reminder", app.log);
    await audit(request, "document.reminded", params.data.documentId, result);
    return { data: result };
  });

  // ── Reading ──
  app.get("/documents/:documentId/versions/:versionId/download", { config: { rateLimit: { max: 120, timeWindow: "5 minutes" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = versionParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Version");
    const principal = request.principal!;
    const organisationId = principal.organisation.id;
    const found = await store.versionFile(organisationId, params.data.documentId, params.data.versionId);
    // Everyone may open the version in use; drafts and older versions are for people who look after compliance.
    if (!found || (!found.current && !can(principal, "compliance", "read"))) return notFound(reply, "Version");
    if (found.current) await store.recordOpen(organisationId, params.data.documentId, found.id, principal.id);
    await audit(request, "document.opened", params.data.documentId, { versionId: found.id, versionNo: found.versionNo });
    return reply
      .header("content-type", found.contentType)
      .header("content-length", found.content.length)
      .header("content-disposition", attachmentDisposition(found.name))
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .send(found.content);
  });

  app.post("/documents/:documentId/acknowledge", { config: { rateLimit: { max: 60, timeWindow: "5 minutes" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const principal = request.principal!;
    const result = await store.acknowledge(principal.organisation.id, params.data.documentId, principal.id);
    await audit(request, "document.acknowledged", params.data.documentId, result);
    return { data: result };
  });

  // ── Evidence ──
  app.get("/documents/:documentId/acknowledgements.csv", { preHandler: requireRead }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const organisationId = request.principal!.organisation.id;
    const [document, organisation] = await Promise.all([store.get(organisationId, params.data.documentId), store.organisation(organisationId)]);
    if (!document) return notFound(reply);
    const stamp = new Intl.DateTimeFormat("en-AU", { timeZone: organisation.timeZone, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
    const when = (value?: string) => (value ? stamp.format(new Date(value)) : "");
    const label = { acknowledged: "Acknowledged", overdue: "Overdue", to_read: "To read", not_needed: "Not needed" } as const;
    const lines = [
      ["Reference", "Document", "Kind", "Area", "Version in use", "Person", "Role", "Status", "Opened", "Acknowledged", "Version acknowledged", "Due"],
      ...document.people.map((person) => [document.reference, document.title, kindLabels[document.kind], areaLabels[document.area], document.current ? `v${document.current.versionNo}` : "", person.name, person.role.replace(/_/g, " "),
        label[person.state], when(person.openedAt), when(person.acknowledgedAt), person.acknowledgedVersionNo ? `v${person.acknowledgedVersionNo}` : "", when(person.dueAt)]),
    ];
    await audit(request, "document.evidence_exported", params.data.documentId, { rows: document.people.length });
    const fileName = `${document.reference}-acknowledgements-${document.today}.csv`.replace(/[^A-Za-z0-9._-]/g, "-");
    return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", attachmentDisposition(fileName)).send(`﻿${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}\r\n`);
  });

};
