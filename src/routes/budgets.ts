/**
 * Plan budgets: each NDIS plan split by support category, with what is invoiced, delivered but not invoiced, and
 * booked, the pace of spending against the plan's dates, and when the money runs out.
 *
 * Who can do what:
 * - people who can see participants or finance see budgets (support workers cannot);
 * - people who manage participants or finance split a plan's budget into categories.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import { budgetsFor } from "../budgets/shared.js";
import { budgetKeys, labelOf, type BudgetKey } from "../budgets/rules.js";
import { BudgetRefusal } from "../budgets/store.js";
import { refreshCache } from "../trash/shared.js";

const participantParams = z.object({ participantId: z.uuid() });
const planParams = participantParams.extend({ planId: z.uuid() });
const budgetQuery = z.object({ planId: z.uuid().optional() });
const linesBody = z.object({
  lines: z.array(z.object({
    key: z.enum(budgetKeys),
    allocated: z.number().finite().min(0, "An amount cannot be negative").max(10_000_000).transform((value) => Math.round(value * 100) / 100),
    note: z.string().trim().max(200).optional().transform((value) => value || undefined),
  }).strict()).max(budgetKeys.length),
}).strict().superRefine((value, context) => {
  const seen = new Set<string>();
  for (const [index, line] of value.lines.entries()) {
    if (seen.has(line.key)) context.addIssue({ code: "custom", message: `${labelOf(line.key as BudgetKey)} is listed twice`, path: ["lines", index, "key"] });
    seen.add(line.key);
  }
});

const sees = (request: FastifyRequest) => Boolean(request.principal && (can(request.principal, "participants", "read") || can(request.principal, "finance", "read")));
const manages = (request: FastifyRequest) => Boolean(request.principal && (can(request.principal, "participants", "manage") || can(request.principal, "finance", "manage")));
const gate = (check: (request: FastifyRequest) => boolean) => async (request: FastifyRequest, reply: FastifyReply) => {
  if (!request.principal) return reply.code(401).send({ error: { code: "AUTH_REQUIRED", message: "Sign in to continue" } });
  if (!check(request)) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Your organisation role does not allow this action" } });
};
const invalid = (reply: FastifyReply, message: string, error: z.ZodError) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: error.issues[0]?.message && error.issues[0].code === "custom" ? error.issues[0].message : message, fields: z.flattenError(error).fieldErrors } });

export const budgetRoutes: FastifyPluginAsync = async (app) => {
  app.addHook("preHandler", app.requireAuth);
  const store = budgetsFor(app);
  const updateNeeded = (reply: FastifyReply) => reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Plan budgets need a database update first. Ask whoever runs your VivaWorkbench to apply it." } });

  /** Every active participant's current plan, worst first is the client's choice: they come in name order. */
  app.get("/budgets", { preHandler: gate(sees) }, async (request) => {
    const ready = store ? await store.ready() : false;
    return { data: ready ? await store!.current(request.principal!.organisation.id) : [], meta: { ready, manage: manages(request) } };
  });

  app.get("/participants/:participantId/budget", { preHandler: gate(sees) }, async (request, reply) => {
    const params = participantParams.safeParse(request.params);
    const query = budgetQuery.safeParse(request.query);
    if (!params.success || !query.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the participant and plan" } });
    if (!store || !(await store.ready())) return { data: null, meta: { ready: false, manage: manages(request) } };
    const budget = await store.forParticipant(request.principal!.organisation.id, params.data.participantId, query.data.planId);
    return { data: budget ?? null, meta: { ready: true, manage: manages(request) } };
  });

  app.put("/participants/:participantId/plans/:planId/budget", { preHandler: gate(manages), config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = planParams.safeParse(request.params);
    if (!params.success) return reply.code(400).send({ error: { code: "VALIDATION_FAILED", message: "Check the participant and plan" } });
    const body = linesBody.safeParse(request.body);
    if (!body.success) return invalid(reply, "Check the amounts", body.error);
    if (!store || !(await store.ready())) return updateNeeded(reply);
    const organisationId = request.principal!.organisation.id;
    try {
      const saved = await store.saveLines(organisationId, params.data.participantId, params.data.planId, body.data.lines);
      app.repository.appendAudit({ organisationId, actorUserId: request.principal!.id, action: "plan_budget.updated", entityType: "participant", entityId: params.data.participantId, requestId: request.id, ipAddress: request.ip,
        metadata: { planId: params.data.planId, lines: saved.lines, total: saved.total, categories: body.data.lines.map((line) => line.key) } }).catch(() => undefined);
      await Promise.resolve(refreshCache(app, organisationId)).catch(() => undefined);
      return { data: await store.forParticipant(organisationId, params.data.participantId, params.data.planId) };
    } catch (error) {
      if (error instanceof BudgetRefusal) return reply.code(error.code === "NOT_FOUND" ? 404 : 409).send({ error: { code: error.code, message: error.message } });
      throw error;
    }
  });
};
