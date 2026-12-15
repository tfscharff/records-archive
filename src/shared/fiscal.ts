// Fiscal year maths. A fiscal year is named by the calendar year it ends in:
// with a July start, July 2025 to June 2026 is fiscal year 2026.
// Dates are read and written in UTC so a result never depends on the machine's time zone.

function pad(n: number): string {
  return String(n).padStart(2, '0');
}

function iso(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** The fiscal year a date falls in. `startMonth` is 1 (January) to 12. */
export function fiscalYearOf(date: Date, startMonth: number): number {
  const year = date.getUTCFullYear();
  if (startMonth <= 1) return year;
  return date.getUTCMonth() + 1 >= startMonth ? year + 1 : year;
}

/** First and last day of a fiscal year, as ISO dates. */
export function fiscalYearRange(fy: number, startMonth: number): { start: string; end: string } {
  const startYear = startMonth <= 1 ? fy : fy - 1;
  const start = new Date(Date.UTC(startYear, startMonth - 1, 1));
  // Day 0 of the start month one year on is the last day of the month before it.
  const end = new Date(Date.UTC(startYear + 1, startMonth - 1, 0));
  return { start: iso(start), end: iso(end) };
}
