/**
 * Participant support information only leaves VivaWorkbench for an external AI provider when the deployment enables it
 * and the organisation is on the approved list (the organisation's own external-processing approval).
 */
export function externalAiAllowed(organisationId: string) {
  if (process.env.AI_NOTE_EXTERNAL_PROCESSING_ENABLED !== "true") return false;
  return (process.env.AI_NOTE_ALLOWED_ORGANISATIONS ?? "").split(",").map((value) => value.trim()).filter(Boolean).includes(organisationId);
}
