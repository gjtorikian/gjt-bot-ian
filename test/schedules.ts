import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Mock, TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { PiResult } from '../pi-events.ts';
import {
  addSchedule, createSchedules, cronMatches, lastDue, nextDue, parseCron, readSchedules, removeSchedule,
  scheduledPrompt, schedulesConfig,
} from '../schedules.ts';
import type { ScheduledAsk } from '../schedules.ts';

// Slack payloads are inspected loosely here; schedules.ts checks them against the SDK's types.
type SlackCall = (args: any) => Promise<any>;
interface FakeClient {
  conversations: { open: Mock<SlackCall> };
  chat: { postMessage: Mock<SlackCall> };
}

const CLI = fileURLToPath(new URL('../schedule-cli.ts', import.meta.url));
const WEEKDAYS_AT_9 = '0 9 * * 1-5';
const STATEMENT = 'Find the open PRs in acme/docs that have the label automated-docs. Run the approve-merge-label skill on each one.';

// Local time, as the bot reads it. 14 December 2026 is a Monday.
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);

// A scheduler with a clock the test sets, a pi that records what it is asked,
// and a Slack that records what it is sent.
function fixture(t: TestContext, overrides: Partial<FakeClient> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'schedules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = { user: 'UALLOWED', file: join(dir, 'schedules.json'), stateFile: join(dir, 'schedule-runs.json') };
  let posted = 0;
  const client: FakeClient = {
    conversations: { open: t.mock.fn<SlackCall>(async () => ({ ok: true, channel: { id: 'DDIRECT' } })) },
    chat: { postMessage: t.mock.fn<SlackCall>(async () => ({ ok: true, ts: `100.00${++posted}` })) },
    ...overrides,
  };
  const ask = t.mock.fn<ScheduledAsk>(async (): Promise<PiResult> => ({ text: 'Approved 2 PRs.', footer: '_usage_' }));
  const clock = { now: at(14, 8) };
  const logs: string[] = [];
  const scheduler = (warningEmoji?: string) => createSchedules({ config, warningEmoji, client, ask, now: () => clock.now, log: (line) => logs.push(line) });
  const sent = () => client.chat.postMessage.mock.calls.map((call) => call.arguments[0].text as string);
  // Saved at 08:00 on the Monday, unless the test says otherwise.
  const add = (cron = WEEKDAYS_AT_9, created = at(14, 8)) => addSchedule(config.file, { name: 'Docs PRs', cron, prompt: STATEMENT }, created);
  return { add, ask, client, clock, config, logs, scheduler, sent };
}

test('a time rule reads numbers, lists, ranges, and steps, in local time', () => {
  const weekdays = parseCron(WEEKDAYS_AT_9);
  assert.equal(cronMatches(weekdays, at(14, 9)), true);
  assert.equal(cronMatches(weekdays, at(14, 9, 1)), false);
  assert.equal(cronMatches(weekdays, at(14, 10)), false);
  // 12 and 13 December 2026 are a Saturday and a Sunday.
  assert.equal(cronMatches(weekdays, at(12, 9)), false);
  assert.equal(cronMatches(weekdays, at(13, 9)), false);

  const quarters = parseCron('*/15 8-10,14 * * *');
  assert.deepEqual([...quarters.minutes], [0, 15, 30, 45]);
  assert.deepEqual([...quarters.hours], [8, 9, 10, 14]);
  assert.deepEqual([...parseCron('5/20 * * * *').minutes], [5, 25, 45]);
  assert.deepEqual([...parseCron('0 0 * * 1-5/2').weekdays], [1, 3, 5]);
  // Sunday is 0 and also 7.
  assert.equal(cronMatches(parseCron('0 9 * * 7'), at(13, 9)), true);
  // A rule that limits the day of the month and the day of the week takes either.
  const either = parseCron('0 9 15 * 1');
  assert.equal(cronMatches(either, at(14, 9)), true);
  assert.equal(cronMatches(either, at(15, 9)), true);
  assert.equal(cronMatches(either, at(16, 9)), false);
});

