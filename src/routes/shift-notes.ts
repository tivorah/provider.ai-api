import multipart from "@fastify/multipart";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { engineFor } from "../bots/engine.js";
import { can } from "../auth/permissions.js";
import { shiftNoteKinds, shiftNoteSources, shiftNoteStatuses, wellbeingLevels } from "../domain.js";
import type { SessionPrincipal, Shift, ShiftNote } from "../domain.js";
import { externalAiAllowed } from "../ai/policy.js";
import { transcribeAudio, transcriptionConfigured } from "../ai/transcribe.js";
import { MAX_SHIFT_NOTE_AUDIO_BYTES, MAX_SHIFT_NOTE_AUDIO_SECONDS } from "../repositories/repository.js";
import { detectAudio } from "../shift-notes/audio.js";
import { incidentsFor } from "../incidents/shared.js";
import { INCIDENT_NUMBER } from "../incidents/store.js";
import { readsAllIncidents } from "./incidents.js";

/** Workers can still add or correct notes for a shift this long after it finished. */
const LATE_NOTE_WINDOW_MS = 7 * 86_400_000;
const MAX_UPLOAD_REQUEST_BYTES = MAX_SHIFT_NOTE_AUDIO_BYTES + 64 * 1024;
const megabytes = Math.round(MAX_SHIFT_NOTE_AUDIO_BYTES / (1024 * 1024));

const shiftParams = z.object({ shiftId: z.uuid() });
const noteParams = z.object({ noteId: z.uuid() });
const noteFields = {
  body: z.string().trim().min(10, "Write at least 10 characters").max(5000),
  wellbeing: z.enum(wellbeingLevels).optional(),
  goals: z.string().trim().max(1500).optional(),
  incidentOccurred: z.boolean().default(false),
  source: z.enum(shiftNoteSources).default("manual"),
  transcript: z.string().trim().max(10_000).optional(),
  /** The incident report this note is about, by its number (INC-2026-0007). */
  incidentNumber: z.string().trim().toUpperCase().regex(INCIDENT_NUMBER, "Incident numbers look like INC-2026-0001").optional(),
};
const createSchema = z.object({ ...noteFields, kind: z.enum(shiftNoteKinds).default("progress") }).strict();
const reviseSchema = z.object({
  body: noteFields.body, wellbeing: z.enum(wellbeingLevels).nullable().optional(), goals: z.string().trim().max(1500).nullable().optional(),
  incidentOccurred: z.boolean().optional(), source: z.enum(shiftNoteSources).optional(), transcript: z.string().trim().max(10_000).nullable().optional(),
  incidentNumber: noteFields.incidentNumber.nullable(),
}).strict();
const reviewSchema = z.object({ decision: z.enum(["approved", "returned"]), comment: z.string().trim().max(1000).optional() }).strict()
  .refine((value) => value.decision === "approved" || Boolean(value.comment && value.comment.length >= 5), { message: "Tell the worker what to change (at least 5 characters)", path: ["comment"] });
const listSchema = z.object({
  status: z.enum(shiftNoteStatuses).optional(), participantId: z.uuid().optional(), authorUserId: z.uuid().optional(), mine: z.enum(["true", "false"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).max(100_000).default(0),
});

const invalid = (reply: FastifyReply, message: string, error?: z.ZodError) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message, ...(error ? { fields: z.flattenError(error).fieldErrors } : {}) } });
const notFound = (reply: FastifyReply, what = "Shift note") => reply.code(404).send({ error: { code: "NOT_FOUND", message: `${what} not found` } });
const forbidden = (reply: FastifyReply, message: string) => reply.code(403).send({ error: { code: "FORBIDDEN", message } });

/** Reviewers see every note in the workspace; everyone else only notes they wrote. */
const canReadAll = (principal: SessionPrincipal) => can(principal, "shift_notes", "read") || can(principal, "shift_notes", "review");
const canReadNote = (principal: SessionPrincipal, note: ShiftNote) => canReadAll(principal) || note.authorUserId === principal.id;

/** A shift the worker may write notes for: assigned to them, started, and finished no more than a week ago. */
function noteWindowOpen(shift: Shift, now = Date.now()) {
  if (shift.status === "in_progress") return true;
  if (shift.status !== "completed") return false;
  const finished = new Date(shift.clockedOutAt ?? shift.endsAt).getTime();
  return now - finished <= LATE_NOTE_WINDOW_MS;
}

