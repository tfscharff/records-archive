import { describe, expect, it } from 'vitest';
import type { DepartmentLine } from '../../src/shared/schedules';
import { rulesOf } from '../../src/shared/schedules';
import {
  choosesDepartment,
  departmentFromLink,
  describeSeries,
  dispositionSummary,
  earlyNote,
  formatBytes,
  formatDate,
  manySmallFiles,
  partialStem,
  sortedDepartments,
} from '../../src/web/view';
import { sampleSchedules } from '../api/helpers';

function line(active: string, inactive: string, total: string, extra: Partial<DepartmentLine> = {}): DepartmentLine {
  const fields = {
    number: '220-01',
    functionNumber: '220',
    functionName: 'Money and Purchasing',
    name: 'Invoices and Payments',
    functionText: 'Invoices, receipts and proof of payment.',
    officialHolder: 'Business Office',
    unofficialHolder: 'All departments',
    active,
    inactive,
    total,
    unofficialRetention: 'Current FY',
    disposition: 'Destroy securely',
    authorityEvent: 'Example state rule 12',
    department: 'Business Office',
    division: 'Finance and Operations',
    liaisonEmail: '',
    ...extra,
  };
  return { ...fields, rules: rulesOf(fields) };
}

describe('describeSeries', () => {
  it('says in plain words how long records stay and which years are due', () => {
    const view = describeSeries(line('Current FY + 1', '5 FY', '7 FY'), 2027, 7, 10, { 2024: 1 });
    expect(view.transferable).toBe(true);
    expect(view.group).toBe('220 Money and Purchasing');
    expect(view.whatBelongs).toBe('Invoices, receipts and proof of payment.');
    expect(view.officialHolder).toBe('Business Office');
    expect(view.staysInOffice).toBe('the current fiscal year and 1 more');
    expect(view.then).toBe('kept in storage for 5 fiscal years. After that: Destroy securely');
    expect(view.yearKind).toBe('records');
    expect(view.years[0]).toEqual({ fy: 2025, label: 'FY2025', dates: 'July 1, 2024 to June 30, 2025', deposited: 0 });
    expect(view.years[1]).toEqual({ fy: 2024, label: 'FY2024', dates: 'July 1, 2023 to June 30, 2024', deposited: 1 });
    expect(view.years.at(-1)!.fy).toBe(2017);
    expect(view.needsEventYear).toBe(false);
  });

  it('words the other year-based rules', () => {
    expect(describeSeries(line('Current FY', '4 FY', '5 FY'), 2027, 7, 10, {}).staysInOffice).toBe('the current fiscal year');
    expect(describeSeries(line('Current FY', '1 FY', '2 FY'), 2027, 7, 10, {}).then).toBe(
      'kept in storage for 1 fiscal year. After that: Destroy securely',
    );
    expect(describeSeries(line('3 FY', '4 FY', '7 FY'), 2027, 7, 10, {}).staysInOffice).toBe('3 fiscal years');
    expect(describeSeries(line('Current FY + 2', 'Permanent', 'Permanent'), 2027, 7, 10, {}).then).toBe(
      'kept in storage permanently',
    );
  });

  it('follows a fiscal year that starts in another month', () => {
    const view = describeSeries(line('Current FY', '4 FY', '5 FY'), 2027, 1, 10, {});
    expect(view.years[0]).toMatchObject({ fy: 2026, dates: 'January 1, 2026 to December 31, 2026' });
  });

  it('gives a reason when a series is never moved to storage', () => {
    const none = describeSeries(line('Current FY + 1', 'N/A', 'Current FY + 1'), 2027, 7, 10, {});
    expect(none.transferable).toBe(false);
    expect(none.reason).toMatch(/not moved to storage/);
    expect(none.years).toEqual([]);
    const permanent = describeSeries(line('Permanent', 'N/A', 'Permanent'), 2027, 7, 10, {});
    expect(permanent.transferable).toBe(false);
    expect(permanent.reason).toMatch(/permanently/);
  });

  it('asks for the year of the event and quotes its description', () => {
    const view = describeSeries(
      line('Event + 1 FY', '6 FY', 'Event + 7 FY', { authorityEvent: "Event = the grant's final report is accepted" }),
      2027,
      7,
      10,
      {},
    );
    expect(view.transferable).toBe(true);
    expect(view.yearKind).toBe('event');
    expect(view.years).toEqual([]);
    expect(view.yearQuestion).toBe('In which fiscal year did the event happen?');
    expect(view.eventDescription).toBe("Event = the grant's final report is accepted");
    expect(view.staysInOffice).toBe('until 1 fiscal year after the event');
    expect(describeSeries(line('Event', '6 FY', 'Event + 6'), 2027, 7, 10, {}).staysInOffice).toBe('until the event happens');
  });

  it('shows wording it cannot read as written, and asks when the records were closed', () => {
    const view = describeSeries(line('Until no longer needed', '2 FY', 'Until no longer needed'), 2027, 7, 10, {});
    expect(view.yearKind).toBe('event');
    expect(view.staysInOffice).toBe('as the schedule says: "Until no longer needed"');
    expect(view.yearQuestion).toBe('In which fiscal year were these records closed?');
  });

  it('asks for the event year too when only the total counts from an event', () => {
    const view = describeSeries(line('Current FY + 1', '5 FY', 'Event + 6 FY'), 2027, 7, 10, {});
    expect(view.yearKind).toBe('records');
    expect(view.needsEventYear).toBe(true);
  });

  it('describes every line of the sample without failing', () => {
    for (const department of sampleSchedules().departments) {
      for (const l of department.lines) {
        const view = describeSeries(l, 2027, 7, 10, {});
        expect(view.name).toBe(l.name);
        expect(view.staysInOffice.length).toBeGreaterThan(0);
      }
    }
  });
});

