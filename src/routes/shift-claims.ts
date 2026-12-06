/**
 * Travel and expenses on a shift.
 *
 *   GET    /claims/options                    → what this business takes claims for (for the clock-out screen)
 *   GET    /shifts/:shiftId/claims            → the claims on a shift
 *   POST   /shifts/:shiftId/claims            {claims: [...]} → add (the worker on the shift, or a coordinator)
 *   PATCH  /claims/:claimId                   → change one that is still waiting
 *   DELETE /claims/:claimId                   → remove one that is still waiting
 *   PUT    /claims/:claimId/receipt           (multipart "file") → attach or replace the receipt
 *   GET    /claims/:claimId/receipt           → the receipt
 *   GET    /finance/claims                    → claims for finance, by status and period
 *   POST   /finance/claims/decision           {claimIds, decision, reason?} → approve, reject (with a reason) or reopen
 *   GET    /finance/claim-settings, PATCH     → per-km rate, billing items, categories, receipts, auto-approve limit
 *
 * Workers may only touch claims on their own shifts. Rejected claims are emailed to the worker with the reason,
 * naming the day and what was claimed, never the participant.
 */
import multipart from "@fastify/multipart";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { can } from "../auth/permissions.js";
import { engineFor } from "../bots/engine.js";
import { claimsFor } from "../claims/shared.js";
import { categoryLabel, claimKinds, expenseCategories, kindLabel } from "../claims/rules.js";
import { ClaimRefusal, ClaimsUpdateNeeded, type Claim } from "../claims/store.js";
import { claimRejectedEmail } from "../email/messages.js";
import { sendEmail } from "../email/send.js";
import { attachmentDisposition, MAX_DOCUMENT_BYTES, resolveDocumentType, sanitiseFileName } from "../participants/documents.js";

const id = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const money = (max: number) => z.coerce.number().min(0).max(max).transform((value) => Math.round(value * 100) / 100);
const claimInput = z.object({
  kind: z.enum(claimKinds), quantity: z.coerce.number().min(0).max(2000).optional(), amount: money(5000).optional(),
  category: z.enum(expenseCategories).optional(), note: z.string().trim().max(300).optional(),
}).strict();
const receiptTypes = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);
const MAX_UPLOAD_REQUEST_BYTES = MAX_DOCUMENT_BYTES + 64 * 1024;

/** What a claim is, in words, for the worker's email: "Parking, $12.50" or "18 km with the participant". */
export function describeClaim(claim: Pick<Claim, "kind" | "quantity" | "amount" | "category">) {
  if (claim.kind === "expense") return `${claim.category ? categoryLabel[claim.category] : "Expense"}, $${claim.amount.toFixed(2)}`;
  if (claim.kind === "travel_time") return `${Math.round(claim.quantity)} minutes travelling between shifts`;
  return `${claim.quantity} km ${claim.kind === "participant_km" ? "with the participant" : "between shifts"}`;
}

