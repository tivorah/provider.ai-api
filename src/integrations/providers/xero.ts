/**
 * Xero (accounting and Australian payroll).
 *
 * Connect: the person signs in at Xero and approves access. Brings in: contacts as participants, payroll
 * employees as workers. Read-only — nothing is written to Xero.
 *
 * Set up once per deployment: create an app at developer.xero.com and set XERO_CLIENT_ID, XERO_CLIENT_SECRET
 * and XERO_REDIRECT_URI (…/v1/integrations/xero/callback). Scopes can be changed with XERO_SCOPES.
 */
import { fetchJson, IntegrationError, MAX_IMPORT_PEOPLE, splitName, text, type Credentials, type Integration, type SourcePerson } from "../types.js";

const env = (name: string, fallback = "") => process.env[name]?.trim() || fallback;
const login = () => env("XERO_LOGIN_URL", "https://login.xero.com");
const identity = () => env("XERO_IDENTITY_URL", "https://identity.xero.com");
const api = () => env("XERO_API_URL", "https://api.xero.com");
// Only what is read. Apps created since March 2026 must ask for Xero's narrower scopes, so the old broad ones are not requested.
const scopes = () => env("XERO_SCOPES", "openid profile email offline_access accounting.contacts.read payroll.employees.read");

interface TokenReply { access_token: string; refresh_token?: string; expires_in: number; scope?: string }
async function token(body: Record<string, string>) {
  const basic = Buffer.from(`${env("XERO_CLIENT_ID")}:${env("XERO_CLIENT_SECRET")}`).toString("base64");
  const reply = await fetchJson<TokenReply>("Xero", `${identity()}/connect/token`, { method: "POST", headers: { authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
  if (!reply.access_token) throw new IntegrationError("ACCESS_REFUSED", "Xero did not grant access. Try connecting again.", 409);
  return { accessToken: reply.access_token, refreshToken: reply.refresh_token, expiresAt: new Date(Date.now() + (reply.expires_in || 1800) * 1000).toISOString(), scopes: reply.scope?.split(" ") ?? [] };
}

interface XeroContact { ContactID: string; Name?: string; FirstName?: string; LastName?: string; EmailAddress?: string; ContactStatus?: string; Phones?: Array<{ PhoneType?: string; PhoneNumber?: string; PhoneAreaCode?: string }> }
interface XeroEmployee { EmployeeID: string; FirstName?: string; LastName?: string; Email?: string; Mobile?: string; Phone?: string; JobTitle?: string; Status?: string }

/** Xero lists 100 records a page; keep asking until a short page or the import limit. */
async function pages<T>(path: string, key: string, session: { accessToken: string; accountId: string }): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; all.length < MAX_IMPORT_PEOPLE; page += 1) {
    const reply = await fetchJson<Record<string, T[]>>("Xero", `${api()}${path}${path.includes("?") ? "&" : "?"}page=${page}`, { headers: { authorization: `Bearer ${session.accessToken}`, "xero-tenant-id": session.accountId, accept: "application/json" } });
    const batch = reply[key] ?? [];
    all.push(...batch);
    if (batch.length < 100) break;
  }
  return all;
}

export function contactToPerson(contact: XeroContact): SourcePerson {
  const name = contact.FirstName || contact.LastName ? { firstName: contact.FirstName ?? "", lastName: contact.LastName ?? "" } : splitName(contact.Name ?? "");
  const phone = ["MOBILE", "DEFAULT"].map((type) => contact.Phones?.find((item) => item.PhoneType === type && item.PhoneNumber)).find(Boolean);
  return { externalId: contact.ContactID, firstName: name.firstName.trim(), lastName: name.lastName.trim(), email: text(contact.EmailAddress), phone: phone ? [phone.PhoneAreaCode, phone.PhoneNumber].filter(Boolean).join(" ") : undefined };
}
export function employeeToPerson(employee: XeroEmployee): SourcePerson {
  return { externalId: employee.EmployeeID, firstName: (employee.FirstName ?? "").trim(), lastName: (employee.LastName ?? "").trim(), email: text(employee.Email), phone: text(employee.Mobile) ?? text(employee.Phone), jobTitle: text(employee.JobTitle) };
}

export const xero: Integration = {
  id: "xero", name: "Xero", category: "Finance", mark: "X", colour: "#13b5ea",
  summary: "Bring your clients and staff across from Xero instead of typing them in again.",
  dataUsed: "Contact names, emails and phone numbers; payroll employee names, emails, phone numbers and job titles. Read only.",
  imports: { participants: { from: "Contacts" }, workers: { from: "Payroll employees" } },
  connect: {
    kind: "oauth",
    configured: () => Boolean(env("XERO_CLIENT_ID") && env("XERO_CLIENT_SECRET") && env("XERO_REDIRECT_URI")),
    authorizeUrl: (state) => `${login()}/identity/connect/authorize?${new URLSearchParams({ response_type: "code", client_id: env("XERO_CLIENT_ID"), redirect_uri: env("XERO_REDIRECT_URI"), scope: scopes(), state })}`,
    async exchange(code): Promise<Credentials> {
      const granted = await token({ grant_type: "authorization_code", code, redirect_uri: env("XERO_REDIRECT_URI") });
      // A sign-in can cover several Xero organisations; the first one approved is used.
      const organisations = await fetchJson<Array<{ tenantId: string; tenantName?: string }>>("Xero", `${api()}/connections`, { headers: { authorization: `Bearer ${granted.accessToken}`, accept: "application/json" } });
      const organisation = organisations[0];
      if (!organisation) throw new IntegrationError("NO_ACCOUNT", "No Xero organisation was approved. Connect again and choose your organisation.", 409);
      return { ...granted, accountId: organisation.tenantId, accountName: organisation.tenantName };
    },
    refresh: (refreshToken) => token({ grant_type: "refresh_token", refresh_token: refreshToken }),
  },
  async read(entity, session) {
    if (entity === "participants") return (await pages<XeroContact>("/api.xro/2.0/Contacts", "Contacts", session)).filter((contact) => contact.ContactStatus !== "ARCHIVED").map(contactToPerson);
    return (await pages<XeroEmployee>("/payroll.xro/1.0/Employees", "Employees", session)).filter((employee) => employee.Status !== "TERMINATED").map(employeeToPerson);
  },
};
