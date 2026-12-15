// Builds the schedules file from the two spreadsheet tables.
//
// A department line carries its own values. Where a cell is left empty, the value
// comes from the series table. A department line whose series number is not in the
// series table is kept and stands on its own values.

import { parse } from 'csv-parse/sync';
import { normalizeSeries } from '../shared/code';
import { rulesOf, type Department, type DepartmentLine, type Schedules, type Series } from '../shared/schedules';

export const SERIES_COLUMNS = [
  'series_number',
  'function_number',
  'function_name',
  'series_name',
  'function_text',
  'official_holder',
  'unofficial_holder',
  'active',
  'inactive',
  'total',
  'unofficial_retention',
  'disposition',
  'authority_event',
] as const;

export const DEPARTMENT_COLUMNS = [
  'department',
  'division',
  'liaison_email',
  'series_number',
  'series_name',
  'function_text',
  'official_holder',
  'unofficial_holder',
  'active',
  'inactive',
  'total',
  'unofficial_retention',
  'disposition',
  'authority_event',
] as const;

type Row = Record<string, string>;

function readTable(csv: string, columns: readonly string[], fileName: string): Row[] {
  const rows = parse(csv, { bom: true, skip_empty_lines: true, relax_column_count: true }) as string[][];
  const header = (rows[0] ?? []).map((h) => h.trim().toLowerCase());
  for (const column of columns) {
    if (!header.includes(column)) throw new Error(`${fileName} has no "${column}" column.`);
  }
  return rows.slice(1).map((cells) => {
    const row: Row = {};
    header.forEach((name, i) => {
      row[name] = (cells[i] ?? '').trim();
    });
    return row;
  });
}

export function buildSchedules(seriesCsv: string, departmentCsv: string, college: string, version: string): Schedules {
  const seriesRows = readTable(seriesCsv, SERIES_COLUMNS, 'series.csv');
  const departmentRows = readTable(departmentCsv, DEPARTMENT_COLUMNS, 'department_series.csv');

  const series: Series[] = seriesRows.map((r, i) => {
    const number = normalizeSeries(r.series_number!);
    if (!number) throw new Error(`series.csv row ${i + 2} has no series number.`);
    const fields = {
      number,
      functionNumber: r.function_number!,
      functionName: r.function_name!,
      name: r.series_name!,
      functionText: r.function_text!,
      officialHolder: r.official_holder!,
      unofficialHolder: r.unofficial_holder!,
      active: r.active!,
      inactive: r.inactive!,
      total: r.total!,
      unofficialRetention: r.unofficial_retention!,
      disposition: r.disposition!,
      authorityEvent: r.authority_event!,
    };
    return { ...fields, rules: rulesOf(fields) };
  });

  const byNumber = new Map<string, Series>();
  const functionNames = new Map<string, string>();
  for (const s of series) {
    if (!byNumber.has(s.number)) byNumber.set(s.number, s);
    if (s.functionNumber && !functionNames.has(s.functionNumber)) functionNames.set(s.functionNumber, s.functionName);
  }

  const departments = new Map<string, Department>();
  departmentRows.forEach((r, i) => {
    const name = r.department!;
    const number = normalizeSeries(r.series_number!);
    if (!name) throw new Error(`department_series.csv row ${i + 2} has no department.`);
    if (!number) throw new Error(`department_series.csv row ${i + 2} has no series number.`);

    let department = departments.get(name);
    if (!department) {
      department = { name, division: r.division!, liaisonEmail: r.liaison_email!, lines: [] };
      departments.set(name, department);
    }
    if (!department.division) department.division = r.division!;
    if (!department.liaisonEmail) department.liaisonEmail = r.liaison_email!;

    const base = byNumber.get(number);
    // A series no functional schedule lists is filed under the function its number starts with.
    const functionNumber = base?.functionNumber ?? number.split('-')[0]!;
    const fields = {
      number,
      functionNumber,
      functionName: base?.functionName ?? functionNames.get(functionNumber) ?? '',
      name: r.series_name || base?.name || '',
      functionText: r.function_text || base?.functionText || '',
      officialHolder: r.official_holder || base?.officialHolder || '',
      unofficialHolder: r.unofficial_holder || base?.unofficialHolder || '',
      active: r.active || base?.active || '',
      inactive: r.inactive || base?.inactive || '',
      total: r.total || base?.total || '',
      unofficialRetention: r.unofficial_retention || base?.unofficialRetention || '',
      disposition: r.disposition || base?.disposition || '',
      authorityEvent: r.authority_event || base?.authorityEvent || '',
    };
    const line: DepartmentLine = {
      ...fields,
      rules: rulesOf(fields),
      department: name,
      division: department.division,
      liaisonEmail: department.liaisonEmail,
    };
    department.lines.push(line);
  });

  const list = [...departments.values()];
  for (const d of list) {
    for (const l of d.lines) {
      l.division = d.division;
      l.liaisonEmail = d.liaisonEmail;
    }
  }
  return { version, college, series, departments: list };
}
