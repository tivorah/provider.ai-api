/**
 * Bringing rates in from a spreadsheet: what you charge (support rates) and what you pay (pay rates).
 * A rate that is already here with the same values is left alone. One that differs is offered as an update and is
 * only changed when the person ticks it, because a wrong rate turns into wrong invoices and wrong pay.
 */
import { createHash } from "node:crypto";
import type { FinanceStore, PayRate, SupportRate } from "../finance/store.js";
import { EXAMPLE_ROW, type ImportResult, type SheetRow } from "./importer.js";
import type { RosterWorker } from "./store.js";

export interface SupportRateRow extends SheetRow { plan?: { id?: string; code: string; name: string; unit: SupportRate["unit"]; rate: number; gstFree: boolean; active: boolean } }
export interface PayRateRow extends SheetRow { plan?: { employeeId: string; hourlyRate: number; classification: string } }

const dollars = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" });
const lower = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
const key = (...parts: Array<string | number>) => createHash("sha256").update(parts.join("|").toLowerCase()).digest("hex").slice(0, 24);

/** "$65.47", "65.47 / hr", "1,250.00" → 65.47. The same limits as typing a rate in by hand: 0 to 100,000, to the cent. */
export function readMoney(value: string): number | undefined {
  const match = /^\$?\s*(\d[\d,]*(?:\.\d+)?)\s*(?:\/?\s*(?:per\s+)?(?:hr|hour|h|km|each|ea))?$/i.exec(value.trim());
  if (!match) return undefined;
  const amount = Number(match[1]!.replace(/,/g, ""));
  return Number.isFinite(amount) && amount >= 0 && amount <= 100_000 ? Math.round(amount * 100) / 100 : undefined;
}
function readUnit(value: string): SupportRate["unit"] | undefined {
  const unit = lower(value);
  if (!unit || /^(h|hr|hrs|hour|hours|hourly)$/.test(unit)) return "hour";
  if (/^(e|ea|each|item|unit)$/.test(unit)) return "each";
  if (/^(km|kms|kilometre|kilometres|kilometer|kilometers)$/.test(unit)) return "km";
  return undefined;
}
function readYesNo(value: string): boolean | undefined {
  const answer = lower(value);
  if (!answer || /^(y|yes|true|1|free|gst free|exempt)$/.test(answer)) return true;
  if (/^(n|no|false|0|taxable)$/.test(answer)) return false;
  return undefined;
}
const unitLabel = { hour: "an hour", each: "each", km: "a km" } as const;

/** Pure: decide what can happen to each row of a price list. */
export function classifySupportRates(records: Array<Record<string, string>>, example: boolean[], existing: SupportRate[]): SupportRateRow[] {
  const seen = new Set<string>();
  return records.map((record, index): SupportRateRow => {
    const name = (record.name ?? "").trim(); const code = (record.code ?? "").trim();
    const externalId = key(name, code, index);
    const row = (state: SheetRow["state"], reason?: string, extra: Partial<SupportRateRow> = {}): SupportRateRow => ({ externalId, state, reason, title: name || code || "No name", cells: [code || "—", [record.rate, record.unit].filter(Boolean).join(" per "), record.gstFree ?? ""], ...extra });
    if (example[index]) return row("incomplete", EXAMPLE_ROW);
    if (name.length < 2) return row("incomplete", "Needs a name");
    if (name.length > 120 || code.length > 40) return row("incomplete", name.length > 120 ? "The name is too long (120 characters at most)" : "The support item number is too long");
    const rate = readMoney(record.rate ?? ""); const unit = readUnit(record.unit ?? ""); const gstFree = readYesNo(record.gstFree ?? "");
    if (rate === undefined) return row("incomplete", record.rate ? "The rate should be an amount in dollars, like 65.47" : "Needs a rate");
    if (!unit) return row("incomplete", "Unit should be hour, each or km");
    if (gstFree === undefined) return row("incomplete", "GST free should be yes or no");
    const identity = code ? `code:${lower(code)}` : `name:${lower(name)}`;
    const cells = [code || "—", `${dollars.format(rate)} ${unitLabel[unit]}`, gstFree ? "GST free" : "GST applies"];
    if (seen.has(identity)) return { externalId, state: "exists", reason: "Listed more than once in this file", title: name, cells };
    seen.add(identity);
    // The support item number is the surer match; a rate without one is matched on its name.
    const current = (code ? existing.find((item) => lower(item.code) === lower(code)) : undefined) ?? existing.find((item) => lower(item.name) === lower(name));
    if (!current) return { externalId, state: "new", title: name, cells, plan: { code, name, unit, rate, gstFree, active: true } };
    const plan = { id: current.id, code: code || current.code, name, unit, rate, gstFree, active: current.active };
    const changes = [current.rate !== rate && `rate ${dollars.format(current.rate)} → ${dollars.format(rate)}`, current.unit !== unit && `unit ${current.unit} → ${unit}`, current.gstFree !== gstFree && (gstFree ? "becomes GST free" : "GST will apply"), lower(current.name) !== lower(name) && `renamed from ${current.name}`, Boolean(code) && lower(current.code) !== lower(code) && "support item number added"].filter(Boolean);
    return changes.length ? { externalId, state: "update", reason: `Already here. Would change: ${changes.join(", ")}.`, title: name, cells, plan } : { externalId, state: "exists", reason: "Already here with the same rate", title: name, cells };
  });
}

