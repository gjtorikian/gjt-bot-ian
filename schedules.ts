import { randomBytes } from 'node:crypto';
import { warningText } from './emoji.ts';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { NotifyClient } from './local-api.ts';
import type { PiResult, ProgressHandler } from './pi-events.ts';

// A scheduled statement is a request that the user saved to run again. It has
// a time rule (cron, in the local time of this laptop) and the words that pi
// gets each time the rule comes due. The schedule skill writes the statements
// through schedule-cli.ts. This file reads them, runs them through pi, and
// sends each result to the user as a DM.

export interface Schedule {
  id: string;
  name: string;
  // Five cron fields: minute, hour, day of month, month, day of week.
  cron: string;
  // The request that pi gets. It holds no time words.
  prompt: string;
  // A statement never runs for a time before this one.
  createdAt: string;
}

export interface Cron {
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  weekdays: ReadonlySet<number>;
  // True when the field starts with "*". See cronMatches.
  anyDay: boolean;
  anyWeekday: boolean;
}

export interface SchedulesConfig {
  // The Slack member who gets the results.
  user: string;
  // The statements. Only schedule-cli.ts writes this file.
  file: string;
  // What ran, and which pi session is behind each result. Only the bot writes it.
  stateFile: string;
}

// brain.ts's ask. The last argument adds to the environment of that pi process.
export type ScheduledAsk = (
  prompt: string,
  key: string,
  onProgress?: ProgressHandler,
  env?: Record<string, string>,
) => Promise<PiResult>;

export interface SchedulesOptions {
  warningEmoji?: string;
  config: SchedulesConfig;
  client: NotifyClient;
  ask: ScheduledAsk;
  now?: () => Date;
  log?: (line: string) => void;
}

interface RunState {
  // The due time that each statement last ran for, by id.
  ran: Record<string, string>;
  // The pi session behind each result the bot sent, by "channel:ts".
  threads: Record<string, string>;
}

const MINUTE = 60_000;
// The bot makes a missed run when it is next awake, but only this long after
// the due time. An older run is skipped.
export const CATCH_UP_MS = 12 * 60 * MINUTE;
const TICK_MS = 30_000;
const MAX_NAME = 80;
const MAX_PROMPT = 4_000;
// A reply continues a run's session only under one of its newest results.
const MAX_THREADS = 200;
// A rule for 29 February comes due one time in four years.
const NEXT_DUE_DAYS = 366 * 5;

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
];

function parseField(text: string, { name, min, max }: { name: string; min: number; max: number }): Set<number> {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(?:(\*)|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
    if (!match) {
      throw new Error(`The ${name} field "${text}" is not valid. Use numbers with *, a-b, a,b, or */n. Names such as MON are not accepted.`);
    }
    const [, star, from, to, step] = match;
    const first = star ? min : Number(from);
    // "5/15" means "from 5 to the end, each 15".
    const last = star || (to === undefined && step !== undefined) ? max : Number(to ?? from);
    const every = step === undefined ? 1 : Number(step);
    if (first < min || last > max || first > last || every < 1) {
      throw new Error(`The ${name} field "${text}" is out of range. Use ${min} to ${max}.`);
    }
    for (let value = first; value <= last; value += every) values.add(value);
  }
  return values;
}

// Reads a five-field cron rule. Throws an error that says which field is wrong.
export function parseCron(text: string): Cron {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== FIELDS.length) {
    throw new Error(`A time rule has five fields (minute, hour, day of month, month, day of week). "${text}" has ${parts.length}.`);
  }
  const [minutes, hours, days, months, weekdays] = parts.map((part, index) => parseField(part, FIELDS[index]));
  // Sunday is 0 and also 7.
  if (weekdays.delete(7)) weekdays.add(0);
  return { minutes, hours, days, months, weekdays, anyDay: parts[2].startsWith('*'), anyWeekday: parts[4].startsWith('*') };
}

