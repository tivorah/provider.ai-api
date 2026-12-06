/**
 * Shift offers: a coordinator offers an unassigned shift to a worker; the worker accepts or declines.
 * Accepting assigns the shift to them straight away, with the same checks a coordinator's assignment gets
 * (the shift must still be free and must not overlap the worker's other shifts).
 */
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { requirePermission } from "../auth/permissions.js";
import { engineFor } from "../bots/engine.js";

const id = z.string().uuid();
const refusal: Record<string, [number, string, string]> = {
  shift_not_found: [404, "NOT_FOUND", "Shift not found"],
  worker_not_found: [404, "NOT_FOUND", "That person is not in your team"],
  shift_unavailable: [409, "SHIFT_UNAVAILABLE", "Only an upcoming shift without a worker can be offered"],
  already_offered: [409, "ALREADY_OFFERED", "This shift has already been offered to that person"],
  clash: [409, "SHIFT_CLASH", "They already have a shift at that time"],
  not_found: [404, "NOT_FOUND", "Offer not found"],
  not_pending: [409, "OFFER_CLOSED", "This offer has already been answered or withdrawn"],
  expired: [409, "OFFER_EXPIRED", "This offer has expired"],
  shift_taken: [409, "SHIFT_TAKEN", "This shift has already been filled"],
};

export const shiftOfferRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);

  app.post("/shifts/:shiftId/offers", { preHandler: requirePermission("roster", "manage"), config: { rateLimit: { max: 120, timeWindow: "1 hour" } } }, async (request, reply) => {
    const params = z.object({ shiftId: id }).safeParse(request.params);
    const body = z.object({ employeeId: id, message: z.string().trim().max(500).default("") }).strict().safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Choose a shift and a worker" } });
    const principal = request.principal!;
    // An offer lapses after two days, so a forgotten one cannot be accepted long after the roster moved on.
    const result = await app.repository.createShiftOffer(principal.organisation.id, principal.id, { shiftId: params.data.shiftId, employeeId: body.data.employeeId, message: body.data.message, expiresAt: new Date(Date.now() + 48 * 3_600_000) });
    if (!result.ok) { const [status, code, message] = refusal[result.reason]!; return reply.code(status).send({ error: { code, message } }); }
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "shift.offered", entityType: "shift", entityId: result.offer.shiftId, requestId: request.id, ipAddress: request.ip, metadata: { offerId: result.offer.id, employeeId: result.offer.employeeId } });
    // The worker hears about it by email as well as in the workspace.
    engineFor(app)?.offerMade(principal.organisation.id, result.offer.id);
    return reply.code(201).send({ data: result.offer });
  });

  // Coordinators: the offers made for one shift, or everything recent.
  app.get("/shift-offers", { preHandler: requirePermission("roster", "manage") }, async (request, reply) => {
    const query = z.object({ shiftId: id.optional() }).safeParse(request.query);
    if (!query.success) return reply.code(400).send({ error: { code: "INVALID_FILTER", message: "Check the shift" } });
    return { data: await app.repository.listShiftOffers(request.principal!.organisation.id, { shiftId: query.data.shiftId }) };
  });

  // Anyone signed in: the offers waiting for them. Matched on their own email, so nobody can read another person's offers.
  app.get("/shift-offers/mine", async (request) => ({ data: await app.repository.listShiftOffers(request.principal!.organisation.id, { workerEmail: request.principal!.email, status: "pending" }) }));

  for (const decision of ["accept", "decline"] as const) {
    app.post(`/shift-offers/:offerId/${decision}`, { config: { rateLimit: { max: 60, timeWindow: "1 hour" } } }, async (request, reply) => {
      const params = z.object({ offerId: id }).safeParse(request.params);
      if (!params.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Offer not found" } });
      const principal = request.principal!;
      const result = await app.repository.respondShiftOffer(principal.organisation.id, params.data.offerId, principal.email, decision);
      if (!result.ok) { const [status, code, message] = refusal[result.reason]!; return reply.code(status).send({ error: { code, message } }); }
      await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: decision === "accept" ? "shift.offer_accepted" : "shift.offer_declined", entityType: "shift", entityId: result.offer.shiftId, requestId: request.id, ipAddress: request.ip, metadata: { offerId: result.offer.id, employeeId: result.offer.employeeId } });
      return { data: result.offer };
    });
  }

  app.delete("/shift-offers/:offerId", { preHandler: requirePermission("roster", "manage") }, async (request, reply) => {
    const params = z.object({ offerId: id }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Offer not found" } });
    const principal = request.principal!;
    if (!(await app.repository.withdrawShiftOffer(principal.organisation.id, params.data.offerId))) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "No open offer to withdraw" } });
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "shift.offer_withdrawn", entityType: "shift_offer", entityId: params.data.offerId, requestId: request.id, ipAddress: request.ip, metadata: {} });
    return reply.code(204).send();
  });
};