describe('words for the summary', () => {
  it('says what happens to the records and when', () => {
    const l = line('Current FY + 1', '5 FY', '7 FY');
    expect(dispositionSummary(l, { year: 2025, yearKind: 'records' }, 7)).toBe('Destroy securely, after June 30, 2031');
    expect(dispositionSummary(line('Current FY + 2', 'Permanent', 'Permanent'), { year: 2024, yearKind: 'records' }, 7)).toBe(
      'Kept permanently',
    );
    expect(
      dispositionSummary(line('Until no longer needed', '2 FY', 'Until no longer needed'), { year: 2024, yearKind: 'event' }, 7),
    ).toBe('Destroy securely. The records manager will set the date.');
    expect(dispositionSummary(line('Event', '6 FY', 'Event + 6'), { year: 2023, yearKind: 'event' }, 7)).toBe(
      'Destroy securely, after June 30, 2029',
    );
    expect(
      dispositionSummary(line('Current FY + 1', '5 FY', 'Event + 6 FY'), { year: 2025, yearKind: 'records', eventYear: 2026 }, 7),
    ).toBe('Destroy securely, after June 30, 2032');
  });

  it('says when a deposit is early', () => {
    const l = line('Current FY + 1', '5 FY', '7 FY');
    expect(earlyNote(l, 2025, 2027, 7)).toBeNull();
    expect(earlyNote(l, 2026, 2027, 7)).toBe(
      'These records are not due to leave the office until June 30, 2027. You can still send them now.',
    );
    const event = line('Event + 1 FY', '6 FY', 'Event + 7 FY');
    expect(earlyNote(event, 2025, 2027, 7)).toBeNull();
    expect(earlyNote(event, 2027, 2027, 7)).toMatch(/June 30, 2028/);
  });

  it('formats dates, sizes and the start of the record numbers while it is still being chosen', () => {
    expect(formatDate('2031-06-30')).toBe('June 30, 2031');
    expect(formatBytes(0)).toBe('0 bytes');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(5 * 1024 ** 3)).toBe('5.0 GB');
    expect(partialStem('220-01', 2025)).toBe('220.01.2025');
    expect(partialStem('100- 06', 2018)).toBe('100.06.2018');
    expect(partialStem('220-01', null)).toBe('220.01.????');
    expect(partialStem(null, null)).toBe('???.??.????');
  });

  it('picks the department a link names, whatever its capitals and spaces', () => {
    const names = ['Business Office', "Dean's Office", 'Student Life'];
    expect(departmentFromLink(names, 'Business Office')).toBe('Business Office');
    expect(departmentFromLink(names, '  business OFFICE ')).toBe('Business Office');
    expect(departmentFromLink(names, "dean's office")).toBe("Dean's Office");
    expect(departmentFromLink(names, 'No Such Office')).toBe('');
    expect(departmentFromLink(names, '')).toBe('');
    expect(departmentFromLink(names, null)).toBe('');
    expect(departmentFromLink([], 'Business Office')).toBe('');
  });

  it('puts department names in alphabetical order without changing the list given', () => {
    const given = ['Student Life', 'business office', "Dean's Office"];
    expect(sortedDepartments(given)).toEqual(['business office', "Dean's Office", 'Student Life']);
    expect(given[0]).toBe('Student Life');
  });

  it('asks for a department only from someone not fixed to one, when there is a choice', () => {
    expect(choosesDepartment({ department: 'Business Office' }, 3)).toBe(false);
    expect(choosesDepartment({}, 3)).toBe(true);
    expect(choosesDepartment({ department: undefined }, 2)).toBe(true);
    expect(choosesDepartment({}, 1)).toBe(false);
    expect(choosesDepartment(null, 3)).toBe(false);
  });

  it('notices many small files', () => {
    const small = Array.from({ length: 30 }, () => ({ size: 20 * 1024 }));
    expect(manySmallFiles(small)).toBe(true);
    expect(manySmallFiles(small.slice(0, 5))).toBe(false);
    expect(manySmallFiles(Array.from({ length: 30 }, () => ({ size: 50 * 1024 * 1024 })))).toBe(false);
  });
});
