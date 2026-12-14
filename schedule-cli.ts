import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { addSchedule, nextDue, parseCron, readSchedules, removeSchedule, schedulesFile } from './schedules.ts';
import type { Schedule } from './schedules.ts';

// The schedule skill runs this file to list, add, and remove scheduled
// statements. It prints JSON. The bot reads the same file each time it looks,
// so a change needs no restart.

const USAGE = `Usage:
  node schedule-cli.ts list
  node schedule-cli.ts add --name "<name>" --cron "<minute> <hour> <day of month> <month> <day of week>"
      The statement comes from standard input.
  node schedule-cli.ts remove <id>`;

// A statement with the next time it comes due, in the laptop's local time.
function describe(schedule: Schedule) {
  let next: string | null = null;
  try { next = nextDue(parseCron(schedule.cron), new Date())?.toString() ?? null; } catch {}
  return { ...schedule, next };
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { name: { type: 'string' }, cron: { type: 'string' } },
  });
  const [command, ...rest] = positionals;
  const file = schedulesFile(process.env);

  // The bot sets BOT_SCHEDULED_RUN for a run that a schedule started. Such a
  // run must not be able to schedule more runs.
  if (command !== 'list' && process.env.BOT_SCHEDULED_RUN) {
    throw new Error('A scheduled run cannot add or remove schedules. The user must ask for that in a new message.');
  }

  if (command === 'list' && rest.length === 0) {
    console.log(JSON.stringify(readSchedules(file).map(describe), null, 2));
  } else if (command === 'add' && rest.length === 0) {
    if (!values.name || !values.cron) throw new Error(`add needs --name and --cron.\n${USAGE}`);
    const schedule = addSchedule(file, { name: values.name, cron: values.cron, prompt: readFileSync(0, 'utf8') });
    console.log(JSON.stringify(describe(schedule), null, 2));
  } else if (command === 'remove' && rest.length === 1) {
    console.log(JSON.stringify({ removed: removeSchedule(file, rest[0]) }, null, 2));
  } else {
    throw new Error(USAGE);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
