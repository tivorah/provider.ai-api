/**
 * Homes (SIL and SDA houses): the home, its rooms, who lives where and when, notes and documents.
 *
 * Who can do what:
 * - people who can see participants see homes (who lives where is part of a participant's record);
 * - people who manage participants add and change homes, rooms, move-ins and move-outs, and documents;
 * - anyone who can see a home can leave a note on it (handover, maintenance, safety). Only the author or an administrator removes one.
 */
import multipart from "@fastify/multipart";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can, requirePermission } from "../auth/permissions.js";
import type { SessionPrincipal } from "../domain.js";
import { homesFor } from "../homes/shared.js";
import { homeDocumentCategories, homeKinds, homeNoteCategories, sdaCategories } from "../homes/rules.js";
import { HOME_DOCUMENTS_MAX, HOME_ROOMS_MAX, HomesUpdateNeeded, ResidencyClash } from "../homes/store.js";
import { allowedDocumentExtensions, attachmentDisposition, MAX_DOCUMENT_BYTES, resolveDocumentType, sanitiseFileName } from "../participants/documents.js";

const requireRead = requirePermission("participants", "read");
const requireWrite = requirePermission("participants", "manage");

const homeParams = z.object({ homeId: z.uuid() });
const roomParams = homeParams.extend({ roomId: z.uuid() });
const residencyParams = homeParams.extend({ residencyId: z.uuid() });
const noteParams = homeParams.extend({ noteId: z.uuid() });
const documentParams = homeParams.extend({ documentId: z.uuid() });
const participantParams = z.object({ participantId: z.uuid() });

const calendarDate = z.iso.date().refine((value) => value >= "1990-01-01" && value <= "2100-12-31", "Use a date between 1990 and 2100");
/** An empty string from a cleared form field means "remove it". */
const clearable = (max: number) => z.string().trim().max(max).nullable().transform((value) => value || null);
const features = z.array(z.string().trim().min(1).max(60)).max(30).transform((list) => [...new Set(list)]);
const rent = z.number().finite().min(0, "Rent cannot be negative").max(100_000).transform((value) => Math.round(value * 100) / 100).nullable();
const leaseOrder = (value: { leaseStartsOn?: string | null; leaseEndsOn?: string | null }) => !value.leaseStartsOn || !value.leaseEndsOn || value.leaseEndsOn > value.leaseStartsOn;
const leaseIssue = { message: "The lease must end after it starts", path: ["leaseEndsOn"] };

const homeFields = {
  name: z.string().trim().min(2, "Give the home a name").max(80),
  kind: z.enum(homeKinds),
  sdaCategory: z.enum(sdaCategories).nullable(),
  addressLine: z.string().trim().max(160),
  suburb: z.string().trim().max(80),
  state: z.string().trim().max(10),
  postcode: z.string().trim().max(10),
  phone: clearable(30),
  managerId: z.uuid().nullable(),
  landlord: clearable(120),
  leaseStartsOn: calendarDate.nullable(),
  leaseEndsOn: calendarDate.nullable(),
  staffing: clearable(160),
  features,
  accessNotes: clearable(2000),
};
const roomFields = { name: z.string().trim().min(1, "Name the room").max(60), features, weeklyRent: rent, available: z.boolean(), notes: clearable(1000) };
const roomCreate = z.object({ ...roomFields, features: features.optional(), weeklyRent: rent.optional(), available: z.boolean().default(true), notes: roomFields.notes.optional() }).strict();
const homeCreate = z.object({
  ...homeFields, sdaCategory: homeFields.sdaCategory.optional(), addressLine: homeFields.addressLine.default(""), suburb: homeFields.suburb.default(""), state: homeFields.state.default(""),
  postcode: homeFields.postcode.default(""), phone: homeFields.phone.optional(), managerId: homeFields.managerId.optional(), landlord: homeFields.landlord.optional(),
  leaseStartsOn: homeFields.leaseStartsOn.optional(), leaseEndsOn: homeFields.leaseEndsOn.optional(), staffing: homeFields.staffing.optional(), features: features.default([]), accessNotes: homeFields.accessNotes.optional(),
  rooms: z.array(roomCreate).max(HOME_ROOMS_MAX).default([]),
}).strict().refine(leaseOrder, leaseIssue);
const homeChange = z.object({ ...homeFields, status: z.enum(["active", "archived"]) }).partial().strict()
  .refine((value) => Object.keys(value).length > 0, "Send at least one field to change").refine(leaseOrder, leaseIssue);
