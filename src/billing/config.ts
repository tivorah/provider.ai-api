/**
 * Plans and prices, in one place. Like most NDIS software, a business pays per staff member a month: everyone with an
 * active sign-in to it. Participants are unlimited. Each plan includes AI credits for every staff member, pooled.
 * The website's pricing section (vivaworkbench-web/src/pages/Pricing.tsx) shows the same numbers.
 */
export type PlanKey = "starter" | "growth" | "scale";
export type BillingInterval = "month" | "year";
export const billingPlans: Record<PlanKey, { name: string; monthly: number; creditsPerStaff: number; rank: number }> = {
  starter: { name: "Starter", monthly: 9, creditsPerStaff: 25, rank: 1 },
  growth: { name: "Growth", monthly: 15, creditsPerStaff: 100, rank: 2 },
  scale: { name: "Scale", monthly: 24, creditsPerStaff: 250, rank: 3 },
};
export const planKeys = Object.keys(billingPlans) as [PlanKey, ...PlanKey[]];
/** Every business pays for at least this many staff. */
export const minimumStaff = 3;
/** A year costs this many months: two months free. */
export const yearlyMonths = 10;
export const trialDays = 30;
/** AI credits a month during the trial, whatever the team size. */
export const trialCredits = 3000;
/** Price per staff member for one billing period, in Australian dollars including GST. */
export const unitPrice = (plan: PlanKey, interval: BillingInterval) => billingPlans[plan].monthly * (interval === "year" ? yearlyMonths : 1);

/** Bots each plan may switch on. Starter: Rosie fills shifts and Scribe checks notes. */
export const starterBots: readonly string[] = ["shift_filler", "note_checker"];
/** Bots of your own each plan may have. */
export const customBotLimit: Record<PlanKey, number> = { starter: 0, growth: 3, scale: 20 };
/** Reminders before the trial ends, in days. */
export const trialReminderDays = [7, 1] as const;
