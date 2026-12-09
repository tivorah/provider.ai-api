/**
 * Removing a team member or a participant.
 *
 * Someone with history (shifts, pay, invoices, a service agreement) cannot be deleted: those records have to be kept,
 * and the database refuses anyway. They can be marked as having left (a worker) or have their record closed
 * (a participant), which takes them off everything that is still to come. Someone with no history, typically
 * added by mistake, can be deleted: they go to Trash for 30 days with everything on their record.
 *
 * Each screen first asks what removing would mean (`GET …/removal`) and shows that before anyone confirms.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import { engineFor } from "../bots/engine.js";
import { createDatabaseClient } from "../db/connection.js";
import { MemoryRepository } from "../repositories/index.js";
import { refreshCache, trashFor, trashReady } from "../trash/shared.js";

const id = z.object({ id: z.string().uuid() });
const n = (value: unknown) => Number(value ?? 0);
/** Postgres refused because another record points at this one (a shift was added a moment ago, say). */
const referenced = (error: unknown) => (error as { code?: string }).code === "23503";

export const peopleRemovalRoutes: FastifyPluginAsync = async (app) => {
  const live = Boolean(process.env.DATABASE_URL) && !(app.repository instanceof MemoryRepository);
  const sql = live ? createDatabaseClient(process.env.DATABASE_URL!, 2) : undefined;
  app.addHook("onClose", async () => { await sql?.end({ timeout: 2 }); });
  app.addHook("preHandler", app.requireAuth);

  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "This needs the database to be set up." } });
  const forbidden = (reply: FastifyReply, what: string) => reply.code(403).send({ error: { code: "FORBIDDEN", message: `You need permission to manage ${what} to do this.` } });
  const notFound = (reply: FastifyReply, what: string) => reply.code(404).send({ error: { code: "NOT_FOUND", message: `${what} not found` } });
  const audit = (request: FastifyRequest, action: string, entityType: string, entityId: string, metadata: Record<string, unknown>) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType, entityId, requestId: request.id, ipAddress: request.ip, metadata });

  /**
   * The sign-in that belongs to a worker (pass their sign-in email: the tied sign-in's, else the record's), and whether it may be switched off from here.
   * Owners, administrators and the person doing this are left to Team & access, which has its own safeguards.
   */
  const signInFor = async (organisationId: string, email: string, actorId: string) => {
    const [member] = await sql!`select u.id, m.role, m.status, m.custom_role_id from memberships m join users u on u.id = m.user_id where m.organisation_id = ${organisationId} and lower(u.email) = lower(${email})`;
    if (!member) return { exists: false as const };
    const reason = member.id === actorId ? "This is your own sign-in." : ["owner", "administrator"].includes(member.role as string) && !member.custom_role_id ? "They are an owner or administrator; change their access in Team & access." : undefined;
    return { exists: true as const, userId: member.id as string, active: member.status === "active", canStop: !reason && member.status === "active", reason };
  };
  const stopSignIn = async (request: FastifyRequest, email: string) => {
    const access = await signInFor(request.principal!.organisation.id, email, request.principal!.id);
    if (!access.exists || !access.canStop) return false;
    const member = await app.repository.setMemberStatus(request.principal!.organisation.id, access.userId, "suspended");
    if (member) await audit(request, "member.suspended", "user", access.userId, { reason: "left_workforce" });
    return Boolean(member);
  };

  // ── Team members ─────────────────────────────────────────────────────────
  const workerFacts = async (organisationId: string, employeeId: string) => {
    const [row] = await sql!`select e.id, e.first_name, e.last_name, e.email, e.status, employee_sign_in_email(e.user_id, e.email) as sign_in_email,
        (select count(*) from shifts s where s.employee_id = e.id) as shifts,
        (select count(*) from payroll_lines l where l.employee_id = e.id) as pay_lines,
        (select count(*) from shifts s where s.employee_id = e.id and s.starts_at > now() and s.status in ('draft', 'published')) as upcoming,
        (select count(*) from shifts s where s.employee_id = e.id and s.status = 'in_progress') as underway,
        (select count(*) from shift_offers o where o.employee_id = e.id and o.status = 'pending') as offers
      from employees e where e.organisation_id = ${organisationId} and e.id = ${employeeId}`;
    return row ? { id: row.id as string, name: `${row.first_name} ${row.last_name}`, email: row.email as string, signInEmail: row.sign_in_email as string, status: row.status as string, shifts: n(row.shifts), payLines: n(row.pay_lines), upcoming: n(row.upcoming), underway: n(row.underway), offers: n(row.offers) } : undefined;
  };

  app.get("/employees/:id/removal", async (request, reply) => {
    if (!sql) return unavailable(reply);
    if (!can(request.principal!, "workforce", "manage")) return forbidden(reply, "the workforce");
    const params = id.safeParse(request.params);
    const facts = params.success ? await workerFacts(request.principal!.organisation.id, params.data.id) : undefined;
    if (!facts) return notFound(reply, "Team member");
    return { data: { ...facts, canDelete: facts.shifts === 0 && facts.payLines === 0, signIn: await signInFor(request.principal!.organisation.id, facts.signInEmail, request.principal!.id) } };
  });

  // Mark as left: off every shift still to come (they become open shifts), offers withdrawn, and their sign-in stopped if asked.
  app.post("/employees/:id/leave", { config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!sql) return unavailable(reply);
    const principal = request.principal!;
    if (!can(principal, "workforce", "manage")) return forbidden(reply, "the workforce");
    const params = id.safeParse(request.params);
    const body = z.object({ stopSignIn: z.boolean().default(true) }).strict().safeParse(request.body ?? {});
    if (!params.success || !body.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the request" } });
    const result = await sql.begin(async (tx) => {
      const [person] = await tx`select id, employee_sign_in_email(user_id, email) as sign_in_email, status from employees where organisation_id = ${principal.organisation.id} and id = ${params.data.id} for update`;
      if (!person) return undefined;
      const freed = await tx`update shifts set employee_id = null, updated_at = now() where organisation_id = ${principal.organisation.id} and employee_id = ${person.id} and starts_at > now() and status in ('draft', 'published') returning id`;
      const withdrawn = await tx`update shift_offers set status = 'withdrawn', responded_at = now() where organisation_id = ${principal.organisation.id} and employee_id = ${person.id} and status = 'pending' returning id`;
      await tx`update employees set status = 'terminated', updated_at = now() where id = ${person.id}`;
      return { signInEmail: person.sign_in_email as string, freed: freed.length, withdrawn: withdrawn.length };
    });
    if (!result) return notFound(reply, "Team member");
    const signInStopped = body.data.stopSignIn ? await stopSignIn(request, result.signInEmail) : false;
    await refreshCache(app, principal.organisation.id);
    await audit(request, "employee.left", "employee", params.data.id, { shiftsFreed: result.freed, offersWithdrawn: result.withdrawn, signInStopped });
    // The shifts they leave behind need a worker: any bot that fills open shifts hears about it.
    if (result.freed) engineFor(app)?.emit(principal.organisation.id, "shift.opened");
    return { data: { shiftsFreed: result.freed, offersWithdrawn: result.withdrawn, signInStopped } };
  });

  // Back on the team. Their sign-in is switched back on in Team & access, where it was stopped.
  app.post("/employees/:id/return", async (request, reply) => {
    if (!sql) return unavailable(reply);
    const principal = request.principal!;
    if (!can(principal, "workforce", "manage")) return forbidden(reply, "the workforce");
    const params = id.safeParse(request.params);
    if (!params.success) return notFound(reply, "Team member");
    const rows = await sql`update employees set status = 'active', updated_at = now() where organisation_id = ${principal.organisation.id} and id = ${params.data.id} and status in ('terminated', 'inactive') returning id`;
    if (!rows.length) return reply.code(409).send({ error: { code: "NOT_LEFT", message: "This person is already on the team" } });
    await refreshCache(app, principal.organisation.id);
    await audit(request, "employee.returned", "employee", params.data.id, {});
    return { data: { status: "active" } };
  });

  app.delete("/employees/:id", async (request, reply) => {
    if (!sql) return unavailable(reply);
    const principal = request.principal!;
    if (!can(principal, "workforce", "manage")) return forbidden(reply, "the workforce");
    const params = id.safeParse(request.params);
    const body = z.object({ stopSignIn: z.boolean().default(true) }).strict().safeParse(request.body ?? {});
    if (!params.success || !body.success) return notFound(reply, "Team member");
    const facts = await workerFacts(principal.organisation.id, params.data.id);
    if (!facts) return notFound(reply, "Team member");
    if (facts.shifts || facts.payLines) return reply.code(409).send({ error: { code: "HAS_HISTORY", message: `${facts.name} has worked shifts or been paid, and those records must be kept. Mark them as left instead.` } });
    const trash = trashFor(app);
    if (!trash || !(await trashReady(trash, reply))) return trash ? reply : unavailable(reply);
    try { await trash.moveToTrash(principal.organisation.id, "employee", facts.id, principal.id); }
    catch (error) { if (referenced(error)) return reply.code(409).send({ error: { code: "HAS_HISTORY", message: `${facts.name} was just given a shift, so they can no longer be deleted. Mark them as left instead.` } }); throw error; }
    const signInStopped = body.data.stopSignIn ? await stopSignIn(request, facts.signInEmail) : false;
    await refreshCache(app, principal.organisation.id);
    await audit(request, "employee.deleted", "employee", facts.id, { signInStopped });
    return { data: { signInStopped } };
  });

  // ── Participants ─────────────────────────────────────────────────────────
  const participantFacts = async (organisationId: string, participantId: string) => {
    const [row] = await sql!`select p.id, p.first_name, p.last_name, p.status,
        (select count(*) from shifts s where s.participant_id = p.id) as shifts,
        (select count(*) from invoices i where i.participant_id = p.id) as invoices,
        (select count(*) from service_agreements a where a.participant_id = p.id) as agreements,
        (select count(*) from shifts s where s.participant_id = p.id and s.starts_at > now() and s.status in ('draft', 'published')) as upcoming,
        (select count(*) from participant_plans x where x.participant_id = p.id) as plans,
        (select count(*) from participant_representatives x where x.participant_id = p.id) as contacts,
        (select count(*) from participant_notes x where x.participant_id = p.id) as notes,
        (select count(*) from participant_documents x where x.participant_id = p.id) as documents
      from participants p where p.organisation_id = ${organisationId} and p.id = ${participantId}`;
    if (!row) return undefined;
    // Incident reports are kept like shifts and invoices. Before the database update that adds them there are none.
    const incidents = await sql!`select count(*) as count from incidents where organisation_id = ${organisationId} and participant_id = ${participantId}`.then(([found]) => n(found?.count)).catch((error) => { if ((error as { code?: string }).code === "42P01") return 0; throw error; });
    return { id: row.id as string, name: `${row.first_name} ${row.last_name}`, status: row.status as string, shifts: n(row.shifts), invoices: n(row.invoices), agreements: n(row.agreements), incidents, upcoming: n(row.upcoming), plans: n(row.plans), contacts: n(row.contacts), notes: n(row.notes), documents: n(row.documents) };
  };
  const hasHistory = (facts: { shifts: number; invoices: number; agreements: number; incidents: number }) => Boolean(facts.shifts || facts.invoices || facts.agreements || facts.incidents);

  app.get("/participants/:id/removal", async (request, reply) => {
    if (!sql) return unavailable(reply);
    if (!can(request.principal!, "participants", "manage")) return forbidden(reply, "participants");
    const params = id.safeParse(request.params);
    const facts = params.success ? await participantFacts(request.principal!.organisation.id, params.data.id) : undefined;
    if (!facts) return notFound(reply, "Participant");
    return { data: { ...facts, canDelete: !hasHistory(facts) } };
  });

  // Close the record: status "exited", and every shift still to come is cancelled (with the reason on it). Nothing is deleted.
  app.post("/participants/:id/close", { config: { rateLimit: { max: 30, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!sql) return unavailable(reply);
    const principal = request.principal!;
    if (!can(principal, "participants", "manage")) return forbidden(reply, "participants");
    const params = id.safeParse(request.params);
    if (!params.success) return notFound(reply, "Participant");
    const result = await sql.begin(async (tx) => {
      const [person] = await tx`select id from participants where organisation_id = ${principal.organisation.id} and id = ${params.data.id} for update`;
      if (!person) return undefined;
      const cancelled = await tx`update shifts set status = 'cancelled', notes = trim(notes || ' Cancelled: the participant''s record was closed.'), updated_at = now()
        where organisation_id = ${principal.organisation.id} and participant_id = ${person.id} and starts_at > now() and status in ('draft', 'published') returning id`;
      const withdrawn = cancelled.length ? await tx`update shift_offers set status = 'withdrawn', responded_at = now() where shift_id in ${tx(cancelled.map((row) => row.id as string))} and status = 'pending' returning id` : [];
      await tx`update participants set status = 'exited', updated_at = now() where id = ${person.id}`;
      return { cancelled: cancelled.length, withdrawn: withdrawn.length };
    });
    if (!result) return notFound(reply, "Participant");
    await refreshCache(app, principal.organisation.id);
    await audit(request, "participant.closed", "participant", params.data.id, { shiftsCancelled: result.cancelled, offersWithdrawn: result.withdrawn });
    return { data: { shiftsCancelled: result.cancelled, offersWithdrawn: result.withdrawn } };
  });

  app.delete("/participants/:id", async (request, reply) => {
    if (!sql) return unavailable(reply);
    const principal = request.principal!;
    if (!can(principal, "participants", "manage")) return forbidden(reply, "participants");
    const params = id.safeParse(request.params);
    const facts = params.success ? await participantFacts(principal.organisation.id, params.data.id) : undefined;
    if (!facts) return notFound(reply, "Participant");
    if (hasHistory(facts)) return reply.code(409).send({ error: { code: "HAS_HISTORY", message: `${facts.name} has shifts, invoices, a service agreement or incident reports, and those records must be kept. Close the record instead.` } });
    const trash = trashFor(app);
    if (!trash || !(await trashReady(trash, reply))) return trash ? reply : unavailable(reply);
    try { await trash.moveToTrash(principal.organisation.id, "participant", facts.id, principal.id); }
    catch (error) { if (referenced(error)) return reply.code(409).send({ error: { code: "HAS_HISTORY", message: `${facts.name} was just given a shift or an invoice, so they can no longer be deleted. Close the record instead.` } }); throw error; }
    await refreshCache(app, principal.organisation.id);
    await audit(request, "participant.deleted", "participant", facts.id, {});
    return reply.code(204).send();
  });
};