test('a time rule that cannot be read is refused with the field at fault', () => {
  for (const [rule, message] of [
    ['0 9 * *', /five fields/],
    ['0 9 * * * *', /five fields/],
    ['60 9 * * *', /minute field "60" is out of range/],
    ['0 24 * * *', /hour field/],
    ['0 9 0 * *', /day of month field/],
    ['0 9 * 13 *', /month field/],
    ['0 9 * * 8', /day of week field/],
    ['0 9 * * MON-FRI', /Names such as MON are not accepted/],
    ['0 9 * * 5-1', /out of range/],
    ['*/0 9 * * *', /out of range/],
    ['0,,5 9 * * *', /minute field/],
  ] as const) assert.throws(() => parseCron(rule), message, rule);
});

test('lastDue finds one missed run, and only inside the catch-up time', () => {
  const cron = parseCron(WEEKDAYS_AT_9);
  const saved = at(14, 8);
  assert.equal(lastDue(cron, saved, at(14, 8, 59)), null);
  assert.deepEqual(lastDue(cron, saved, at(14, 9)), at(14, 9));
  // Seconds into the due minute is still that minute.
  assert.deepEqual(lastDue(cron, saved, new Date(at(14, 9).getTime() + 42_000)), at(14, 9));
  // The laptop woke at 17:40: the 09:00 run is made late.
  assert.deepEqual(lastDue(cron, saved, at(14, 17, 40)), at(14, 9));
  // It ran for 09:00 already.
  assert.equal(lastDue(cron, at(14, 9), at(14, 17, 40)), null);
  // More than 12 hours late is skipped.
  assert.equal(lastDue(cron, saved, at(14, 21, 1)), null);
  // An hourly rule that missed five runs gives the newest one only.
  assert.deepEqual(lastDue(parseCron('0 * * * *'), saved, at(14, 13, 20)), at(14, 13));
  // A statement never runs for a time before it was saved.
  assert.equal(lastDue(cron, at(14, 9, 5), at(14, 9, 6)), null);
});

test('nextDue gives the next due minute, and null for a rule that never comes due', () => {
  const cron = parseCron(WEEKDAYS_AT_9);
  assert.deepEqual(nextDue(cron, at(14, 8)), at(14, 9));
  assert.deepEqual(nextDue(cron, at(14, 9)), at(15, 9));
  // From Friday at noon, the next run is Monday.
  assert.deepEqual(nextDue(cron, at(18, 12)), at(21, 9));
  assert.deepEqual(nextDue(parseCron('0 0 29 2 *'), at(14, 8)), new Date(2028, 1, 29));
  assert.equal(nextDue(parseCron('0 0 30 2 *'), at(14, 8)), null);
});

test('statements are saved, read, and removed; a file that holds anything else is an error', (t) => {
  const f = fixture(t);
  assert.deepEqual(readSchedules(f.config.file), []);
  const first = addSchedule(f.config.file, { name: '  Docs PRs ', cron: ' 0  9 * * 1-5 ', prompt: `${STATEMENT}\n` }, at(14, 8));
  assert.match(first.id, /^[a-f0-9]{6}$/);
  assert.deepEqual(first, { id: first.id, name: 'Docs PRs', cron: WEEKDAYS_AT_9, prompt: STATEMENT, createdAt: at(14, 8).toISOString() });
  const second = f.add('30 14 * * 1');
  assert.deepEqual(readSchedules(f.config.file), [first, second]);
  assert.deepEqual(JSON.parse(readFileSync(f.config.file, 'utf8')), { schedules: [first, second] });

  for (const bad of [
    { name: '', cron: WEEKDAYS_AT_9, prompt: STATEMENT }, { name: 'two\nlines', cron: WEEKDAYS_AT_9, prompt: STATEMENT },
    { name: 'x'.repeat(81), cron: WEEKDAYS_AT_9, prompt: STATEMENT }, { name: 'Docs', cron: WEEKDAYS_AT_9, prompt: '  ' },
    { name: 'Docs', cron: WEEKDAYS_AT_9, prompt: 'x'.repeat(4_001) }, { name: 'Docs', cron: 'daily', prompt: STATEMENT },
    { name: 'Docs', cron: '0 0 30 2 *', prompt: STATEMENT },
  ]) assert.throws(() => addSchedule(f.config.file, bad, at(14, 8)));
  assert.equal(readSchedules(f.config.file).length, 2);

  assert.throws(() => removeSchedule(f.config.file, 'nope'), /No schedule has the id "nope"/);
  assert.deepEqual(removeSchedule(f.config.file, first.id), first);
  assert.deepEqual(readSchedules(f.config.file), [second]);

  for (const content of ['not json', '[]', '{"schedules":[{"id":"a"}]}',
    JSON.stringify({ schedules: [{ ...second, createdAt: 'yesterday' }] })]) {
    writeFileSync(f.config.file, content);
    assert.throws(() => readSchedules(f.config.file));
    assert.throws(() => f.add());
  }
});

