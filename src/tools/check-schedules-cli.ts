// npm run schedules:check -- <file.json>     Exits 1 on any error.

import { readFileSync } from 'node:fs';
import { SchedulesSchema } from '../shared/schedules';
import { checkSchedules } from './check-schedules';

function main(argv: string[]): number {
  if (argv.length !== 1) {
    console.error('Usage: npm run schedules:check -- <file.json>');
    return 2;
  }

  let json: unknown;
  try {
    json = JSON.parse(readFileSync(argv[0]!, 'utf8'));
  } catch (error) {
    console.error(`Error: could not read ${argv[0]}: ${(error as Error).message}`);
    return 1;
  }

  const parsed = SchedulesSchema.safeParse(json);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) console.error(`Error: ${issue.path.join('.')}: ${issue.message}`);
    return 1;
  }

  const { errors, warnings } = checkSchedules(parsed.data);
  for (const warning of warnings) console.warn(`Warning: ${warning}`);
  for (const error of errors) console.error(`Error: ${error}`);
  console.log(`${errors.length} error(s), ${warnings.length} warning(s).`);
  return errors.length > 0 ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
