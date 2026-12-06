/**
 * Repeating client schedules and the roster builder.
 *
 *   GET    /schedules[?participantId]          every schedule (or one participant's), with its next dates
 *   POST   /schedules                          a new schedule; its shifts are added straight away unless buildNow is false
 *   PATCH  /schedules/:id                      change it; applyToFuture (default true) moves the upcoming shifts it made
 *   DELETE /schedules/:id?removeFuture=true    delete it; optionally cancel its upcoming shifts
 *   POST   /schedules/:id/skip   {occursOn}    leave one date out (its shift, if built and not started, is cancelled)
 *   DELETE /schedules/:id/skip/:occursOn       put a skipped date back
 *   POST   /schedules/build      {scheduleId?, dryRun?}  build the roster now
 *   GET    /roster/settings, PATCH /roster/settings      how far ahead it builds, and whether shifts start as drafts
 *
 * Reading needs roster read; everything else roster manage. Shifts made by hand are never touched.
 */
import type { FastifyError, FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import { engineFor } from "../bots/engine.js";
import { RosterUpdateNeeded, type ScheduleInput } from "../roster/store.js";
import { rosterFor } from "../roster/shared.js";
import { refreshCache } from "../trash/shared.js";
import { errorHandler } from "../http/errors.js";

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-01");
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 09:30");
const fields = {
  days: z.array(z.number().int().min(1).max(7)).min(1, "Choose at least one day").max(7).transform((days) => [...new Set(days)].sort((a, b) => a - b)),
  startTime: time, endTime: time,
  everyWeeks: z.union([z.literal(1), z.literal(2)]),
  startsOn: isoDay, endsOn: isoDay.nullable().optional(),
  location: z.string().trim().max(200), notes: z.string().trim().max(1000),
  supportRateId: z.string().uuid().nullable().optional(), preferredEmployeeId: z.string().uuid().nullable().optional(),
  paused: z.boolean(),
};
const sameTime = (item: { startTime?: string; endTime?: string }) => !item.startTime || !item.endTime || item.startTime !== item.endTime;
const endsAfter = (item: { startsOn?: string; endsOn?: string | null }) => !item.startsOn || !item.endsOn || item.endsOn >= item.startsOn;
const createSchema = z.object({ participantId: z.string().uuid(), ...fields, location: fields.location.default(""), notes: fields.notes.default(""), paused: fields.paused.default(false), everyWeeks: fields.everyWeeks.default(1), buildNow: z.boolean().default(true) }).strict()
  .refine(sameTime, { message: "The end time must be different from the start", path: ["endTime"] }).refine(endsAfter, { message: "The end date must be on or after the start date", path: ["endsOn"] });
const updateSchema = z.object({ ...Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, value.optional()])) as { [K in keyof typeof fields]: z.ZodOptional<(typeof fields)[K]> }, applyToFuture: z.boolean().default(true) }).strict()
  .refine(sameTime, { message: "The end time must be different from the start", path: ["endTime"] }).refine(endsAfter, { message: "The end date must be on or after the start date", path: ["endsOn"] });
const params = z.object({ id: z.string().uuid() });

