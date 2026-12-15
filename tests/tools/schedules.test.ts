import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SchedulesSchema } from '../../src/shared/schedules';
import { buildSchedules } from '../../src/tools/build-schedules';
import { checkSchedules } from '../../src/tools/check-schedules';

const SERIES_HEADER =
  'series_number,function_number,function_name,series_name,function_text,official_holder,unofficial_holder,active,inactive,total,unofficial_retention,disposition,authority_event';
const DEPARTMENT_HEADER =
  'department,division,liaison_email,series_number,series_name,function_text,official_holder,unofficial_holder,active,inactive,total,unofficial_retention,disposition,authority_event';

function seriesRow(number: string, active = 'Current FY + 1', inactive = '5 FY', total = '7 FY'): string {
  return `${number},500,Testing,Series ${number.replace(/\s/g, '')},What it is for,Holder,None,${active},${inactive},${total},N/A,Destroy securely,Policy`;
}
function departmentRow(department: string, number: string, rest = ',,,,,,,,,'): string {
  return `${department},Division,liaison@example.edu,${number},${rest}`;
}
function build(seriesRows: string[], departmentRows: string[]) {
  return buildSchedules(
    [SERIES_HEADER, ...seriesRows].join('\n'),
    [DEPARTMENT_HEADER, ...departmentRows].join('\n'),
    'Example College',
    'test-1',
  );
}

const sampleSeries = readFileSync('sample/series.csv', 'utf8');
const sampleDepartments = readFileSync('sample/department_series.csv', 'utf8');

describe('the sample college', () => {
  const sample = buildSchedules(sampleSeries, sampleDepartments, 'Example College', 'sample-1');

  it('has one department line for a series no functional schedule lists', () => {
    const numbers = new Set(sample.series.map((s) => s.number));
    const alone = sample.departments.flatMap((d) => d.lines).filter((l) => !numbers.has(l.number));
    expect(alone.map((l) => l.number)).toEqual(['330-09']);
    expect(alone[0]!.name).toBe('Event Photographs');
    expect(alone[0]!.functionName).toBe('Students and Courses');
    expect(checkSchedules(sample).warnings.some((w) => w.includes('330-09'))).toBe(true);
  });

  it('builds and checks with no errors', () => {
    expect(checkSchedules(sample).errors).toEqual([]);
    expect(sample.college).toBe('Example College');
    expect(sample.version).toBe('sample-1');
    expect(sample.series).toHaveLength(12);
    expect(sample.departments.map((d) => d.name)).toEqual(['Business Office', "Dean's Office", 'Student Life']);
  });

  it('covers every kind of rule, both dispositions and one series that is not transferred', () => {
    const kinds = new Set<string>();
    for (const s of sample.series) {
      for (const rule of Object.values(s.rules)) kinds.add(rule.kind);
    }
    expect([...kinds].sort()).toEqual(
      ['current_fy_plus', 'event_plus', 'fy_count', 'none', 'permanent', 'unrecognised'].sort(),
    );
    expect(new Set(sample.series.map((s) => s.disposition)).size).toBe(2);
    const notMoved = sample.series.filter((s) => s.rules.inactive.kind === 'none' || s.rules.active.kind === 'permanent');
    expect(notMoved.map((s) => s.number)).toEqual(['110-04']);
  });

  it('passes through the file schema unchanged', () => {
    expect(SchedulesSchema.parse(JSON.parse(JSON.stringify(sample)))).toEqual(sample);
  });

  it('fills a department line from the series and keeps what the department overrides', () => {
    const dean = sample.departments.find((d) => d.name === "Dean's Office")!;
    expect(dean.division).toBe('Academic Affairs');
    expect(dean.liaisonEmail).toBe('liaison.dean@example.edu');
    const inherited = dean.lines.find((l) => l.number === '330-01')!;
    expect(inherited.name).toBe('Course Outlines');
    expect(inherited.functionName).toBe('Students and Courses');
    expect(inherited.active).toBe('Current FY + 1');
    const own = dean.lines.find((l) => l.number === '220-02')!;
    expect(own.name).toBe('Department Budget Files');
    expect(own.total).toBe('3 FY');
    expect(own.rules.total).toEqual({ kind: 'fy_count', years: 3 });
    expect(own.disposition).toBe('Destroy securely');
  });
});

