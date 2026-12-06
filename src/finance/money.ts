/**
 * The arithmetic behind invoices and pay. Everything is worked in whole cents (and whole minutes),
 * so totals never drift by a fraction of a cent the way floating-point dollars do.
 */
export const GST_RATE = 0.1;

const cents = (dollars: number) => Math.round(dollars * 100);
export const dollars = (amountInCents: number) => Math.round(amountInCents) / 100;

/** Minutes between two moments, never negative. */
export const minutesBetween = (startsAt: string | Date, endsAt: string | Date) => Math.max(0, Math.round((new Date(endsAt).getTime() - new Date(startsAt).getTime()) / 60_000));
/** Hours to two decimal places: 90 minutes is 1.5, 100 minutes is 1.67. */
export const hoursFromMinutes = (minutes: number) => Math.round((minutes / 60) * 100) / 100;

/** Quantity × rate, rounded to the cent once (not per unit). */
export const lineTotal = (quantity: number, rate: number) => dollars(Math.round(quantity * cents(rate)));

export interface InvoiceLineAmount { lineTotal: number; gstFree: boolean }
/** Subtotal, GST and total for an invoice. GST applies only when the provider is registered and the line is not GST-free. */
export function invoiceTotals(lines: InvoiceLineAmount[], gstRegistered: boolean) {
  const subtotal = lines.reduce((sum, line) => sum + cents(line.lineTotal), 0);
  const taxable = gstRegistered ? lines.filter((line) => !line.gstFree).reduce((sum, line) => sum + cents(line.lineTotal), 0) : 0;
  const tax = Math.round(taxable * GST_RATE);
  return { subtotal: dollars(subtotal), tax: dollars(tax), total: dollars(subtotal + tax) };
}

/** "INV-" and 1001 make "INV-1001"; numbers shorter than four digits are padded. */
export const invoiceReference = (prefix: string, number: number) => `${prefix}${String(number).padStart(4, "0")}`;

/** Hours a worker is paid for: the time they clocked when both ends were recorded, otherwise the rostered time. */
export function paidMinutes(shift: { startsAt: string | Date; endsAt: string | Date; clockedInAt?: string | Date | null; clockedOutAt?: string | Date | null }) {
  return shift.clockedInAt && shift.clockedOutAt ? minutesBetween(shift.clockedInAt, shift.clockedOutAt) : minutesBetween(shift.startsAt, shift.endsAt);
}

/** A cell for a CSV file: quoted when needed, and never able to run as a spreadsheet formula. */
export function csvCell(value: string | number | null | undefined) {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text) && typeof value !== "number") text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
export const csv = (rows: Array<Array<string | number | null | undefined>>) => rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
