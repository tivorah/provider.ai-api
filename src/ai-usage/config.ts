/**
 * Every number behind AI credits lives here, so prices, allowances and packs can be changed in one place.
 *
 * Customers only ever see "AI credits". One credit is about A$0.01 of what we charge. What a call costs us
 * (the provider's price) and what we charge (credits) are kept apart: cost is stored for our own reporting and
 * never sent to a customer.
 */

/** What we pay per million tokens, in US dollars, by model family. Check against the provider's price list when it changes. */
export interface ModelPrice { input: number; output: number; cacheRead: number; cacheWrite: number }
export const modelPrices: Array<{ match: RegExp; price: ModelPrice }> = [
  { match: /haiku/i, price: { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125 } },
  { match: /sonnet/i, price: { input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.5 } },
  { match: /opus/i, price: { input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5 } },
  { match: /fable|mythos/i, price: { input: 8, output: 40, cacheRead: 0.20, cacheWrite: 10 } },
];
/** An unknown model is charged like the dearest everyday model, so a new name never comes out free. */
export const fallbackPrice: ModelPrice = { input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5 };
/**
 * Claude on Amazon Bedrock through a regional profile (au., apac., us., eu.…) costs this much more than the list price;
 * the global profile costs the list price. Production runs on the Australian profile so requests stay in Australia.
 */
export const bedrockRegionalPremium = 1.1;
export function providerPremium(env: NodeJS.ProcessEnv = process.env): number {
  if (env.AI_PROVIDER?.trim().toLowerCase() !== "bedrock") return 1;
  return (env.BEDROCK_MODEL_PREFIX ?? "au.").trim().toLowerCase().startsWith("global.") ? 1 : bedrockRegionalPremium;
}
/** Each web search the AI runs, in US dollars. */
export const webSearchUsd = 0.01;
/** US dollars to Australian dollars, for our own cost figures. */
export const usdToAud = 1.55;
/** What we charge over cost (2.5 = cost × 2.5). Covers infrastructure, support and GST. */
export const markup = 2.5;
/** Australian dollars one credit is worth at our price. */
export const audPerCredit = 0.01;

/** Plans and their monthly allowance. A business with no paid plan yet is on the trial, which gets Growth's allowance. */
export const plans = {
  trial: { name: "Free trial", credits: 3000 },
  starter: { name: "Starter", credits: 300 },
  growth: { name: "Growth", credits: 3000 },
  scale: { name: "Scale", credits: 10000 },
} as const;
export type PlanKey = keyof typeof plans;
export const planKeys = Object.keys(plans) as PlanKey[];

/** Credits a business can buy. Prices include GST. Bought credits last this many months and are used after the plan's. */
export const packs = [
  { id: "small", credits: 1000, priceAud: 15 },
  { id: "medium", credits: 5000, priceAud: 60 },
  { id: "large", credits: 20000, priceAud: 200 },
] as const;
export type PackId = (typeof packs)[number]["id"];
export const packIds = packs.map((pack) => pack.id) as [PackId, ...PackId[]];
export const topUpMonths = 12;
/** Automatic top-up buys a pack when what is left falls below this share of the monthly allowance. */
export const autoTopUpBelow = 0.1;
/** An automatic top-up never runs twice within this long, so a fast burst cannot buy pack after pack. */
export const autoTopUpGapMs = 6 * 60 * 60 * 1000;

/** Alerts go to the people who manage AI credits when this share of the month's allowance is used. */
export const alertThresholds = [75, 90, 100] as const;

/** The parts of the product that use AI, as customers see them. */
export const aiFeatures = {
  sage: { label: "Sage assistant", detail: "Questions and suggestions in the Ask Sage panel" },
  bots: { label: "Bots", detail: "Custom bots you made" },
  news: { label: "Sector news", detail: "Scout's weekly read-up of news for providers" },
  notes: { label: "Shift note drafting", detail: "Turning a worker's observations into a note" },
  writing: { label: "Writing help", detail: "Tidy with AI on description boxes" },
  leads: { label: "Leads", detail: "Reading enquiries and drafting replies" },
  recruitment: { label: "Recruitment", detail: "Applicant scoring, screening questions and emails to applicants" },
  imports: { label: "Imports", detail: "Matching spreadsheet columns when you import" },
} as const;
export type AiFeature = keyof typeof aiFeatures;
export const aiFeatureKeys = Object.keys(aiFeatures) as [AiFeature, ...AiFeature[]];

/**
 * Average credits one run of a bot uses until there is history to measure it. Bots that follow rules use none.
 * Ivy's run reads the enquiries waiting; Scout searches and reads the web.
 */
export const defaultCreditsPerRun: Record<string, number> = {
  shift_filler: 0, timesheet_chaser: 0, invoice_run: 0, overdue_followup: 0, note_checker: 0, roster_builder: 0, budget_watch: 0, policy_watch: 0,
  news_watch: 40, lead_triage: 6, custom: 8,
};
/** How often each schedule runs in an average month. */
export const runsPerMonth: Record<string, number> = { manual: 0, daily: 30.4, weekdays: 21.7, weekly: 4.35, fortnightly: 2.17 };
/** A bot's measured average replaces the default once it has this many runs that used AI. */
export const measuredAfterRuns = 2;
