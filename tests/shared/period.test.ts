import { describe, expect, it } from 'vitest';
import { dispositionDate, dueYears, transferable } from '../../src/shared/period';
import type { Rule } from '../../src/shared/rules';

describe('dueYears', () => {
  it('lists the years that have left the office, newest first, back to the floor', () => {
    expect(dueYears({ kind: 'current_fy_plus', years: 1 }, 2027, 10)).toEqual([
      2025, 2024, 2023, 2022, 2021, 2020, 2019, 2018, 2017,
    ]);
  });

  it('starts with last fiscal year when nothing is added', () => {
    expect(dueYears({ kind: 'current_fy_plus', years: 0 }, 2027, 10)[0]).toBe(2026);
  });

  it('counts the records own year in a plain count', () => {
    // "2 FY" active is the records' year and one more, the same as Current FY + 1.
    expect(dueYears({ kind: 'fy_count', years: 2 }, 2027, 10)[0]).toBe(2025);
  });

  it.each<Rule>([
    { kind: 'event_plus', years: 0 },
    { kind: 'event_plus', years: 4 },
    { kind: 'unrecognised' },
    { kind: 'permanent' },
    { kind: 'none' },
  ])('is empty for %j', (rule) => {
    expect(dueYears(rule, 2027, 10)).toEqual([]);
  });
});

describe('transferable', () => {
  it('is false when nothing is kept in storage', () => {
    expect(transferable({ kind: 'current_fy_plus', years: 1 }, { kind: 'none' })).toBe(false);
  });

  it('is false when the records stay in the office permanently', () => {
    expect(transferable({ kind: 'permanent' }, { kind: 'fy_count', years: 5 })).toBe(false);
  });

  it('is true otherwise', () => {
    expect(transferable({ kind: 'current_fy_plus', years: 1 }, { kind: 'fy_count', years: 5 })).toBe(true);
    expect(transferable({ kind: 'unrecognised' }, { kind: 'permanent' })).toBe(true);
  });
});

describe('dispositionDate', () => {
  it('counts the records own fiscal year in a plain count', () => {
    expect(dispositionDate({ kind: 'fy_count', years: 7 }, { recordsFy: 2021 }, 7)).toBe('2027-06-30');
  });

  it('adds to the records year for a current-year rule', () => {
    expect(dispositionDate({ kind: 'current_fy_plus', years: 4 }, { recordsFy: 2021 }, 7)).toBe('2025-06-30');
  });

  it('adds to the event year for an event rule', () => {
    expect(dispositionDate({ kind: 'event_plus', years: 4 }, { eventFy: 2023 }, 7)).toBe('2027-06-30');
  });

  it('has no date for an event rule without an event year', () => {
    expect(dispositionDate({ kind: 'event_plus', years: 4 }, { recordsFy: 2023 }, 7)).toBeNull();
  });

  it('has no date for a year rule without a records year', () => {
    expect(dispositionDate({ kind: 'fy_count', years: 7 }, { eventFy: 2023 }, 7)).toBeNull();
  });

  it('is permanent for a permanent rule', () => {
    expect(dispositionDate({ kind: 'permanent' }, { recordsFy: 2021 }, 7)).toBe('permanent');
  });

  it('has no date for unrecognised and none', () => {
    expect(dispositionDate({ kind: 'unrecognised' }, { recordsFy: 2021 }, 7)).toBeNull();
    expect(dispositionDate({ kind: 'none' }, { recordsFy: 2021 }, 7)).toBeNull();
  });
});
