// Checks a schedules file before it is used. Errors block loading; warnings do not.

import { isValidSeries } from '../shared/code';
import type { Rule } from '../shared/rules';
import type { Schedules, Series } from '../shared/schedules';

type Count = { from: 'records' | 'event'; years: number };

function activeCount(rule: Rule): Count | null {
  if (rule.kind === 'current_fy_plus') return { from: 'records', years: rule.years + 1 };
  if (rule.kind === 'fy_count') return { from: 'records', years: rule.years };
  if (rule.kind === 'event_plus') return { from: 'event', years: rule.years };
  return null;
}

/** True when Active, Inactive and Total can all be counted and do not add up. */
function doesNotAddUp(rules: Series['rules']): boolean {
  const active = activeCount(rules.active);
  const total = activeCount(rules.total);
  if (!active || !total || rules.inactive.kind !== 'fy_count') return false;
  if (active.from !== total.from) return false;
  return active.years + rules.inactive.years !== total.years;
}

function unreadable(line: Series): string[] {
  const out: string[] = [];
  if (line.rules.active.kind === 'unrecognised') out.push(`Active "${line.active}"`);
  if (line.rules.inactive.kind === 'unrecognised') out.push(`Inactive "${line.inactive}"`);
  if (line.rules.total.kind === 'unrecognised') out.push(`Total "${line.total}"`);
  return out;
}

function retentionWarnings(label: string, line: Series): string[] {
  const warnings: string[] = [];
  if (doesNotAddUp(line.rules)) {
    warnings.push(
      `${label}: Active "${line.active}" plus Inactive "${line.inactive}" does not equal Total "${line.total}".`,
    );
  }
  const words = unreadable(line);
  if (words.length > 0) {
    warnings.push(
      `${label}: the tool cannot read ${words.join(', ')}. It will show the words as written and work out no date from them.`,
    );
  }
  return warnings;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function checkSchedules(s: Schedules): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];

  const byNumber = new Map<string, Series>();
  for (const series of s.series) {
    const label = `Series ${series.number}`;
    if (byNumber.has(series.number)) {
      errors.push(`${label} is in the series table more than once.`);
      continue;
    }
    byNumber.set(series.number, series);
    if (!isValidSeries(series.number)) {
      errors.push(`${label}: a series number may hold only letters and digits, with single hyphens or dots between them, because each hyphen becomes a dot in the record number.`);
    }
    if (!series.name.trim()) errors.push(`${label} has no name.`);
    warnings.push(...retentionWarnings(label, series));
  }

  const departmentNames = new Set<string>();
  for (const department of s.departments) {
    const where = `Department ${department.name}`;
    if (departmentNames.has(department.name)) errors.push(`${where} is listed more than once.`);
    departmentNames.add(department.name);
    if (department.name.trim().toLowerCase() === 'manager') {
      errors.push(`A department cannot be called "${department.name}": that name is kept for the records manager.`);
    }
    if (!EMAIL.test(department.liaisonEmail)) {
      warnings.push(`${where} has no usable liaison email address, so its liaison will get no notices.`);
    }

    const seen = new Set<string>();
    for (const line of department.lines) {
      const label = `${where}, series ${line.number}`;
      if (seen.has(line.number)) {
        errors.push(`${label}: the series is listed more than once for this department.`);
        continue;
      }
      seen.add(line.number);

      const base = byNumber.get(line.number);
      if (!base) {
        if (!isValidSeries(line.number)) {
          errors.push(`${label}: a series number may hold only letters and digits, with single hyphens or dots between them, because each hyphen becomes a dot in the record number.`);
        }
        if (!line.name.trim()) errors.push(`${label} has no name.`);
        warnings.push(`${label} is not in the series table. The department line's own values are used.`);
        warnings.push(...retentionWarnings(label, line));
      } else if (line.active !== base.active || line.inactive !== base.inactive || line.total !== base.total) {
        // The department has its own retention values, so they are checked in their own right.
        warnings.push(...retentionWarnings(label, line));
      }
    }
  }

  return { errors, warnings };
}
