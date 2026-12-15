// npm run schedules:build -- <series.csv> <department_series.csv> <out.json> --college "<name>"

import { readFileSync, writeFileSync } from 'node:fs';
import { buildSchedules } from './build-schedules';
import { checkSchedules } from './check-schedules';

function main(argv: string[]): number {
  const paths: string[] = [];
  let college = '';
  let version = new Date().toISOString();
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--college') college = argv[++i] ?? '';
    else if (argv[i] === '--version') version = argv[++i] ?? version;
    else paths.push(argv[i]!);
  }
  if (paths.length !== 3 || !college) {
    console.error(
      'Usage: npm run schedules:build -- <series.csv> <department_series.csv> <out.json> --college "<name>" [--version "<label>"]',
    );
    return 2;
  }

  let schedules;
  try {
    schedules = buildSchedules(readFileSync(paths[0]!, 'utf8'), readFileSync(paths[1]!, 'utf8'), college, version);
  } catch (error) {
    console.error(`Could not build the schedules file: ${(error as Error).message}`);
    return 1;
  }

  const { errors, warnings } = checkSchedules(schedules);
  for (const warning of warnings) console.warn(`Warning: ${warning}`);
  for (const error of errors) console.error(`Error: ${error}`);
  if (errors.length > 0) {
    console.error(`Not written: ${errors.length} error(s).`);
    return 1;
  }

  writeFileSync(paths[2]!, `${JSON.stringify(schedules, null, 2)}\n`);
  const lines = schedules.departments.reduce((n, d) => n + d.lines.length, 0);
  console.log(
    `Wrote ${paths[2]}: ${schedules.series.length} series, ${schedules.departments.length} departments, ${lines} department lines, ${warnings.length} warning(s).`,
  );
  return 0;
}

process.exitCode = main(process.argv.slice(2));
