/**
 * Jobs outside VivaWorkbench: a plain public page for each open role, and the feed Indeed reads.
 *
 * The page is served by the API as finished HTML (no script), so job sites and search engines can read it as it is.
 * It carries schema.org JobPosting data, which is what Google for Jobs reads. Its Apply button opens the role on the
 * business's careers page, where applications land in the recruitment pipeline.
 *
 * The Indeed feed (Job Sync XML) lists every open role a business has switched on for "Indeed". Indeed fetches it
 * about four times a day; a role leaves the feed as soon as it is closed, paused or switched off. A role is only
 * sent to Indeed when "Indeed" is chosen for it: older roles with no channels recorded never are.
 */
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { jobStates, jobWorkTypeWord, jobWorkTypes, type PublicJobListing } from "../repositories/repository.js";
import { apiOrigin } from "../leads/present.js";
import { webUrl } from "../email/send.js";
import { BOARD_CHANNELS, CAREERS_CHANNELS, INDEED_CHANNELS } from "./careers.js";
const PUBLIC_CHANNELS = [...CAREERS_CHANNELS, ...BOARD_CHANNELS, ...INDEED_CHANNELS];

// ── Text helpers ────────────────────────────────────────────────────────────────
/** Characters XML 1.0 does not allow at all, even escaped. */
const stripInvalid = (value: string) => value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, "");
const escapeHtml = (value: string) => stripInvalid(value).replace(/[&<>"']/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
const escapeXml = escapeHtml;
/** CDATA cannot contain "]]>", so it is split across two sections. */
const cdata = (value: string) => `<![CDATA[${stripInvalid(value).replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;

/**
 * A description is typed as plain text. Blank lines start a paragraph, lines beginning with "-", "*" or "•" become a
 * list, and single line breaks stay. The same HTML goes on the page and into the feed, since Indeed wants them to match.
 */
export function descriptionHtml(text: string) {
  const blocks = text.replace(/\r\n?/g, "\n").trim().split(/\n\s*\n/);
  return blocks.map((block) => {
    const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
    if (lines.length && lines.every((line) => /^[-*•]\s+/.test(line))) return `<ul>${lines.map((line) => `<li>${escapeHtml(line.replace(/^[-*•]\s+/, ""))}</li>`).join("")}</ul>`;
    return `<p>${lines.map(escapeHtml).join("<br>")}</p>`;
  }).join("\n");
}

/** "Parramatta, NSW 2150" → city, state and postcode. A role that says remote is listed as remote. */
export function splitLocation(location: string) {
  const state = jobStates.find((code) => new RegExp(`\\b${code}\\b`, "i").test(location)) ?? "";
  const postcode = /\b\d{4}\b/.exec(location)?.[0] ?? "";
  if (/\bremote\b/i.test(location)) return { city: "Remote", state: "", postcode: "", remote: true };
  const city = location.split(",")[0]!.replace(new RegExp(`\\b(${jobStates.join("|")})\\b`, "gi"), "").replace(/\b\d{4}\b/g, "").replace(/\s+/g, " ").trim();
  return { city, state, postcode, remote: false };
}

const workType = (employmentType: string) => jobWorkTypes.find((type) => employmentType.toLowerCase().includes(jobWorkTypeWord[type]));
const indeedJobType: Record<(typeof jobWorkTypes)[number], string> = { full_time: "fulltime", part_time: "parttime", casual: "casual", contract: "contract" };
const schemaJobType: Record<(typeof jobWorkTypes)[number], string> = { full_time: "FULL_TIME", part_time: "PART_TIME", casual: "PART_TIME", contract: "CONTRACTOR" };

export const jobPageUrl = (id: string) => `${apiOrigin()}/v1/public/jobs/${id}/page`;
/** Where Apply goes: the role opened on the business's own careers page. */
export const jobApplyUrl = (job: Pick<PublicJobListing, "id" | "organisationSlug">) => webUrl(`/#/careers/${job.organisationSlug}?job=${job.id}`);

// ── The public page ────────────────────────────────────────────────────────────
function jobPage(job: PublicJobListing) {
  const place = splitLocation(job.location);
  const type = workType(job.employmentType);
  const posting = {
    "@context": "https://schema.org/", "@type": "JobPosting",
    title: job.title, description: descriptionHtml(job.description), datePosted: job.createdAt,
    ...(type ? { employmentType: schemaJobType[type] } : {}),
    hiringOrganization: { "@type": "Organization", name: job.organisationName },
    ...(place.remote
      ? { jobLocationType: "TELECOMMUTE", applicantLocationRequirements: { "@type": "Country", name: "Australia" } }
      : { jobLocation: { "@type": "Place", address: { "@type": "PostalAddress", addressLocality: place.city, ...(place.state ? { addressRegion: place.state } : {}), ...(place.postcode ? { postalCode: place.postcode } : {}), addressCountry: "AU" } } }),
    directApply: true,
    url: jobPageUrl(job.id),
  };
  // JSON inside a script element: "<" is written as < so nothing in it can close the element early.
  const structured = JSON.stringify(posting).replace(/</g, "\\u003c");
  const posted = new Date(job.createdAt).toLocaleDateString("en-AU", { day: "numeric", month: "long", year: "numeric", timeZone: "Australia/Sydney" });
  return `<!doctype html><html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(job.title)} – ${escapeHtml(job.organisationName)}</title>
<meta name="description" content="${escapeHtml(`${job.title} at ${job.organisationName}, ${job.location}. ${job.employmentType}.`)}">
<link rel="canonical" href="${escapeHtml(jobPageUrl(job.id))}">
<script type="application/ld+json">${structured}</script>
<style>body{margin:0;background:#f3f4f2;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;color:#1d211f}
header{background:#1f2422;color:#fff;padding:16px 24px;font-weight:700}header span{color:#ff8f47}
main{max-width:720px;margin:28px auto;background:#fff;border:1px solid #e3e6e3;border-radius:16px;padding:28px}
h1{margin:0 0 6px;font-size:26px;line-height:1.25}.meta{margin:0 0 18px;color:#5b625e;font-size:15px}
.body{font-size:15.5px;line-height:1.65;color:#2f3532}.body ul{padding-left:20px}
a.apply{display:inline-block;margin-top:18px;background:#2d3441;color:#fff;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:10px}
footer{max-width:720px;margin:0 auto 28px;color:#8a908c;font-size:12.5px;padding:0 4px}</style></head>
<body><header>Viva<span>Workbench</span></header>
<main><h1>${escapeHtml(job.title)}</h1>
<p class="meta">${escapeHtml(job.organisationName)} · ${escapeHtml(job.location)} · ${escapeHtml(job.employmentType)} · Posted ${escapeHtml(posted)}</p>
<div class="body">${descriptionHtml(job.description)}</div>
<a class="apply" href="${escapeHtml(jobApplyUrl(job))}">Apply now</a></main>
<footer>Hiring through VivaWorkbench for ${escapeHtml(job.organisationName)}.</footer></body></html>`;
}

const notFoundPage = `<!doctype html><html lang="en-AU"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>Role closed</title></head><body style="font-family:sans-serif;padding:40px;color:#1d211f"><h1>This role is no longer open</h1><p>It may have been filled or taken down.</p></body></html>`;

// ── The Indeed feed ────────────────────────────────────────────────────────────
function indeedJob(job: PublicJobListing) {
  const place = splitLocation(job.location);
  const type = workType(job.employmentType);
  const element = (name: string, value = "") => value ? `<${name}>${escapeXml(value)}</${name}>` : `<${name}/>`;
  return `<job>
${element("title", job.title)}
${element("date", job.createdAt)}
${element("referencenumber", job.id)}
${element("requisitionid", job.id)}
${element("url", `${jobPageUrl(job.id)}?source=Indeed`)}
${element("company", job.organisationName)}
${element("sourcename", job.organisationName)}
${element("city", place.city)}
${element("state", place.state)}
${element("country", "AU")}
${element("postalcode", place.postcode)}
${element("streetaddress")}
${element("email")}
<description>${cdata(descriptionHtml(job.description))}</description>
${element("salary")}
${element("education")}
${element("jobtype", type ? indeedJobType[type] : "")}
${element("category", "Disability Support, Healthcare")}
${element("experience")}
${element("expirationdate")}
${element("remotetype", place.remote ? "Fully remote" : "")}
</job>`;
}

export const jobFeedRoutes: FastifyPluginAsync = async (app) => {
  app.get("/public/jobs/:id/page", { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } }, async (request, reply) => {
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    const [job] = params.success ? await app.repository.listPublicJobs(PUBLIC_CHANNELS, { id: params.data.id, limit: 1, offset: 0 }) : [];
    // The page has no script, so the API's strict policy is relaxed only to let its own inline styles apply.
    reply.header("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    reply.type("text/html; charset=utf-8");
    if (!job) return reply.code(404).send(notFoundPage);
    reply.header("cache-control", "public, max-age=300");
    return reply.send(jobPage(job));
  });

  app.get("/public/feeds/indeed.xml", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (_request, reply) => {
    const jobs = await app.repository.listPublicJobs(INDEED_CHANNELS, { explicitOnly: true, sort: "newest", limit: 5000, offset: 0 });
    reply.type("application/xml; charset=utf-8").header("cache-control", "public, max-age=900");
    return reply.send(`<?xml version="1.0" encoding="utf-8"?>
<source>
<publisher>VivaWorkbench</publisher>
<publisherurl>${escapeXml(webUrl("/"))}</publisherurl>
<lastBuildDate>${new Date().toUTCString()}</lastBuildDate>
${jobs.map(indeedJob).join("\n")}
</source>
`);
  });
};
