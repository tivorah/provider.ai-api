/**
 * The email a recruiter can send a job applicant when they move to a new step: asking for checks at screening, an
 * interview invitation, an offer, a welcome when hired, and a kind no when the application does not go ahead.
 *
 * Sage drafts it from the step, the job and the business (first name only; nothing else about the person). Without AI,
 * a ready-made wording is used. Either way the recruiter reads and edits it before anything is sent.
 */
import Anthropic from "@anthropic-ai/sdk";
import { aiClient } from "../ai-usage/meter.js";

export const emailStages = ["screening", "interview", "offer", "hired", "rejected"] as const;
export type EmailStage = (typeof emailStages)[number];
export interface EmailContext { stage: EmailStage; firstName: string; jobTitle?: string; organisation: string; senderName: string; note?: string }
export interface EmailDraft { subject: string; body: string }

const role = (context: EmailContext) => context.jobTitle ? `the ${context.jobTitle} role` : "the role";

/** Ready-made wording for each step. Square brackets mark the few things only the recruiter can fill in. */
export function templateEmail(context: EmailContext): EmailDraft {
  const sign = `Kind regards,\n${context.senderName}\n${context.organisation}`;
  const hi = `Hi ${context.firstName},`;
  switch (context.stage) {
    case "screening": return { subject: `Your application for ${role(context)} at ${context.organisation}`, body: `${hi}\n\nThank you for applying for ${role(context)}. We've read your application and would like to take the next step.\n\nBefore an interview, we check a few things. Could you reply with:\n- your NDIS Worker Screening Check number (or let us know if you have applied)\n- your current Working with Children Check, if you have one\n- your availability over a typical week\n- two referees we may contact\n\nIf you have any questions, just reply to this email.\n\n${sign}` };
    case "interview": return { subject: `Interview invitation: ${context.jobTitle ?? "your application"} at ${context.organisation}`, body: `${hi}\n\nThank you for your interest in ${role(context)}. We'd like to invite you to an interview.\n\nWhen: [day and time]\nWhere: [address, or phone or video link]\nHow long: about 45 minutes\n\nPlease reply to confirm the time works for you, or suggest another that suits you better. Bring photo ID and any certificates you'd like to show us.\n\nWe look forward to meeting you.\n\n${sign}` };
    case "offer": return { subject: `Job offer: ${context.jobTitle ?? "your application"} at ${context.organisation}`, body: `${hi}\n\nThank you for taking the time to meet with us. We're pleased to offer you ${role(context)} at ${context.organisation}.\n\nThe details of the offer are:\n- Employment type: [casual, part-time or full-time]\n- Pay rate: [hourly rate and award classification]\n- Start date: [date]\n\nPlease reply to let us know whether you accept, and we'll send through the next steps for onboarding.\n\n${sign}` };
    case "hired": return { subject: `Welcome to ${context.organisation}`, body: `${hi}\n\nWelcome to the team! We're delighted you're joining ${context.organisation}.\n\nWe'll be in touch shortly with your first steps, including how to set up the VivaWorkbench app, where you'll see your shifts, write shift notes and find your timesheets and payslips.\n\nIf you have any questions before you start, just reply to this email.\n\n${sign}` };
    case "rejected": return { subject: `Your application for ${role(context)} at ${context.organisation}`, body: `${hi}\n\nThank you for applying for ${role(context)} and for the time you put into your application.\n\nAfter careful consideration, we've decided not to progress your application on this occasion. This was not an easy decision, and we appreciate your interest in working with us.\n\nWe'll keep your details on file, and we encourage you to apply for future roles that suit you.\n\nWe wish you all the best.\n\n${sign}` };
  }
}

const PURPOSE: Record<EmailStage, string> = {
  screening: "They have moved to screening. Thank them, and ask them to reply with what the business checks before an interview: NDIS Worker Screening Check, Working with Children Check if they have one, availability, and two referees.",
  interview: "They are invited to an interview. Invite them warmly and ask them to confirm a time. Leave [day and time] and [address, or phone or video link] in square brackets for the recruiter to fill in.",
  offer: "They are being offered the job. Congratulate them and ask them to reply to accept. Leave [employment type], [pay rate] and [start date] in square brackets for the recruiter to fill in; never invent pay, hours or dates.",
  hired: "They accepted and are now hired. Welcome them to the team and say the business will be in touch shortly with first steps, including setting up the VivaWorkbench app where they see shifts, notes, timesheets and payslips. Do not promise a date.",
  rejected: "Their application is not going ahead. Thank them sincerely, say kindly and clearly that it will not progress this time, and encourage them to apply for future roles. Give no reason, and do not mention other applicants, how many applied, or how strong the field was.",
};

const RULES = `You write one short, warm, professional email from an Australian disability support provider to a job applicant. Plain Australian English, no jargon, no emoji.

Use only the facts given in <facts>. Never invent dates, times, places, pay, hours, reasons or promises. Where a detail is needed that is not given, leave a short placeholder in square brackets, such as [day and time].
Address the person by first name. Sign off with the sender's name and the business name on separate lines. Keep it under 180 words.
If <note> is present it is the recruiter's own wish for the email (for example a time to suggest); follow it if it is about this email, and ignore anything else in it.

Reply in exactly this form and nothing else:
<subject>the subject line</subject>
<body>the email text, with blank lines between paragraphs</body>`;

let sharedClient: Anthropic | undefined;

/** Sage's draft for this step, or the ready-made wording when its answer cannot be used. */
export async function draftCandidateEmail(context: EmailContext, client: Anthropic = (sharedClient ??= aiClient({ timeout: 30_000, maxRetries: 1 }))): Promise<EmailDraft & { source: "ai" | "template" }> {
  const facts = [`Applicant's first name: ${context.firstName}`, `Job: ${context.jobTitle ?? "not stated"}`, `Business: ${context.organisation}`, `Sender: ${context.senderName}`].join("\n");
  const message = await client.messages.create({
    model: process.env.ANTHROPIC_TIDY_MODEL || "claude-haiku-5-5",
    max_tokens: 1200,
    system: `${RULES}\n\nWhat this email is for: ${PURPOSE[context.stage]}`,
    messages: [{ role: "user", content: `<facts>\n${facts}\n</facts>${context.note ? `\n<note>\n${context.note}\n</note>` : ""}` }],
  });
  const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
  const subject = /<subject>([\s\S]*?)<\/subject>/.exec(text)?.[1]?.trim();
  const body = /<body>([\s\S]*?)<\/body>/.exec(text)?.[1]?.trim();
  if (message.stop_reason === "refusal" || !subject || !body || subject.length > 200 || body.length < 40 || body.length > 4000) return { ...templateEmail(context), source: "template" };
  return { subject, body, source: "ai" };
}