const roomChange = z.object(roomFields).partial().strict().refine((value) => Object.keys(value).length > 0, "Send at least one field to change");
const moveIn = z.object({ roomId: z.uuid(), participantId: z.uuid(), movesInOn: calendarDate, movesOutOn: calendarDate.nullable().optional(), notes: clearable(1000).optional() }).strict()
  .refine((value) => !value.movesOutOn || value.movesOutOn > value.movesInOn, { message: "The move-out date must be after the move-in date", path: ["movesOutOn"] });
const residencyChange = z.object({ movesInOn: calendarDate, movesOutOn: calendarDate.nullable(), moveOutReason: clearable(300), notes: clearable(1000) }).partial().strict()
  .refine((value) => Object.keys(value).length > 0, "Send at least one field to change");
const noteCreate = z.object({ category: z.enum(homeNoteCategories).default("general"), body: z.string().trim().min(2, "Write the note before saving").max(4000) }).strict();
const noteResolve = z.object({ resolved: z.boolean() }).strict();
const listQuery = z.object({ status: z.enum(["active", "archived", "all"]).default("active") });
const documentFields = z.object({ category: z.enum(homeDocumentCategories).default("other") });

const MAX_UPLOAD_REQUEST_BYTES = MAX_DOCUMENT_BYTES + 64 * 1024;
const megabytes = Math.round(MAX_DOCUMENT_BYTES / (1024 * 1024));
const fullName = (principal: SessionPrincipal) => `${principal.firstName} ${principal.lastName}`.trim() || principal.email;

