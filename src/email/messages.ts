/**
 * The emails VivaWorkbench writes: one small function each, so the wording lives in one place.
 * None of them names a participant. A worker is told when and for how long; who the shift is with is shown after they sign in.
 */
import { webUrl, type EmailMessage } from "./send.js";

const dayTime = (timeZone: string) => new Intl.DateTimeFormat("en-AU", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const time = (timeZone: string) => new Intl.DateTimeFormat("en-AU", { timeZone, hour: "numeric", minute: "2-digit" });
const date = (timeZone: string) => new Intl.DateTimeFormat("en-AU", { timeZone, weekday: "long", day: "numeric", month: "long" });
const hours = (startsAt: string, endsAt: string) => { const value = Math.round(((new Date(endsAt).getTime() - new Date(startsAt).getTime()) / 3_600_000) * 10) / 10; return `${value} ${value === 1 ? "hour" : "hours"}`; };
/** "3 hours", "45 minutes", "2 days": how long is left, in words. */
export function timeLeft(until: string | Date, from = new Date()) {
  const minutes = Math.max(0, Math.round((new Date(until).getTime() - from.getTime()) / 60_000));
  if (minutes < 90) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  if (minutes < 36 * 60) { const value = Math.round(minutes / 60); return `${value} hours`; }
  return `${Math.round(minutes / 1440)} days`;
}
export const when = (iso: string, timeZone: string) => dayTime(timeZone).format(new Date(iso));

export function shiftOfferEmail(input: { to: string; firstName: string; organisation: string; timeZone: string; startsAt: string; endsAt: string; expiresAt: string; replyTo?: string }): EmailMessage {
  const start = new Date(input.startsAt);
  return {
    to: [input.to], organisation: input.organisation, replyTo: input.replyTo,
    subject: `Shift offer: ${dayTime(input.timeZone).format(start)} · ${input.organisation}`,
    eyebrow: "Shift offer", heading: `${input.firstName}, a shift is yours if you want it`,
    paragraphs: [`${input.organisation} has offered you a shift on ${date(input.timeZone).format(start)}, ${time(input.timeZone).format(start)} to ${time(input.timeZone).format(new Date(input.endsAt))} (${hours(input.startsAt, input.endsAt)}).`,
      `Please answer by ${dayTime(input.timeZone).format(new Date(input.expiresAt))}. That is ${timeLeft(input.expiresAt)} from now. After that the shift is offered to someone else.`],
    button: { label: "See the shift and answer", url: webUrl("/#/shifts") },
    footnote: "Accepting puts the shift on your roster straight away. If you cannot do it, please decline so it can go to someone else sooner.",
  };
}

export function noteSentBackEmail(input: { to: string; firstName: string; organisation: string; botName: string; replyTo?: string }): EmailMessage {
  return {
    to: [input.to], organisation: input.organisation, replyTo: input.replyTo,
    subject: `A shift note needs more detail · ${input.organisation}`,
    eyebrow: `${input.botName} · note check`, heading: `${input.firstName}, one of your shift notes needs a little more`,
    paragraphs: ["A note you wrote is too short for the next person to rely on, so it has been sent back to you.", "Open it, add what support you gave, how the person was, and anything the next worker should know, then send it again. It takes a couple of minutes."],
    button: { label: "Open my notes", url: webUrl("/#/shifts") },
    footnote: "You can type, or use Speak to type and talk it through.",
  };
}

export function noteMissingEmail(input: { to: string; firstName: string; organisation: string; botName: string; timeZone: string; endedAt: string; replyTo?: string }): EmailMessage {
  return {
    to: [input.to], organisation: input.organisation, replyTo: input.replyTo,
    subject: `A shift note is still to be written · ${input.organisation}`,
    eyebrow: `${input.botName} · note check`, heading: `${input.firstName}, a shift is waiting for its note`,
    paragraphs: [`Your shift that finished on ${dayTime(input.timeZone).format(new Date(input.endedAt))} has no note yet.`, "Notes are the record of the support that was given, and they are needed before the shift can be invoiced. Please write it today."],
    button: { label: "Write the note", url: webUrl("/#/shifts") },
  };
}

export function invoiceReminderEmail(input: { to: string; organisation: string; reference: string; amount: string; dueDate: string; daysOverdue: number; paymentDetails?: string; replyTo?: string; payerName?: string }): EmailMessage {
  return {
    to: [input.to], organisation: input.organisation, replyTo: input.replyTo, external: true,
    subject: `Payment reminder: invoice ${input.reference} from ${input.organisation}`,
    eyebrow: "Payment reminder", heading: `Invoice ${input.reference} is overdue`,
    paragraphs: [`${input.payerName ? `Hello ${input.payerName}. ` : ""}This is a friendly reminder that invoice ${input.reference} from ${input.organisation}, for ${input.amount}, was due on ${input.dueDate} and is now ${input.daysOverdue} ${input.daysOverdue === 1 ? "day" : "days"} overdue.`,
      ...(input.paymentDetails?.trim() ? [`How to pay: ${input.paymentDetails.trim().replace(/\s*\n\s*/g, " · ")}`] : []),
      "If you have already paid, thank you: please ignore this email."],
    footnote: input.replyTo ? `Questions about this invoice? Reply to this email and it will reach ${input.organisation}.` : `Questions about this invoice? Please contact ${input.organisation}.`,
  };
}

export function botRunEmail(input: { to: string[]; organisation: string; botName: string; role: string; needs: number; acted: boolean; summary: string; points: NonNullable<EmailMessage["points"]>; more: number; headline?: string }): EmailMessage {
  const heading = input.headline ?? (input.needs ? `${input.botName} needs you` : input.acted ? `${input.botName} got some work done` : `${input.botName} finished its check`);
  return {
    to: input.to, organisation: input.organisation,
    subject: `${input.botName}: ${input.headline ? input.headline.replace(`${input.botName} `, "") : input.needs ? `${input.needs} ${input.needs === 1 ? "thing needs" : "things need"} you` : input.acted ? "work done" : "nothing to do"} · ${input.organisation}`,
    eyebrow: `${input.botName} · ${input.role}`, heading,
    paragraphs: [input.summary, ...(input.more > 0 ? [`${input.more} more ${input.more === 1 ? "item is" : "items are"} waiting in the workspace.`] : [])],
    points: input.points,
    button: { label: input.needs ? "See what needs you" : "Open Bots", url: webUrl("/#/bots") },
    footnote: `You get these because you own ${input.organisation}. Change how often, or switch them off, in the bot's settings.`,
  };
}

/** A worker's shift note says an incident happened, but there is no incident report yet. */
export function incidentNotReportedEmail(input: { to: string; firstName: string; organisation: string; botName: string; replyTo?: string }): EmailMessage {
  return {
    to: [input.to], organisation: input.organisation, replyTo: input.replyTo,
    subject: `Please report the incident from your shift · ${input.organisation}`,
    eyebrow: `${input.botName} · note check`, heading: `${input.firstName}, your shift note mentions an incident`,
    paragraphs: ["One of your shift notes says an incident happened, but there is no incident report for it yet.", "Please report it now: it takes a few minutes and gives you an incident number. Then add that number to your note. If someone else already reported it, ask them for the number."],
    button: { label: "Report the incident", url: webUrl("/#/incidents") },
    footnote: "If anyone is still at risk, call your supervisor now. In an emergency, call 000.",
  };
}

/**
 * A new incident report, to the people who review them. It says what kind of incident and how serious, never who it
 * involved or what happened: those are read after signing in.
 */
export function incidentReportedEmail(input: { to: string[]; organisation: string; number: string; kind: string; severity: string; reporter: string; occurredAt: string; timeZone: string; commission?: { what: string; dueAt: string }; id: string }): EmailMessage {
  const urgent = Boolean(input.commission);
  return {
    to: input.to, organisation: input.organisation,
    subject: `${urgent ? "Possibly reportable incident" : "New incident report"} ${input.number} · ${input.organisation}`,
    eyebrow: "Incident report", heading: urgent ? `${input.number} may need to go to the NDIS Commission` : `${input.number} was just reported`,
    paragraphs: [
      `${input.reporter} reported an incident (${input.kind.toLowerCase()}, ${input.severity.toLowerCase()} severity) that happened ${dayTime(input.timeZone).format(new Date(input.occurredAt))}.`,
      ...(input.commission ? [`They think it could be ${input.commission.what.toLowerCase()}. If it is reportable, the NDIS Commission must be told by ${dayTime(input.timeZone).format(new Date(input.commission.dueAt))}, which is ${timeLeft(input.commission.dueAt)} from now.`] : []),
      "Open the report to read what happened, decide what happens next and record each step.",
    ],
    button: { label: `Open ${input.number}`, url: webUrl(`/#/incidents?id=${input.id}`) },
    footnote: `You get these because you look after incidents at ${input.organisation}. Details stay in VivaWorkbench and are not sent by email.`,
  };
}

/**
 * A business gives a worker the shift app. The code is the only way in for someone without a sign-in, so it is in the
 * email; it works once and only for 7 days, and the business can replace it at any time.
 */
export function appAccessEmail(input: { to: string; firstName: string; organisation: string; code: string; expiresAt: string; timeZone: string; replyTo?: string }): EmailMessage {
  return {
    to: [input.to], organisation: input.organisation, replyTo: input.replyTo,
    subject: `Your access code for ${input.organisation} on VivaWorkbench`,
    eyebrow: "Shift app access", heading: `${input.firstName}, you're set up to see your shifts`,
    paragraphs: [
      `${input.organisation} uses VivaWorkbench for rosters, shift notes, timesheets and payslips. Your access code is:`,
      input.code,
      "Open the VivaWorkbench shift app (or the web link below) and choose “I have an access code”. Enter the code, then choose a password. If you already use VivaWorkbench for another business, sign in as usual and add this business with the code: one sign-in works for all of them.",
      `The code works once, until ${new Intl.DateTimeFormat("en-AU", { timeZone: input.timeZone, weekday: "long", day: "numeric", month: "long" }).format(new Date(input.expiresAt))}.`,
    ],
    button: { label: "Set up on the web", url: webUrl("/#/join") },
    footnote: `Keep the code to yourself: it opens your shifts. Didn't expect this email? Let ${input.organisation} know and they will cancel the code.`,
  };
}

/**
 * A business adds someone to it with a link code (Settings → Linked businesses). The code only works for the sign-in with
 * this email, once, for 7 days.
 */
export function businessLinkEmail(input: { to: string; organisation: string; from: string; roleName: string; code: string; expiresAt?: string; timeZone: string; replyTo?: string }): EmailMessage {
  return {
    to: [input.to], organisation: input.organisation, replyTo: input.replyTo,
    subject: `${input.from} added you to ${input.organisation} on VivaWorkbench`,
    eyebrow: "Linked business", heading: `Open ${input.organisation} with your sign-in`,
    paragraphs: [
      `${input.from} gave you ${input.roleName.toLowerCase()} access to ${input.organisation}. Your code is:`,
      input.code,
      "Already use VivaWorkbench? Open the business menu at the top of the sidebar, choose “Add a business with a code” and enter it. The business is added to your sign-in and you can switch between them at any time. New to VivaWorkbench? Use the link below and choose a password.",
      input.expiresAt
        ? `The code works once, only for ${input.to}, until ${new Intl.DateTimeFormat("en-AU", { timeZone: input.timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date(input.expiresAt))}.`
        : `The code works once, only for ${input.to}. It has no end date: it lasts until you use it or ${input.organisation} cancels it.`,
    ],
    button: { label: "Enter the code", url: webUrl("/#/join") },
    footnote: `Keep the code to yourself. Didn't expect this email? Let ${input.organisation} know and they will cancel it.`,
  };
}

/** A worker's travel or expense claim was not approved. Says which day and what, never who the shift was with. */
export function claimRejectedEmail(input: { to: string; firstName: string; organisation: string; claims: Array<{ what: string; day: string; reason: string }>; replyTo?: string }): EmailMessage {
  const one = input.claims.length === 1;
  return {
    to: [input.to], organisation: input.organisation, replyTo: input.replyTo,
    subject: `${one ? "A claim" : `${input.claims.length} claims`} not approved · ${input.organisation}`,
    eyebrow: "Travel and expenses", heading: `${input.firstName}, ${one ? "a claim you made was" : "some claims you made were"} not approved`,
    paragraphs: [`${one ? "This claim has" : "These claims have"} not been approved, so ${one ? "it won't be" : "they won't be"} paid back. The reason is beside each one.`, "If something is wrong, reply to this email or talk to your coordinator."],
    points: input.claims.map((claim) => ({ text: `${claim.day}: ${claim.what}. ${claim.reason}`, tone: "warning" as const })),
    button: { label: "Open my pay", url: webUrl("/#/shifts?view=pay") },
  };
}

/**
 * A new enquiry, or a lead wrote back. Only how it arrived, how good a fit it looks and how fast to answer: who it is
 * and what they need are shown after signing in.
 */
export function leadAlertEmail(input: { to: string[]; organisation: string; kind: "new" | "reply"; channel: string; temperature: "hot" | "warm" | "cold"; score: number; respondBy?: string; timeZone: string; hasDraft: boolean; leadId: string }): EmailMessage {
  const fit = { hot: "a strong fit", warm: "a possible fit", cold: "an uncertain fit" }[input.temperature];
  const heading = input.kind === "reply" ? "A lead wrote back" : input.temperature === "hot" ? "New enquiry: a strong fit" : "New enquiry";
  return {
    to: input.to, organisation: input.organisation,
    subject: `${heading} · ${input.organisation}`,
    eyebrow: "Leads", heading,
    paragraphs: [
      input.kind === "reply" ? `Someone you are talking to answered by ${input.channel}.` : `An enquiry came in from ${input.channel}. It scored ${input.score} out of 100, ${fit}.`,
      input.hasDraft ? "A reply has been drafted for you. Nothing is sent until you approve it." : "",
      input.respondBy ? `Aim to answer by ${when(input.respondBy, input.timeZone)}. The first provider to call usually wins.` : "",
    ].filter(Boolean),
    button: { label: input.hasDraft ? "Review the reply" : "Open the lead", url: webUrl(`/#/leads?id=${input.leadId}`) },
    footnote: `You get these because you look after leads at ${input.organisation}.`,
  };
}

/**
 * Policies and procedures someone must read and acknowledge: sent when a document is published (`kind: "new"`) and by
 * Dot as a reminder. Document titles are the business's own policy names, never about a participant.
 */
export function documentsToReadEmail(input: { to: string; firstName: string; organisation: string; kind: "new" | "reminder"; documents: Array<{ reference: string; title: string; due: string; overdue?: boolean }>; botName?: string; reminder?: number; replyTo?: string }): EmailMessage {
  const one = input.documents.length === 1;
  const first = input.documents[0]!;
  return {
    to: [input.to], organisation: input.organisation, replyTo: input.replyTo,
    subject: input.kind === "new" ? `Please read: ${first.title} · ${input.organisation}` : `${one ? "A policy is" : `${input.documents.length} policies are`} waiting for you to read · ${input.organisation}`,
    eyebrow: input.kind === "new" ? "Policies and procedures" : `${input.botName ?? "Reminder"} · policies to read`,
    heading: input.kind === "new" ? `${input.firstName}, there is ${first.reference.startsWith("PRO") ? "a procedure" : "a policy"} to read` : `${input.firstName}, ${one ? "a policy is" : "some policies are"} still to read`,
    paragraphs: [
      input.kind === "new" ? `${input.organisation} has published ${one ? "a document" : "documents"} you need to read and acknowledge.` : `${one ? "This document is" : "These documents are"} still waiting for you to read and acknowledge${input.reminder && input.reminder > 1 ? ` (reminder ${input.reminder})` : ""}.`,
      "Open each one, read it, then press \"I have read and understood this\". It takes a few minutes and is part of how the business shows it meets the NDIS Practice Standards.",
    ],
    points: input.documents.slice(0, 10).map((document) => ({ text: `${document.reference} ${document.title}: ${document.overdue ? "overdue since" : "by"} ${document.due}`, tone: document.overdue ? "warning" as const : "info" as const })),
    button: { label: one ? "Read it now" : "Read them now", url: webUrl("/#/documents") },
    footnote: "Questions about a policy? Ask your manager or the person who owns it.",
  };
}

/** A business added a worker with the link code they gave it (Workforce → Add a worker by code). */
export function workerAddedEmail(input: { to: string; firstName: string; organisation: string; by: string; replyTo?: string }): EmailMessage {
  return {
    to: [input.to], organisation: input.organisation, replyTo: input.replyTo,
    subject: `${input.organisation} is now linked to your VivaWorkbench sign-in`,
    eyebrow: "Linked business", heading: `${input.firstName}, you can now open ${input.organisation}`,
    paragraphs: [
      `${input.by} at ${input.organisation} used your link code and added you as a support worker. Your shifts, notes and pay for ${input.organisation} now open with the sign-in you already have.`,
      "Switch between your businesses from the menu at the top of the sidebar, or in the shift app. Each business only sees its own records.",
    ],
    button: { label: "Open VivaWorkbench", url: webUrl("/#/dashboard") },
    footnote: `Didn't give ${input.organisation} your code? Leave it from Settings → Linked businesses and let us know.`,
  };
}

/** A worker left the business from their own sign-in. To the owners, so the roster is not left with gaps. */
export function workerLeftEmail(input: { to: string[]; organisation: string; name: string; upcoming: number; withdrawn: number }): EmailMessage {
  const shifts = input.upcoming === 1 ? "1 upcoming shift" : `${input.upcoming} upcoming shifts`;
  return {
    to: input.to, organisation: input.organisation,
    subject: `${input.name} left ${input.organisation} on VivaWorkbench`,
    eyebrow: "Workforce", heading: `${input.name} has left your business`,
    paragraphs: [
      `${input.name} removed ${input.organisation} from their sign-in, so they can no longer see its shifts. Their Workforce record, past shifts, notes and pay are kept.`,
      input.upcoming ? `They still have ${shifts} on the roster. Give ${input.upcoming === 1 ? "it" : "them"} to someone else.` : "They had no upcoming shifts.",
      ...(input.withdrawn ? [`${input.withdrawn === 1 ? "A shift offer" : `${input.withdrawn} shift offers`} waiting on them ${input.withdrawn === 1 ? "was" : "were"} withdrawn.`] : []),
    ],
    button: { label: input.upcoming ? "Open the roster" : "Open Workforce", url: webUrl(input.upcoming ? "/#/roster" : "/#/people") },
  };
}

/** Sent to the sign-in being folded into another: the code that proves it is theirs. */
export function mergeCodeEmail(input: { to: string; firstName: string; code: string; keepEmail: string; minutes: number }): EmailMessage {
  return {
    to: [input.to],
    subject: `${input.code} is your code to combine VivaWorkbench sign-ins`,
    eyebrow: "Combine sign-ins", heading: `${input.code.slice(0, 3)} ${input.code.slice(3)}`,
    paragraphs: [
      `${input.firstName}, someone signed in as ${input.keepEmail} asked to combine this sign-in (${input.to}) into theirs. If that is you, enter this code to see what will move.`,
      `It works once, for ${input.minutes} minutes. Once combined, you sign in with ${input.keepEmail} only, and this email stops working for VivaWorkbench.`,
    ],
    footnote: "If you did not ask for this, someone knows this sign-in's password. Do not share the code. Sign in and change your password.",
  };
}

/** Sent to both addresses once two sign-ins are combined. */
export function mergeDoneEmail(input: { to: string[]; keepEmail: string; otherEmail: string; businesses: string[] }): EmailMessage {
  return {
    to: input.to,
    subject: "Your VivaWorkbench sign-ins were combined",
    eyebrow: "Combine sign-ins", heading: "Two sign-ins are now one",
    paragraphs: [
      `${input.otherEmail} was combined into ${input.keepEmail}. From now on, sign in with ${input.keepEmail}. The password for ${input.otherEmail} no longer works.`,
      input.businesses.length ? `These businesses moved across: ${input.businesses.join(", ")}. Your shifts, records and pay there are unchanged.` : "Your shifts, records and pay are unchanged.",
    ],
    button: { label: "Sign in", url: webUrl("/") },
    footnote: "If you did not do this, contact the businesses you work for straight away.",
  };
}

/** Forgot password: a one-time link to choose a new one. */
export function passwordResetEmail(input: { to: string; firstName: string; url: string; minutes: number }): EmailMessage {
  return {
    to: [input.to],
    subject: "Reset your VivaWorkbench password",
    eyebrow: "Password", heading: `${input.firstName}, choose a new password`,
    paragraphs: [
      "Someone asked to reset the password for this VivaWorkbench sign-in. If it was you, use the button to choose a new one.",
      `The link works once, for ${input.minutes} minutes. Choosing a new password signs you out everywhere else.`,
    ],
    button: { label: "Choose a new password", url: input.url },
    footnote: "If you did not ask for this, you can ignore this email. Your password stays the same.",
  };
}

/** After a reset: so a change the person did not make is noticed. */
export function passwordChangedEmail(input: { to: string; firstName: string }): EmailMessage {
  return {
    to: [input.to],
    subject: "Your VivaWorkbench password was changed",
    eyebrow: "Password", heading: `${input.firstName}, your password was changed`,
    paragraphs: ["The password for this VivaWorkbench sign-in was just changed using a reset link, and every other device was signed out."],
    button: { label: "Sign in", url: webUrl("/") },
    footnote: "If this wasn't you, reset your password again straight away and tell the business you work for.",
  };
}

/** To the person, at the address they had: their sign-in is closed. */
export function signInClosedEmail(input: { to: string; firstName: string; businesses: string[] }): EmailMessage {
  return {
    to: [input.to],
    subject: "Your VivaWorkbench sign-in is closed",
    eyebrow: "Account", heading: `${input.firstName}, your sign-in is closed`,
    paragraphs: [
      "Your password no longer works and you've been signed out everywhere. Your name and this email address have been removed from the sign-in.",
      input.businesses.length ? `${input.businesses.join(", ")} keep${input.businesses.length === 1 ? "s" : ""} the shift, note and pay records it must hold by law. To see them or have them removed, contact ${input.businesses.length === 1 ? "that business" : "each business"}.` : "No business had access through this sign-in.",
      "You can sign up again with this email at any time.",
    ],
    footnote: "If you didn't do this, contact the business you work for straight away.",
  };
}

/** To a business's owners: someone closed their sign-in. */
export function memberClosedSignInEmail(input: { to: string[]; organisation: string; name: string; upcoming: number; withdrawn: number }): EmailMessage {
  const shifts = input.upcoming === 1 ? "1 upcoming shift" : `${input.upcoming} upcoming shifts`;
  return {
    to: input.to, organisation: input.organisation,
    subject: `${input.name} closed their VivaWorkbench sign-in`,
    eyebrow: "Workforce", heading: `${input.name} closed their sign-in`,
    paragraphs: [
      `${input.name} deleted their VivaWorkbench account, so they can no longer sign in to ${input.organisation}. Their Workforce record, past shifts, notes and pay are kept.`,
      input.upcoming ? `They still have ${shifts} on the roster. Give ${input.upcoming === 1 ? "it" : "them"} to someone else.` : "They had no upcoming shifts.",
      ...(input.withdrawn ? [`${input.withdrawn === 1 ? "A shift offer" : `${input.withdrawn} shift offers`} waiting on them ${input.withdrawn === 1 ? "was" : "were"} withdrawn.`] : []),
    ],
    button: { label: input.upcoming ? "Open the roster" : "Open Workforce", url: webUrl(input.upcoming ? "/#/roster" : "/#/people") },
  };
}

/** The free trial ends soon (or has ended), to a business's owners. */
export function trialEndingEmail(input: { to: string[]; organisation: string; daysLeft: number }): EmailMessage {
  const ended = input.daysLeft <= 0;
  const when = input.daysLeft === 1 ? "tomorrow" : `in ${input.daysLeft} days`;
  return {
    to: input.to, organisation: input.organisation,
    subject: ended ? `Your VivaWorkbench trial has ended · ${input.organisation}` : `Your VivaWorkbench trial ends ${when}`,
    eyebrow: "Billing", heading: ended ? "Your free trial has ended" : `Your free trial ends ${when}`,
    paragraphs: ended
      ? [`${input.organisation} no longer has a plan, so new work can't be added. Every record is still there to read and export, and shifts already booked can still be clocked in, clocked out and noted.`, "Choose a plan to carry on where you left off."]
      : [`Choose a plan for ${input.organisation} to keep everything working. You pay per staff member a month, with unlimited participants, and your card isn't charged until the trial ends.`, "If you don't choose one, your records stay readable but new work can't be added."],
    button: { label: "Choose a plan", url: webUrl("/#/settings?tab=billing") },
  };
}
/** A subscription payment failed, to a business's owners. */
export function paymentFailedEmail(input: { to: string[]; organisation: string }): EmailMessage {
  return {
    to: input.to, organisation: input.organisation,
    subject: `Payment failed for ${input.organisation}`,
    eyebrow: "Billing", heading: "We couldn't take this month's payment",
    paragraphs: [`The card on file for ${input.organisation} was declined. Everything keeps working while we try again over the next few days.`, "Update the card in Settings › Billing so nothing is interrupted."],
    button: { label: "Update payment details", url: webUrl("/#/settings?tab=billing") },
  };
}