test('results go to one allowed user, and the bot must be told which when there are several', () => {
  assert.deepEqual(schedulesConfig({ HOME: '/home/me' }, new Set(['UALLOWED'])), {
    user: 'UALLOWED', file: '/home/me/.gjt-bot-ian/schedules.json', stateFile: '/home/me/.gjt-bot-ian/schedule-runs.json',
  });
  const two = new Set(['UONE', 'UTWO']);
  assert.throws(() => schedulesConfig({}, two), /BOT_SCHEDULE_USER/);
  assert.throws(() => schedulesConfig({ BOT_SCHEDULE_USER: 'USTRANGER' }, two));
  assert.equal(schedulesConfig({ BOT_SCHEDULE_USER: 'UTWO' }, two).user, 'UTWO');
});

test('a statement runs one time when it comes due, and the result is a DM', async (t) => {
  const f = fixture(t);
  const schedule = f.add();
  const scheduler = f.scheduler();
  assert.equal(await scheduler.tick(), 0);
  assert.equal(f.ask.mock.callCount(), 0);

  f.clock.now = at(14, 9);
  assert.equal(await scheduler.tick(), 1);
  // The later looks in the same minute, and the rest of the day, start nothing.
  assert.equal(await scheduler.tick(), 0);
  f.clock.now = at(14, 16);
  assert.equal(await scheduler.tick(), 0);

  assert.equal(f.ask.mock.callCount(), 1);
  const [prompt, key, , env] = f.ask.mock.calls[0].arguments;
  assert.equal(prompt, scheduledPrompt(schedule));
  // The statement comes first, so /skill:name still works.
  assert.ok(prompt.startsWith(`${STATEMENT}\n\nScheduled statement "Docs PRs" (cron ${WEEKDAYS_AT_9})`));
  assert.equal(key, `schedule:${schedule.id}:${at(14, 9).toISOString()}`);
  assert.deepEqual(env, { BOT_SCHEDULED_RUN: schedule.id });

  assert.deepEqual(f.client.conversations.open.mock.calls[0]?.arguments[0], { users: 'UALLOWED' });
  assert.deepEqual(f.client.chat.postMessage.mock.calls.map((call) => call.arguments[0]), [{
    channel: 'DDIRECT', text: '*Scheduled: Docs PRs*\n\nApproved 2 PRs.\n\n_usage_', unfurl_links: false, unfurl_media: false,
  }]);

  // The next weekday it runs again, as a new session.
  f.clock.now = at(15, 9);
  assert.equal(await scheduler.tick(), 1);
  assert.equal(f.ask.mock.calls[1].arguments[1], `schedule:${schedule.id}:${at(15, 9).toISOString()}`);
});

test('a reply under a result continues the session of that run', async (t) => {
  const f = fixture(t);
  const schedule = f.add();
  const scheduler = f.scheduler();
  f.clock.now = at(14, 9);
  await scheduler.tick();
  const runKey = `schedule:${schedule.id}:${at(14, 9).toISOString()}`;
  assert.equal(scheduler.sessionKey('DDIRECT:100.001'), runKey);
  // Any other thread keeps its own session.
  assert.equal(scheduler.sessionKey('DDIRECT:999.000'), 'DDIRECT:999.000');
  assert.equal(scheduler.sessionKey('CCHANNEL:100.001'), 'CCHANNEL:100.001');
  // A new process reads what the last one wrote.
  assert.equal(f.scheduler().sessionKey('DDIRECT:100.001'), runKey);
});

test('a restart of the bot does not run a statement a second time', async (t) => {
  const f = fixture(t);
  f.add();
  f.clock.now = at(14, 9);
  assert.equal(await f.scheduler().tick(), 1);
  f.clock.now = at(14, 9, 3);
  assert.equal(await f.scheduler().tick(), 0);
  assert.equal(f.ask.mock.callCount(), 1);
});