export const homeRoutes: FastifyPluginAsync = async (app) => {
  await app.register(multipart, { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 4, fieldSize: 200, fieldNameSize: 40, parts: 6, headerPairs: 40 } });
  const store = homesFor(app);
  app.addHook("preHandler", app.requireAuth);

  const invalid = (reply: FastifyReply, message: string, error?: z.ZodError) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message, ...(error ? { fields: z.flattenError(error).fieldErrors } : {}) } });
  const notFound = (reply: FastifyReply, what = "Home") => reply.code(404).send({ error: { code: "NOT_FOUND", message: `${what} not found` } });
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Homes need the database to be set up." } });
  const audit = (request: FastifyRequest, action: string, homeId: string, metadata?: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType: "home", entityId: homeId, requestId: request.id, ipAddress: request.ip, metadata });
  /** A move is also written on the participant's own record, so their timeline shows where they lived. */
  const auditParticipant = (request: FastifyRequest, action: string, participantId: string, metadata?: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType: "participant", entityId: participantId, requestId: request.id, ipAddress: request.ip, metadata });

  // Turn "the database has no homes yet" and "that move clashes" into clear answers.
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HomesUpdateNeeded) return reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Homes need a database update first. Ask whoever runs your VivaWorkbench to apply it." } });
    if (error instanceof ResidencyClash) return reply.code(409).send({ error: { code: "RESIDENCY_CLASH", message: error.message } });
    throw error;
  });

  const loaded = async (reply: FastifyReply, organisationId: string, homeId: string) => {
    const home = await store!.get(organisationId, homeId);
    return home ?? (notFound(reply), undefined);
  };

  app.get("/homes/access", async (request) => {
    const principal = request.principal!;
    return { data: { read: can(principal, "participants", "read"), manage: can(principal, "participants", "manage"), ready: store ? await store.ready() : false } };
  });

  app.get("/homes", { preHandler: requireRead }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const query = listQuery.safeParse(request.query);
    if (!query.success) return invalid(reply, "Check the filters", query.error);
    const result = await store.list(request.principal!.organisation.id, query.data.status);
    return { data: result.items, meta: { today: result.today } };
  });

  app.get("/homes/options", { preHandler: requireRead }, async (request, reply) => {
    if (!store) return unavailable(reply);
    return { data: await store.options(request.principal!.organisation.id) };
  });

  app.get("/participants/:participantId/homes", { preHandler: requireRead }, async (request, reply) => {
    const params = participantParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Participant");
    if (!store || !(await store.ready())) return { data: [] };
    return { data: await store.forParticipant(request.principal!.organisation.id, params.data.participantId) };
  });

  app.get("/homes/:homeId", { preHandler: requireRead }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = homeParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const home = await loaded(reply, request.principal!.organisation.id, params.data.homeId);
    return home ? { data: home } : reply;
  });

  app.post("/homes", { preHandler: requireWrite, config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const parsed = homeCreate.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the home's details", parsed.error);
    const organisationId = request.principal!.organisation.id;
    const { rooms, ...input } = parsed.data;
    if (input.managerId && !(await store.managerExists(organisationId, input.managerId))) return invalid(reply, "That manager is not on your team");
    const id = await store.create(organisationId, request.principal!.id, input, rooms);
    await audit(request, "home.created", id, { name: input.name, kind: input.kind, rooms: rooms.length });
    return reply.code(201).send({ data: await store.get(organisationId, id) });
  });

  app.patch("/homes/:homeId", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = homeParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = homeChange.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the changes", parsed.error);
    const organisationId = request.principal!.organisation.id;
    const current = await loaded(reply, organisationId, params.data.homeId);
    if (!current) return reply;
    const change = parsed.data;
    // A lease end on its own still has to come after the saved start, and the other way round.
    const starts = change.leaseStartsOn === undefined ? current.leaseStartsOn : change.leaseStartsOn;
    const ends = change.leaseEndsOn === undefined ? current.leaseEndsOn : change.leaseEndsOn;
    if (starts && ends && ends <= starts) return invalid(reply, "The lease must end after it starts");
    if (change.managerId && !(await store.managerExists(organisationId, change.managerId))) return invalid(reply, "That manager is not on your team");
    if (change.status === "archived" && current.status !== "archived" && current.roomList.some((room) => room.current || room.next))
      return reply.code(409).send({ error: { code: "HOME_HAS_RESIDENTS", message: "Record everyone's move-out before archiving this home." } });
    await store.change(organisationId, current.id, change);
    await audit(request, change.status === "archived" ? "home.archived" : change.status === "active" && current.status === "archived" ? "home.restored" : "home.updated", current.id, { fields: Object.keys(change) });
    return { data: await store.get(organisationId, current.id) };
  });

  // ── Rooms ──
  app.post("/homes/:homeId/rooms", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = homeParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = roomCreate.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the room", parsed.error);
    const organisationId = request.principal!.organisation.id;
    const result = await store.addRoom(organisationId, params.data.homeId, parsed.data);
    if (!result.ok) return result.reason === "not_found" ? notFound(reply) : reply.code(409).send({ error: { code: "ROOM_LIMIT_REACHED", message: `A home can have up to ${HOME_ROOMS_MAX} rooms.` } });
    await audit(request, "home.room_added", params.data.homeId, { roomId: result.id, name: parsed.data.name });
    return reply.code(201).send({ data: await store.get(organisationId, params.data.homeId) });
  });

  app.patch("/homes/:homeId/rooms/:roomId", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = roomParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Room");
    const parsed = roomChange.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the room", parsed.error);
    const organisationId = request.principal!.organisation.id;
    if (!(await store.changeRoom(organisationId, params.data.homeId, params.data.roomId, parsed.data))) return notFound(reply, "Room");
    await audit(request, "home.room_updated", params.data.homeId, { roomId: params.data.roomId, fields: Object.keys(parsed.data) });
    return { data: await store.get(organisationId, params.data.homeId) };
  });

  app.delete("/homes/:homeId/rooms/:roomId", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = roomParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Room");
    const organisationId = request.principal!.organisation.id;
    const outcome = await store.removeRoom(organisationId, params.data.homeId, params.data.roomId);
    if (outcome === "not_found") return notFound(reply, "Room");
    if (outcome === "has_history") return reply.code(409).send({ error: { code: "ROOM_HAS_HISTORY", message: "Someone has lived in this room, so it stays on record. Mark it as not available instead." } });
    await audit(request, "home.room_removed", params.data.homeId, { roomId: params.data.roomId });
    return { data: await store.get(organisationId, params.data.homeId) };
  });

  // ── Who lives where ──
  app.post("/homes/:homeId/residencies", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = homeParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = moveIn.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the move-in", parsed.error);
    const organisationId = request.principal!.organisation.id;
    if (!(await app.repository.getParticipant(organisationId, parsed.data.participantId))) return invalid(reply, "That participant could not be found");
    const id = await store.moveIn(organisationId, params.data.homeId, request.principal!.id, parsed.data);
    if (!id) return notFound(reply, "Room");
    await audit(request, "home.moved_in", params.data.homeId, { residencyId: id, roomId: parsed.data.roomId, participantId: parsed.data.participantId, movesInOn: parsed.data.movesInOn });
    await auditParticipant(request, "participant.moved_in", parsed.data.participantId, { homeId: params.data.homeId, roomId: parsed.data.roomId, movesInOn: parsed.data.movesInOn });
    return reply.code(201).send({ data: await store.get(organisationId, params.data.homeId) });
  });

  app.patch("/homes/:homeId/residencies/:residencyId", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = residencyParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Stay");
    const parsed = residencyChange.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the dates", parsed.error);
    const organisationId = request.principal!.organisation.id;
    const result = await store.changeResidency(organisationId, params.data.homeId, params.data.residencyId, parsed.data);
    if (!result) return notFound(reply, "Stay");
    const movingOut = parsed.data.movesOutOn !== undefined && parsed.data.movesOutOn !== null;
    await audit(request, movingOut ? "home.move_out_recorded" : "home.stay_updated", params.data.homeId, { residencyId: params.data.residencyId, participantId: result.participantId, fields: Object.keys(parsed.data) });
    if (movingOut) await auditParticipant(request, "participant.move_out_recorded", result.participantId, { homeId: params.data.homeId, movesOutOn: parsed.data.movesOutOn });
    return { data: await store.get(organisationId, params.data.homeId) };
  });

  app.delete("/homes/:homeId/residencies/:residencyId", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = residencyParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Stay");
    const organisationId = request.principal!.organisation.id;
    const participantId = await store.removeResidency(organisationId, params.data.homeId, params.data.residencyId);
    if (!participantId) return notFound(reply, "Stay");
    await audit(request, "home.stay_removed", params.data.homeId, { residencyId: params.data.residencyId, participantId });
    return { data: await store.get(organisationId, params.data.homeId) };
  });

  // ── Notes ──
  app.post("/homes/:homeId/notes", { preHandler: requireRead, config: { rateLimit: { max: 60, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = homeParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = noteCreate.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the note", parsed.error);
    const principal = request.principal!;
    const id = await store.addNote(principal.organisation.id, params.data.homeId, { id: principal.id, name: fullName(principal) }, parsed.data);
    if (!id) return notFound(reply);
    await audit(request, "home.note_added", params.data.homeId, { noteId: id, category: parsed.data.category, characters: parsed.data.body.length });
    return reply.code(201).send({ data: await store.get(principal.organisation.id, params.data.homeId) });
  });

  app.patch("/homes/:homeId/notes/:noteId", { preHandler: requireRead }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = noteParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Note");
    const parsed = noteResolve.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the change", parsed.error);
    const organisationId = request.principal!.organisation.id;
    if (!(await store.resolveNote(organisationId, params.data.homeId, params.data.noteId, parsed.data.resolved))) return notFound(reply, "Note");
    await audit(request, parsed.data.resolved ? "home.note_resolved" : "home.note_reopened", params.data.homeId, { noteId: params.data.noteId });
    return { data: await store.get(organisationId, params.data.homeId) };
  });

  app.delete("/homes/:homeId/notes/:noteId", { preHandler: requireRead }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = noteParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Note");
    const principal = request.principal!;
    const outcome = await store.removeNote(principal.organisation.id, params.data.homeId, params.data.noteId, principal.id, can(principal, "organisation", "admin"));
    if (outcome === "not_found") return notFound(reply, "Note");
    if (outcome === "forbidden") return reply.code(403).send({ error: { code: "NOT_NOTE_AUTHOR", message: "Only the person who wrote this note, or an administrator, can delete it" } });
    await audit(request, "home.note_deleted", params.data.homeId, { noteId: params.data.noteId });
    return { data: await store.get(principal.organisation.id, params.data.homeId) };
  });

  // ── Documents ──
  app.post("/homes/:homeId/documents", { preHandler: requireWrite, bodyLimit: MAX_UPLOAD_REQUEST_BYTES, config: { rateLimit: { max: 30, timeWindow: "5 minutes" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = homeParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    if (!request.isMultipart()) return reply.code(415).send({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send the file as multipart form data" } });
    const tooLarge = () => reply.code(413).send({ error: { code: "DOCUMENT_TOO_LARGE", message: `Files can be up to ${megabytes} MB` } });
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_REQUEST_BYTES) return tooLarge();
    const principal = request.principal!;
    let file: { filename: string; mimetype: string; content: Buffer } | undefined;
    const fields: Record<string, unknown> = {};
    try {
      for await (const part of request.parts()) {
        if (part.type === "file") {
          if (part.fieldname !== "file" || file) { part.file.resume(); continue; }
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
      const mismatch = type && !type.ok && type.reason === "content_mismatch";
      return reply.code(415).send({ error: { code: mismatch ? "DOCUMENT_CONTENT_MISMATCH" : "DOCUMENT_TYPE_NOT_ALLOWED", message: mismatch ? "This file's contents do not match its type. Export it again and retry." : `Upload a ${allowedDocumentExtensions.map((extension) => extension.toUpperCase()).join(", ")} file` } });
    }
    const result = await store.addDocument(principal.organisation.id, params.data.homeId, principal.id, { name, category: parsed.data.category, contentType: type.contentType, content: file.content });
    if (!result.ok) return result.reason === "not_found" ? notFound(reply) : reply.code(409).send({ error: { code: "DOCUMENT_LIMIT_REACHED", message: `A home can hold up to ${HOME_DOCUMENTS_MAX} documents. Delete one you no longer need first.` } });
    await audit(request, "home.document_uploaded", params.data.homeId, { documentId: result.document.id, name: result.document.name, category: result.document.category, sizeBytes: result.document.sizeBytes });
    return reply.code(201).send({ data: result.document });
  });

  app.get("/homes/:homeId/documents/:documentId/download", { preHandler: requireRead }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Document");
    const found = await store.documentContent(request.principal!.organisation.id, params.data.homeId, params.data.documentId);
    if (!found) return notFound(reply, "Document");
    await audit(request, "home.document_downloaded", params.data.homeId, { documentId: found.id, name: found.name });
    return reply
      .header("content-type", found.contentType)
      .header("content-length", found.content.length)
      .header("content-disposition", attachmentDisposition(found.name))
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .send(found.content);
  });

  app.delete("/homes/:homeId/documents/:documentId", { preHandler: requireWrite }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = documentParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Document");
    const name = await store.removeDocument(request.principal!.organisation.id, params.data.homeId, params.data.documentId);
    if (!name) return notFound(reply, "Document");
    await audit(request, "home.document_deleted", params.data.homeId, { documentId: params.data.documentId, name });
    return reply.code(204).send();
  });
};
