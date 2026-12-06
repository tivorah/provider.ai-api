import type { DetectedAudio } from "../shift-notes/audio.js";

/** Speech-to-text runs on OpenAI (Anthropic models do not accept audio). Needs OPENAI_API_KEY; the model is configurable. */
export function transcriptionConfigured() { return Boolean(process.env.OPENAI_API_KEY); }

export async function transcribeAudio(content: Buffer, audio: DetectedAudio): Promise<string> {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(content)], { type: audio.contentType }), `recording.${audio.extension}`);
  form.append("model", process.env.OPENAI_TRANSCRIBE_MODEL || "gpt-4o-transcribe");
  form.append("language", "en");
  form.append("response_format", "json");
  // Spelling and vocabulary hint only: it does not add content to the transcript.
  form.append("prompt", "A disability support worker's shift note in Australian English. NDIS, participant, support worker.");
  const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST", headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}` }, body: form, signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error("AI_PROVIDER_UNAVAILABLE");
  const body = await response.json() as { text?: string };
  const text = body.text?.trim();
  if (!text || text.length > 10_000) throw new Error("AI_RESPONSE_INVALID");
  return text;
}