test('a run the laptop slept through is made one time when it wakes, unless it is too old', async (t) => {
  const f = fixture(t);
  const weekdays = f.add();
  const hourly = f.add('0 * * * *');
  const scheduler = f.scheduler();
  await scheduler.tick();
  // Asleep from 08:00 to 13:20: one weekday run and five hourly runs were missed.
  f.clock.now = at(14, 13, 20);
  assert.equal(await scheduler.tick(), 2);
  assert.deepEqual(f.ask.mock.calls.map((call) => call.arguments[1]).sort(), [
    `schedule:${weekdays.id}:${at(14, 9).toISOString()}`,
    `schedule:${hourly.id}:${at(14, 13).toISOString()}`,
  ].sort());
  assert.equal(await scheduler.tick(), 0);

  // Asleep until Tuesday at 22:00: Tuesday's 09:00 run is 13 hours old.
  f.clock.now = at(15, 22);
  assert.equal(await scheduler.tick(), 1);
  assert.equal(f.ask.mock.calls.at(-1)?.arguments[1], `schedule:${hourly.id}:${at(15, 22).toISOString()}`);
});

test('a statement saved after its time of day waits for the next one', async (t) => {
  const f = fixture(t);
  f.add(WEEKDAYS_AT_9, at(14, 9, 5));
  const scheduler = f.scheduler();
  f.clock.now = at(14, 9, 6);
  assert.equal(await scheduler.tick(), 0);
  f.clock.now = at(15, 9);
  assert.equal(await scheduler.tick(), 1);
});

test('an explicit warning emoji prefixes scheduled errors', async (t) => {
  const f = fixture(t);
  f.ask.mock.mockImplementation(async () => { throw new Error('Offline.'); });
  f.add();
  f.clock.now = at(14, 9);
  assert.equal(await f.scheduler('team_alert').tick(), 1);
  assert.deepEqual(f.sent(), [':team_alert: *Scheduled: Docs PRs*\n\nOffline.']);
});

test('a run that fails is reported in the DM, and its thread continues the session', async (t) => {
  const f = fixture(t);
  f.ask.mock.mockImplementation(async () => { throw new Error('pi reported nothing for 600s and was stopped.'); });
  const schedule = f.add();
  const scheduler = f.scheduler();
  f.clock.now = at(14, 9);
  assert.equal(await scheduler.tick(), 1);
  assert.deepEqual(f.sent(), ['*Scheduled: Docs PRs*\n\npi reported nothing for 600s and was stopped.']);
  assert.equal(scheduler.sessionKey('DDIRECT:100.001'), `schedule:${schedule.id}:${at(14, 9).toISOString()}`);
  // It is not tried again for the same due time.
  assert.equal(await scheduler.tick(), 0);
});

test('with Slack out of reach the run waits; nothing is marked as run', async (t) => {
  let down = true;
  const f = fixture(t, {
    conversations: { open: t.mock.fn<SlackCall>(async () => {
      if (down) throw new Error('network is down: xoxb-secret');
      return { ok: true, channel: { id: 'DDIRECT' } };
    }) },
  });
  f.add();
  const scheduler = f.scheduler();
  f.clock.now = at(14, 9);
  assert.equal(await scheduler.tick(), 0);
  assert.equal(await scheduler.tick(), 0);
  assert.equal(f.ask.mock.callCount(), 0);
  down = false;
  f.clock.now = at(14, 9, 1);
  assert.equal(await scheduler.tick(), 1);
  assert.equal(f.sent().length, 1);
  // Said one time, and the raw error never reaches the log.
  assert.equal(f.logs.filter((line) => /not reachable/.test(line)).length, 1);
  assert.equal(f.logs.some((line) => line.includes('xoxb')), false);
});

test('a result Slack did not take is logged without the error, and the run is not repeated', async (t) => {
  const f = fixture(t, {
    chat: { postMessage: t.mock.fn<SlackCall>(async () => { throw new Error('slack is down: xoxb-secret'); }) },
  });
  const schedule = f.add();
  const scheduler = f.scheduler();
  f.clock.now = at(14, 9);
  assert.equal(await scheduler.tick(), 1);
  assert.equal(await scheduler.tick(), 0);
  assert.ok(f.logs.includes(`[schedule] ${schedule.id} delivery.error`));
  assert.equal(f.logs.some((line) => line.includes('xoxb')), false);
});

