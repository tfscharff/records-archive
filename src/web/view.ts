// Turns a department's line of the schedule into the plain words the page shows.
// The same shared code runs here and in the service, so both work out the same years,
// dates and record numbers.

import { recordStem, seriesStem } from '../shared/code';
import { fiscalYearRange } from '../shared/fiscal';
import { dispositionDate, dueYears, isYearBased, transferable } from '../shared/period';
import type { Rule } from '../shared/rules';
import type { DepartmentLine } from '../shared/schedules';

export interface YearChoice {
  fy: number;
  label: string;
  dates: string;
  /** How many deposits this department has already made for the year. */
  deposited: number;
}

export interface SeriesView {
  number: string;
  name: string;
  /** The functional heading the series sits under, for example "220 Money and Purchasing". */
  group: string;
  whatBelongs: string;
  officialHolder: string;
  staysInOffice: string;
  then: string;
  transferable: boolean;
  /** Why the series is never moved to storage. Set only when it is not. */
  reason?: string;
  yearKind: 'records' | 'event';
  yearQuestion: string;
  /** The schedule's own description of the event, for event-based series. */
  eventDescription?: string;
  /** Fiscal years due for upload now, newest first. Empty for event-based series. */
  years: YearChoice[];
  /** True when the year is the records' year but the final date counts from an event. */
  needsEventYear: boolean;
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** '2031-06-30' as 'June 30, 2031'. */
export function formatDate(iso: string): string {
  const [year, month, day] = iso.slice(0, 10).split('-').map(Number);
  return `${MONTHS[(month ?? 1) - 1]} ${day}, ${year}`;
}

export function yearDates(fy: number, startMonth: number): string {
  const range = fiscalYearRange(fy, startMonth);
  return `${formatDate(range.start)} to ${formatDate(range.end)}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

const years = (n: number) => `${n} fiscal year${n === 1 ? '' : 's'}`;
const asWritten = (text: string) => `as the schedule says: "${text}"`;

function activeWords(rule: Rule, text: string): string {
  switch (rule.kind) {
    case 'current_fy_plus':
      return rule.years === 0 ? 'the current fiscal year' : `the current fiscal year and ${rule.years} more`;
    case 'fy_count':
      return years(rule.years);
    case 'event_plus':
      return rule.years === 0 ? 'until the event happens' : `until ${years(rule.years)} after the event`;
    case 'permanent':
      return 'permanently';
    default:
      return asWritten(text);
  }
}

function thenWords(line: DepartmentLine): string {
  const rule = line.rules.inactive;
  if (rule.kind === 'permanent') return 'kept in storage permanently';
  const after = line.disposition ? `. After that: ${line.disposition}` : '';
  if (rule.kind === 'fy_count') return `kept in storage for ${years(rule.years)}${after}`;
  if (rule.kind === 'none') return 'not moved to storage';
  return `kept in storage ${asWritten(line.inactive)}${after}`;
}

export function describeSeries(
  line: DepartmentLine,
  currentFy: number,
  startMonth: number,
  floor: number,
  deposited: Record<number, number>,
): SeriesView {
  const { active, inactive, total } = line.rules;
  const canMove = transferable(active, inactive);
  const yearBased = isYearBased(active);
  const view: SeriesView = {
    number: line.number,
    name: line.name,
    group: `${line.functionNumber} ${line.functionName}`.trim(),
    whatBelongs: line.functionText,
    officialHolder: line.officialHolder,
    staysInOffice: activeWords(active, line.active),
    then: thenWords(line),
    transferable: canMove,
    yearKind: yearBased ? 'records' : 'event',
    yearQuestion: yearBased
      ? 'Which fiscal year are the records from?'
      : active.kind === 'event_plus'
        ? 'In which fiscal year did the event happen?'
        : 'In which fiscal year were these records closed?',
    years: [],
    needsEventYear: yearBased && total.kind === 'event_plus',
  };

  if (!canMove) {
    view.reason =
      active.kind === 'permanent'
        ? 'These records stay in the office permanently, so they are not moved to storage.'
        : 'The schedule keeps these records in the office only. They are not moved to storage.';
    return view;
  }
  if (!yearBased || view.needsEventYear) view.eventDescription = line.authorityEvent;
  view.years = dueYears(active, currentFy, floor).map((fy) => ({
    fy,
    label: `FY${fy}`,
    dates: yearDates(fy, startMonth),
    deposited: deposited[fy] ?? 0,
  }));
  return view;
}

/** What happens to the records in the end, and when, for the summary before sending. */
export function dispositionSummary(
  line: DepartmentLine,
  chosen: { year: number; yearKind: 'records' | 'event'; eventYear?: number },
  startMonth: number,
): string {
  const date = dispositionDate(
    line.rules.total,
    {
      recordsFy: chosen.yearKind === 'records' ? chosen.year : undefined,
      eventFy: chosen.yearKind === 'event' ? chosen.year : chosen.eventYear,
    },
    startMonth,
  );
  if (date === 'permanent') return 'Kept permanently';
  if (date === null) return `${line.disposition}. The records manager will set the date.`;
  return `${line.disposition}, after ${formatDate(date)}`;
}

/** A note for a deposit made before the records are due to leave the office, or null. */
export function earlyNote(line: DepartmentLine, year: number, currentFy: number, startMonth: number): string | null {
  const rule = line.rules.active;
  let leaves: number;
  if (rule.kind === 'current_fy_plus') leaves = year + rule.years;
  else if (rule.kind === 'fy_count') leaves = year + Math.max(rule.years - 1, 0);
  else if (rule.kind === 'event_plus') leaves = year + rule.years;
  else return null;
  if (leaves < currentFy) return null;
  const end = formatDate(fiscalYearRange(leaves, startMonth).end);
  return `These records are not due to leave the office until ${end}. You can still send them now.`;
}

/**
 * The start every file's record number will share, as far as it is known, for the label that
 * fills in as choices are made: '???.??.????', then '220.01.????', then '220.01.2025'.
 */
export function partialStem(series: string | null, year: number | null): string {
  if (series === null) return '???.??.????';
  return year === null ? `${seriesStem(series)}.????` : recordStem(series, year);
}

/** Department names in alphabetical order, ignoring capitals. Leaves the list given as it was. */
export function sortedDepartments(names: string[]): string[] {
  return [...names].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
}

/**
 * The department a `?department=` link names, spelled as the schedules spell it, or '' when
 * the link names none of them. Capitals and spaces at either end do not matter.
 */
export function departmentFromLink(names: string[], link: string | null | undefined): string {
  const wanted = (link ?? '').trim().toLowerCase();
  if (!wanted) return '';
  return names.find((name) => name.trim().toLowerCase() === wanted) ?? '';
}

/**
 * True when the person signed in chooses which department the records are from: someone not
 * fixed to one department (the records manager, or anyone with the college sign-in), when
 * there is more than one to choose from.
 */
export function choosesDepartment(who: { department?: string } | null, count: number): boolean {
  return who !== null && who.department === undefined && count > 1;
}

/** True when a deposit is many small files, which cost more to store than one zip file. */
export function manySmallFiles(files: { size: number }[]): boolean {
  if (files.length < 20) return false;
  const total = files.reduce((sum, f) => sum + f.size, 0);
  return total / files.length < 1024 * 1024;
}
