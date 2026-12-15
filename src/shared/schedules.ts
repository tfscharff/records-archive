// The schedules file: one JSON file per college, built from two spreadsheet tables.
// Retention wording is kept exactly as written; `rules` is always worked out from it
// here, so a hand-edited file can never carry a rule that disagrees with its wording.

import { z } from 'zod';
import { normalizeSeries } from './code';
import { parseRule, type Rule } from './rules';

export interface Series {
  number: string;
  functionNumber: string;
  functionName: string;
  name: string;
  functionText: string;
  officialHolder: string;
  unofficialHolder: string;
  active: string;
  inactive: string;
  total: string;
  unofficialRetention: string;
  disposition: string;
  authorityEvent: string;
  rules: { active: Rule; inactive: Rule; total: Rule };
}

export interface DepartmentLine extends Series {
  department: string;
  division: string;
  liaisonEmail: string;
}

export interface Department {
  name: string;
  division: string;
  liaisonEmail: string;
  lines: DepartmentLine[];
}

export interface Schedules {
  version: string;
  college: string;
  series: Series[];
  departments: Department[];
}

/** The retention columns of a line, read into rules. */
export function rulesOf(line: { active: string; inactive: string; total: string }): Series['rules'] {
  return { active: parseRule(line.active), inactive: parseRule(line.inactive), total: parseRule(line.total) };
}

const text = z.string().max(4000);

const seriesFields = {
  number: z.string().min(1).max(100),
  functionNumber: text,
  functionName: text,
  name: text,
  functionText: text,
  officialHolder: text,
  unofficialHolder: text,
  active: text,
  inactive: text,
  total: text,
  unofficialRetention: text,
  disposition: text,
  authorityEvent: text,
};

const SeriesSchema = z
  .object(seriesFields)
  .transform((s): Series => ({ ...s, number: normalizeSeries(s.number), rules: rulesOf(s) }));

const DepartmentLineSchema = z
  .object({ ...seriesFields, department: text, division: text, liaisonEmail: text })
  .transform((l): DepartmentLine => ({ ...l, number: normalizeSeries(l.number), rules: rulesOf(l) }));

export const SchedulesSchema: z.ZodType<Schedules> = z.object({
  version: z.string().min(1).max(200),
  college: z.string().min(1).max(200),
  series: z.array(SeriesSchema).max(10000),
  departments: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        division: text,
        liaisonEmail: text,
        lines: z.array(DepartmentLineSchema).max(10000),
      }),
    )
    .max(1000),
});

export function findDepartment(schedules: Schedules, name: string): Department | undefined {
  return schedules.departments.find((d) => d.name === name);
}

/** A department's own line for a series. What staff see and what a deposit records comes from here. */
export function findLine(schedules: Schedules, department: string, series: string): DepartmentLine | undefined {
  const number = normalizeSeries(series).toLowerCase();
  return findDepartment(schedules, department)?.lines.find((l) => l.number.toLowerCase() === number);
}
