/** Every email service on offer. To add one: write its file in `providers/` and list it here. */
import { google } from "./providers/google.js";
import { microsoft } from "./providers/microsoft.js";
import { zoho } from "./providers/zoho.js";
import type { MailProvider } from "./types.js";

export const mailProviders: MailProvider[] = [google, microsoft, zoho];
export const findMailProvider = (id: string) => mailProviders.find((provider) => provider.id === id);