/** Pure: decide what can happen to each row of a pay-rate list. */
export function classifyPayRates(records: Array<Record<string, string>>, example: boolean[], workers: RosterWorker[], pay: PayRate[]): PayRateRow[] {
  const byEmail = new Map(workers.map((worker) => [worker.email, worker])); const current = new Map(pay.map((item) => [item.employeeId, item])); const seen = new Set<string>();
  return records.map((record, index): PayRateRow => {
    const email = lower(record.email ?? "");
    const externalId = key(email, index);
    const classification = (record.classification ?? "").trim();
    const row = (state: SheetRow["state"], reason?: string): PayRateRow => ({ externalId, state, reason, title: email || "No email", cells: [email, record.hourlyRate ?? "", classification] });
    if (example[index]) return row("incomplete", EXAMPLE_ROW);
    if (!email) return row("incomplete", "Needs the worker's email");
    const worker = byEmail.get(email);
    if (!worker) return row("incomplete", "No team member with that email here. Add them first.");
    const hourlyRate = readMoney(record.hourlyRate ?? "");
    if (hourlyRate === undefined) return row("incomplete", record.hourlyRate ? "The hourly rate should be an amount in dollars, like 34.50" : "Needs an hourly rate");
    if (classification.length > 80) return row("incomplete", "The classification is too long (80 characters at most)");
    const before = current.get(worker.id);
    const title = `${worker.firstName} ${worker.lastName}`;
    const plan = { employeeId: worker.id, hourlyRate, classification: classification || before?.classification || "" };
    const cells = [email, `${dollars.format(hourlyRate)} an hour`, plan.classification || "—"];
    if (seen.has(email)) return { externalId, state: "exists", reason: "Listed more than once in this file", title, cells };
    seen.add(email);
    if (!before || before.hourlyRate === 0) return { externalId, state: "new", title, cells, plan };
    const changes = [before.hourlyRate !== hourlyRate && `rate ${dollars.format(before.hourlyRate)} → ${dollars.format(hourlyRate)}`, Boolean(classification) && lower(before.classification) !== lower(classification) && `classification ${before.classification || "none"} → ${classification}`].filter(Boolean);
    return changes.length ? { externalId, state: "update", reason: `Already has a pay rate. Would change: ${changes.join(", ")}.`, title, cells, plan } : { externalId, state: "exists", reason: "Already has this pay rate", title, cells };
  });
}

const wanted = <Row extends SheetRow>(rows: Row[], chosen: Set<string>) => rows.filter((row) => chosen.has(row.externalId) && (row.state === "new" || row.state === "update"));

export async function importSupportRates(finance: FinanceStore, organisationId: string, rows: SupportRateRow[], chosen: Set<string>): Promise<ImportResult> {
  const result: ImportResult = { added: 0, skipped: 0, failed: 0 };
  for (const row of wanted(rows, chosen)) {
    try { if (row.plan && await finance.saveRate(organisationId, row.plan)) result.added += 1; else result.skipped += 1; }
    catch { result.failed += 1; }
  }
  return result;
}
export async function importPayRates(finance: FinanceStore, organisationId: string, rows: PayRateRow[], chosen: Set<string>): Promise<ImportResult> {
  const result: ImportResult = { added: 0, skipped: 0, failed: 0 };
  for (const row of wanted(rows, chosen)) {
    try { if (row.plan && await finance.savePay(organisationId, row.plan.employeeId, { hourlyRate: row.plan.hourlyRate, classification: row.plan.classification })) result.added += 1; else result.skipped += 1; }
    catch { result.failed += 1; }
  }
  return result;
}
