/**
 * Trash: what has been deleted in the last 30 days, with the choice to put each thing back or delete it for good.
 * A person sees (and can act on) only the kinds of record they are allowed to delete in the first place.
 */
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import type { SessionPrincipal } from "../domain.js";
import { refreshCache, trashFor, trashReady } from "../trash/shared.js";
import { TRASH_DAYS, trashKinds, trashKindTitle, TrashRefusal, type TrashKind } from "../trash/store.js";

const mayManage = (principal: SessionPrincipal, kind: TrashKind) => (kind === "candidate" ? can(principal, "recruitment", "manage") : kind === "bot" ? can(principal, "organisation", "admin") : kind === "employee" ? can(principal, "workforce", "manage") : can(principal, "participants", "manage"));
const allowedKinds = (principal: SessionPrincipal) => trashKinds.filter((kind) => mayManage(principal, kind));
const id = z.string().uuid();

export const trashRoutes: FastifyPluginAsync = async (app) => {
  const trash = trashFor(app);
  app.addHook("preHandler", app.requireAuth);
  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Trash needs the database to be set up." } });
  const forbidden = (reply: FastifyReply) => reply.code(403).send({ error: { code: "FORBIDDEN", message: "Your organisation role does not allow this action" } });
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: { code: "NOT_FOUND", message: "That is no longer in Trash" } });
  const audit = (request: { principal?: SessionPrincipal; id: string; ip: string }, action: string, entityId: string | undefined, metadata: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType: "trash_item", entityId, requestId: request.id, ipAddress: request.ip, metadata });

  // Once an hour, remove whatever has been in Trash for more than 30 days.
  const timer = trash ? setInterval(() => { trash.sweep().catch((error) => app.log.error({ message: (error as Error).message }, "trash sweep failed")); }, 3_600_000) : undefined;
  timer?.unref();
  app.addHook("onClose", async () => { if (timer) clearInterval(timer); });

  app.get("/trash", async (request, reply) => {
    const kinds = allowedKinds(request.principal!);
    if (!kinds.length) return forbidden(reply);
    if (!trash) return unavailable(reply);
    if (!(await trash.ready())) return { data: { items: [], days: TRASH_DAYS, kinds: kinds.map((kind) => ({ kind, title: trashKindTitle(kind) })), ready: false } };
    return { data: { items: await trash.list(request.principal!.organisation.id, kinds), days: TRASH_DAYS, kinds: kinds.map((kind) => ({ kind, title: trashKindTitle(kind) })), ready: true } };
  });

  app.post("/trash/:trashId/restore", async (request, reply) => {
    const params = z.object({ trashId: id }).safeParse(request.params);
    if (!trash) return unavailable(reply);
    const principal = request.principal!;
    const item = params.success ? await trash.find(principal.organisation.id, params.data.trashId) : undefined;
    if (!item) return notFound(reply);
    if (!mayManage(principal, item.kind)) return forbidden(reply);
    try {
      if (!(await trash.restore(principal.organisation.id, item.id))) return notFound(reply);
    } catch (error) {
      if (error instanceof TrashRefusal) return reply.code(409).send({ error: { code: error.code, message: error.message } });
      throw error;
    }
    await refreshCache(app, principal.organisation.id);
    await audit(request, "trash.restored", item.id, { kind: item.kind });
    return { data: { restored: true, kind: item.kind } };
  });

  // Delete one thing for good.
  app.delete("/trash/:trashId", async (request, reply) => {
    const params = z.object({ trashId: id }).safeParse(request.params);
    if (!trash) return unavailable(reply);
    const principal = request.principal!;
    const item = params.success ? await trash.find(principal.organisation.id, params.data.trashId) : undefined;
    if (!item) return notFound(reply);
    if (!mayManage(principal, item.kind)) return forbidden(reply);
    await trash.purge(principal.organisation.id, item.id);
    await audit(request, "trash.deleted_permanently", item.id, { kind: item.kind });
    return reply.code(204).send();
  });

  // Empty Trash: everything this person is allowed to delete, for good.
  app.delete("/trash", async (request, reply) => {
    const kinds = allowedKinds(request.principal!);
    if (!kinds.length) return forbidden(reply);
    if (!trash) return unavailable(reply);
    const removed = await trash.empty(request.principal!.organisation.id, kinds);
    await audit(request, "trash.emptied", undefined, { removed });
    return { data: { removed } };
  });

  // Delete a job applicant (with their resume and cover letter) by moving them to Trash.
  app.delete("/candidates/:candidateId", async (request, reply) => {
    const principal = request.principal!;
    if (!can(principal, "recruitment", "manage")) return forbidden(reply);
    const params = z.object({ candidateId: id }).safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Invalid candidate identifier" } });
    if (!trash) return unavailable(reply);
    if (!(await trashReady(trash, reply))) return reply;
    const trashId = await trash.moveToTrash(principal.organisation.id, "candidate", params.data.candidateId, principal.id);
    if (!trashId) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Candidate not found" } });
    await refreshCache(app, principal.organisation.id);
    await app.repository.appendAudit({ organisationId: principal.organisation.id, actorUserId: principal.id, action: "candidate.moved_to_trash", entityType: "candidate", entityId: params.data.candidateId, requestId: request.id, ipAddress: request.ip, metadata: { trashId } });
    return reply.code(204).send();
  });
};
