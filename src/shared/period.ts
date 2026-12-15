// Which fiscal years are due for upload, and when a deposit comes due for disposition.
// A plain count ("7 FY") includes the records' own fiscal year; "Current FY + N" and
// "Event + N" add N years after it.

import { fiscalYearRange } from './fiscal';
import type { Rule } from './rules';

/**
 * How many fiscal years after the records' own year they stay in the office,
 * or null when the rule is not based on the records' year.
 */
function yearsAfterOwn(active: Rule): number | null {
  if (active.kind === 'current_fy_plus') return active.years;
  if (active.kind === 'fy_count') return Math.max(active.years - 1, 0);
  return null;
}

/** True when the Active rule counts from the records' own fiscal year. */
export function isYearBased(active: Rule): boolean {
  return yearsAfterOwn(active) !== null;
}

/**
 * The fiscal years whose records have left the office, newest first, no further
 * back than `floorYears` before the current fiscal year.
 */
export function dueYears(active: Rule, currentFy: number, floorYears: number): number[] {
  const extra = yearsAfterOwn(active);
  if (extra === null) return [];
  const years: number[] = [];
  for (let y = currentFy - extra - 1; y >= currentFy - floorYears; y--) years.push(y);
  return years;
}

/** Whether a series is ever moved to storage. */
export function transferable(active: Rule, inactive: Rule): boolean {
  return inactive.kind !== 'none' && active.kind !== 'permanent';
}

/**
 * The day a deposit comes due: an ISO date, 'permanent', or null when it cannot
 * be worked out and the records manager has to set it.
 */
export function dispositionDate(
  total: Rule,
  years: { recordsFy?: number; eventFy?: number },
  startMonth: number,
): string | 'permanent' | null {
  const endOf = (fy: number) => fiscalYearRange(fy, startMonth).end;
  switch (total.kind) {
    case 'permanent':
      return 'permanent';
    case 'fy_count':
      if (years.recordsFy === undefined || total.years < 1) return null;
      return endOf(years.recordsFy + total.years - 1);
    case 'current_fy_plus':
      return years.recordsFy === undefined ? null : endOf(years.recordsFy + total.years);
    case 'event_plus':
      return years.eventFy === undefined ? null : endOf(years.eventFy + total.years);
    default:
      return null;
  }
}
