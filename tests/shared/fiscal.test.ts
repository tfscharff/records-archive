import { describe, expect, it } from 'vitest';
import { fiscalYearOf, fiscalYearRange } from '../../src/shared/fiscal';

describe('fiscalYearOf', () => {
  it('names the fiscal year by the calendar year it ends in', () => {
    expect(fiscalYearOf(new Date('2026-12-11'), 7)).toBe(2027);
    expect(fiscalYearOf(new Date('2026-06-30'), 7)).toBe(2026);
    expect(fiscalYearOf(new Date('2026-07-01'), 7)).toBe(2027);
  });

  it('gives the calendar year when the fiscal year starts in January', () => {
    expect(fiscalYearOf(new Date('2026-01-01'), 1)).toBe(2026);
    expect(fiscalYearOf(new Date('2026-12-31'), 1)).toBe(2026);
  });
});

describe('fiscalYearRange', () => {
  it('runs from the start month to the day before it a year later', () => {
    expect(fiscalYearRange(2026, 7)).toEqual({ start: '2025-07-01', end: '2026-06-30' });
  });

  it('is the calendar year for a January start', () => {
    expect(fiscalYearRange(2026, 1)).toEqual({ start: '2026-01-01', end: '2026-12-31' });
  });

  it('ends on the last day of February in a leap year for a March start', () => {
    expect(fiscalYearRange(2024, 3)).toEqual({ start: '2023-03-01', end: '2024-02-29' });
  });
});