export const scheduleRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);
  const store = rosterFor(app); // made while registering, so it closes with the app
  const roster = () => store;
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Repeating schedules need the database to be set up." } });
  const updateNeeded = (reply: FastifyReply) => reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Repeating schedules arrive with a database update. Ask whoever runs VivaWorkbench to apply the latest update." } });
  const forbidden = (reply: FastifyReply, what = "change the roster") => reply.code(403).send({ error: { code: "FORBIDDEN", message: `You need permission to ${what}.` } });
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "That schedule was not found in this workspace" } });
  app.setErrorHandler((error, request, reply) => (error instanceof RosterUpdateNeeded ? updateNeeded(reply) : errorHandler(error as FastifyError, request, reply)));
  const linkProblem = (reply: FastifyReply, which: string) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: which === "participant" ? "That participant was not found" : which === "worker" ? "That worker was not found" : "That support item was not found", fields: { [which === "participant" ? "participantId" : which === "worker" ? "preferredEmployeeId" : "supportRateId"]: ["Choose again"] } } });
  /** After shifts are added or changed elsewhere, cached rosters refresh, and open shifts go to the open-shift bot. */
  const settle = async (organisationId: string, open: number) => {
    await Promise.resolve(refreshCache(app, organisationId)).catch(() => undefined);
    if (open) engineFor(app)?.emit(organisationId, "shift.opened");
  };

  app.get("/schedules", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "read") || principal.role === "support_worker") return forbidden(reply, "see repeating schedules");
    const query = z.object({ participantId: z.string().uuid().optional() }).safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the participant" } });
    if (!roster()) return unavailable(reply);
    return { data: await roster()!.listSchedules(principal.organisation.id, query.data.participantId) };
  });

  app.post("/schedules", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "manage")) return forbidden(reply);
    const parsed = createSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the schedule", fields: z.flattenError(parsed.error).fieldErrors } });
    if (!roster()) return unavailable(reply);
    const { buildNow, ...input } = parsed.data;
    const problem = await roster()!.checkLinks(principal.organisation.id, input);
    if (problem) return linkProblem(reply, problem);
    const id = await roster()!.createSchedule(principal.organisation.id, principal.id, input as ScheduleInput);
    const built = buildNow && !input.paused ? await roster()!.build(principal.organisation.id, { actorUserId: principal.id, scheduleId: id }) : undefined;
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "schedule.created", entityType: "schedule", entityId: id, requestId: request.id, ipAddress: request.ip, metadata: { days: input.days.length, everyWeeks: input.everyWeeks, shifts: built?.created.length ?? 0 } });
    if (built) await settle(principal.organisation.id, built.created.filter((shift) => !shift.employeeId).length);
    return reply.code(201).send({ data: { schedule: await roster()!.getSchedule(principal.organisation.id, id), built: built ? { created: built.created.length, open: built.created.filter((shift) => !shift.employeeId).length, weeks: built.weeks, status: built.status, notes: [...new Set(built.created.flatMap((shift) => (shift.why ? [shift.why] : [])))] } : undefined } });
  });

  app.patch("/schedules/:id", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "manage")) return forbidden(reply);
    const id = params.safeParse(request.params);
    if (!id.success) return notFound(reply);
    const parsed = updateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the schedule", fields: z.flattenError(parsed.error).fieldErrors } });
    if (!roster()) return unavailable(reply);
    const { applyToFuture, ...input } = parsed.data;
    const problem = await roster()!.checkLinks(principal.organisation.id, input);
    if (problem) return linkProblem(reply, problem);
    const current = await roster()!.getSchedule(principal.organisation.id, id.data.id);
    if (!current) return notFound(reply);
    const startTime = input.startTime ?? current.startTime, endTime = input.endTime ?? current.endTime;
    const startsOn = input.startsOn ?? current.startsOn, endsOn = input.endsOn === undefined ? current.endsOn : input.endsOn;
    if (startTime === endTime) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "The end time must be different from the start", fields: { endTime: ["Change the end time"] } } });
    if (endsOn && endsOn < startsOn) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "The end date must be on or after the start date", fields: { endsOn: ["Change the end date"] } } });
    const result = await roster()!.updateSchedule(principal.organisation.id, id.data.id, input, applyToFuture);
    if (!result) return notFound(reply);
    // New dates the changed pattern lands on are added now (paused schedules add nothing).
    const built = result.after.paused ? undefined : await roster()!.build(principal.organisation.id, { actorUserId: principal.id, scheduleId: id.data.id });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "schedule.updated", entityType: "schedule", entityId: id.data.id, requestId: request.id, ipAddress: request.ip, metadata: { applyToFuture, moved: result.moved, removed: result.removed, added: built?.created.length ?? 0, paused: result.after.paused } });
    await settle(principal.organisation.id, built?.created.filter((shift) => !shift.employeeId).length ?? 0);
    return { data: { schedule: await roster()!.getSchedule(principal.organisation.id, id.data.id), moved: result.moved, removed: result.removed, added: built?.created.length ?? 0 } };
  });

  app.delete("/schedules/:id", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "manage")) return forbidden(reply);
    const id = params.safeParse(request.params);
    const query = z.object({ removeFuture: z.enum(["true", "false"]).default("false") }).safeParse(request.query);
    if (!id.success || !query.success) return notFound(reply);
    if (!roster()) return unavailable(reply);
    const result = await roster()!.deleteSchedule(principal.organisation.id, id.data.id, query.data.removeFuture === "true");
    if (!result) return notFound(reply);
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "schedule.deleted", entityType: "schedule", entityId: id.data.id, requestId: request.id, ipAddress: request.ip, metadata: { cancelled: result.cancelled } });
    await settle(principal.organisation.id, 0);
    return { data: { deleted: true, cancelled: result.cancelled } };
  });

  app.post("/schedules/:id/skip", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "manage")) return forbidden(reply);
    const id = params.safeParse(request.params);
    const body = z.object({ occursOn: isoDay }).strict().safeParse(request.body);
    if (!id.success) return notFound(reply);
    if (!body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose the date to skip" } });
    if (!roster()) return unavailable(reply);
    const result = await roster()!.skip(principal.organisation.id, id.data.id, body.data.occursOn, principal.id);
    if (!result) return notFound(reply);
    if (result.started) return reply.code(409).send({ error: { code: "SHIFT_STARTED", message: "That shift has already started, so it can't be skipped. Future builds will still leave this date out." } });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "schedule.skipped", entityType: "schedule", entityId: id.data.id, requestId: request.id, ipAddress: request.ip, metadata: { cancelled: result.cancelled } });
    await settle(principal.organisation.id, 0);
    return { data: { skipped: true, cancelled: result.cancelled } };
  });

  app.delete("/schedules/:id/skip/:occursOn", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "manage")) return forbidden(reply);
    const parsed = z.object({ id: z.string().uuid(), occursOn: isoDay }).safeParse(request.params);
    if (!parsed.success) return notFound(reply);
    if (!roster()) return unavailable(reply);
    const result = await roster()!.unskip(principal.organisation.id, parsed.data.id, parsed.data.occursOn);
    if (!result) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "That date was not skipped" } });
    // A date with no shift yet is added by the next build; build this schedule now so it appears straight away.
    const built = await roster()!.build(principal.organisation.id, { actorUserId: principal.id, scheduleId: parsed.data.id });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "schedule.unskipped", entityType: "schedule", entityId: parsed.data.id, requestId: request.id, ipAddress: request.ip, metadata: { restored: result.restored, added: built.created.length } });
    await settle(principal.organisation.id, built.created.filter((shift) => !shift.employeeId).length);
    return { data: { restored: result.restored, added: built.created.length } };
  });

  app.post("/schedules/build", { config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "manage")) return forbidden(reply);
    const body = z.object({ scheduleId: z.string().uuid().optional(), dryRun: z.boolean().default(false) }).strict().safeParse(request.body ?? {});
    if (!body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check what to build" } });
    if (!roster()) return unavailable(reply);
    const result = await roster()!.build(principal.organisation.id, { actorUserId: principal.id, scheduleId: body.data.scheduleId, dryRun: body.data.dryRun });
    const shifts = body.data.dryRun ? result.planned : result.created;
    if (!body.data.dryRun) {
      await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "roster.built", entityType: "organisation", entityId: principal.organisation.id, requestId: request.id, ipAddress: request.ip, metadata: { created: result.created.length, open: result.created.filter((shift) => !shift.employeeId).length, schedules: result.schedules } });
      await settle(principal.organisation.id, result.created.filter((shift) => !shift.employeeId).length);
    }
    return { data: { dryRun: body.data.dryRun, weeks: result.weeks, status: result.status, schedules: result.schedules, count: shifts.length, open: shifts.filter((shift) => !shift.employeeId).length,
      shifts: shifts.slice(0, 200).map((shift) => ({ shiftId: shift.shiftId, scheduleId: shift.scheduleId, participantName: shift.participantName, occursOn: shift.occursOn, startsAt: shift.startsAt, endsAt: shift.endsAt, workerName: shift.workerName, why: shift.why })),
      waiting: result.waiting, endingSoon: result.endingSoon } };
  });

  app.get("/roster/settings", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "read") || principal.role === "support_worker") return forbidden(reply, "see roster settings");
    if (!roster()) return unavailable(reply);
    return { data: await roster()!.settings(principal.organisation.id) };
  });
  app.patch("/roster/settings", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "manage")) return forbidden(reply);
    const body = z.object({ buildWeeks: z.number().int().min(1).max(8).optional(), buildStatus: z.enum(["draft", "published"]).optional() }).strict().safeParse(request.body);
    if (!body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Build between 1 and 8 weeks ahead" } });
    if (!roster()) return unavailable(reply);
    const saved = await roster()!.saveSettings(principal.organisation.id, body.data);
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "roster.settings_updated", entityType: "organisation", entityId: principal.organisation.id, requestId: request.id, ipAddress: request.ip, metadata: saved });
    return { data: saved };
  });
};