// The usual cron rule for days: when the rule limits the day of the month and
// also the day of the week, either one is sufficient.
function dayMatches(cron: Cron, date: Date): boolean {
  const day = cron.days.has(date.getDate());
  const weekday = cron.weekdays.has(date.getDay());
  return cron.months.has(date.getMonth() + 1)
    && (cron.anyDay || cron.anyWeekday ? day && weekday : day || weekday);
}

// Whether the rule comes due in the minute of `date`, in local time.
export function cronMatches(cron: Cron, date: Date): boolean {
  return cron.minutes.has(date.getMinutes()) && cron.hours.has(date.getHours()) && dayMatches(cron, date);
}

// The newest due minute that is later than `after` and not later than `now`.
// It looks back no more than `windowMs`. Many missed runs give one answer.
export function lastDue(cron: Cron, after: Date, now: Date, windowMs = CATCH_UP_MS): Date | null {
  const stop = Math.max(after.getTime(), now.getTime() - windowMs);
  for (let time = Math.floor(now.getTime() / MINUTE) * MINUTE; time > stop; time -= MINUTE) {
    const date = new Date(time);
    if (cronMatches(cron, date)) return date;
  }
  return null;
}

// The first due minute after `from`, or null for a rule that never comes due
// (30 February, for example).
export function nextDue(cron: Cron, from: Date): Date | null {
  const start = new Date(Math.floor(from.getTime() / MINUTE) * MINUTE + MINUTE);
  const hours = [...cron.hours].sort((a, b) => a - b);
  const minutes = [...cron.minutes].sort((a, b) => a - b);
  for (let offset = 0; offset < NEXT_DUE_DAYS; offset++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
    if (!dayMatches(cron, day)) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute);
        // A clock change can remove a local time. Date then gives a different one.
        if (at.getHours() !== hour || at.getMinutes() !== minute) continue;
        if (at.getTime() >= start.getTime()) return at;
      }
    }
  }
  return null;
}

// The statements file. The bot and schedule-cli.ts use the same one.
export function schedulesFile(env: Record<string, string | undefined>): string {
  return `${env.HOME ?? '.'}/.gjt-bot-ian/schedules.json`;
}

function writeJson(file: string, value: unknown) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function isSchedule(value: unknown): value is Schedule {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Record<string, unknown>;
  return ['id', 'name', 'cron', 'prompt', 'createdAt'].every((key) => typeof entry[key] === 'string' && entry[key] !== '')
    && !Number.isNaN(Date.parse(entry.createdAt as string));
}

// The saved statements. A file that is not there holds none. A file that
// holds anything else is an error: a statement starts work, so nothing in the
// file is ignored or guessed.
export function readSchedules(file: string): Schedule[] {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`${file} is not valid JSON.`); }
  const list = parsed && typeof parsed === 'object' ? (parsed as { schedules?: unknown }).schedules : undefined;
  if (!Array.isArray(list)) throw new Error(`${file} must hold a "schedules" list.`);
  list.forEach((entry, index) => {
    if (!isSchedule(entry)) throw new Error(`Entry ${index + 1} in ${file} is not a schedule (id, name, cron, prompt, createdAt).`);
  });
  return list as Schedule[];
}

// Saves a new statement and returns it. Throws when a part is not usable.
export function addSchedule(
  file: string,
  input: { name: string; cron: string; prompt: string },
  now = new Date(),
): Schedule {
  const name = input.name.trim();
  const prompt = input.prompt.trim();
  const cron = input.cron.trim().split(/\s+/).join(' ');
  if (!name || name.length > MAX_NAME || /[\r\n]/.test(name)) {
    throw new Error(`Give the schedule a name of one line, no longer than ${MAX_NAME} characters.`);
  }
  if (!prompt || prompt.length > MAX_PROMPT) {
    throw new Error(`Give the statement on standard input: 1 to ${MAX_PROMPT} characters that say what to do.`);
  }
  if (!nextDue(parseCron(cron), now)) throw new Error(`The time rule "${cron}" never comes due.`);

  const schedules = readSchedules(file);
  let id: string;
  do { id = randomBytes(3).toString('hex'); } while (schedules.some((schedule) => schedule.id === id));
  const schedule: Schedule = { id, name, cron, prompt, createdAt: now.toISOString() };
  writeJson(file, { schedules: [...schedules, schedule] });
  return schedule;
}