export const shiftClaimRoutes: FastifyPluginAsync = async (app) => {
  // Scoped to this plugin: receipts are the only multipart body here, one file at a time, cut off at the cap while streaming.
  await app.register(multipart, { limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 2, fieldSize: 200, fieldNameSize: 40, parts: 4, headerPairs: 40 } });
  app.addHook("preHandler", app.requireAuth);
  const store = claimsFor(app);

  const unavailable = (reply: FastifyReply) => reply.code(503).send({ error: { code: "FEATURE_UNAVAILABLE", message: "Travel and expenses need the database to be set up." } });
  const invalid = (reply: FastifyReply, message: string, error?: z.ZodError) => reply.code(400).send({ error: { code: "VALIDATION_FAILED", message, ...(error ? { fields: z.flattenError(error).fieldErrors } : {}) } });
  const forbidden = (reply: FastifyReply, message = "You can only change travel and expenses on your own shifts.") => reply.code(403).send({ error: { code: "FORBIDDEN", message } });
  const notFound = (reply: FastifyReply, what = "Claim") => reply.code(404).send({ error: { code: "NOT_FOUND", message: `${what} not found` } });
  /** The update is missing, or a claim was refused: a clear answer. Anything else is a real error. */
  const refused = (reply: FastifyReply, error: unknown) => {
    if (error instanceof ClaimsUpdateNeeded) return reply.code(503).send({ error: { code: "DATABASE_UPDATE_NEEDED", message: "Travel and expenses need a database update. Ask your administrator to run the latest update." } });
    if (error instanceof ClaimRefusal) return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    throw error;
  };
  const audit = (request: FastifyRequest, action: string, entityId: string, metadata: Record<string, unknown> = {}) =>
    app.repository.appendAudit({ organisationId: request.principal!.organisation.id, actorUserId: request.principal!.id, action, entityType: "shift_claim", entityId, requestId: request.id, ipAddress: request.ip, metadata });

  /** Who the caller is to this shift: the worker on it, a coordinator, or someone who may only look. */
  const role = (request: FastifyRequest, workerEmail?: string) => {
    const principal = request.principal!;
    const coordinator = can(principal, "finance", "manage") || can(principal, "roster", "manage");
    const own = Boolean(workerEmail) && workerEmail === principal.email.toLowerCase() && can(principal, "roster", "perform");
    return { coordinator, own, mayChange: coordinator || own, mayRead: coordinator || own || can(principal, "finance", "read") };
  };
  const org = (request: FastifyRequest) => request.principal!.organisation.id;

  app.get("/claims/options", async (request, reply) => {
    if (!store) return unavailable(reply);
    try {
      const settings = await store.settings(org(request));
      return { data: {
        betweenTravel: settings.claimBetweenTravel, kmRateSet: settings.kmReimbursementRate !== null, kmRate: settings.kmReimbursementRate, receiptRequiredOver: settings.receiptRequiredOver,
        categories: expenseCategories.filter((key) => settings.expenseCategories[key].on).map((key) => ({ id: key, label: categoryLabel[key] })),
      } };
    } catch (error) { return refused(reply, error); }
  });

  app.get("/shifts/:shiftId/claims", async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ shiftId: id }).safeParse(request.params);
    if (!params.success) return notFound(reply, "Shift");
    try {
      const shift = await store.shiftFor(org(request), params.data.shiftId);
      if (!shift) return notFound(reply, "Shift");
      if (!role(request, shift.employeeEmail).mayRead) return forbidden(reply, "You can only see travel and expenses on your own shifts.");
      return { data: await store.list(org(request), { shiftIds: [shift.id] }) };
    } catch (error) { return refused(reply, error); }
  });

  app.post("/shifts/:shiftId/claims", { config: { rateLimit: { max: 120, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ shiftId: id }).safeParse(request.params);
    const body = z.object({ claims: z.array(claimInput).min(1).max(12) }).strict().safeParse(request.body);
    if (!params.success) return notFound(reply, "Shift");
    if (!body.success) return invalid(reply, "Check the travel and expenses", body.error);
    try {
      const shift = await store.shiftFor(org(request), params.data.shiftId);
      if (!shift) return notFound(reply, "Shift");
      if (!role(request, shift.employeeEmail).mayChange) return forbidden(reply);
      const created = await store.create(org(request), shift.id, request.principal!.id, body.data.claims);
      await audit(request, "shift_claim.created", shift.id, { count: created.length, kinds: [...new Set(created.map((claim) => claim.kind))] });
      engineFor(app)?.emit(org(request), "timesheet.ready");
      return reply.code(201).send({ data: created });
    } catch (error) { return refused(reply, error); }
  });

  app.patch("/claims/:claimId", async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ claimId: id }).safeParse(request.params);
    const body = z.object({ quantity: z.coerce.number().min(0).max(2000).optional(), amount: money(5000).optional(), category: z.enum(expenseCategories).optional(), note: z.string().trim().max(300).optional(), billable: z.boolean().optional() }).strict().safeParse(request.body);
    if (!params.success) return notFound(reply);
    if (!body.success) return invalid(reply, "Check the claim", body.error);
    try {
      const claim = await store.claimFor(org(request), params.data.claimId);
      if (!claim) return notFound(reply);
      const who = role(request, claim.employeeEmail);
      if (!who.mayChange) return forbidden(reply);
      if (body.data.billable !== undefined && !can(request.principal!, "finance", "manage")) return forbidden(reply, "Only finance can choose whether a claim is billed.");
      const saved = await store.update(org(request), claim.id, body.data);
      await audit(request, "shift_claim.updated", claim.id, { fields: Object.keys(body.data) });
      return { data: saved };
    } catch (error) { return refused(reply, error); }
  });

  app.delete("/claims/:claimId", async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ claimId: id }).safeParse(request.params);
    if (!params.success) return notFound(reply);
    try {
      const claim = await store.claimFor(org(request), params.data.claimId);
      if (!claim) return notFound(reply);
      if (!role(request, claim.employeeEmail).mayChange) return forbidden(reply);
      if (claim.status !== "pending" || !(await store.remove(org(request), claim.id))) return reply.code(409).send({ error: { code: "CLAIM_DECIDED", message: "This claim has already been decided, so it can't be removed." } });
      await audit(request, "shift_claim.removed", claim.id, { kind: claim.kind });
      return { data: { removed: true } };
    } catch (error) { return refused(reply, error); }
  });

  app.put("/claims/:claimId/receipt", { config: { rateLimit: { max: 60, timeWindow: "1 hour" } } }, async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ claimId: id }).safeParse(request.params);
    if (!params.success) return notFound(reply);
    if (!request.isMultipart()) return reply.code(415).send({ error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send the receipt as multipart form data" } });
    const tooLarge = () => reply.code(413).send({ error: { code: "RECEIPT_TOO_LARGE", message: `A receipt can be up to ${Math.round(MAX_DOCUMENT_BYTES / (1024 * 1024))} MB` } });
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_REQUEST_BYTES) return tooLarge();
    try {
      // Nobody's body is read for a claim they cannot change.
      const claim = await store.claimFor(org(request), params.data.claimId);
      if (!claim) return notFound(reply);
      if (!role(request, claim.employeeEmail).mayChange) return forbidden(reply);
      let file: { filename: string; mimetype: string; content: Buffer } | undefined;
      try {
        for await (const part of request.parts()) {
          if (part.type !== "file") continue;
          if (part.fieldname !== "file" || file) { part.file.resume(); continue; }
          file = { filename: part.filename, mimetype: part.mimetype, content: await part.toBuffer() };
        }
      } catch (error) {
        const code = (error as { code?: string }).code ?? "";
        if (code === "FST_REQ_FILE_TOO_LARGE") return tooLarge();
        if (code.startsWith("FST_")) return invalid(reply, "Send one photo or PDF of the receipt");
        throw error;
      }
      if (!file || !file.content.length) return invalid(reply, "Choose a photo or PDF of the receipt");
      const name = sanitiseFileName(file.filename);
      const type = name ? resolveDocumentType(name, file.mimetype, file.content) : undefined;
      if (!name || !type || !type.ok || !receiptTypes.has(type.contentType)) return reply.code(415).send({ error: { code: "RECEIPT_TYPE_NOT_ALLOWED", message: type && !type.ok && type.reason === "content_mismatch" ? "This file doesn't look like the photo it says it is. Take the photo again." : "Send a photo (JPG, PNG or WEBP) or a PDF of the receipt" } });
      const saved = await store.saveReceipt(org(request), claim.id, request.principal!.id, { name, contentType: type.contentType, content: file.content });
      await audit(request, "shift_claim.receipt_added", claim.id, { sizeBytes: file.content.length });
      engineFor(app)?.emit(org(request), "timesheet.ready");
      return { data: saved };
    } catch (error) { return refused(reply, error); }
  });

  app.get("/claims/:claimId/receipt", async (request, reply) => {
    if (!store) return unavailable(reply);
    const params = z.object({ claimId: id }).safeParse(request.params);
    if (!params.success) return notFound(reply, "Receipt");
    try {
      const claim = await store.claimFor(org(request), params.data.claimId);
      if (!claim) return notFound(reply, "Receipt");
      if (!role(request, claim.employeeEmail).mayRead) return forbidden(reply, "You can only see receipts on your own claims.");
      const file = await store.receipt(org(request), claim.id);
      if (!file) return notFound(reply, "Receipt");
      // A download with its checked type, never sniffed, sandboxed if a browser opens it anyway.
      return reply.header("content-type", file.contentType).header("content-length", file.content.length).header("content-disposition", attachmentDisposition(file.name))
        .header("x-content-type-options", "nosniff").header("content-security-policy", "default-src 'none'; img-src 'self' data:; sandbox").header("cache-control", "private, no-store").send(file.content);
    } catch (error) { return refused(reply, error); }
  });

  // ── For finance ────────────────────────────────────────────────────────────
  app.get("/finance/claims", async (request, reply) => {
    if (!store) return unavailable(reply);
    if (!can(request.principal!, "finance", "read")) return forbidden(reply, "You need finance access to see claims.");
    const query = z.object({ status: z.enum(["pending", "approved", "rejected"]).optional(), from: date.optional(), to: date.optional() }).safeParse(request.query);
    if (!query.success) return invalid(reply, "Check the filters", query.error);
    try { return { data: await store.list(org(request), query.data) }; } catch (error) { return refused(reply, error); }
  });

  app.post("/finance/claims/decision", async (request, reply) => {
    if (!store) return unavailable(reply);
    if (!can(request.principal!, "finance", "manage")) return forbidden(reply, "You need permission to manage finance to approve claims.");
    const body = z.object({ claimIds: z.array(id).min(1).max(500), decision: z.enum(["approve", "reject", "reopen"]), reason: z.string().trim().min(3, "Say why, so the worker knows").max(300).optional() }).strict()
      .refine((value) => value.decision !== "reject" || Boolean(value.reason), { message: "Say why, so the worker knows", path: ["reason"] }).safeParse(request.body);
    if (!body.success) return invalid(reply, body.error.issues[0]?.message ?? "Check the decision", body.error);
    try {
      const changed = await store.decide(org(request), body.data.claimIds, body.data.decision, request.principal!.id, body.data.reason);
      await audit(request, `shift_claim.${body.data.decision === "approve" ? "approved" : body.data.decision === "reject" ? "rejected" : "reopened"}`, org(request), { count: changed.length });
      let told = 0;
      if (body.data.decision === "reject" && changed.length) {
        // Tell each worker once, about all of their claims that were not approved.
        const people = await store.recipients(org(request), [...new Set(changed.map((claim) => claim.employeeId).filter((value): value is string => Boolean(value)))]);
        const organisation = await store.organisation(org(request));
        const days = new Map((await store.list(org(request), { ids: changed.map((claim) => claim.id) })).map((claim) => [claim.id, claim.date]));
        const format = new Intl.DateTimeFormat("en-AU", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
        for (const [employeeId, person] of people) {
          const theirs = changed.filter((claim) => claim.employeeId === employeeId);
          const outcome = await sendEmail(claimRejectedEmail({ to: person.email, firstName: person.firstName, organisation: organisation.name, replyTo: organisation.contactEmail,
            claims: theirs.map((claim) => ({ what: describeClaim(claim), day: days.get(claim.id) ? format.format(new Date(`${days.get(claim.id)}T12:00:00Z`)) : "A recent shift", reason: body.data.reason! })) }), request.log);
          if (outcome.status === "sent") told += 1;
        }
      }
      return { data: { changed: changed.length, told } };
    } catch (error) { return refused(reply, error); }
  });

  app.get("/finance/claim-settings", async (request, reply) => {
    if (!store) return unavailable(reply);
    if (!can(request.principal!, "finance", "read")) return forbidden(reply, "You need finance access to see these settings.");
    try { return { data: { ...(await store.settings(org(request))), kinds: kindLabel, categoryLabels: categoryLabel } }; } catch (error) { return refused(reply, error); }
  });

  app.patch("/finance/claim-settings", async (request, reply) => {
    if (!store) return unavailable(reply);
    if (!can(request.principal!, "finance", "manage")) return forbidden(reply, "You need permission to manage finance to change these settings.");
    const category = z.object({ on: z.boolean(), bill: z.boolean() }).strict();
    const body = z.object({
      kmReimbursementRate: z.coerce.number().min(0).max(5).transform((value) => Math.round(value * 100) / 100).nullable(),
      claimBetweenTravel: z.boolean(), participantKmRateId: id.nullable(), travelKmRateId: id.nullable(), travelTimeRateId: id.nullable(), expenseRateId: id.nullable(),
      expenseCategories: z.object(Object.fromEntries(expenseCategories.map((key) => [key, category])) as Record<(typeof expenseCategories)[number], typeof category>).strict(),
      receiptRequiredOver: money(10_000), autoApproveLimit: money(10_000),
    }).partial().strict().safeParse(request.body);
    if (!body.success) return invalid(reply, "Check the travel and expense settings", body.error);
    try {
      const saved = await store.saveSettings(org(request), body.data);
      await audit(request, "finance.claim_settings_updated", org(request), { fields: Object.keys(body.data) });
      return { data: { ...saved, kinds: kindLabel, categoryLabels: categoryLabel } };
    } catch (error) { return refused(reply, error); }
  });
};
