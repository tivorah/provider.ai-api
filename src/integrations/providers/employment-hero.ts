/**
 * Employment Hero Payroll (formerly KeyPay).
 *
 * Connect: the person creates an API key in Employment Hero Payroll (their name, top right → My account → API key)
 * and pastes it here. Brings in: employees as workers. Read-only.
 *
 * Needs no deployment set-up: each organisation uses its own key.
 */
import { fetchJson, IntegrationError, MAX_IMPORT_PEOPLE, text, type Integration, type SourcePerson } from "../types.js";

const api = () => (process.env.EMPLOYMENT_HERO_API_URL?.trim() || "https://api.yourpayroll.com.au") + "/api/v2";
// The key is the user name of HTTP Basic sign-in, with no password.
const headers = (key: string) => ({ authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`, accept: "application/json" });

interface Business { id: number; name?: string }
interface PayrollEmployee { id: number; firstName?: string; preferredName?: string; surname?: string; emailAddress?: string; mobilePhone?: string; homePhone?: string; jobTitle?: string; employmentType?: string; endDate?: string | null; status?: string }

export function employeeToPerson(employee: PayrollEmployee): SourcePerson {
  return { externalId: String(employee.id), firstName: (employee.firstName ?? "").trim(), lastName: (employee.surname ?? "").trim(), email: text(employee.emailAddress), phone: text(employee.mobilePhone) ?? text(employee.homePhone), jobTitle: text(employee.jobTitle), employmentType: text(employee.employmentType) };
}
/** Someone whose employment has already ended is left behind. */
const stillEmployed = (employee: PayrollEmployee) => !(employee.endDate && new Date(employee.endDate).getTime() < Date.now()) && !/terminat/i.test(employee.status ?? "");

export const employmentHero: Integration = {
  id: "employment-hero", name: "Employment Hero Payroll", category: "Workforce", mark: "EH", colour: "#6d4aff",
  summary: "Bring your team across from Employment Hero Payroll (KeyPay) so nobody is entered twice.",
  dataUsed: "Employee names, emails, phone numbers, job titles and employment type. Read only.",
  imports: { workers: { from: "Employees" } },
  connect: {
    kind: "key",
    fields: [
      { name: "apiKey", label: "API key", secret: true, help: "In Employment Hero Payroll, click your name at the top right, then My account, then API key." },
      { name: "businessId", label: "Business ID", optional: true, help: "Only needed if your sign-in covers more than one business. It is the number in the web address after /business/." },
    ],
    async verify(values) {
      const key = (values.apiKey ?? "").trim();
      if (key.length < 8) throw new IntegrationError("KEY_INVALID", "Paste the API key from Employment Hero Payroll.", 400);
      const businesses = await fetchJson<Business[]>("Employment Hero Payroll", `${api()}/business`, { headers: headers(key) }).catch((error) => {
        throw error instanceof IntegrationError && error.code === "ACCESS_REFUSED" ? new IntegrationError("KEY_REFUSED", "Employment Hero Payroll did not accept that key. Check you copied all of it.", 409) : error;
      });
      const wanted = (values.businessId ?? "").trim();
      const business = wanted ? businesses.find((item) => String(item.id) === wanted) : businesses.length === 1 ? businesses[0] : undefined;
      if (!business) {
        if (!businesses.length) throw new IntegrationError("NO_ACCOUNT", "This key cannot see any business. Check it belongs to someone with access to payroll.", 409);
        if (wanted) throw new IntegrationError("NO_ACCOUNT", "This key cannot see a business with that ID.", 409);
        throw new IntegrationError("CHOOSE_ACCOUNT", `This key covers ${businesses.length} businesses. Enter the Business ID of the one to connect: ${businesses.slice(0, 8).map((item) => `${item.name ?? "Business"} (${item.id})`).join(", ")}.`, 409);
      }
      return { accessToken: key, accountId: String(business.id), accountName: business.name };
    },
  },
  async read(_entity, session) {
    const all: PayrollEmployee[] = [];
    // The service returns at most 100 employees a request.
    for (let skip = 0; all.length < MAX_IMPORT_PEOPLE; skip += 100) {
      const batch = await fetchJson<PayrollEmployee[]>("Employment Hero Payroll", `${api()}/business/${encodeURIComponent(session.accountId)}/employee/unstructured?$top=100&$skip=${skip}`, { headers: headers(session.accessToken) });
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all.filter(stillEmployed).map(employeeToPerson);
  },
};