// Removes the statement with this id and returns it.
export function removeSchedule(file: string, id: string): Schedule {
  const schedules = readSchedules(file);
  const found = schedules.find((schedule) => schedule.id === id);
  if (!found) throw new Error(`No schedule has the id "${id}". List the schedules to see their ids.`);
  writeJson(file, { schedules: schedules.filter((schedule) => schedule !== found) });
  return found;
}

// Results go to one person. With more than one allowed user there is no way
// to guess who, so BOT_SCHEDULE_USER has to say.
export function schedulesConfig(
  env: Record<string, string | undefined>,
  allowedUsers: ReadonlySet<string>,
): SchedulesConfig {
  const user = env.BOT_SCHEDULE_USER || (allowedUsers.size === 1 ? [...allowedUsers][0] : undefined);
  if (!user || !allowedUsers.has(user) || !/^[UW][A-Z0-9]+$/.test(user)) {
    throw new Error('Set BOT_SCHEDULE_USER to the member of SLACK_ALLOWED_USERS who gets the results of scheduled statements.');
  }
  return { user, file: schedulesFile(env), stateFile: `${env.HOME ?? '.'}/.gjt-bot-ian/schedule-runs.json` };
}

// What pi gets for one run. The statement stays first, so a statement that
// starts with /skill:name still works.
export function scheduledPrompt(schedule: Schedule): string {
  return `${schedule.prompt}\n\n`
    + `Scheduled statement "${schedule.name}" (cron ${schedule.cron}): the allowed user saved the request above to run on a schedule, and it is due now. `
    + 'The request authorizes what it names each time it runs. '
    + 'Nobody is in Slack at this time. Your reply goes to the user as a direct message, and they can answer in its thread. '
    + 'Do the work now. Ask a question only when you cannot do the request as written. '
    + 'When there is nothing to do, say so in one line. '
    + 'Do not add, change, or remove schedules in this run.';
}

function escapeSlack(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function loadState(file: string): RunState {
  const strings = (value: unknown): Record<string, string> => Object.fromEntries(
    Object.entries(value && typeof value === 'object' ? value : {})
      .filter((pair): pair is [string, string] => typeof pair[1] === 'string'),
  );
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { ran?: unknown; threads?: unknown } | null;
    return { ran: strings(parsed?.ran), threads: strings(parsed?.threads) };
  } catch {
    return { ran: {}, threads: {} };
  }
}

