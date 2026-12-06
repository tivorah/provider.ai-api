/**
 * Every integration the platform offers. To add one: write its file in `providers/` (see `types.ts` for the
 * contract) and add it to this list. Nothing else needs to change — the routes and the screen read from here.
 */
import { employmentHero } from "./providers/employment-hero.js";
import { spreadsheet } from "./providers/spreadsheet.js";
import { xero } from "./providers/xero.js";
import type { Integration } from "./types.js";

export const integrations: Integration[] = [spreadsheet, xero, employmentHero];
export const findIntegration = (id: string) => integrations.find((integration) => integration.id === id);
