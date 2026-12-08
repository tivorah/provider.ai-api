import Anthropic from "@anthropic-ai/sdk";
import { aiClient, aiCredentialsPresent } from "../ai-usage/meter.js";

/**
 * AI-assisted shift notes run on Claude only. The default is Claude Haiku 5.5, the lowest-cost model, which is
 * plenty for tidying a few sentences of observations. Override with ANTHROPIC_NOTE_MODEL if a business needs more.
 */
export const DEFAULT_NOTE_MODEL = "claude-haiku-5-5";

const INSTRUCTIONS = "Rewrite the support worker's observations as a concise, factual shift note in Australian English. Use only facts supplied by the worker. Do not infer a diagnosis, invent activities, outcomes, times or medication, or add recommendations. Preserve uncertainty. Return only the note. The worker must review it before submission.";

/** True when Claude can be reached: an API key, or the server's AWS access on Bedrock. */
export function shiftNoteConfigured() {
  return aiCredentialsPresent();
}

let client: Anthropic | undefined;

export async function draftShiftNote(observations: string): Promise<string | undefined> {
  if (!shiftNoteConfigured()) return undefined;
  client ??= aiClient({ timeout: 30_000, maxRetries: 1 });
  const message = await client.messages.create({
    model: process.env.ANTHROPIC_NOTE_MODEL || DEFAULT_NOTE_MODEL,
    max_tokens: 4000,
    // A short rewrite needs little reasoning; low effort keeps it fast and cheap.
    output_config: { effort: "low" },
    system: INSTRUCTIONS,
    messages: [{ role: "user", content: observations }],
  });
  // A refusal or a cut-off reply is not a usable note; the route reports it as an AI error and the worker types instead.
  if (message.stop_reason !== "end_turn") throw new Error("AI_RESPONSE_INVALID");
  const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
  if (!text || text.length > 2500) throw new Error("AI_RESPONSE_INVALID");
  return text;
}