// One scheduler. `tick` looks at the statements one time; `start` keeps looking.
export function createSchedules({ config, client, ask, warningEmoji, now = () => new Date(), log = console.log }: SchedulesOptions) {
  const state = loadState(config.stateFile);
  const running = new Set<string>();
  const reported = new Set<string>();
  let readable: boolean | null = null;
  let reachable: boolean | null = null;
  let timer: NodeJS.Timeout | null = null;

  const save = () => writeJson(config.stateFile, state);
  // Says a problem one time, not at each look.
  const logOnce = (line: string) => {
    if (reported.has(line)) return;
    reported.add(line);
    log(line);
  };

  async function openDm(): Promise<string> {
    const dm = await client.conversations.open({ users: config.user });
    const channel = dm.channel?.id ?? '';
    if (!dm.ok || !/^D[A-Z0-9]+$/.test(channel)) throw new Error('DM unavailable');
    return channel;
  }

  // Returns true when pi ran.
  async function run(schedule: Schedule, due: Date): Promise<boolean> {
    running.add(schedule.id);
    try {
      // The DM comes first. On a laptop that just woke, the network can be
      // down. Nothing is marked as run yet, so the next look tries again.
      let channel: string;
      try {
        channel = await openDm();
      } catch {
        if (reachable !== false) log('[schedule] Slack is not reachable; the run waits for the next look');
        reachable = false;
        return false;
      }
      reachable = true;

      // Marked before the run: a run that stops the bot must not start again
      // at each restart.
      state.ran[schedule.id] = due.toISOString();
      save();
      const key = `schedule:${schedule.id}:${due.toISOString()}`;
      log(`[schedule] ${schedule.id} run.start (due ${due.toISOString()})`);

      const title = `*Scheduled: ${escapeSlack(schedule.name)}*`;
      let text: string;
      try {
        // BOT_SCHEDULED_RUN makes schedule-cli.ts refuse changes: a statement
        // must not be able to schedule more statements.
        const result = await ask(scheduledPrompt(schedule), key, undefined, { BOT_SCHEDULED_RUN: schedule.id });
        text = `${title}\n\n${result.text}\n\n${result.footer}`;
      } catch (err) {
        text = warningText(`${title}\n\n${err instanceof Error ? err.message : String(err)}`, warningEmoji);
      }

      try {
        const message = await client.chat.postMessage({ channel, text, unfurl_links: false, unfurl_media: false });
        if (!message.ok || !message.ts) throw new Error('Delivery not confirmed');
        // A reply under this message continues the session of this run.
        state.threads[`${channel}:${message.ts}`] = key;
        for (const old of Object.keys(state.threads).slice(0, -MAX_THREADS)) delete state.threads[old];
        save();
        log(`[schedule] ${schedule.id} run.sent`);
      } catch {
        // Never log the error itself: SDK errors can carry request data.
        log(`[schedule] ${schedule.id} delivery.error`);
      }
      return true;
    } finally {
      running.delete(schedule.id);
    }
  }

  // Returns how many statements ran.
  async function tick(): Promise<number> {
    let schedules: Schedule[];
    try {
      schedules = readSchedules(config.file);
    } catch (err) {
      // An unreadable file runs nothing.
      if (readable !== false) log(`[schedule] ${err instanceof Error ? err.message : 'cannot read the schedules'}`);
      readable = false;
      return 0;
    }
    if (readable === false) log('[schedule] the schedules file is readable again');
    readable = true;

    // Forget what ran for statements that are gone.
    const ids = new Set(schedules.map((schedule) => schedule.id));
    const gone = Object.keys(state.ran).filter((id) => !ids.has(id));
    for (const id of gone) delete state.ran[id];
    if (gone.length > 0) save();

    const current = now();
    const runs: Promise<boolean>[] = [];
    for (const schedule of schedules) {
      // A run that is not finished is not started again.
      if (running.has(schedule.id)) continue;
      let cron: Cron;
      try {
        cron = parseCron(schedule.cron);
      } catch {
        logOnce(`[schedule] ${schedule.id} has a time rule that cannot be read: ${schedule.cron}`);
        continue;
      }
      const ran = Date.parse(state.ran[schedule.id] ?? '');
      const after = Math.max(Number.isNaN(ran) ? 0 : ran, Date.parse(schedule.createdAt));
      const due = lastDue(cron, new Date(after), current);
      if (due) runs.push(run(schedule, due));
    }
    return (await Promise.all(runs)).filter(Boolean).length;
  }

  return {
    tick,
    // The pi session for a Slack thread: the session of a scheduled run when
    // the thread is under that run's result, and the thread's own otherwise.
    sessionKey(threadKey: string): string {
      return state.threads[threadKey] ?? threadKey;
    },
    start() {
      if (timer) return;
      // A file that cannot be read is reported by the first look.
      try { log(`[schedule] ${readSchedules(config.file).length} statement(s) in ${config.file}`); } catch {}
      const look = () => void tick().catch(() => log('[schedule] tick.error'));
      look();
      timer = setInterval(look, TICK_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
