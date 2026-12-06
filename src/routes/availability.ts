/**
 * When workers can work, and who suits a shift.
 *
 *   GET/PUT  /me/availability                 a worker's own weekly hours ({windows} or {notSet: true})
 *   POST     /me/time-off, DELETE /me/time-off/:id  their own leave and unavailable dates
 *   GET/PUT  /employees/:id/availability      the same for one worker (workforce or roster managers)
 *   POST     /employees/:id/time-off, DELETE /employees/:id/time-off/:leaveId
 *   GET      /availability                    everyone's, for the roster and the team list
 *   GET      /availability/warnings?from&to   assigned shifts whose worker is away or outside their hours
 *   GET      /availability/check?employeeId&startsAt&endsAt[&shiftId&participantId]   one worker, one time
 *   GET      /shifts/:id/matches              who can take a shift, best first, and who cannot and why
 */
import type { FastifyError, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import { errorHandler } from "../http/errors.js";
import type { AvailabilityWindow } from "../roster/matching.js";
import { rosterFor } from "../roster/shared.js";
import { RosterUpdateNeeded } from "../roster/store.js";

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-01");
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 09:30");
const windowSchema = z.object({ weekday: z.number().int().min(1).max(7), starts: time, ends: z.union([time, z.literal("24:00")]) }).strict().refine((window) => window.ends > window.starts, { message: "Each finish time must be after its start" });
const availabilitySchema = z.union([z.object({ windows: z.array(windowSchema).max(42) }).strict(), z.object({ notSet: z.literal(true) }).strict()]);
const leaveSchema = z.object({ startsOn: isoDay, endsOn: isoDay, kind: z.enum(["leave", "unavailable"]).default("leave"), note: z.string().trim().max(120).default("") }).strict().refine((leave) => leave.endsOn >= leave.startsOn, { message: "The last day must be on or after the first", path: ["endsOn"] });
const DAY = 86_400_000;

/** Overlapping or touching windows on the same day become one. */
export function mergeWindows(windows: AvailabilityWindow[]): AvailabilityWindow[] {
  const sorted = [...windows].sort((a, b) => a.weekday - b.weekday || a.starts.localeCompare(b.starts));
  const merged: AvailabilityWindow[] = [];
  for (const window of sorted) {
    const last = merged.at(-1);
    if (last && last.weekday === window.weekday && window.starts <= last.ends) { if (window.ends > last.ends) last.ends = window.ends; continue; }
    merged.push({ ...window });
  }
  return merged;
}

export const availabilityRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);
  const store = rosterFor(app); // made while registering, so it closes with the app
  const roster = () => store;
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Availability needs the database to be set up." } });
  const forbidden = (reply: FastifyReply, what: string) => reply.code(403).send({ error: { code: "FORBIDDEN", message: `You need permission to ${what}.` } });
  app.setErrorHandler((error, request, reply) => (error instanceof RosterUpdateNeeded
    ? reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Availability arrives with a database update. Ask whoever runs VivaWorkbench to apply the latest update." } })
    : errorHandler(error as FastifyError, request, reply)));
  type Principal = NonNullable<FastifyRequest["principal"]>;
  const manages = (principal: Principal) => can(principal, "workforce", "manage") || can(principal, "roster", "manage");
  const reads = (principal: Principal) => principal.role !== "support_worker" && (can(principal, "workforce", "read") || can(principal, "roster", "read"));

  /** The worker record for the signed-in person in this business. */
  const self = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!roster()) { unavailable(reply); return undefined; }
    const principal = request.principal!;
    const employee = await roster()!.employeeByEmail(principal.organisation.id, principal.email);
    if (!employee) { reply.code(404).send({ error: { code: "NOT_A_WORKER", message: "Your sign-in isn't linked to a worker record in this business, so there's no availability to set." } }); return undefined; }
    return employee;
  };
  const worker = async (request: FastifyRequest, reply: FastifyReply, action: "read" | "manage") => {
    const principal = request.principal!;
    if (action === "read" ? !reads(principal) : !manages(principal)) { forbidden(reply, action === "read" ? "see the team's availability" : "change someone's availability"); return undefined; }
    const id = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!id.success) { reply.code(404).send({ error: { code: "NOT_FOUND", message: "Worker not found" } }); return undefined; }
    if (!roster()) { unavailable(reply); return undefined; }
    const employee = await roster()!.employee(principal.organisation.id, id.data.id);
    if (!employee) { reply.code(404).send({ error: { code: "NOT_FOUND", message: "Worker not found" } }); return undefined; }
    return employee;
  };
  const show = async (organisationId: string, employee: { id: string; firstName: string; lastName: string }) => ({ employeeId: employee.id, name: `${employee.firstName} ${employee.lastName}`, ...(await roster()!.availabilityOf(organisationId, employee.id)) });
  const save = async (request: FastifyRequest, reply: FastifyReply, employee: { id: string; firstName: string; lastName: string }, own: boolean) => {
    const principal = request.principal!;
    const parsed = availabilitySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the times: each finish must be after its start", fields: z.flattenError(parsed.error).fieldErrors } });
    if ("notSet" in parsed.data) await roster()!.clearAvailability(principal.organisation.id, employee.id);
    else await roster()!.setAvailability(principal.organisation.id, employee.id, mergeWindows(parsed.data.windows), principal.id);
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "availability.updated", entityType: "employee", entityId: employee.id, requestId: request.id, ipAddress: request.ip, metadata: { own, windows: "windows" in parsed.data ? parsed.data.windows.length : 0 } });
    return { data: await show(principal.organisation.id, employee) };
  };
  const addLeave = async (request: FastifyRequest, reply: FastifyReply, employee: { id: string; firstName: string; lastName: string }, own: boolean) => {
    const principal = request.principal!;
    const parsed = leaveSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the dates", fields: z.flattenError(parsed.error).fieldErrors } });
    const result = await roster()!.addLeave(principal.organisation.id, employee.id, parsed.data, principal.id);
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "availability.leave_added", entityType: "employee", entityId: employee.id, requestId: request.id, ipAddress: request.ip, metadata: { own, kind: parsed.data.kind, clashes: result.clashes.length } });
    return reply.code(201).send({ data: { id: result.id, clashes: own ? result.clashes.map(({ shiftId, startsAt }) => ({ shiftId, startsAt })) : result.clashes, availability: await show(principal.organisation.id, employee) } });
  };
  const removeLeave = async (request: FastifyRequest, reply: FastifyReply, employee: { id: string; firstName: string; lastName: string }, own: boolean) => {
    const principal = request.principal!;
    const leaveId = z.object({ leaveId: z.string().uuid() }).safeParse(request.params);
    if (!leaveId.success || !(await roster()!.removeLeave(principal.organisation.id, employee.id, leaveId.data.leaveId))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "That leave was not found" } });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "availability.leave_removed", entityType: "employee", entityId: employee.id, requestId: request.id, ipAddress: request.ip, metadata: { own } });
    return { data: await show(principal.organisation.id, employee) };
  };

  app.get("/me/availability", async (request, reply) => { const employee = await self(request, reply); return employee ? { data: await show(request.principal!.organisation.id, employee) } : reply; });
  app.put("/me/availability", async (request, reply) => { const employee = await self(request, reply); return employee ? save(request, reply, employee, true) : reply; });
  app.post("/me/time-off", async (request, reply) => { const employee = await self(request, reply); return employee ? addLeave(request, reply, employee, true) : reply; });
  app.delete("/me/time-off/:leaveId", async (request, reply) => { const employee = await self(request, reply); return employee ? removeLeave(request, reply, employee, true) : reply; });

  app.get("/employees/:id/availability", async (request, reply) => { const employee = await worker(request, reply, "read"); return employee ? { data: await show(request.principal!.organisation.id, employee) } : reply; });
  app.put("/employees/:id/availability", async (request, reply) => { const employee = await worker(request, reply, "manage"); return employee ? save(request, reply, employee, false) : reply; });
  app.post("/employees/:id/time-off", async (request, reply) => { const employee = await worker(request, reply, "manage"); return employee ? addLeave(request, reply, employee, false) : reply; });
  app.delete("/employees/:id/time-off/:leaveId", async (request, reply) => { const employee = await worker(request, reply, "manage"); return employee ? removeLeave(request, reply, employee, false) : reply; });

  app.get("/availability", async (request, reply) => {
    if (!reads(request.principal!)) return forbidden(reply, "see the team's availability");
    if (!roster()) return unavailable(reply);
    return { data: await roster()!.team(request.principal!.organisation.id) };
  });

  app.get("/availability/warnings", async (request, reply) => {
    if (!reads(request.principal!)) return forbidden(reply, "see the roster");
    const query = z.object({ from: z.iso.datetime({ offset: true }).optional(), to: z.iso.datetime({ offset: true }).optional() }).safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: "Use ISO 8601 date-times for from and to" } });
    if (!roster()) return unavailable(reply);
    const from = query.data.from ? new Date(query.data.from) : new Date(Date.now() - DAY);
    const to = query.data.to ? new Date(query.data.to) : new Date(from.getTime() + 60 * DAY);
    if (to <= from || to.getTime() - from.getTime() > 120 * DAY) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: "Ask for at most 120 days" } });
    return { data: await roster()!.warnings(request.principal!.organisation.id, from, to) };
  });

  app.get("/availability/check", async (request, reply) => {
    if (!reads(request.principal!)) return forbidden(reply, "see the roster");
    const query = z.object({ employeeId: z.string().uuid(), startsAt: z.iso.datetime({ offset: true }), endsAt: z.iso.datetime({ offset: true }), shiftId: z.string().uuid().optional(), participantId: z.string().uuid().optional() }).safeParse(request.query);
    if (!query.success || new Date(query.data.endsAt) <= new Date(query.data.startsAt)) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose a worker and a start and end" } });
    if (!roster()) return unavailable(reply);
    const result = await roster()!.check(request.principal!.organisation.id, query.data.employeeId, { id: query.data.shiftId, startsAt: new Date(query.data.startsAt).toISOString(), endsAt: new Date(query.data.endsAt).toISOString(), participantId: query.data.participantId });
    if (!result) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Worker not found" } });
    return { data: result };
  });

  app.get("/shifts/:id/matches", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "roster", "manage")) return forbidden(reply, "assign workers");
    const id = z.object({ id: z.string().uuid() }).safeParse(request.params);
    if (!id.success) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Shift not found" } });
    if (!roster()) return unavailable(reply);
    const shift = await roster()!.shift(principal.organisation.id, id.data.id);
    if (!shift) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Shift not found" } });
    const result = await roster()!.match(principal.organisation.id, shift);
    return { data: { matches: result.matches.slice(0, 8), skipped: result.skipped.filter((item) => item.reason !== "Not an active worker").slice(0, 20) } };
  });
};