export const shiftNoteRoutes: FastifyPluginAsync = async (app) => {
  const incidents = incidentsFor(app);
  /** Each note with the number of the incident report it is linked to, if any. */
  const withIncidents = async (organisationId: string, notes: ShiftNote[]) => {
    if (!incidents || !notes.length) return notes;
    const numbers = await incidents.numbersForNotes(organisationId, notes.map((note) => note.id));
    return notes.map((note) => ({ ...note, incident: numbers.get(note.id) ?? null }));
  };
  const withIncident = async (organisationId: string, note: ShiftNote) => (await withIncidents(organisationId, [note]))[0]!;
  /**
   * The report a note names by number. It must be one this person may link: their own report, one filed for the same
   * shift, or any report when they can see them all. Replies 400 (and returns false) otherwise; null means "no report".
   */
  const incidentFor = async (principal: SessionPrincipal, shiftId: string, number: string | null | undefined, reply: FastifyReply) => {
    if (number === undefined || number === null) return number;
    const fail = () => { reply.code(400).send({ error: { code: "INCIDENT_NOT_FOUND", message: `No incident report ${number} was found for this shift`, fields: { incidentNumber: ["Check the number, or report the incident to get one"] } } }); return false as const; };
    if (!incidents) return fail();
    const found = await incidents.byNumber(principal.organisation.id, number).catch(() => undefined);
    if (!found || !(readsAllIncidents(principal) || found.reportedBy === principal.id || found.shiftId === shiftId)) return fail();
    return { id: found.id, number: found.number };
  };
  const actor = (principal: SessionPrincipal) => ({ id: principal.id, name: `${principal.firstName} ${principal.lastName}`.trim() || principal.email });

  await app.register(multipart, { limits: { fileSize: MAX_SHIFT_NOTE_AUDIO_BYTES, files: 1, fields: 3, fieldSize: 40, fieldNameSize: 40, parts: 5, headerPairs: 40 } });
  app.addHook("preHandler", app.requireAuth);

  const audit = (request: FastifyRequest, action: string, noteId: string, metadata?: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType: "shift_note", entityId: noteId, requestId: request.id, ipAddress: request.ip, metadata });

  /** Reads one audio file from a multipart body. Replies (and returns undefined) on any problem. */
  async function readAudio(request: FastifyRequest, reply: FastifyReply) {
    if (!request.isMultipart()) { reply.code(415).send({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send the recording as multipart form data" } }); return undefined; }
    const tooLarge = () => { reply.code(413).send({ error: { code: "AUDIO_TOO_LARGE", message: `Recordings can be up to ${megabytes} MB` } }); return undefined; };
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_REQUEST_BYTES) return tooLarge();
    let content: Buffer | undefined;
    const fields: Record<string, string> = {};
    try {
      for await (const part of request.parts()) {
        if (part.type === "file") {
          if (part.fieldname !== "audio" || content) { part.file.resume(); continue; }
          content = await part.toBuffer();
        } else if (typeof part.value === "string") fields[part.fieldname] = part.value;
      }
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      if (code === "FST_REQ_FILE_TOO_LARGE") return tooLarge();
      if (code.startsWith("FST_")) { invalid(reply, "Send one recording in the `audio` field"); return undefined; }
      throw error;
    }
    if (!content?.length) { invalid(reply, "Attach a recording in the `audio` field"); return undefined; }
    const detected = detectAudio(content);
    if (!detected) { reply.code(415).send({ error: { code: "UNSUPPORTED_AUDIO", message: "Record in M4A, WebM, Ogg, WAV, MP3 or AAC" } }); return undefined; }
    const duration = fields.durationSeconds === undefined ? undefined : z.coerce.number().int().min(0).max(MAX_SHIFT_NOTE_AUDIO_SECONDS).safeParse(fields.durationSeconds);
    if (duration && !duration.success) { invalid(reply, `Recordings can be up to ${MAX_SHIFT_NOTE_AUDIO_SECONDS / 60} minutes`); return undefined; }
    return { content, detected, durationSeconds: duration?.data };
  }

  /** A shift a supervisor may add a note to: in this organisation, not cancelled, and started within the last 30 days. */
  async function supervisedShift(organisationId: string, shiftId: string, reply: FastifyReply) {
    const now = Date.now();
    const recent = await app.repository.listShifts(organisationId, { from: new Date(now - 30 * 86_400_000), to: new Date(now + 60_000) });
    const shift = recent.find((item) => item.id === shiftId);
    if (!shift) { notFound(reply, "Shift"); return undefined; }
    if (shift.status === "cancelled" || new Date(shift.startsAt).getTime() > now) { reply.code(409).send({ error: { code: "SHIFT_NOT_ACTIONABLE", message: "Notes can be added once a shift has started, and not for cancelled shifts" } }); return undefined; }
    return shift;
  }
  /** The caller's assigned shift (for workers) or 403/404/409 already sent. */
  async function workerShift(request: FastifyRequest, reply: FastifyReply, shiftId: string, requireOpenWindow: boolean) {
    const principal = request.principal!;
    if (!can(principal, "roster", "perform")) { forbidden(reply, "Only the assigned worker can write notes for this shift"); return undefined; }
    const shift = await app.repository.getWorkerShift(principal.organisation.id, shiftId, principal.email);
    if (!shift) { notFound(reply, "Shift"); return undefined; }
    if (requireOpenWindow && !noteWindowOpen(shift)) {
      reply.code(409).send({ error: { code: "SHIFT_NOT_ACTIONABLE", message: shift.status === "completed" ? "Notes can be added up to 7 days after a shift" : "Clock in to this shift before adding notes" } });
      return undefined;
    }
    return shift;
  }

  // ── Notes on one shift ─────────────────────────────────────────────────────
  app.get("/shifts/:shiftId/notes", async (request, reply) => {
    const params = shiftParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Shift");
    const principal = request.principal!;
    if (!canReadAll(principal) && !(await workerShift(request, reply, params.data.shiftId, false))) return reply;
    const { items } = await app.repository.listShiftNotes(principal.organisation.id, { shiftId: params.data.shiftId, limit: 200, offset: 0 });
    return { data: await withIncidents(principal.organisation.id, items) };
  });

  app.post("/shifts/:shiftId/notes", { config: { rateLimit: { max: 60, timeWindow: "1 hour" } } }, async (request, reply) => {
    const params = shiftParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Shift");
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the shift note", parsed.error);
    const principal = request.principal!;
    // A supervisor (anyone who can review notes) may record a note for any shift that has started in the last 30 days,
    // for example when a worker reported by phone. The assigned worker keeps their own, narrower window.
    const supervising = can(principal, "shift_notes", "review");
    const shift = supervising ? await supervisedShift(principal.organisation.id, params.data.shiftId, reply) : await workerShift(request, reply, params.data.shiftId, true);
    if (!shift) return reply;
    const { incidentNumber, ...fields } = parsed.data;
    const incident = await incidentFor(principal, shift.id, incidentNumber, reply);
    if (incident === false) return reply;
    const note = await app.repository.createShiftNote(principal.organisation.id, { shiftId: shift.id, participantId: shift.participantId, authorUserId: principal.id, ...fields, incidentOccurred: fields.incidentOccurred || Boolean(incident) });
    if (incident) await incidents!.linkNote(principal.organisation.id, note.id, incident, actor(principal));
    await audit(request, "shift_note.submitted", note.id, { shiftId: shift.id, kind: note.kind, source: note.source, incidentOccurred: note.incidentOccurred, ...(incident ? { incidentNumber: incident.number } : {}), ...(supervising ? { recordedBySupervisor: true } : {}) });
    engineFor(app)?.emit(principal.organisation.id, "note.submitted", { noteId: note.id });
    return reply.code(201).send({ data: await withIncident(principal.organisation.id, note) });
  });

  /** Speech-to-text for a recording the worker has not submitted yet. Nothing is stored. */
  app.post("/shifts/:shiftId/transcribe", { bodyLimit: MAX_UPLOAD_REQUEST_BYTES, config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (request, reply) => {
    const params = shiftParams.safeParse(request.params);
    if (!params.success) return notFound(reply, "Shift");
    const shift = await workerShift(request, reply, params.data.shiftId, true);
    if (!shift) return reply;
    const principal = request.principal!;
    if (!externalAiAllowed(principal.organisation.id) || !transcriptionConfigured()) return reply.code(503).send({ error: { code: "AI_NOT_CONFIGURED", message: "Transcription is unavailable. Type your note; the recording can still be attached for your supervisor." } });
    const audio = await readAudio(request, reply);
    if (!audio) return reply;
    try {
      const transcript = await transcribeAudio(audio.content, audio.detected);
      await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "shift.note_transcribed", entityType: "shift", entityId: shift.id, requestId: request.id, ipAddress: request.ip, metadata: { bytes: audio.content.length } });
      return { data: { transcript } };
    } catch {
      return reply.code(502).send({ error: { code: "AI_TRANSCRIBE_FAILED", message: "Transcription failed. Type your note; the recording can still be attached." } });
    }
  });

  // ── Review queue and individual notes ──────────────────────────────────────
  app.get("/shift-notes", async (request, reply) => {
    const parsed = listSchema.safeParse(request.query);
    if (!parsed.success) return invalid(reply, "Check the filters", parsed.error);
    const principal = request.principal!;
    const all = canReadAll(principal);
    if (!all && !can(principal, "roster", "perform")) return forbidden(reply, "Your role cannot view shift notes");
    const authorUserId = !all || parsed.data.mine === "true" ? principal.id : parsed.data.authorUserId;
    const { items, total } = await app.repository.listShiftNotes(principal.organisation.id, { status: parsed.data.status, participantId: parsed.data.participantId, authorUserId, limit: parsed.data.limit, offset: parsed.data.offset });
    return { data: await withIncidents(principal.organisation.id, items), meta: { total, limit: parsed.data.limit, offset: parsed.data.offset } };
  });

  app.get("/shift-notes/:noteId", async (request, reply) => {
    const params = noteParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const note = await app.repository.getShiftNote(request.principal!.organisation.id, params.data.noteId);
    if (!note || !canReadNote(request.principal!, note)) return notFound(reply);
    return { data: await withIncident(request.principal!.organisation.id, note) };
  });

  /** The author corrects a note (typically one returned by a reviewer). Approved notes are final. */
  app.patch("/shift-notes/:noteId", async (request, reply) => {
    const params = noteParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = reviseSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the shift note", parsed.error);
    const principal = request.principal!;
    const note = await app.repository.getShiftNote(principal.organisation.id, params.data.noteId);
    if (!note || !canReadNote(principal, note)) return notFound(reply);
    if (note.authorUserId !== principal.id) return forbidden(reply, "Only the author can change this note");
    if (note.status === "approved") return reply.code(409).send({ error: { code: "NOTE_APPROVED", message: "Approved notes cannot be changed. Add a new note instead." } });
    const { incidentNumber, ...changes } = parsed.data;
    const incident = await incidentFor(principal, note.shiftId, incidentNumber, reply);
    if (incident === false) return reply;
    const revised = await app.repository.reviseShiftNote(principal.organisation.id, note.id, incident ? { ...changes, incidentOccurred: true } : changes);
    if (!revised) return notFound(reply);
    if (incident !== undefined && incidents) await incidents.linkNote(principal.organisation.id, note.id, incident, actor(principal));
    await audit(request, "shift_note.revised", note.id, { previousStatus: note.status });
    engineFor(app)?.emit(principal.organisation.id, "note.submitted", { noteId: note.id });
    return { data: await withIncident(principal.organisation.id, revised) };
  });

  app.put("/shift-notes/:noteId/audio", { bodyLimit: MAX_UPLOAD_REQUEST_BYTES, config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    const params = noteParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const principal = request.principal!;
    const note = await app.repository.getShiftNote(principal.organisation.id, params.data.noteId);
    if (!note || !canReadNote(principal, note)) return notFound(reply);
    if (note.authorUserId !== principal.id) return forbidden(reply, "Only the author can attach a recording");
    if (note.status === "approved") return reply.code(409).send({ error: { code: "NOTE_APPROVED", message: "Approved notes cannot be changed" } });
    const audio = await readAudio(request, reply);
    if (!audio) return reply;
    const updated = await app.repository.attachShiftNoteAudio(principal.organisation.id, note.id, { content: audio.content, contentType: audio.detected.contentType, durationSeconds: audio.durationSeconds });
    if (!updated) return notFound(reply);
    await audit(request, "shift_note.audio_attached", note.id, { bytes: audio.content.length, contentType: audio.detected.contentType });
    return { data: updated };
  });

  app.get("/shift-notes/:noteId/audio", async (request, reply) => {
    const params = noteParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const principal = request.principal!;
    const note = await app.repository.getShiftNote(principal.organisation.id, params.data.noteId);
    if (!note || !canReadNote(principal, note)) return notFound(reply);
    const audio = await app.repository.getShiftNoteAudio(principal.organisation.id, note.id);
    if (!audio) return notFound(reply, "Recording");
    if (note.authorUserId !== principal.id) await audit(request, "shift_note.audio_played", note.id);
    return reply
      .header("content-type", audio.contentType)
      .header("content-length", audio.content.length)
      .header("cache-control", "private, no-store")
      .header("x-content-type-options", "nosniff")
      .header("content-security-policy", "default-src 'none'; sandbox")
      .send(audio.content);
  });

  app.post("/shift-notes/:noteId/review", async (request, reply) => {
    const params = noteParams.safeParse(request.params);
    if (!params.success) return notFound(reply);
    const parsed = reviewSchema.safeParse(request.body);
    if (!parsed.success) return invalid(reply, "Check the review", parsed.error);
    const principal = request.principal!;
    if (!can(principal, "shift_notes", "review")) return forbidden(reply, "Your role cannot review shift notes");
    const note = await app.repository.getShiftNote(principal.organisation.id, params.data.noteId);
    if (!note) return notFound(reply);
    if (note.authorUserId === principal.id) return forbidden(reply, "Someone else must review your own note");
    const result = await app.repository.reviewShiftNote(principal.organisation.id, note.id, principal.id, parsed.data.decision, parsed.data.comment);
    if (!result.ok) return result.reason === "not_found" ? notFound(reply) : reply.code(409).send({ error: { code: "NOTE_NOT_REVIEWABLE", message: "This note is not awaiting review" } });
    await audit(request, `shift_note.${parsed.data.decision}`, note.id, { comment: parsed.data.comment });
    return { data: await withIncident(principal.organisation.id, result.note) };
  });
};