test('a statement that is still running is not started again', async (t) => {
  const f = fixture(t);
  let finish: (result: PiResult) => void = () => {};
  f.ask.mock.mockImplementation(() => new Promise<PiResult>((resolve) => { finish = resolve; }));
  f.add('* * * * *');
  const scheduler = f.scheduler();
  f.clock.now = at(14, 9);
  const first = scheduler.tick();
  // Let the first look reach pi.
  await new Promise((resolve) => setImmediate(resolve));
  f.clock.now = at(14, 9, 1);
  assert.equal(await scheduler.tick(), 0);
  assert.equal(f.ask.mock.callCount(), 1);
  finish({ text: 'done', footer: '_usage_' });
  assert.equal(await first, 1);
  // After it finishes, the minute that it missed runs.
  f.ask.mock.mockImplementation(async () => ({ text: 'done', footer: '_usage_' }));
  assert.equal(await scheduler.tick(), 1);
  assert.equal(f.ask.mock.calls[1].arguments[1].endsWith(at(14, 9, 1).toISOString()), true);
});

test('a removed statement stops, and a file that cannot be read runs nothing', async (t) => {
  const f = fixture(t);
  const schedule = f.add();
  const scheduler = f.scheduler();
  f.clock.now = at(14, 9);
  await scheduler.tick();
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f.config.stateFile, 'utf8')).ran), [schedule.id]);

  removeSchedule(f.config.file, schedule.id);
  f.clock.now = at(15, 9);
  assert.equal(await scheduler.tick(), 0);
  assert.deepEqual(JSON.parse(readFileSync(f.config.stateFile, 'utf8')).ran, {});

  writeFileSync(f.config.file, 'not json');
  assert.equal(await scheduler.tick(), 0);
  assert.equal(await scheduler.tick(), 0);
  assert.deepEqual(f.logs.filter((line) => /not valid JSON/.test(line)).length, 1);

  // A rule edited by hand into nonsense is skipped and said one time.
  writeFileSync(f.config.file, JSON.stringify({ schedules: [{ ...schedule, cron: 'whenever' }] }));
  assert.equal(await scheduler.tick(), 0);
  assert.equal(await scheduler.tick(), 0);
  assert.deepEqual(f.logs.filter((line) => /time rule that cannot be read/.test(line)).length, 1);
  assert.equal(f.ask.mock.callCount(), 1);
});

// The script the schedule skill runs, as pi runs it: its own process, the
// statement on standard input.
function cli(home: string, args: string[], { input = '', env = {} }: { input?: string; env?: Record<string, string> } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    input, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('the script adds, lists, and removes statements in the file the bot reads', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'schedule-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = schedulesConfig({ HOME: home }, new Set(['UALLOWED'])).file;

  assert.deepEqual(JSON.parse(cli(home, ['list']).stdout), []);
  const added = cli(home, ['add', '--name', 'Docs PRs', '--cron', WEEKDAYS_AT_9], { input: `${STATEMENT}\n` });
  assert.equal(added.status, 0, added.stderr);
  const schedule = JSON.parse(added.stdout);
  assert.equal(schedule.prompt, STATEMENT);
  assert.match(schedule.next, /09:00:00/);
  assert.deepEqual(readSchedules(file).map((entry) => entry.id), [schedule.id]);
  assert.deepEqual(JSON.parse(cli(home, ['list']).stdout), [schedule]);

  for (const [args, input, message] of [
    [['add', '--name', 'Docs PRs', '--cron', 'every weekday'], STATEMENT, /five fields/],
    [['add', '--name', 'Docs PRs', '--cron', WEEKDAYS_AT_9], '', /standard input/],
    [['add', '--name', 'Docs PRs'], STATEMENT, /--name and --cron/],
    [['remove'], '', /Usage/],
    [['remove', 'nope'], '', /No schedule has the id/],
    [['run-now'], '', /Usage/],
  ] as const) {
    const refused = cli(home, [...args], { input });
    assert.equal(refused.status, 1, args.join(' '));
    assert.match(refused.stderr, message);
  }

  // A run that a schedule started can read the schedules but not change them.
  const inRun = { env: { BOT_SCHEDULED_RUN: schedule.id } };
  assert.equal(cli(home, ['list'], inRun).status, 0);
  for (const args of [['add', '--name', 'More', '--cron', WEEKDAYS_AT_9], ['remove', schedule.id]]) {
    const refused = cli(home, args, { ...inRun, input: STATEMENT });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /A scheduled run cannot add or remove schedules/);
  }
  assert.equal(readSchedules(file).length, 1);

  const removed = cli(home, ['remove', schedule.id]);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(JSON.parse(removed.stdout).removed.id, schedule.id);
  assert.deepEqual(readSchedules(file), []);
});