describe('buildSchedules', () => {
  it('names a missing required column', () => {
    const header = SERIES_HEADER.replace(',disposition', '');
    expect(() => buildSchedules(`${header}\n`, `${DEPARTMENT_HEADER}\n`, 'Example College', 'v')).toThrow(
      /disposition/,
    );
    const departmentHeader = DEPARTMENT_HEADER.replace(',liaison_email', '');
    expect(() => buildSchedules(`${SERIES_HEADER}\n`, `${departmentHeader}\n`, 'Example College', 'v')).toThrow(
      /liaison_email/,
    );
  });

  it('stores a series number without stray spaces', () => {
    const s = build([seriesRow('100- 09')], [departmentRow('Office', '100 -09')]);
    expect(s.series[0]!.number).toBe('100-09');
    expect(s.departments[0]!.lines[0]!.number).toBe('100-09');
    expect(checkSchedules(s).errors).toEqual([]);
  });

  it('keeps retention wording exactly as written', () => {
    const s = build([seriesRow('500-01', 'Current FY +1')], []);
    expect(s.series[0]!.active).toBe('Current FY +1');
    expect(s.series[0]!.rules.active).toEqual({ kind: 'current_fy_plus', years: 1 });
  });
});

describe('checkSchedules', () => {
  it('reports a duplicate series number as an error', () => {
    const { errors } = checkSchedules(build([seriesRow('500-01'), seriesRow('500- 01')], []));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('500-01');
  });

  it('warns about a department line whose series is not in the series table, and keeps the line', () => {
    const own = departmentRow(
      'Office',
      '500-99',
      'Own Series,Own text,Office,None,Current FY + 1,5 FY,7 FY,N/A,Destroy securely,Policy',
    );
    const s = build([seriesRow('500-01')], [own]);
    const line = s.departments[0]!.lines[0]!;
    expect(line).toMatchObject({
      number: '500-99',
      name: 'Own Series',
      functionText: 'Own text',
      officialHolder: 'Office',
      active: 'Current FY + 1',
      total: '7 FY',
      disposition: 'Destroy securely',
      functionNumber: '500',
      functionName: 'Testing',
    });
    expect(line.rules.active).toEqual({ kind: 'current_fy_plus', years: 1 });
    const { errors, warnings } = checkSchedules(s);
    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('500-99');
    expect(warnings[0]).toContain('Office');
  });

  it('checks the retention of a line that stands on its own', () => {
    const own = departmentRow(
      'Office',
      '500-99',
      'Own Series,Own text,Office,None,Current FY + 1,5 FY,9 FY,N/A,Destroy securely,Policy',
    );
    const { warnings } = checkSchedules(build([seriesRow('500-01')], [own]));
    expect(warnings).toHaveLength(2);
  });

  it('reports the same series twice in one department as an error', () => {
    const { errors } = checkSchedules(
      build([seriesRow('500-01')], [departmentRow('Office', '500-01'), departmentRow('Office', '500-01')]),
    );
    expect(errors).toHaveLength(1);
  });

  it('reports a series number that cannot go in a record number as an error, in plain words', () => {
    for (const bad of ['500/01', '500--01', '500-01-', '500_01']) {
      const { errors } = checkSchedules(build([seriesRow(bad)], []));
      expect(errors, bad).toHaveLength(1);
      expect(errors[0]).toContain(bad);
      expect(errors[0]).toMatch(/only letters and digits/);
    }
    expect(checkSchedules(build([seriesRow('500- 01'), seriesRow('A10-B')], [])).errors).toEqual([]);
  });

  it('gives no warning when Active plus Inactive equals Total', () => {
    expect(checkSchedules(build([seriesRow('500-01', 'Current FY + 1', '5 FY', '7 FY')], []))).toEqual({
      errors: [],
      warnings: [],
    });
    expect(checkSchedules(build([seriesRow('500-01', 'Event + 1 FY', '6 FY', 'Event + 7')], [])).warnings).toEqual([]);
    expect(checkSchedules(build([seriesRow('500-01', 'Current FY + 4', '2 FY', 'Current FY + 6')], [])).warnings).toEqual(
      [],
    );
  });

  it('gives one warning naming the series when they do not add up', () => {
    const { errors, warnings } = checkSchedules(
      build([seriesRow('500-01', 'Current FY + 1', '5 FY', '8 FY')], [departmentRow('Office', '500-01')]),
    );
    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('500-01');
  });

  it('warns about wording it does not recognise, quoting it', () => {
    const { errors, warnings } = checkSchedules(build([seriesRow('500-01', 'Event +1 version', '5 FY', 'Permanent')], []));
    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Event +1 version');
    expect(warnings[0]).toContain('500-01');
  });

  it('warns about a department line only where the department has its own values', () => {
    const own = departmentRow('Office', '500-01', ',,,,Current FY,1 FY,9 FY,,,');
    const { warnings } = checkSchedules(build([seriesRow('500-01')], [own]));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Office');
  });
});
